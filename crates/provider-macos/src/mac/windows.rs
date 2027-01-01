//! The window server's on-screen window list, the login session's lock state, and raising a
//! window through Accessibility.

use super::ax::{set_timeout, LIVE_TIMEOUT, QUESTION_TIMEOUT};
use crate::provider::{pick_window, WindowMatch};
use dewee_desktop_control::{Bounds, ProviderError};
use dispatch2::DispatchQueue;
use objc2::MainThreadMarker;
use objc2_application_services::{AXError, AXUIElement, AXValue, AXValueType};
use objc2_core_foundation::{
    CFArray, CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType, CGPoint, CGRect,
    CGSize, ConcreteType,
};
use objc2_core_graphics::{
    kCGNullWindowID, kCGWindowBounds, kCGWindowLayer, kCGWindowName, kCGWindowNumber,
    kCGWindowOwnerName, kCGWindowOwnerPID, CGRectMakeWithDictionaryRepresentation,
    CGSessionCopyCurrentDictionary, CGWindowListCopyWindowInfo, CGWindowListOption,
};
use std::panic::{catch_unwind, resume_unwind, AssertUnwindSafe};
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, Ordering};

/// A dictionary with string keys, as the window server and the session return them.
type Dict = CFDictionary<CFString, CFType>;

/// One window of the window server's list, frontmost first.
#[derive(Debug, Clone)]
pub(super) struct RawWindow {
    /// `CGWindowID`.
    pub number: u32,
    /// The owning process.
    pub pid: i32,
    /// The window layer: 0 for ordinary windows, higher for panels, menus, the Dock and
    /// overlays.
    pub layer: i64,
    /// Bounds in global points.
    pub bounds: Bounds,
    /// The owning process's name.
    pub owner: String,
    /// The title, when the window server shares it (it needs Screen Recording).
    pub title: Option<String>,
}

fn value<T: ConcreteType>(dict: &Dict, key: &CFString) -> Option<CFRetained<T>> {
    dict.get(key)?.downcast::<T>().ok()
}

fn int(dict: &Dict, key: &CFString) -> Option<i64> {
    value::<CFNumber>(dict, key)?.as_i64()
}

fn string(dict: &Dict, key: &CFString) -> Option<String> {
    Some(value::<CFString>(dict, key)?.to_string())
}

pub(super) fn round_bounds(r: CGRect) -> Option<Bounds> {
    let finite = [r.origin.x, r.origin.y, r.size.width, r.size.height]
        .iter()
        .all(|v| v.is_finite());
    if !finite || r.size.width < 0.0 || r.size.height < 0.0 {
        return None;
    }
    Some(Bounds {
        x: r.origin.x.round() as i64,
        y: r.origin.y.round() as i64,
        width: r.size.width.round() as u32,
        height: r.size.height.round() as u32,
    })
}

/// Every on-screen window, every layer, frontmost first; `None` when the window server
/// does not answer.
pub(super) fn on_screen() -> Option<Vec<RawWindow>> {
    let options =
        CGWindowListOption::OptionOnScreenOnly | CGWindowListOption::ExcludeDesktopElements;
    let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID)?;
    // SAFETY: CGWindowListCopyWindowInfo returns an array of dictionaries whose keys are
    // CFStrings (the kCGWindow* keys); every value is a CF object, so CFType holds it.
    let list: CFRetained<CFArray<Dict>> = unsafe { CFRetained::cast_unchecked(list) };
    // SAFETY: the kCGWindow* keys are immutable CFString constants that CoreGraphics
    // initialises before any of its functions can be called; reading them has no other
    // precondition.
    let (number, pid, layer, bounds, owner, title) = unsafe {
        (
            kCGWindowNumber,
            kCGWindowOwnerPID,
            kCGWindowLayer,
            kCGWindowBounds,
            kCGWindowOwnerName,
            kCGWindowName,
        )
    };
    let mut windows = Vec::with_capacity(list.len());
    for dict in list.iter() {
        let rect_dict = value::<CFDictionary>(&dict, bounds)?;
        let mut rect = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(0.0, 0.0));
        // SAFETY: `rect_dict` is the window's bounds dictionary as the window server
        // made it, and `rect` is a valid, writable CGRect for the call.
        let ok = unsafe { CGRectMakeWithDictionaryRepresentation(Some(&rect_dict), &mut rect) };
        let (Some(n), Some(p), true, Some(b)) = (
            int(&dict, number).and_then(|n| u32::try_from(n).ok()),
            int(&dict, pid).and_then(|p| i32::try_from(p).ok()),
            ok,
            round_bounds(rect),
        ) else {
            // A window that cannot be read cannot be hit-tested: the whole list is unusable.
            return None;
        };
        windows.push(RawWindow {
            number: n,
            pid: p,
            layer: int(&dict, layer).unwrap_or(i64::MAX),
            bounds: b,
            owner: string(&dict, owner).unwrap_or_default(),
            title: string(&dict, title),
        });
    }
    Some(windows)
}

