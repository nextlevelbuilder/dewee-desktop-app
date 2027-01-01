//! Takeover detection on macOS: a `CGEventTap` on the login session that records when a
//! human mouse or keyboard event arrives, ignoring synthetic events posted from this
//! backend's tagged `CGEventSource`.
//!
//! `CGEventSourceSecondsSinceLastEventType(HIDSystemState, kCGAnyInputEventType)` cannot
//! be used on macOS because WindowServer resets that timer on synthetic `CGEventPost` and
//! `CGEventPostToPid` events too, which causes the backend to immediately trigger
//! `taken_over` against its own clicks and keystrokes.
//!
//! The system can turn a tap off, because its callback was too slow
//! (`kCGEventTapDisabledByTimeout`) or because the person asked for it
//! (`kCGEventTapDisabledByUserInput`), and tells the callback. `CGEventTapEnable` turns it
//! on again in both cases. Without it no event arrives, although the thread still runs.
//!
//! The same thread notes which application is in front a few times a second, so that one the
//! person has just left still counts as theirs.
//!
//! When the person takes Accessibility back, the tap may still say it is on although no
//! event arrives, so the watch asks for the permission too, and ends without it.

use dewee_provider_shared::{InputLog, InputSeen, InputWatch};
use objc2_application_services::AXIsProcessTrusted;
use objc2_core_foundation::{
    kCFRunLoopCommonModes, kCFRunLoopDefaultMode, CFMachPort, CFRetained, CFRunLoop,
    CFRunLoopRunResult,
};
use objc2_core_graphics::{
    CGEvent, CGEventField, CGEventMask, CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement,
    CGEventTapProxy, CGEventType,
};
use std::collections::HashMap;
use std::ffi::c_void;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// When each process was last seen in front.
#[derive(Debug, Default)]
pub(super) struct FrontLog(Mutex<HashMap<i32, Instant>>);

impl FrontLog {
    fn note(&self, pid: i32) {
        let mut seen = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let now = Instant::now();
        seen.retain(|_, at| now.duration_since(*at) < Duration::from_secs(60));
        seen.insert(pid, now);
    }

    /// True when `pid` was seen in front within the last `within`.
    pub(super) fn within(&self, pid: i32, within: Duration) -> bool {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&pid)
            .is_some_and(|at| at.elapsed() < within)
    }
}

/// A unique non-zero `CGEventField::EventSourceUserData` tag for one [`System`](super::System)
/// instance so the tap tells this backend's synthetic events apart from hardware input
/// (whose default user data is `0`).
pub(super) fn next_own_tag() -> i64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let seq = NEXT.fetch_add(1, Ordering::Relaxed);
    let pid = u64::from(std::process::id());
    // Mix PID, sequence and ASCII "DWEE" so the tag is non-zero and distinct per instance.
    let mixed = ((pid & 0xFFFF_FFFF) << 32) ^ seq.wrapping_mul(0x9E37_79B9) ^ 0x4457_4545;
    let non_zero = if mixed == 0 { 0x4457_4545 } else { mixed };
    non_zero as i64
}

fn mask_of(kind: CGEventType) -> CGEventMask {
    1u64 << u64::from(kind.0)
}

fn watched_events() -> CGEventMask {
    mask_of(CGEventType::LeftMouseDown)
        | mask_of(CGEventType::RightMouseDown)
        | mask_of(CGEventType::OtherMouseDown)
        | mask_of(CGEventType::MouseMoved)
        | mask_of(CGEventType::LeftMouseDragged)
        | mask_of(CGEventType::RightMouseDragged)
        | mask_of(CGEventType::OtherMouseDragged)
        | mask_of(CGEventType::ScrollWheel)
        | mask_of(CGEventType::KeyDown)
        | mask_of(CGEventType::FlagsChanged)
}

struct State {
    log: InputLog,
    stopping: AtomicBool,
    port: AtomicPtr<CFMachPort>,
}

/// Whether the person lets this process use Accessibility now.
fn trusted() -> bool {
    // SAFETY: a query with no arguments and no precondition; it never prompts.
    unsafe { AXIsProcessTrusted() }
}

/// Turns a tap the system turned off on again, and returns whether it is on. Never without
/// Accessibility, which the person may have taken back.
fn turn_on(port: &CFMachPort) -> bool {
    if !trusted() {
        return false;
    }
    CGEvent::tap_enable(port, true);
    CGEvent::tap_is_enabled(port)
}

/// A `CFRetained<CFRunLoop>` sent across threads solely so `Drop` can call `CFRunLoopStop`,
/// which Apple documents as thread-safe along with `CFRetain`/`CFRelease`.
struct SendRunLoop(CFRetained<CFRunLoop>);

// SAFETY: `CFRunLoop` is reference-counted thread-safely and `CFRunLoop::stop` is
// thread-safe per Core Foundation documentation.
unsafe impl Send for SendRunLoop {}

unsafe extern "C-unwind" fn on_event(
    _proxy: CGEventTapProxy,
    kind: CGEventType,
    event: NonNull<CGEvent>,
    user_info: *mut c_void,
) -> *mut CGEvent {
    let raw = event.as_ptr();
    if user_info.is_null() {
        return raw;
    }
    // SAFETY: `user_info` points to `Arc<State>` kept alive by both the tap thread and
    // `Watch` until after `CFRunLoop` exits and the tap port is invalidated.
    let state = unsafe { &*user_info.cast::<State>() };
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if kind == CGEventType::TapDisabledByTimeout || kind == CGEventType::TapDisabledByUserInput
        {
            if !state.stopping.load(Ordering::Acquire) {
                let port = state.port.load(Ordering::Acquire);
                // SAFETY: null, or valid while the tap thread, which runs this callback,
                // owns the retained `CFMachPort`; it clears the pointer before teardown.
                let port = unsafe { port.as_ref() };
                state.log.turned_off(|| port.is_some_and(turn_on));
            }
            return;
        }
        // SAFETY: `event` is a valid live `CGEvent` for the duration of this callback.
        let tag = CGEvent::integer_value_field(
            Some(unsafe { event.as_ref() }),
            CGEventField::EventSourceUserData,
        );
        state.log.input(tag);
    }));
    raw
}

