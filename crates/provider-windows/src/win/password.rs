//! Whether keyboard input would reach a password field: UI Automation's focused element, and
//! the Win32 edit control's password style for programs UI Automation misreads.

use crate::backend::password_verdict;
use std::cell::OnceCell;
use std::hash::{DefaultHasher, Hash, Hasher};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::System::Ole::{
    SafeArrayAccessData, SafeArrayDestroy, SafeArrayGetLBound, SafeArrayGetUBound,
    SafeArrayUnaccessData,
};
use windows::Win32::UI::Accessibility::{CUIAutomation8, IUIAutomation2};
use windows::Win32::UI::WindowsAndMessaging::{
    GetClassNameW, GetGUIThreadInfo, GetWindowLongW, ES_PASSWORD, GUITHREADINFO, GWL_STYLE,
};

/// How long UI Automation waits for the focused program to answer.
const TIMEOUT_MS: u32 = 1000;

/// A client of UI Automation whose calls give up after [`TIMEOUT_MS`].
pub(super) fn automation() -> Option<IUIAutomation2> {
    // SAFETY: joins this thread to the multithreaded apartment; a thread that already chose
    // another model keeps it, and UI Automation works from either.
    let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    // SAFETY: creates the in-process UI Automation client.
    let automation: IUIAutomation2 =
        unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) }.ok()?;
    // SAFETY: plain setters on the object just created.
    unsafe {
        automation.SetConnectionTimeout(TIMEOUT_MS).ok()?;
        automation.SetTransactionTimeout(TIMEOUT_MS).ok()?;
    }
    Some(automation)
}

thread_local! {
    /// COM objects stay on the thread that made them.
    static AUTOMATION: OnceCell<Option<IUIAutomation2>> = const { OnceCell::new() };
}

/// The Win32 edit control with keyboard focus hides what is typed.
fn edit_hides_text() -> bool {
    let mut info = GUITHREADINFO {
        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    // SAFETY: thread 0 asks about the foreground thread; `info` is writable with its size.
    if unsafe { GetGUIThreadInfo(0, &mut info) }.is_err() || info.hwndFocus.is_invalid() {
        return false;
    }
    let mut name = [0u16; 64];
    // SAFETY: the call writes at most the slice's length.
    let n = unsafe { GetClassNameW(info.hwndFocus, &mut name) };
    let class = String::from_utf16_lossy(&name[..usize::try_from(n).unwrap_or(0)]);
    // SAFETY: a query that accepts any handle value.
    let style = unsafe { GetWindowLongW(info.hwndFocus, GWL_STYLE) };
    class.to_ascii_lowercase().contains("edit") && style & ES_PASSWORD != 0
}

/// Whether the focused element takes a password; `None` when UI Automation cannot say,
/// which refuses typing. See [`password_verdict`].
pub(super) fn focused() -> Option<bool> {
    if edit_hides_text() {
        return Some(true);
    }
    AUTOMATION.with(|cell| {
        let automation = cell.get_or_init(automation).as_ref()?;
        // SAFETY: calls on a live COM object of this thread; each returns an error instead
        // of an element or property it cannot give.
        unsafe {
            let element = automation.GetFocusedElement().ok()?;
            password_verdict(
                element.CurrentIsPassword().ok().map(|p| p.as_bool()),
                element.CurrentHasKeyboardFocus().ok().map(|f| f.as_bool()),
            )
        }
    })
}

/// The UI Automation runtime id of the focused element, hashed; `None` when UI Automation
/// cannot say, or answers with an element that does not have the keyboard focus yet: that
/// is not an element the focus moved to.
pub(super) fn focused_element() -> Option<u64> {
    AUTOMATION.with(|cell| {
        let automation = cell.get_or_init(automation).as_ref()?;
        // SAFETY: calls on a live COM object of this thread; each returns an error instead
        // of an element it cannot give.
        let element = unsafe { automation.GetFocusedElement() }.ok()?;
        // SAFETY: as above.
        if !unsafe { element.CurrentHasKeyboardFocus() }.ok()?.as_bool() {
            return None;
        }
        // SAFETY: as above.
        let array = unsafe { element.GetRuntimeId() }.ok()?;
        if array.is_null() {
            return None;
        }
        // SAFETY: a runtime id is a one-dimensional array of 32-bit integers that the
        // caller owns: its bounds are read, its data only between access and unaccess,
        // and it is destroyed once.
        unsafe {
            let count = SafeArrayGetLBound(array, 1)
                .and_then(|low| SafeArrayGetUBound(array, 1).map(|high| high - low + 1));
            let mut data = std::ptr::null_mut();
            let id = match (count, SafeArrayAccessData(array, &mut data)) {
                (Ok(count), Ok(())) => {
                    let mut hasher = DefaultHasher::new();
                    let count = usize::try_from(count).unwrap_or(0);
                    std::slice::from_raw_parts(data.cast::<i32>(), count).hash(&mut hasher);
                    let _ = SafeArrayUnaccessData(array);
                    (count > 0).then(|| hasher.finish())
                }
                (Err(_), Ok(())) => {
                    let _ = SafeArrayUnaccessData(array);
                    None
                }
                (_, Err(_)) => None,
            };
            let _ = SafeArrayDestroy(array);
            id
        }
    })
}