/// The login session is locked, or not on the console. True when it cannot be told.
pub(super) fn session_locked() -> bool {
    let Some(session) = CGSessionCopyCurrentDictionary() else {
        return true;
    };
    // SAFETY: the session dictionary's keys are CFStrings; every value is a CF object.
    let session: CFRetained<Dict> = unsafe { CFRetained::cast_unchecked(session) };
    let flag = |key: &'static str| {
        value::<CFBoolean>(&session, &CFString::from_static_str(key)).map(|b| b.as_bool())
    };
    flag("CGSSessionScreenIsLocked") == Some(true) || flag("kCGSSessionOnConsoleKey") != Some(true)
}

/// Copies attribute `name` of an Accessibility element, or the AXError that refused it.
fn ax_copy(element: &AXUIElement, name: &'static str) -> Result<CFRetained<CFType>, AXError> {
    let mut out: *const CFType = std::ptr::null();
    // SAFETY: `out` is a valid place for the copied value, which the call returns +1
    // retained on success and leaves untouched on failure.
    let err = unsafe {
        element.copy_attribute_value(&CFString::from_static_str(name), NonNull::from(&mut out))
    };
    let out = NonNull::new(out.cast_mut())
        .filter(|_| err == AXError::Success)
        .ok_or(if err == AXError::Success {
            AXError::Failure
        } else {
            err
        })?;
    // SAFETY: a successful copy returns a +1 retained CF object, owned from here on.
    Ok(unsafe { CFRetained::from_raw(out) })
}

/// An Accessibility window's frame, from its AXPosition and AXSize, in global points.
fn ax_frame(window: &AXUIElement) -> Option<Bounds> {
    let position = ax_copy(window, "AXPosition")
        .ok()?
        .downcast::<AXValue>()
        .ok()?;
    let size = ax_copy(window, "AXSize").ok()?.downcast::<AXValue>().ok()?;
    let mut origin = CGPoint::new(0.0, 0.0);
    let mut extent = CGSize::new(0.0, 0.0);
    // SAFETY: each output is the struct its AXValueType names (a CGPoint for CGPoint, a
    // CGSize for CGSize), valid and writable for the call; a value of another type makes
    // the call return false without writing.
    let read = unsafe {
        position.value(AXValueType::CGPoint, NonNull::from(&mut origin).cast())
            && size.value(AXValueType::CGSize, NonNull::from(&mut extent).cast())
    };
    if !read {
        return None;
    }
    round_bounds(CGRect::new(origin, extent))
}

fn ax_title(window: &AXUIElement) -> Option<String> {
    Some(
        ax_copy(window, "AXTitle")
            .ok()?
            .downcast::<CFString>()
            .ok()?
            .to_string(),
    )
}

fn ax_app(pid: i32) -> CFRetained<AXUIElement> {
    // SAFETY: AXUIElementCreateApplication accepts any pid; for one that does not exist,
    // the element's calls fail with an AXError.
    unsafe { AXUIElement::new_application(pid) }
}

/// [`ax_app`], waiting no longer than [`LIVE_TIMEOUT`] for an answer.
fn bounded_app(pid: i32) -> CFRetained<AXUIElement> {
    let app = ax_app(pid);
    set_timeout(&app, LIVE_TIMEOUT);
    app
}

