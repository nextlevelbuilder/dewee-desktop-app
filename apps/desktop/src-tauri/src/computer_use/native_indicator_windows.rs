//! The access indicator on Windows: a topmost popup window of this process, made with plain
//! Win32 controls on the main thread, whose message loop delivers to it. Being this app's
//! window, the broker refuses an agent's clicks on it and keys into it.
//!
//! It is shown without taking the focus, can be dragged by any part but Stop, and is in the
//! taskbar and Alt+Tab so the keyboard reaches it.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Once;

use windows_sys::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows_sys::Win32::Graphics::Gdi::{
    CreateFontIndirectW, DeleteObject, DrawTextW, EnumDisplayMonitors, GetDC, GetMonitorInfoW,
    GetSysColor, GetSysColorBrush, MonitorFromPoint, RedrawWindow, ReleaseDC, SelectObject,
    SetBkColor, SetTextColor, COLOR_WINDOW, COLOR_WINDOWTEXT, DT_CALCRECT, DT_EDITCONTROL,
    DT_NOPREFIX, DT_WORDBREAK, FW_BOLD, HDC, HFONT, HMONITOR, LOGFONTW, MONITORINFO,
    MONITOR_DEFAULTTOPRIMARY, RDW_ALLCHILDREN, RDW_ERASE, RDW_INVALIDATE, RDW_UPDATENOW,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Accessibility::NotifyWinEvent;
use windows_sys::Win32::UI::HiDpi::{GetDpiForWindow, SystemParametersInfoForDpi};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{EnableWindow, GetFocus, SetFocus};
use windows_sys::Win32::UI::Shell::{SHQueryUserNotificationState, QUNS_RUNNING_D3D_FULL_SCREEN};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, GetLayeredWindowAttributes, GetWindow,
    GetWindowLongW, GetWindowRect, IsIconic, IsWindowVisible, KillTimer, LoadCursorW, PostMessageW,
    RegisterClassExW, SendMessageW, SetTimer, SetWindowPos, SetWindowTextW, ShowWindow, BN_CLICKED,
    BS_PUSHBUTTON, BS_VCENTER, EVENT_SYSTEM_ALERT, GWL_EXSTYLE, GW_HWNDPREV, HTCAPTION, HTCLIENT,
    HWND_TOPMOST, IDC_ARROW, LWA_ALPHA, NONCLIENTMETRICSW, OBJID_CLIENT, SPI_GETNONCLIENTMETRICS,
    SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, SW_SHOWNOACTIVATE, WM_APP,
    WM_CLOSE, WM_COMMAND, WM_CTLCOLORSTATIC, WM_DPICHANGED, WM_EXITSIZEMOVE, WM_NCHITTEST,
    WM_NCLBUTTONDBLCLK, WM_SETFOCUS, WM_SETFONT, WM_TIMER, WNDCLASSEXW, WS_BORDER, WS_CHILD,
    WS_EX_APPWINDOW, WS_EX_LAYERED, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP, WS_TABSTOP,
    WS_VISIBLE,
};

use super::super::indicator::{Area, Event, Events, Seen, Words};

/// Sizes at 96 DPI.
const WIDTH: i32 = 440;
const MARGIN: i32 = 24;
const PAD: i32 = 12;
const GAP: i32 = 4;
const BUTTON_WIDTH: i32 = 96;
const BUTTON_HEIGHT: i32 = 32;
/// How long Windows has to bring the window back before it counts as not seen.
const SETTLE_MS: u32 = 150;
/// The timer that looks after the window was shown, and brings it back if need be.
const LOOK_AND_FIX: usize = 1;
/// The timer that looks again after it was brought back.
const LOOK_AGAIN: usize = 2;
/// Posted when the window itself got the keyboard focus, to pass it to Stop.
const FOCUS_STOP: u32 = WM_APP;
/// Static control styles: wrap as an edit control does, and show `&` as it is.
const SS_EDITCONTROL: u32 = 0x2000;
const SS_NOPREFIX: u32 = 0x80;
/// The most windows walked up the stack, should it change while it is read.
const MAX_STACK: usize = 4096;

struct Fonts {
    body: HFONT,
    bold: HFONT,
    small: HFONT,
}

