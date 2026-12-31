//! The child windows of an application's windows, and what UI Automation says about them
//! and does with them. Nothing here activates, focuses or raises a window, moves the
//! pointer, sends input or touches the clipboard by itself.

use super::password::automation;
use super::shell;
use crate::backend::{Control, ControlDetails, Press, Toggled, MAX_CONTROLS};
use dewee_desktop_control::{ProviderError, WindowId};
use dewee_provider_shared::OsRect;
use std::cell::OnceCell;
use windows::core::{BSTR, HRESULT};
use windows::Win32::Foundation::{HWND, LPARAM, RECT, WPARAM};
use windows::Win32::UI::Accessibility::{
    IUIAutomation2, IUIAutomationElement, IUIAutomationInvokePattern,
    IUIAutomationSelectionItemPattern, IUIAutomationTogglePattern, IUIAutomationValuePattern,
    IUIAutomationWindowPattern, ToggleState_Off, ToggleState_On, UIA_InvokePatternId,
    UIA_SelectionItemPatternId, UIA_TogglePatternId, UIA_ValuePatternId, UIA_WindowPatternId,
    UIA_E_ELEMENTNOTAVAILABLE, UIA_E_ELEMENTNOTENABLED,
};
use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetDlgCtrlID, GetLastActivePopup, GetParent, GetWindow, GetWindowLongW,
    GetWindowRect, GetWindowThreadProcessId, IsHungAppWindow, IsWindow, IsWindowVisible,
    SendMessageTimeoutW, ES_PASSWORD, GA_ROOT, GWL_STYLE, GW_OWNER, SMTO_ABORTIFHUNG, WM_GETTEXT,
};

/// Asks an edit control which character it shows instead of the typed ones.
const EM_GETPASSWORDCHAR: u32 = 0x00D2;
/// How long a control gets to answer a message.
const ANSWER_MS: u32 = 1_000;
/// The longest owner chain followed: a bound against a loop.
const MAX_OWNERS: usize = 16;

thread_local! {
    /// COM objects stay on the thread that made them.
    static AUTOMATION: OnceCell<Option<IUIAutomation2>> = const { OnceCell::new() };
}

fn with_automation<T>(f: impl FnOnce(&IUIAutomation2) -> Option<T>) -> Option<T> {
    AUTOMATION.with(|cell| f(cell.get_or_init(automation).as_ref()?))
}

pub(super) fn available() -> bool {
    with_automation(|_| Some(())).is_some()
}

fn element_of(automation: &IUIAutomation2, window: HWND) -> Option<IUIAutomationElement> {
    // SAFETY: a call on a live COM object of this thread; a window that is gone makes it
    // return an error.
    unsafe { automation.ElementFromHandle(window) }.ok()
}

fn hung(window: HWND) -> bool {
    // SAFETY: a query that accepts any handle value.
    unsafe { IsHungAppWindow(window) }.as_bool()
}

/// The process and thread of `window`.
fn owner_of(window: HWND) -> Option<(i32, u32)> {
    let mut pid = 0u32;
    // SAFETY: `pid` is writable; a window that is gone leaves it 0.
    let thread = unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) };
    let pid = i32::try_from(pid).ok().filter(|p| *p > 0)?;
    (thread != 0).then_some((pid, thread))
}

/// `window` as an object in the listed window `top`.
pub(super) fn control_of(window: HWND, top: &WindowId) -> Option<Control> {
    let (pid, thread) = owner_of(window)?;
    let mut r = RECT::default();
    // SAFETY: `r` is writable; a window that is gone makes the call fail.
    unsafe { GetWindowRect(window, &mut r) }.ok()?;
    // SAFETY: queries that accept any handle value.
    let (style, id, child) = unsafe {
        let root = GetAncestor(window, GA_ROOT);
        (
            GetWindowLongW(window, GWL_STYLE) as u32,
            GetDlgCtrlID(window),
            root != window,
        )
    };
    Some(Control {
        handle: shell::number(window),
        pid,
        thread,
        // A top-level window has no control id; what Windows returns for one is its menu.
        id: if child { id } else { 0 },
        class: shell::class_of(window),
        style,
        rect: OsRect {
            x: f64::from(r.left),
            y: f64::from(r.top),
            width: f64::from(r.right.checked_sub(r.left)?),
            height: f64::from(r.bottom.checked_sub(r.top)?),
        },
        window: top.clone(),
    })
}