/// Whether an Accessibility call targeting `pid` must hop to the main thread.
///
/// `HIServices` short-circuits Accessibility calls targeting the current process and
/// invokes AppKit synchronously on the calling thread; on macOS, AppKit window
/// operations (such as `AXRaise` -> `makeKeyAndOrderFront:`) trap with `SIGTRAP` when
/// called off the main thread. Remote processes handle AX over Mach IPC on their own
/// main thread, so remote calls stay on the worker thread and never stall our main
/// event loop or stop hotkey.
fn needs_main_thread(pid: i32, own_pid: u32, on_main: bool) -> bool {
    !on_main && u32::try_from(pid).ok() == Some(own_pid)
}

/// Runs `f` on the main thread when `needs_main` is true and the caller is on a
/// background thread.
///
/// Precondition: when `needs_main` is true off the main thread, the main thread must be
/// pumping its run loop (as `mac::run_until` does in `dewee-device-broker` and
/// `selftest`); otherwise `exec_sync` will wait indefinitely. Panics inside `f` are
/// caught before crossing the C boundary into libdispatch and resumed on the caller.
fn run_on_main_if<T: Send>(needs_main: bool, f: impl FnOnce() -> T + Send) -> T {
    if needs_main && MainThreadMarker::new().is_none() {
        let mut out = None;
        DispatchQueue::main().exec_sync(|| {
            out = Some(catch_unwind(AssertUnwindSafe(f)));
        });
        match out.expect("main-thread AX closure ran") {
            Ok(val) => val,
            Err(payload) => resume_unwind(payload),
        }
    } else {
        f()
    }
}

/// Runs `f` on the main thread when `pid` is this process and the caller is on a
/// background thread.
fn run_ax<T: Send>(pid: i32, f: impl FnOnce() -> T + Send) -> T {
    run_on_main_if(
        needs_main_thread(pid, std::process::id(), MainThreadMarker::new().is_some()),
        f,
    )
}

/// The process id and containing `AXWindow` (frame and title) that receive a pointer event
/// at global point `(x, y)`, as reported by WindowServer through
/// `AXUIElementCopyElementAtPosition`. Click-through overlays (`ignoresMouseEvents = true`,
/// such as the Dock's full-screen backing window or window-manager snap overlays) are
/// skipped by the OS itself; any real interactive window, panel or modal at `(x, y)` is
/// returned. `None` when hit-testing fails or returns no window.
///
/// Pass `may_hit_self = true` when this process has an on-screen window covering `(x, y)`
/// so same-process Accessibility queries run on the main thread.
pub(super) fn hit_test(x: f64, y: f64, may_hit_self: bool) -> Option<(i32, AxWindow)> {
    let (xf, yf) = (x as f32, y as f32);
    if !(xf.is_finite() && yf.is_finite()) {
        return None;
    }
    run_on_main_if(may_hit_self, || {
        // SAFETY: AXUIElementCreateSystemWide takes no arguments and returns a +1 retained
        // handle.
        let system = unsafe { AXUIElement::new_system_wide() };
        // A stop waits for the call in flight, so none here waits the system's default.
        set_timeout(&system, LIVE_TIMEOUT);
        let mut out: *const AXUIElement = std::ptr::null();
        // SAFETY: `out` is a valid place for the +1 retained element returned on success.
        let err = unsafe { system.copy_element_at_position(xf, yf, NonNull::from(&mut out)) };
        // On the system-wide element the time-out is every element's default: put back to
        // the one other questions expect.
        set_timeout(&system, QUESTION_TIMEOUT);
        let element = NonNull::new(out.cast_mut()).filter(|_| err == AXError::Success)?;
        // SAFETY: a successful copy_element_at_position returns a +1 retained AXUIElement.
        let element = unsafe { CFRetained::from_raw(element) };
        set_timeout(&element, LIVE_TIMEOUT);
        let mut pid: libc::pid_t = 0;
        // SAFETY: `pid` is a valid writable pid_t.
        let pid_err = unsafe { element.pid(NonNull::from(&mut pid)) };
        if pid_err != AXError::Success || pid <= 0 {
            return None;
        }
        let window = match ax_copy(&element, "AXWindow")
            .ok()
            .and_then(|w| w.downcast::<AXUIElement>().ok())
        {
            Some(win) => win,
            None => {
                let role = ax_copy(&element, "AXRole")
                    .ok()
                    .and_then(|r| r.downcast::<CFString>().ok())
                    .map(|r| r.to_string());
                if role.as_deref() == Some("AXWindow") {
                    element
                } else {
                    return None;
                }
            }
        };
        set_timeout(&window, LIVE_TIMEOUT);
        Some((pid, (ax_frame(&window), ax_title(&window))))
    })
}