impl Drop for Fonts {
    fn drop(&mut self) {
        for font in [self.body, self.bold, self.small] {
            // SAFETY: fonts this module made; the controls that used them are given others
            // or destroyed before this runs.
            unsafe { DeleteObject(font) };
        }
    }
}

struct Shown {
    window: HWND,
    title: HWND,
    line: HWND,
    note: HWND,
    stop: HWND,
    events: RefCell<Events>,
    words: RefCell<Option<Words>>,
    fonts: RefCell<Option<Fonts>>,
    /// The words it has now have been drawn.
    drawn: Cell<bool>,
    /// The person put it somewhere else; it stays there.
    moved: Cell<bool>,
}

thread_local! {
    /// The indicator on screen, on the main thread.
    static SHOWN: RefCell<Option<Rc<Shown>>> = const { RefCell::new(None) };
}

/// Never held across a Windows call, which may call the window procedure again.
fn current() -> Option<Rc<Shown>> {
    SHOWN.with(|s| s.try_borrow().ok().and_then(|s| s.clone()))
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

pub fn show(words: Words, events: Events) {
    let shown = match current() {
        Some(shown) => shown,
        None => {
            let Some(made) = build(events.clone()) else {
                // With no window nothing reports it as seen, and the broker runs nothing.
                eprintln!("Computer Use: the access indicator could not be made");
                return;
            };
            SHOWN.with(|s| *s.borrow_mut() = Some(made.clone()));
            made
        }
    };
    // From here on it answers for these words, which are not drawn yet.
    *shown.events.borrow_mut() = events;
    shown.drawn.set(false);
    *shown.words.borrow_mut() = Some(words);
    apply(&shown);
    // SAFETY: the windows are this thread's own and alive while `shown` is in SHOWN.
    unsafe {
        ShowWindow(shown.window, SW_SHOWNOACTIVATE);
        raise(shown.window);
        let drew = RedrawWindow(
            shown.window,
            std::ptr::null(),
            std::ptr::null_mut(),
            RDW_INVALIDATE | RDW_ERASE | RDW_ALLCHILDREN | RDW_UPDATENOW,
        );
        shown.drawn.set(drew != 0);
        NotifyWinEvent(EVENT_SYSTEM_ALERT, shown.window, OBJID_CLIENT, 0);
        SetTimer(shown.window, LOOK_AND_FIX, SETTLE_MS, None);
    }
}

pub fn hide() {
    if let Some(shown) = SHOWN.with(|s| s.borrow_mut().take()) {
        // SAFETY: a window this thread made and no longer keeps; its procedure finds
        // nothing in SHOWN.
        unsafe { DestroyWindow(shown.window) };
    }
}

pub fn check() {
    if let Some(shown) = current() {
        look(&shown, true);
    }
}

/// The window class, registered once for the process.
fn class() -> Vec<u16> {
    static REGISTER: Once = Once::new();
    let name = wide("DeweeAccessIndicator");
    REGISTER.call_once(|| {
        let class = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            style: 0,
            lpfnWndProc: Some(procedure),
            cbClsExtra: 0,
            cbWndExtra: 0,
            // SAFETY: a null name asks for this executable's own module handle.
            hInstance: unsafe { GetModuleHandleW(std::ptr::null()) },
            hIcon: std::ptr::null_mut(),
            // SAFETY: a predefined cursor.
            hCursor: unsafe { LoadCursorW(std::ptr::null_mut(), IDC_ARROW) },
            // A system colour brush, given as the colour's index plus one.
            hbrBackground: (COLOR_WINDOW + 1) as usize as _,
            lpszMenuName: std::ptr::null(),
            lpszClassName: name.as_ptr(),
            hIconSm: std::ptr::null_mut(),
        };
        // SAFETY: every pointer in `class` is valid for the call, and the procedure lives
        // as long as the program.
        unsafe { RegisterClassExW(&class) };
    });
    name
}

fn child(parent: HWND, kind: &str, style: u32) -> Option<HWND> {
    let kind = wide(kind);
    // SAFETY: the class name is NUL-terminated and names a system control; the parent is
    // a window of this thread.
    let window = unsafe {
        CreateWindowExW(
            0,
            kind.as_ptr(),
            std::ptr::null(),
            WS_CHILD | WS_VISIBLE | style,
            0,
            0,
            0,
            0,
            parent,
            std::ptr::null_mut(),
            GetModuleHandleW(std::ptr::null()),
            std::ptr::null(),
        )
    };
    (!window.is_null()).then_some(window)
}

