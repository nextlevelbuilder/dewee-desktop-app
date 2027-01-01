//! Whether keyboard input would reach a password field: UI Automation's focused element, and
//! the Win32 edit control's password style for programs UI Automation misreads.

use crate::backend::{password_verdict, FocusReport};
use crate::keys;
use dewee_desktop_control::OsPoint;
use std::cell::OnceCell;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::mem::ManuallyDrop;
use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::System::Ole::{
    SafeArrayAccessData, SafeArrayDestroy, SafeArrayGetLBound, SafeArrayGetUBound,
    SafeArrayUnaccessData,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation8, IUIAutomation2, IUIAutomationElement, UIA_DocumentControlTypeId,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetClassNameW, GetForegroundWindow, GetGUIThreadInfo, GetWindowLongW, ES_MULTILINE,
    ES_PASSWORD, GUITHREADINFO, GWL_STYLE,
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

/// [`automation`], never released.
fn client() -> Option<ManuallyDrop<IUIAutomation2>> {
    automation().map(ManuallyDrop::new)
}

thread_local! {
    /// COM objects stay on the thread that made them. Never released: a thread left behind
    /// by a stop ends later by itself, and a COM call as a thread ends can deadlock.
    static AUTOMATION: OnceCell<Option<ManuallyDrop<IUIAutomation2>>> =
        const { OnceCell::new() };
}

/// The Win32 edit control with keyboard focus, and its window style.
fn focused_edit() -> Option<(HWND, i32)> {
    let mut info = GUITHREADINFO {
        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    // SAFETY: thread 0 asks about the foreground thread; `info` is writable with its size.
    if unsafe { GetGUIThreadInfo(0, &mut info) }.is_err() || info.hwndFocus.is_invalid() {
        return None;
    }
    if !class_of(info.hwndFocus).contains("edit") {
        return None;
    }
    // SAFETY: a query that accepts any handle value.
    let style = unsafe { GetWindowLongW(info.hwndFocus, GWL_STYLE) };
    Some((info.hwndFocus, style))
}

/// The Win32 edit control with keyboard focus hides what is typed.
fn edit_hides_text() -> bool {
    focused_edit().is_some_and(|(_, style)| style & ES_PASSWORD != 0)
}

/// The focused element: which one it is, and whether it takes a password. An element that
/// UI Automation answers with but that does not have the keyboard focus is not one the focus
/// is on, and says nothing about a password: see [`password_verdict`].
pub(super) fn report() -> FocusReport {
    let hidden = edit_hides_text();
    let mut report = AUTOMATION
        .with(|cell| {
            let automation = cell.get_or_init(client).as_deref()?;
            // SAFETY: calls on a live COM object of this thread; each returns an error instead
            // of an element or property it cannot give.
            unsafe {
                let element = automation.GetFocusedElement().ok()?;
                let focused = element.CurrentHasKeyboardFocus().ok().map(|f| f.as_bool());
                let password = element.CurrentIsPassword().ok().map(|p| p.as_bool());
                Some(FocusReport {
                    element: (focused == Some(true))
                        .then(|| runtime_id(&element))
                        .flatten(),
                    password: password_verdict(password, focused),
                })
            }
        })
        .unwrap_or_default();
    if hidden {
        report.password = Some(true);
    }
    report
}

/// The UI Automation runtime id of `element`, hashed; `None` when it cannot be read.
fn runtime_id(element: &IUIAutomationElement) -> Option<u64> {
    // SAFETY: a call on a live COM object of this thread.
    let array = unsafe { element.GetRuntimeId() }.ok()?;
    if array.is_null() {
        return None;
    }
    // SAFETY: a runtime id is a one-dimensional array of 32-bit integers that the caller
    // owns: its bounds are read, its data only between access and unaccess, and it is
    // destroyed once.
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
}

/// The class of `window`, lower-cased.
fn class_of(window: HWND) -> String {
    let mut name = [0u16; 64];
    // SAFETY: the call writes at most the slice's length, and accepts any handle value.
    let n = unsafe { GetClassNameW(window, &mut name) };
    String::from_utf16_lossy(&name[..usize::try_from(n).unwrap_or(0)]).to_ascii_lowercase()
}

/// Whether the focused element takes `vk`, Tab or Enter, as text and keeps the focus: a
/// console window; a Win32 edit control of several lines; a document that no web engine
/// draws; and, for Enter alone, a field that says it holds several lines, as a browser's
/// text area does. Anything else, and whatever cannot be told, is taken to move the focus.
pub(super) fn keeps_focus(vk: u16) -> bool {
    // SAFETY: a query with no precondition.
    let front = class_of(unsafe { GetForegroundWindow() });
    if front == "consolewindowclass" || front == "cascadia_hosting_window_class" {
        return true;
    }
    if focused_edit().is_some_and(|(_, style)| style & ES_MULTILINE != 0) {
        return true;
    }
    AUTOMATION.with(|cell| {
        let Some(automation) = cell.get_or_init(client).as_deref() else {
            return false;
        };
        // SAFETY: calls on a live COM object of this thread; each returns an error instead
        // of an element or property it cannot give.
        unsafe {
            let Ok(element) = automation.GetFocusedElement() else {
                return false;
            };
            // A web engine's document is a page, whose Tab and Enter move the focus. One
            // is known by its toolkit or its window, and what names neither is taken for
            // one.
            let web = front.starts_with("chrome_widgetwin")
                || front == "mozillawindowclass"
                || element.CurrentFrameworkId().map_or(true, |f| {
                    let f = f.to_string().to_ascii_lowercase();
                    ["", "chrome", "gecko", "internetexplorer"].contains(&f.as_str())
                });
            let document = element
                .CurrentControlType()
                .is_ok_and(|t| t == UIA_DocumentControlTypeId);
            let lines = element
                .CurrentAriaProperties()
                .is_ok_and(|p| p.to_string().contains("multiline=true"));
            (document && !web) || (lines && vk == keys::RETURN)
        }
    })
}

/// Whether the element at `at` takes a password, asked of what is there and not of what has
/// the focus.
pub(super) fn at(at: OsPoint) -> Option<bool> {
    let point = POINT {
        x: at.x.floor() as i32,
        y: at.y.floor() as i32,
    };
    AUTOMATION.with(|cell| {
        let automation = cell.get_or_init(client).as_deref()?;
        // SAFETY: calls on a live COM object of this thread; each returns an error instead
        // of an element or property it cannot give.
        unsafe {
            let element = automation.ElementFromPoint(point).ok()?;
            element.CurrentIsPassword().ok().map(|p| p.as_bool())
        }
    })
}