/// The frame and title of the window Accessibility says has focus in process `pid`:
/// `Ok(None)` when the app has no focused window, `Err` when it cannot be read.
/// Once `left` is set the caller no longer waits, and the application is asked no more.
pub(super) fn focused_window(pid: i32, left: &AtomicBool) -> Result<Option<AxWindow>, AXError> {
    let asked = || {
        (!left.load(Ordering::SeqCst))
            .then_some(())
            .ok_or(AXError::CannotComplete)
    };
    run_ax(pid, || {
        asked()?;
        match ax_copy(&bounded_app(pid), "AXFocusedWindow") {
            Ok(window) => {
                let window = window
                    .downcast::<AXUIElement>()
                    .map_err(|_| AXError::Failure)?;
                set_timeout(&window, LIVE_TIMEOUT);
                asked()?;
                let frame = ax_frame(&window);
                asked()?;
                Ok(Some((frame, ax_title(&window))))
            }
            Err(AXError::NoValue) => Ok(None),
            Err(e) => Err(e),
        }
    })
}

/// An Accessibility window as frame and title, the way windows are matched.
pub(super) type AxWindow = (Option<Bounds>, Option<String>);

/// Why a window was not raised.
#[derive(Debug)]
pub(super) enum RaiseError {
    /// The provider's error.
    Provider(ProviderError),
    /// Accessibility lists no window, or several, matching it.
    Match(WindowMatch),
}

/// Raises the window of process `pid` with these bounds (and this title, when the window
/// server shares it) and makes it the app's main window. Accessibility windows are matched
/// by frame, then title, through public attributes only, and never guessed between.
pub(super) fn raise(pid: i32, bounds: Bounds, title: Option<&str>) -> Result<(), RaiseError> {
    run_ax(pid, || {
        let gone = RaiseError::Provider(ProviderError::TargetGone);
        let windows = ax_copy(&ax_app(pid), "AXWindows")
            .ok()
            .and_then(|w| w.downcast::<CFArray>().ok())
            .ok_or(gone)?;
        // SAFETY: the AXWindows attribute is an array of AXUIElements.
        let windows: CFRetained<CFArray<AXUIElement>> =
            unsafe { CFRetained::cast_unchecked(windows) };
        let windows: Vec<CFRetained<AXUIElement>> = windows.iter().collect();
        let candidates: Vec<_> = windows.iter().map(|w| (ax_frame(w), ax_title(w))).collect();
        let window =
            &windows[pick_window(&candidates, bounds, title).map_err(RaiseError::Match)?];
        let raise = CFString::from_static_str("AXRaise");
        let main = CFString::from_static_str("AXMain");
        // SAFETY: AXRaise is an action every AX window offers; the call only reports an
        // AXError when it does not.
        let raised = unsafe { window.perform_action(&raise) };
        // SAFETY: AXMain takes a CFBoolean, which this passes.
        let _ = unsafe { window.set_attribute_value(&main, CFBoolean::new(true)) };
        if raised == AXError::Success {
            Ok(())
        } else {
            Err(RaiseError::Provider(ProviderError::FailedAfterStart))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::needs_main_thread;

    #[test]
    fn only_same_process_off_main_thread_dispatches_to_main() {
        assert!(needs_main_thread(42, 42, false));
        assert!(!needs_main_thread(42, 42, true));
        assert!(!needs_main_thread(43, 42, false));
        assert!(!needs_main_thread(-1, 42, false));
        assert!(!needs_main_thread(0, 42, false));
    }
}