fn build(events: Events) -> Option<Rc<Shown>> {
    let class = class();
    // SAFETY: the class is registered and the name NUL-terminated.
    let window = unsafe {
        CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_APPWINDOW,
            class.as_ptr(),
            std::ptr::null(),
            WS_POPUP | WS_BORDER,
            0,
            0,
            0,
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            GetModuleHandleW(std::ptr::null()),
            std::ptr::null(),
        )
    };
    if window.is_null() {
        return None;
    }
    let text = SS_EDITCONTROL | SS_NOPREFIX;
    let parts = (
        child(window, "STATIC", text),
        child(window, "STATIC", text),
        child(window, "STATIC", text),
        child(
            window,
            "BUTTON",
            BS_PUSHBUTTON as u32 | BS_VCENTER as u32 | WS_TABSTOP,
        ),
    );
    let (Some(title), Some(line), Some(note), Some(stop)) = parts else {
        // SAFETY: the window made above.
        unsafe { DestroyWindow(window) };
        return None;
    };
    Some(Rc::new(Shown {
        window,
        title,
        line,
        note,
        stop,
        events: RefCell::new(events),
        words: RefCell::new(None),
        fonts: RefCell::new(None),
        drawn: Cell::new(false),
        moved: Cell::new(false),
    }))
}

fn set_text(window: HWND, text: &str) {
    let text = wide(text);
    // SAFETY: a window of this thread and a NUL-terminated string alive for the call.
    unsafe { SetWindowTextW(window, text.as_ptr()) };
}

fn dpi(window: HWND) -> u32 {
    // SAFETY: a query on a window of this thread.
    match unsafe { GetDpiForWindow(window) } {
        0 => 96,
        dpi => dpi,
    }
}

fn scale(value: i32, dpi: u32) -> i32 {
    value * dpi as i32 / 96
}

/// The system's message font at `dpi`, and its bold and small forms.
fn fonts(dpi: u32) -> Option<Fonts> {
    let size = std::mem::size_of::<NONCLIENTMETRICSW>() as u32;
    // SAFETY: an all-zero NONCLIENTMETRICSW is a valid value.
    let mut metrics: NONCLIENTMETRICSW = unsafe { std::mem::zeroed() };
    metrics.cbSize = size;
    // SAFETY: `metrics` is writable and both sizes are its size.
    let read = unsafe {
        SystemParametersInfoForDpi(
            SPI_GETNONCLIENTMETRICS,
            size,
            (&mut metrics as *mut NONCLIENTMETRICSW).cast(),
            0,
            dpi,
        )
    };
    if read == 0 {
        return None;
    }
    let make = |font: LOGFONTW| {
        // SAFETY: a LOGFONTW the system filled.
        unsafe { CreateFontIndirectW(&font) }
    };
    let body = metrics.lfMessageFont;
    let mut bold = body;
    bold.lfWeight = FW_BOLD as i32;
    let mut small = body;
    small.lfHeight = small.lfHeight * 9 / 10;
    Some(Fonts {
        body: make(body),
        bold: make(bold),
        small: make(small),
    })
}

/// How high `text` stands in `font` within `width`.
fn text_height(window: HWND, font: HFONT, text: &str, width: i32) -> i32 {
    let mut text = wide(text);
    let length = text.len() as i32 - 1;
    let mut area = RECT {
        left: 0,
        top: 0,
        right: width,
        bottom: 0,
    };
    // SAFETY: the device context is released below; the text and rectangle live through
    // the calls.
    unsafe {
        let context = GetDC(window);
        let before = SelectObject(context, font);
        DrawTextW(
            context,
            text.as_mut_ptr(),
            length,
            &mut area,
            DT_CALCRECT | DT_WORDBREAK | DT_EDITCONTROL | DT_NOPREFIX,
        );
        SelectObject(context, before);
        ReleaseDC(window, context);
    }
    area.bottom - area.top
}

