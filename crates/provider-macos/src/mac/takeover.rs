//! Takeover detection on macOS: a `CGEventTap` on the login session that records when a
//! human mouse or keyboard event arrives, ignoring synthetic events posted from this
//! backend's tagged `CGEventSource`.
//!
//! `CGEventSourceSecondsSinceLastEventType(HIDSystemState, kCGAnyInputEventType)` cannot
//! be used on macOS because WindowServer resets that timer on synthetic `CGEventPost` and
//! `CGEventPostToPid` events too, which causes the backend to immediately trigger
//! `taken_over` against its own clicks and keystrokes.

use objc2_application_services::AXIsProcessTrusted;
use objc2_core_foundation::{
    kCFRunLoopCommonModes, kCFRunLoopDefaultMode, CFMachPort, CFRetained, CFRunLoop,
    CFRunLoopRunResult,
};
use objc2_core_graphics::{
    CGEvent, CGEventField, CGEventMask, CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement,
    CGEventTapProxy, CGEventType,
};
use std::ffi::c_void;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::thread::JoinHandle;
use std::time::Instant;

/// Sentinel stored in `last_human_ns` until the first human input event is seen.
const NO_HUMAN_INPUT: u64 = u64::MAX;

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

fn is_human_event(event_user_data: i64, own_tag: i64) -> bool {
    event_user_data != own_tag
}

fn elapsed_since_human(origin: Instant, last_human_ns: u64) -> Option<f64> {
    if last_human_ns == NO_HUMAN_INPUT {
        return None;
    }
    let now_ns = u64::try_from(origin.elapsed().as_nanos()).unwrap_or(u64::MAX);
    let diff_ns = now_ns.saturating_sub(last_human_ns);
    Some(diff_ns as f64 / 1_000_000_000.0)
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
    own_tag: i64,
    origin: Instant,
    last_human_ns: AtomicU64,
    stopping: AtomicBool,
    port: AtomicPtr<CFMachPort>,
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
        if kind == CGEventType::TapDisabledByTimeout {
            if !state.stopping.load(Ordering::Acquire) {
                let port = state.port.load(Ordering::Acquire);
                if !port.is_null() {
                    // SAFETY: `port` is valid while the tap thread owns the retained
                    // `CFMachPort` and has not cleared it before teardown.
                    CGEvent::tap_enable(unsafe { &*port }, true);
                }
            }
            return;
        }
        if kind == CGEventType::TapDisabledByUserInput {
            return;
        }
        // SAFETY: `event` is a valid live `CGEvent` for the duration of this callback.
        let tag = CGEvent::integer_value_field(
            Some(unsafe { event.as_ref() }),
            CGEventField::EventSourceUserData,
        );
        if is_human_event(tag, state.own_tag) {
            let ns = u64::try_from(state.origin.elapsed().as_nanos())
                .unwrap_or(NO_HUMAN_INPUT - 1)
                .min(NO_HUMAN_INPUT - 1);
            state.last_human_ns.store(ns, Ordering::Release);
        }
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
    pub fn start(own_tag: i64) -> Option<Self> {
        // SAFETY: a query with no arguments and no precondition; it never prompts.
        if !unsafe { AXIsProcessTrusted() } {
            return None;
        }
        let state = Arc::new(State {
            own_tag,
            origin: Instant::now(),
            last_human_ns: AtomicU64::new(NO_HUMAN_INPUT),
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
                let _ = tx.send(Some(SendRunLoop(rl)));
                // Run in bounded slices so `Drop` calling `CFRunLoopStop` before the first
                // entry cannot deadlock `thread.join()`. Normal teardown wakes immediately.
                while !thread_state.stopping.load(Ordering::Acquire) && port.is_valid() {
                    if CFRunLoop::run_in_mode(default_mode, 0.25, false)
                        == CFRunLoopRunResult::Finished
                    {
                        break;
                    }
                }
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

    /// True while the event-tap thread is alive.
    pub fn running(&self) -> bool {
        self.thread.as_ref().is_some_and(|t| !t.is_finished())
    }

    /// Seconds since the person last moved/clicked the mouse or pressed a key, or `None`
    /// when no human input has been observed since the watch started or the watch ended.
    pub fn seconds_since_human_input(&self) -> Option<f64> {
        if !self.running() {
            return None;
        }
        let last = self.state.last_human_ns.load(Ordering::Acquire);
        elapsed_since_human(self.state.origin, last)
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
    use std::time::Duration;

    #[test]
    fn own_tags_are_non_zero_and_distinct() {
        let a = next_own_tag();
        let b = next_own_tag();
        assert_ne!(a, 0);
        assert_ne!(b, 0);
        assert_ne!(a, b);
    }

    #[test]
    fn tagged_events_are_ignored_and_untagged_events_count_as_human() {
        let own = next_own_tag();
        assert!(!is_human_event(own, own));
        assert!(is_human_event(0, own));
        assert!(is_human_event(own.wrapping_add(1), own));
    }

    #[test]
    fn elapsed_is_none_until_human_input_arrives() {
        let origin = Instant::now() - Duration::from_millis(500);
        assert_eq!(elapsed_since_human(origin, NO_HUMAN_INPUT), None);
        let secs = elapsed_since_human(origin, 200_000_000).expect("recorded human input");
        assert!((0.25..5.0).contains(&secs), "unexpected elapsed {secs}");
    }
}