fn visible(window: HWND) -> bool {
    // SAFETY: a query that accepts any handle value.
    unsafe { IsWindowVisible(window) }.as_bool()
}

/// The visible children of the top-level window `root` that belong to its process. A
/// window another process drew inside it, such as an embedded web view, is not its own.
pub(super) fn children(root: HWND, top: &WindowId) -> (Vec<Control>, bool) {
    if hung(root) {
        return (Vec::new(), false);
    }
    let Some((pid, _)) = owner_of(root) else {
        return (Vec::new(), false);
    };
    let mut controls = Vec::new();
    let mut own = shell::children(root)
        .into_iter()
        .filter(|w| visible(*w) && owner_of(*w).is_some_and(|(p, _)| p == pid))
        .filter_map(|w| control_of(w, top));
    controls.extend(own.by_ref().take(MAX_CONTROLS));
    let more = own.next().is_some();
    (controls, more)
}

/// The top-level window `window` is in, when `window` is a visible child of it in the same
/// process.
pub(super) fn root_of(window: HWND) -> Option<HWND> {
    // SAFETY: queries that accept any handle value.
    let root = unsafe {
        if !IsWindow(Some(window)).as_bool() {
            return None;
        }
        GetAncestor(window, GA_ROOT)
    };
    let same = owner_of(window)?.0 == owner_of(root)?.0;
    (root != window && same && visible(window)).then_some(root)
}

pub(super) fn describe(window: HWND) -> Option<ControlDetails> {
    if hung(window) {
        return None;
    }
    with_automation(|automation| {
        let element = element_of(automation, window)?;
        // SAFETY: calls on live COM objects of this thread; each returns an error instead
        // of a property or pattern the element does not have.
        unsafe {
            let toggled = element
                .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                .and_then(|p| p.CurrentToggleState())
                .ok()
                .map(|state| match state {
                    s if s == ToggleState_Off => Toggled::Off,
                    s if s == ToggleState_On => Toggled::On,
                    _ => Toggled::Mixed,
                });
            let selected = element
                .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                    UIA_SelectionItemPatternId,
                )
                .and_then(|p| p.CurrentIsSelected())
                .ok()
                .map(|b| b.as_bool());
            Some(ControlDetails {
                name: element.CurrentName().ok()?.to_string(),
                framework: element.CurrentFrameworkId().ok()?.to_string(),
                password: element.CurrentIsPassword().ok().map(|p| p.as_bool()),
                invoke: element
                    .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                    .is_ok(),
                toggled,
                selected,
                settable: element
                    .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                    .and_then(|p| p.CurrentIsReadOnly())
                    .is_ok_and(|read_only| !read_only.as_bool()),
            })
        }
    })
}

/// Sends `message` and waits a bounded time for the answer.
fn ask(window: HWND, message: u32, wparam: usize, lparam: isize) -> Option<usize> {
    let mut result = 0usize;
    // SAFETY: `result` is writable; each caller passes a message whose parameters are
    // numbers, or a buffer that outlives the call.
    let sent = unsafe {
        SendMessageTimeoutW(
            window,
            message,
            WPARAM(wparam),
            LPARAM(lparam),
            SMTO_ABORTIFHUNG,
            ANSWER_MS,
            Some(&mut result),
        )
    };
    (sent.0 != 0).then_some(result)
}

/// The edit control hides what is typed: by its style or by a password character. One that
/// does not answer counts as hiding it.
pub(super) fn hides_text(window: HWND) -> bool {
    // SAFETY: a query that accepts any handle value.
    let style = unsafe { GetWindowLongW(window, GWL_STYLE) };
    let class = shell::class_of(window).to_ascii_lowercase();
    class.contains("edit")
        && (style & ES_PASSWORD != 0 || ask(window, EM_GETPASSWORDCHAR, 0, 0) != Some(0))
}

pub(super) fn text(window: HWND, max_units: usize) -> Option<String> {
    // Also here, and not only by what the provider decided. A combo box answers with what
    // the edit control inside it holds, so that one is asked too.
    if hides_text(window) || shell::children(window).into_iter().any(hides_text) {
        return None;
    }
    let mut buffer = vec![0u16; max_units + 1];
    let n = ask(
        window,
        WM_GETTEXT,
        buffer.len(),
        buffer.as_mut_ptr() as isize,
    )?;
    Some(String::from_utf16_lossy(&buffer[..n.min(max_units)]))
}