/// Gives the controls their words and places them for this display's DPI.
fn apply(shown: &Shown) {
    let Some(words) = shown.words.borrow().clone() else {
        return;
    };
    let dpi = dpi(shown.window);
    let Some(made) = fonts(dpi) else {
        return;
    };
    let width = scale(WIDTH, dpi);
    let pad = scale(PAD, dpi);
    let (button_width, button_height) = (scale(BUTTON_WIDTH, dpi), scale(BUTTON_HEIGHT, dpi));
    let text_width = width - 3 * pad - button_width;
    set_text(shown.window, words.title);
    set_text(shown.stop, words.stop);
    // SAFETY: windows of this thread; a font stays alive while its control has it.
    unsafe {
        SendMessageW(shown.stop, WM_SETFONT, made.body as WPARAM, 1);
        EnableWindow(shown.stop, i32::from(words.can_stop));
    }
    let mut y = pad;
    for (control, text, font) in [
        (shown.title, words.title, made.bold),
        (shown.line, words.line.as_str(), made.body),
        (shown.note, words.note.as_str(), made.small),
    ] {
        set_text(control, text);
        let height = if text.is_empty() {
            0
        } else {
            text_height(shown.window, font, text, text_width)
        };
        // SAFETY: as above.
        unsafe {
            SendMessageW(control, WM_SETFONT, font as WPARAM, 1);
            SetWindowPos(
                control,
                std::ptr::null_mut(),
                pad,
                y,
                text_width,
                height,
                SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
        if height > 0 {
            y += height + scale(GAP, dpi);
        }
    }
    let height = (y - scale(GAP, dpi)).max(pad + button_height) + pad;
    // SAFETY: as above.
    unsafe {
        SetWindowPos(
            shown.stop,
            std::ptr::null_mut(),
            width - pad - button_width,
            (height - button_height) / 2,
            button_width,
            button_height,
            SWP_NOZORDER | SWP_NOACTIVATE,
        );
        SetWindowPos(
            shown.window,
            std::ptr::null_mut(),
            0,
            0,
            width,
            height,
            SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
        );
    }
    // The controls have the new fonts; the old ones go.
    *shown.fonts.borrow_mut() = Some(made);
    place(shown);
}

/// The bottom centre of the primary display's work area, until the person moves it.
fn place(shown: &Shown) {
    if shown.moved.get() {
        return;
    }
    // SAFETY: a query on plain values; the primary monitor is the fallback.
    let primary = unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY) };
    let (Some(work), Some(own)) = (work_area(primary), window_area(shown.window)) else {
        return;
    };
    // SAFETY: a window of this thread.
    unsafe {
        SetWindowPos(
            shown.window,
            std::ptr::null_mut(),
            work.x + (work.width - own.width) / 2,
            work.y + work.height - own.height - scale(MARGIN, dpi(shown.window)),
            0,
            0,
            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
        );
    }
}

