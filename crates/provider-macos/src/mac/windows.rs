//! The window server's on-screen window list, the login session's lock state, and raising a
//! window through Accessibility.

use dewee_desktop_control::{Bounds, ProviderError};
use objc2_application_services::{AXError, AXUIElement};
use objc2_core_foundation::{
    CFArray, CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType, CGPoint, CGRect,
    CGSize, ConcreteType,
};
use objc2_core_graphics::{
    kCGNullWindowID, kCGWindowBounds, kCGWindowLayer, kCGWindowName, kCGWindowNumber,
    kCGWindowOwnerName, kCGWindowOwnerPID, CGRectMakeWithDictionaryRepresentation,
    CGSessionCopyCurrentDictionary, CGWindowListCopyWindowInfo, CGWindowListOption,
};
use std::ffi::c_void;
use std::ptr::NonNull;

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

fn round_bounds(r: CGRect) -> Option<Bounds> {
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

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    /// The window server id of an Accessibility window element. Not in the public headers,
    /// but the only link between an AX window and its `CGWindowID`; it has been stable
    /// since macOS 10.6 and is what window managers use.
    fn _AXUIElementGetWindow(element: NonNull<c_void>, window: *mut u32) -> AXError;
}

/// Raises window `number` of process `pid` and makes it the app's main window.
/// [`ProviderError::TargetGone`] when Accessibility does not list it.
pub(super) fn raise(pid: i32, number: u32) -> Result<(), ProviderError> {
    // SAFETY: AXUIElementCreateApplication accepts any pid; for one that does not exist,
    // the element's calls fail with an AXError.
    let app = unsafe { AXUIElement::new_application(pid) };
    let mut out: *const CFType = std::ptr::null();
    let attribute = CFString::from_static_str("AXWindows");
    // SAFETY: `out` is a valid place for the copied value, which the call returns +1
    // retained on success and leaves untouched on failure.
    let err = unsafe { app.copy_attribute_value(&attribute, NonNull::from(&mut out)) };
    let Some(out) = NonNull::new(out.cast_mut()).filter(|_| err == AXError::Success) else {
        return Err(ProviderError::TargetGone);
    };
    // SAFETY: a successful copy returns a +1 retained CF object, owned from here on.
    let windows: CFRetained<CFType> = unsafe { CFRetained::from_raw(out) };
    let windows = windows
        .downcast::<CFArray>()
        .map_err(|_| ProviderError::TargetGone)?;
    // SAFETY: the AXWindows attribute is an array of AXUIElements.
    let windows: CFRetained<CFArray<AXUIElement>> = unsafe { CFRetained::cast_unchecked(windows) };
    for window in windows.iter() {
        let mut id = 0u32;
        // SAFETY: `window` is a live AXUIElement for the call, and `id` a valid place for
        // the result.
        let err = unsafe { _AXUIElementGetWindow(NonNull::from(&*window).cast(), &mut id) };
        if err != AXError::Success || id != number {
            continue;
        }
        let raise = CFString::from_static_str("AXRaise");
        let main = CFString::from_static_str("AXMain");
        // SAFETY: AXRaise is an action every AX window offers; the call only reports an
        // AXError when it does not.
        let raised = unsafe { window.perform_action(&raise) };
        // SAFETY: AXMain takes a CFBoolean, which this passes.
        let _ = unsafe { window.set_attribute_value(&main, CFBoolean::new(true)) };
        return if raised == AXError::Success {
            Ok(())
        } else {
            Err(ProviderError::FailedAfterStart)
        };
    }
    Err(ProviderError::TargetGone)
}