/// The running session event-tap watch.
pub(super) struct Watch {
    state: Arc<State>,
    run_loop: Option<SendRunLoop>,
    thread: Option<JoinHandle<()>>,
}

impl std::fmt::Debug for Watch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Watch")
            .field("running", &self.running())
            .finish_non_exhaustive()
    }
}

impl Watch {
    /// Starts watching human input on a dedicated thread, or returns `None` when
    /// Accessibility is not granted or the event tap could not be created. Never prompts
    /// for a permission.
    pub fn start(own_tag: i64, front: Arc<FrontLog>) -> Option<Self> {
        if !trusted() {
            return None;
        }
        let state = Arc::new(State {
            log: InputLog::new(own_tag),
            stopping: AtomicBool::new(false),
            port: AtomicPtr::new(std::ptr::null_mut()),
        });
        let (tx, rx) = mpsc::channel::<Option<SendRunLoop>>();
        let thread_state = Arc::clone(&state);
        let thread = std::thread::Builder::new()
            .name("dewee-takeover".into())
            .spawn(move || {
                let user_info = Arc::as_ptr(&thread_state).cast_mut().cast::<c_void>();
                // Default options use Accessibility (already required for input) rather
                // than ListenOnly (which requires the separate Input Monitoring TCC
                // permission). The callback never modifies or consumes events.
                // SAFETY: `on_event` matches `CGEventTapCallBack` and `user_info` stays
                // valid until after `port.invalidate()` below.
                let Some(port) = (unsafe {
                    CGEvent::tap_create(
                        CGEventTapLocation::SessionEventTap,
                        CGEventTapPlacement::TailAppendEventTap,
                        CGEventTapOptions::Default,
                        watched_events(),
                        Some(on_event),
                        user_info,
                    )
                }) else {
                    let _ = tx.send(None);
                    return;
                };
                let Some(source) = CFMachPort::new_run_loop_source(None, Some(&port), 0) else {
                    port.invalidate();
                    let _ = tx.send(None);
                    return;
                };
                let Some(rl) = CFRunLoop::current() else {
                    port.invalidate();
                    let _ = tx.send(None);
                    return;
                };
                thread_state
                    .port
                    .store((&*port as *const CFMachPort).cast_mut(), Ordering::Release);
                // SAFETY: `kCFRunLoopCommonModes` and `kCFRunLoopDefaultMode` are immutable
                // Core Foundation constants.
                let (common, default_mode) =
                    unsafe { (kCFRunLoopCommonModes, kCFRunLoopDefaultMode) };
                rl.add_source(Some(&source), common);
                CGEvent::tap_enable(&port, true);
                if CGEvent::tap_is_enabled(&port) {
                    thread_state.log.started();
                }
                let _ = tx.send(Some(SendRunLoop(rl)));
                // Run in bounded slices so `Drop` calling `CFRunLoopStop` before the first
                // entry cannot deadlock `thread.join()`. Normal teardown wakes immediately.
                // A tap that is off and cannot be turned on again ends the watch.
                while !thread_state.stopping.load(Ordering::Acquire)
                    && port.is_valid()
                    && thread_state.log.is_watching()
                {
                    if CFRunLoop::run_in_mode(default_mode, 0.25, false)
                        == CFRunLoopRunResult::Finished
                    {
                        break;
                    }
                    if !trusted() {
                        break;
                    }
                    objc2::rc::autoreleasepool(|_| {
                        if let Some(pid) = super::ax::frontmost_pid() {
                            front.note(pid);
                        }
                    });
                    // In case the tap was turned off and the callback was not told.
                    if !CGEvent::tap_is_enabled(&port) {
                        thread_state.log.turned_off(|| turn_on(&port));
                    }
                }
                thread_state.log.ended();
                thread_state.stopping.store(true, Ordering::Release);
                CGEvent::tap_enable(&port, false);
                thread_state
                    .port
                    .store(std::ptr::null_mut(), Ordering::Release);
                port.invalidate();
            })
            .ok()?;

        match rx.recv() {
            Ok(Some(run_loop)) => Some(Self {
                state,
                run_loop: Some(run_loop),
                thread: Some(thread),
            }),
            _ => {
                let _ = thread.join();
                None
            }
        }
    }
}

impl InputWatch for Watch {
    /// True while the tap is on and its thread is alive. A tap turned off without a word to
    /// the callback, and Accessibility taken back, are found once a run loop slice ends
    /// (0.25 s).
    fn running(&self) -> bool {
        self.state.log.is_watching() && self.thread.as_ref().is_some_and(|t| !t.is_finished())
    }

    fn seconds_since_human_input(&self) -> Option<f64> {
        if !self.running() {
            return None;
        }
        self.state.log.seconds_since_human_input()
    }

    fn seen(&self) -> Option<InputSeen> {
        Some(self.state.log.seen())
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        self.state.stopping.store(true, Ordering::Release);
        if let Some(rl) = self.run_loop.take() {
            rl.0.stop();
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn own_tags_are_non_zero_and_distinct() {
        let a = next_own_tag();
        let b = next_own_tag();
        assert_ne!(a, 0);
        assert_ne!(b, 0);
        assert_ne!(a, b);
    }
}