fn enabled(window: HWND) -> bool {
    // SAFETY: a query that accepts any handle value.
    unsafe { IsWindowEnabled(window) }.as_bool()
}

fn owner(window: HWND) -> Option<HWND> {
    // SAFETY: a query that accepts any handle value.
    unsafe { GetWindow(window, GW_OWNER) }
        .ok()
        .filter(|w| !w.is_invalid())
}

/// The owners of `window`, nearest first.
fn owners(window: HWND) -> impl Iterator<Item = HWND> {
    std::iter::successors(owner(window), |w| owner(*w)).take(MAX_OWNERS)
}

/// UI Automation reports a modal window.
fn modal(window: HWND) -> bool {
    with_automation(|automation| {
        let element = element_of(automation, window)?;
        // SAFETY: calls on live COM objects of this thread.
        unsafe {
            element
                .GetCurrentPatternAs::<IUIAutomationWindowPattern>(UIA_WindowPatternId)
                .and_then(|p| p.CurrentIsModal())
                .ok()
                .map(|b| b.as_bool())
        }
    })
    .unwrap_or(false)
}

/// The person could act on `window`: it and every window around it are enabled, and no
/// modal dialog is over its top-level window. UI Automation and `BM_CLICK` would reach a
/// control behind one.
pub(super) fn operable(window: HWND) -> bool {
    // SAFETY: a query that accepts any handle value.
    let root = unsafe { GetAncestor(window, GA_ROOT) };
    if root.is_invalid() {
        return false;
    }
    let mut at = window;
    loop {
        if !enabled(at) {
            return false;
        }
        if at == root {
            break;
        }
        // SAFETY: a query that accepts any handle value.
        match unsafe { GetParent(at) } {
            Ok(parent) if !parent.is_invalid() => at = parent,
            _ => break,
        }
    }
    // A disabled owner is behind a modal window of its own. Only that window, the newest
    // one it opened, can be used; a tool window beside it is behind it too.
    let blocked_owner = owners(root).any(|o| {
        // SAFETY: a query that accepts any handle value.
        !enabled(o) && unsafe { GetLastActivePopup(o) } != root
    });
    if blocked_owner {
        return false;
    }
    // A dialog can be modal without having disabled its owner.
    !shell::top_level()
        .into_iter()
        .filter(|w| *w != root && visible(*w) && enabled(*w))
        .any(|w| owners(w).any(|o| o == root) && modal(w))
}

/// Why a pattern call failed: with these two nothing was done.
fn failed(error: &windows::core::Error) -> ProviderError {
    let code = error.code();
    if code == HRESULT(UIA_E_ELEMENTNOTAVAILABLE as i32)
        || code == HRESULT(UIA_E_ELEMENTNOTENABLED as i32)
    {
        ProviderError::TargetGone
    } else {
        ProviderError::FailedAfterStart
    }
}

pub(super) fn press(window: HWND, how: Press) -> Result<(), ProviderError> {
    with_automation(|automation| {
        let element = element_of(automation, window)?;
        // SAFETY: calls on live COM objects of this thread.
        unsafe {
            Some(match how {
                Press::Invoke => element
                    .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                    .map_err(|_| ProviderError::TargetGone)
                    .and_then(|p| p.Invoke().map_err(|e| failed(&e))),
                Press::Toggle => element
                    .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                    .map_err(|_| ProviderError::TargetGone)
                    .and_then(|p| p.Toggle().map_err(|e| failed(&e))),
                Press::Select => element
                    .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                        UIA_SelectionItemPatternId,
                    )
                    .map_err(|_| ProviderError::TargetGone)
                    .and_then(|p| p.Select().map_err(|e| failed(&e))),
            })
        }
    })
    .unwrap_or(Err(ProviderError::TargetGone))
}

pub(super) fn set_value(window: HWND, value: &str) -> Result<(), ProviderError> {
    // Also here, and not only by what the provider decided.
    if hides_text(window) {
        return Err(ProviderError::SecureInput);
    }
    with_automation(|automation| {
        let element = element_of(automation, window)?;
        // SAFETY: calls on live COM objects of this thread; the string outlives the call.
        unsafe {
            Some(
                element
                    .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                    .map_err(|_| ProviderError::TargetGone)
                    .and_then(|p| p.SetValue(&BSTR::from(value)).map_err(|e| failed(&e))),
            )
        }
    })
    .unwrap_or(Err(ProviderError::TargetGone))
}
