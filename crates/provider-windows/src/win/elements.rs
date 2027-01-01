//! The child windows of an application's windows: what UI Automation says about them, and
//! acting on them with the messages the controls themselves define. Nothing here activates,
//! focuses or raises a window, moves the pointer, sends input or touches the clipboard.
//!
//! UI Automation reads; it does not act. Its action patterns on classic controls set the
//! focus on the element first, which brings the application to the front.

use super::password::automation;
use super::shell;
use crate::backend::{Control, ControlDetails, Press, Toggled, MAX_CONTROLS};
use crate::once::made_once;
use dewee_desktop_control::{ProviderError, WindowId};
use dewee_provider_shared::OsRect;
use std::cell::OnceCell;
use windows::Win32::Foundation::{HWND, LPARAM, RECT, WPARAM};
use windows::Win32::UI::Accessibility::{
    IUIAutomation2, IUIAutomationElement, IUIAutomationInvokePattern,
    IUIAutomationSelectionItemPattern, IUIAutomationTogglePattern, IUIAutomationValuePattern,
    IUIAutomationWindowPattern, ToggleState_Off, ToggleState_On, UIA_InvokePatternId,
    UIA_SelectionItemPatternId, UIA_TogglePatternId, UIA_ValuePatternId, UIA_WindowPatternId,
};
use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetDlgCtrlID, GetLastActivePopup, GetParent, GetWindow, GetWindowLongW,
    GetWindowRect, GetWindowThreadProcessId, IsHungAppWindow, IsWindow, IsWindowVisible,
    PostMessageW, SendMessageTimeoutW, BM_GETCHECK, BM_SETCHECK, ES_PASSWORD, GA_ROOT,
    GET_WINDOW_CMD, GWL_STYLE, GW_HWNDNEXT, GW_HWNDPREV, GW_OWNER, SMTO_ABORTIFHUNG, WM_COMMAND,
    WM_GETTEXT, WM_NULL, WM_SETTEXT, WS_GROUP,
};

/// Asks an edit control which character it shows instead of the typed ones.
const EM_GETPASSWORDCHAR: u32 = 0x00D2;
/// How long a control gets to answer a message.
const ANSWER_MS: u32 = 1_000;
/// The longest owner chain followed: a bound against a loop.
const MAX_OWNERS: usize = 16;

thread_local! {
    /// COM objects stay on the thread that made them.
    static AUTOMATION: OnceCell<IUIAutomation2> = const { OnceCell::new() };
}