fn raise(window: HWND) {
    // SAFETY: a window of this thread; it moves in the stack only.
    unsafe {
        SetWindowPos(
            window,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
    }
}

fn area(r: RECT) -> Area {
    Area {
        x: r.left,
        y: r.top,
        width: r.right - r.left,
        height: r.bottom - r.top,
    }
}

fn window_area(window: HWND) -> Option<Area> {
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    // SAFETY: `rect` is writable; a window that is gone answers false.
    (unsafe { GetWindowRect(window, &mut rect) } != 0).then(|| area(rect))
}

fn work_area(monitor: HMONITOR) -> Option<Area> {
    // SAFETY: an all-zero MONITORINFO is a valid value.
    let mut info: MONITORINFO = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    // SAFETY: `info` is writable and its cbSize says how large it is.
    (unsafe { GetMonitorInfoW(monitor, &mut info) } != 0).then(|| area(info.rcWork))
}

unsafe extern "system" fn collect(
    monitor: HMONITOR,
    _context: HDC,
    _area: *mut RECT,
    data: LPARAM,
) -> i32 {
    // SAFETY: `data` is the Vec `work_areas` passes, alive and not otherwise borrowed
    // while the enumeration calls this on the same thread.
    let list = unsafe { &mut *(data as *mut Vec<HMONITOR>) };
    list.push(monitor);
    1
}

fn work_areas() -> Vec<Area> {
    let mut monitors: Vec<HMONITOR> = Vec::new();
    // SAFETY: the callback only pushes to the Vec `data` points to, which outlives the
    // call.
    unsafe {
        EnumDisplayMonitors(
            std::ptr::null_mut(),
            std::ptr::null(),
            Some(collect),
            std::ptr::addr_of_mut!(monitors) as LPARAM,
        );
    }
    monitors.into_iter().filter_map(work_area).collect()
}

/// On another virtual desktop, or otherwise held back by the compositor.
fn cloaked(window: HWND) -> bool {
    let mut value = 0u32;
    // SAFETY: DWMWA_CLOAKED is a DWORD, and the size passed is its.
    let result = unsafe {
        DwmGetWindowAttribute(
            window,
            DWMWA_CLOAKED as u32,
            (&mut value as *mut u32).cast(),
            std::mem::size_of::<u32>() as u32,
        )
    };
    result >= 0 && value != 0
}

/// What a window above this one takes from view: nothing when it is not shown, or is see
/// through and lets clicks pass.
fn covering(window: HWND) -> Option<Area> {
    // SAFETY: queries that accept any handle value.
    unsafe {
        if IsWindowVisible(window) == 0 || IsIconic(window) != 0 || cloaked(window) {
            return None;
        }
        let style = GetWindowLongW(window, GWL_EXSTYLE) as u32;
        if style & WS_EX_LAYERED != 0 {
            if style & WS_EX_TRANSPARENT != 0 {
                return None;
            }
            let (mut key, mut alpha, mut flags): (COLORREF, u8, u32) = (0, 0, 0);
            let read = GetLayeredWindowAttributes(window, &mut key, &mut alpha, &mut flags);
            if read != 0 && flags & LWA_ALPHA != 0 && alpha == 0 {
                return None;
            }
        }
    }
    let mut frame = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    // SAFETY: the attribute is a RECT, and the size passed is its.
    let result = unsafe {
        DwmGetWindowAttribute(
            window,
            DWMWA_EXTENDED_FRAME_BOUNDS as u32,
            (&mut frame as *mut RECT).cast(),
            std::mem::size_of::<RECT>() as u32,
        )
    };
    if result >= 0 {
        Some(area(frame))
    } else {
        window_area(window)
    }
}

fn covered(shown: &Shown) -> bool {
    let (Some(own), Some(stop)) = (window_area(shown.window), window_area(shown.stop)) else {
        return true;
    };
    let mut above = Vec::new();
    let mut window = shown.window;
    for _ in 0..MAX_STACK {
        // SAFETY: a query that accepts any handle value and answers null at the top.
        window = unsafe { GetWindow(window, GW_HWNDPREV) };
        if window.is_null() {
            break;
        }
        above.extend(covering(window));
    }
    own.hidden_by(stop, &above)
}

/// A game or video that has the whole screen to itself draws over every window.
fn screen_taken() -> bool {
    let mut state = 0;
    // SAFETY: `state` is a writable place for the answer.
    let result = unsafe { SHQueryUserNotificationState(&mut state) };
    result >= 0 && state == QUNS_RUNNING_D3D_FULL_SCREEN
}

/// Reports whether the person can see the window; brings it back first when `fix`.
fn look(shown: &Rc<Shown>, fix: bool) {
    let window = shown.window;
    // SAFETY: queries on a window of this thread.
    let away = unsafe { IsWindowVisible(window) == 0 || IsIconic(window) != 0 };
    let seen = if away {
        if fix {
            // SAFETY: shows the window without giving it the focus.
            unsafe { ShowWindow(window, SW_SHOWNOACTIVATE) };
            place(shown);
        }
        Seen::No
    } else if cloaked(window) {
        if fix {
            // Shown afresh, it comes to the desktop the person is on.
            // SAFETY: as above.
            unsafe {
                ShowWindow(window, SW_HIDE);
                ShowWindow(window, SW_SHOWNOACTIVATE);
            }
        }
        Seen::No
    } else if !shown.drawn.get() || screen_taken() {
        Seen::No
    } else if !window_area(window).is_some_and(|own| own.is_on(&work_areas())) {
        // Its display went away or shrank, or it was moved past the edge.
        if fix {
            shown.moved.set(false);
            place(shown);
        }
        Seen::No
    } else if covered(shown) {
        if fix {
            raise(window);
        }
        Seen::No
    } else {
        Seen::Yes
    };
    if seen == Seen::No && fix {
        // SAFETY: a timer on a window of this thread.
        unsafe { SetTimer(window, LOOK_AGAIN, SETTLE_MS, None) };
        return;
    }
    emit(shown, Event::Seen(seen));
}

fn emit(shown: &Shown, event: Event) {
    let events = shown.events.borrow().clone();
    events(event);
}

unsafe extern "system" fn procedure(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    let shown = current().filter(|s| s.window == window);
    match message {
        WM_COMMAND => {
            if let Some(shown) = &shown {
                if (wparam >> 16) as u32 == BN_CLICKED && lparam as HWND == shown.stop {
                    emit(shown, Event::Stop);
                }
            }
            0
        }
        // The window itself takes no keys: after Alt+Tab, Space has to press Stop. The focus
        // is passed on later, as doing it here, inside a press on the button that is
        // activating the window, would undo that press.
        WM_SETFOCUS => {
            // SAFETY: a window of this thread.
            unsafe { PostMessageW(window, FOCUS_STOP, 0, 0) };
            0
        }
        FOCUS_STOP => {
            if let Some(shown) = &shown {
                // SAFETY: queries and sets the focus among this thread's own windows.
                unsafe {
                    if GetFocus() == window {
                        SetFocus(shown.stop);
                    }
                }
            }
            0
        }
        // Alt+F4 or the taskbar's Close does not hide who has access.
        WM_CLOSE => 0,
        // Dragged by any part of it; a double click does not maximise it.
        WM_NCLBUTTONDBLCLK => 0,
        WM_NCHITTEST => {
            // SAFETY: passes on exactly what this procedure received.
            let hit = unsafe { DefWindowProcW(window, message, wparam, lparam) };
            if hit == HTCLIENT as LRESULT {
                HTCAPTION as LRESULT
            } else {
                hit
            }
        }
        WM_EXITSIZEMOVE => {
            if let Some(shown) = &shown {
                shown.moved.set(true);
            }
            0
        }
        WM_DPICHANGED => {
            if let Some(shown) = &shown {
                apply(shown);
            }
            0
        }
        WM_TIMER => {
            // SAFETY: the timer of this window that fired.
            unsafe { KillTimer(window, wparam) };
            if let Some(shown) = &shown {
                look(shown, wparam == LOOK_AND_FIX);
            }
            0
        }
        WM_CTLCOLORSTATIC => {
            let context = wparam as HDC;
            // SAFETY: the device context Windows passed for this message, and system
            // colours, whose brush is never destroyed.
            unsafe {
                SetBkColor(context, GetSysColor(COLOR_WINDOW));
                SetTextColor(context, GetSysColor(COLOR_WINDOWTEXT));
                GetSysColorBrush(COLOR_WINDOW) as LRESULT
            }
        }
        // SAFETY: passes on exactly what this procedure received.
        _ => unsafe { DefWindowProcW(window, message, wparam, lparam) },
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use windows_sys::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, GetForegroundWindow, IsWindow, PeekMessageW, BM_CLICK, MSG, PM_REMOVE,
        SW_MINIMIZE, WS_EX_TOOLWINDOW,
    };

    use super::*;

    type Reported = Arc<Mutex<Vec<Event>>>;

    fn words(can_stop: bool) -> Words {
        Words {
            title: "Agent access to this computer",
            line: "“Writer & Co” can use this computer until 17:30.".into(),
            note: "Stop from any app: Ctrl+Alt+Shift+. (default).".into(),
            stop: "Stop",
            stop_name: "Stop all agent access to this computer",
            can_stop,
        }
    }

    fn pump(for_: Duration) {
        let until = Instant::now() + for_;
        while Instant::now() < until {
            // SAFETY: an all-zero MSG is a valid value, filled before it is dispatched.
            let mut message: MSG = unsafe { std::mem::zeroed() };
            // SAFETY: `message` is writable.
            while unsafe { PeekMessageW(&mut message, std::ptr::null_mut(), 0, 0, PM_REMOVE) } != 0
            {
                // SAFETY: a message PeekMessageW just filled.
                unsafe { DispatchMessageW(&message) };
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn until(what: &str, events: &Reported, want: Event) {
        let started = Instant::now();
        while !events.lock().unwrap().contains(&want) {
            assert!(
                started.elapsed() < Duration::from_secs(5),
                "{what}: {:?}",
                events.lock().unwrap()
            );
            pump(Duration::from_millis(20));
        }
        events.lock().unwrap().clear();
    }

    /// Looks until the person can see it, as the supervisor's ticks do.
    fn look_until_seen(what: &str, events: &Reported) {
        let started = Instant::now();
        loop {
            events.lock().unwrap().clear();
            check();
            pump(Duration::from_millis(400));
            if events.lock().unwrap().contains(&Event::Seen(Seen::Yes)) {
                events.lock().unwrap().clear();
                return;
            }
            assert!(
                started.elapsed() < Duration::from_secs(5),
                "{what}: {:?}",
                events.lock().unwrap()
            );
        }
    }

    /// Needs a desktop with nothing over the bottom of the primary display:
    /// `cargo test --lib -- --ignored --exact computer_use::native_indicator::imp::tests::on_a_real_windows_desktop`.
    #[test]
    #[ignore]
    fn on_a_real_windows_desktop() {
        let events: Reported = Arc::default();
        let sink = events.clone();
        let report: Events = Arc::new(move |event| sink.lock().unwrap().push(event));
        // SAFETY: a query with no arguments.
        let front = unsafe { GetForegroundWindow() };

        show(words(true), report.clone());
        let shown = current().expect("the indicator is made");
        until("it is seen", &events, Event::Seen(Seen::Yes));
        // SAFETY: queries with no precondition.
        unsafe {
            assert_eq!(
                GetForegroundWindow(),
                front,
                "it must not take the focus by appearing"
            );
            let style = GetWindowLongW(shown.window, GWL_EXSTYLE) as u32;
            assert!(style & WS_EX_TOPMOST != 0 && style & WS_EX_TOOLWINDOW == 0);
        }
        let own = window_area(shown.window).unwrap();
        assert!(own.is_on(&work_areas()), "{own:?}");
        assert!(own.height >= BUTTON_HEIGHT);

        // SAFETY: the button is a window of this thread.
        unsafe { SendMessageW(shown.stop, BM_CLICK, 0, 0) };
        until("Stop reports", &events, Event::Stop);
        // What activating the window does, as Alt+Tab to it would.
        // SAFETY: a window of this thread.
        unsafe { SetFocus(shown.window) };
        pump(Duration::from_millis(100));
        // SAFETY: a query with no arguments.
        assert_eq!(
            unsafe { GetFocus() },
            shown.stop,
            "the keyboard reaches Stop"
        );
        // SAFETY: a window of this thread; Alt+F4 sends this.
        unsafe { SendMessageW(shown.window, WM_CLOSE, 0, 0) };
        // SAFETY: a query that accepts any handle value.
        assert!(unsafe { IsWindowVisible(shown.window) } != 0);

        // Another window on top of Stop: not seen, then raised above it.
        let cover_class = wide("STATIC");
        // SAFETY: a system class and a topmost popup where the indicator is.
        let cover = unsafe {
            CreateWindowExW(
                WS_EX_TOPMOST,
                cover_class.as_ptr(),
                std::ptr::null(),
                WS_POPUP | WS_VISIBLE,
                own.x,
                own.y,
                own.width,
                own.height,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        };
        assert!(!cover.is_null());
        raise(cover);
        pump(Duration::from_millis(100));
        assert!(covered(&shown), "the cover must count as covering");
        look_until_seen("raised above the cover", &events);
        // SAFETY: the window made above.
        unsafe { DestroyWindow(cover) };

        // SAFETY: a window of this thread.
        unsafe {
            SetWindowPos(
                shown.window,
                std::ptr::null_mut(),
                -10_000,
                -10_000,
                0,
                0,
                SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            )
        };
        look_until_seen("brought back on screen", &events);
        // SAFETY: a window of this thread.
        unsafe { ShowWindow(shown.window, SW_MINIMIZE) };
        look_until_seen("restored", &events);

        show(words(false), report);
        pump(Duration::from_millis(300));
        // SAFETY: a query on a window of this thread.
        assert_eq!(unsafe { IsWindowEnabled(shown.stop) }, 0);

        let window = shown.window;
        drop(shown);
        hide();
        // SAFETY: a query that accepts any handle value.
        assert_eq!(unsafe { IsWindow(window) }, 0);
    }
}