fn with_automation<T>(f: impl FnOnce(&IUIAutomation2) -> Option<T>) -> Option<T> {
    AUTOMATION.with(|cell| f(made_once(cell, automation)?))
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

/// Both windows belong to one process. A window of another process, hosted beside or around
/// a control, is not the application the grant names and gets no message.
fn same_process(a: HWND, b: HWND) -> bool {
    owner_of(a)
        .zip(owner_of(b))
        .is_some_and(|((a, _), (b, _))| a == b)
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
    if !responds(window) {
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

/// The window's thread handles a message within the time a control gets. Asked before a UI
/// Automation call about the window, which is not otherwise sure to give up on a thread
/// that does not run its messages before Windows counts it as hung.
fn responds(window: HWND) -> bool {
    !hung(window) && ask(window, WM_NULL, 0, 0).is_some()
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

/// `window` or an edit control inside it hides what is typed. A combo box answers with what
/// the edit control inside it holds, so that one is asked too.
pub(super) fn masks_text(window: HWND) -> bool {
    hides_text(window) || shell::children(window).into_iter().any(hides_text)
}

pub(super) fn text(window: HWND, max_units: usize) -> Option<String> {
    // Also here, and not only by what the provider decided.
    if masks_text(window) {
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

/// UI Automation reports a modal window, or the window does not answer: then it may be one.
fn modal(window: HWND) -> bool {
    if !responds(window) {
        return true;
    }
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

// Button styles whose control changes its own state when clicked.
const AUTO_CHECKBOX: u32 = 0x3;
const AUTO_3STATE: u32 = 0x6;
const AUTO_RADIO: u32 = 0x9;

fn button_type(window: HWND) -> Option<u32> {
    // SAFETY: a query that accepts any handle value.
    let style = unsafe { GetWindowLongW(window, GWL_STYLE) } as u32;
    shell::class_of(window)
        .eq_ignore_ascii_case("button")
        .then_some(style & 0x0F)
}

fn sibling(window: HWND, to: GET_WINDOW_CMD) -> Option<HWND> {
    // SAFETY: a query that accepts any handle value.
    unsafe { GetWindow(window, to) }
        .ok()
        .filter(|w| !w.is_invalid())
}

fn starts_group(window: HWND) -> bool {
    // SAFETY: a query that accepts any handle value.
    let style = unsafe { GetWindowLongW(window, GWL_STYLE) } as u32;
    style & WS_GROUP.0 != 0
}

/// The other automatic radio buttons of `window`'s group: the siblings from the one that
/// starts the group up to the one that starts the next.
fn other_radios(window: HWND) -> Vec<HWND> {
    let mut first = window;
    for _ in 0..MAX_CONTROLS {
        match sibling(first, GW_HWNDPREV) {
            Some(previous) if !starts_group(first) => first = previous,
            _ => break,
        }
    }
    std::iter::successors(Some(first), |w| {
        sibling(*w, GW_HWNDNEXT).filter(|next| !starts_group(*next))
    })
    .take(MAX_CONTROLS)
    .filter(|w| *w != window && button_type(*w) == Some(AUTO_RADIO) && same_process(*w, window))
    .collect()
}

/// Sets a button's check mark. Nothing is focused or notified by it.
fn set_check(window: HWND, state: usize) -> Result<(), ProviderError> {
    ask(window, BM_SETCHECK, state, 0)
        .map(|_| ())
        .ok_or(ProviderError::FailedAfterStart)
}

/// Does what a click on a classic button does: an automatic check box or radio button
/// changes its mark, and the parent is told `BN_CLICKED`. A real or simulated click, and
/// the UI Automation patterns, would also focus the button and so bring its application
/// forward.
pub(super) fn press(window: HWND, how: Press) -> Result<(), ProviderError> {
    // Close to the act: a dialog may have opened since the element was read.
    if !operable(window) {
        return Err(ProviderError::TargetGone);
    }
    let kind = button_type(window).ok_or(ProviderError::TargetGone)?;
    // SAFETY: queries that accept any handle value.
    let (parent, id) = unsafe { (GetParent(window), GetDlgCtrlID(window)) };
    let parent = parent.map_err(|_| ProviderError::TargetGone)?;
    // The click is told to the parent, so it has to be the application's own window.
    if !same_process(parent, window) {
        return Err(ProviderError::TargetGone);
    }
    match how {
        Press::Toggle if kind == AUTO_CHECKBOX || kind == AUTO_3STATE => {
            let now = ask(window, BM_GETCHECK, 0, 0).ok_or(ProviderError::TargetGone)?;
            let last = if kind == AUTO_3STATE { 2 } else { 1 };
            set_check(window, if now >= last { 0 } else { now + 1 })?;
        }
        Press::Select if kind == AUTO_RADIO => {
            set_check(window, 1)?;
            for other in other_radios(window) {
                set_check(other, 0)?;
            }
        }
        // A push button keeps no state, and the others are set by their application.
        _ => {}
    }
    // Posted, not sent: the application may open a dialog and not answer for a long time.
    // The low word is the control id and the high word BN_CLICKED, which is 0.
    let click = WPARAM((id as u32 & 0xFFFF) as usize);
    // SAFETY: a message whose parameters are numbers; a window that is gone makes the
    // call fail.
    unsafe { PostMessageW(Some(parent), WM_COMMAND, click, LPARAM(window.0 as isize)) }
        .map_err(|_| ProviderError::FailedAfterStart)
}

/// Replaces the text of an edit control, as `WM_SETTEXT` does: no typing and no focus.
pub(super) fn set_value(window: HWND, value: &str) -> Result<(), ProviderError> {
    // Also here, and not only by what the provider decided.
    if hides_text(window) {
        return Err(ProviderError::SecureInput);
    }
    if !operable(window) {
        return Err(ProviderError::TargetGone);
    }
    let value: Vec<u16> = value.encode_utf16().chain(Some(0)).collect();
    match ask(window, WM_SETTEXT, 0, value.as_ptr() as isize) {
        Some(1) => Ok(()),
        _ => Err(ProviderError::FailedAfterStart),
    }
}
