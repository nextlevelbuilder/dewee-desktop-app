//! For the self-test only: a window of its own with a text field, a password field and a
//! pad that counts what the mouse does to it, the message pump that runs it, input sent as
//! if by the person, and a job to kill a process in.
//!
//! The window's thread must be inside [`run_until`] while another thread reads or drives it.

use super::{dpi_aware, input};
use crate::backend::InputEvent;
use dewee_desktop_control::{OsPoint, ProviderError};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};
use windows::core::{w, Owned, PCWSTR};
use windows::Win32::Foundation::{
    COLORREF, HANDLE, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM,
};
use windows::Win32::Graphics::Gdi::{
    CreateSolidBrush, GetDC, GetPixel, ReleaseDC, ScreenToClient, CLR_INVALID,
};
use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{EnableWindow, GetAsyncKeyState, SetFocus};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetCursorPos, GetDlgItem,
    GetForegroundWindow, GetGUIThreadInfo, GetWindow, GetWindowRect, GetWindowTextLengthW,
    GetWindowTextW, PeekMessageW, PostMessageW, RegisterClassW, SendMessageTimeoutW, SendMessageW,
    SetForegroundWindow, SetTimer, SetWindowDisplayAffinity, SetWindowTextW, ShowWindow,
    ShowWindowAsync, SystemParametersInfoW, TranslateMessage, BM_GETCHECK, BM_SETCHECK, BN_CLICKED,
    BS_AUTOCHECKBOX, BS_AUTORADIOBUTTON, BS_PUSHBUTTON, CS_DBLCLKS, ES_AUTOHSCROLL, ES_AUTOVSCROLL,
    ES_MULTILINE, ES_PASSWORD, ES_WANTRETURN, GUITHREADINFO, GW_OWNER, HMENU, MSG, PM_REMOVE,
    SMTO_ABORTIFHUNG, SPI_GETFOREGROUNDLOCKTIMEOUT, SPI_SETFOREGROUNDLOCKTIMEOUT, SW_SHOW,
    SW_SHOWMINNOACTIVE, SW_SHOWNOACTIVATE, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS,
    WDA_EXCLUDEFROMCAPTURE, WDA_NONE, WINDOW_EX_STYLE, WINDOW_STYLE, WM_ACTIVATEAPP, WM_CLOSE,
    WM_COMMAND, WM_GETTEXT, WM_LBUTTONDBLCLK, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDBLCLK,
    WM_MBUTTONDOWN, WM_MBUTTONUP, WM_MOUSEMOVE, WM_RBUTTONDBLCLK, WM_RBUTTONDOWN, WM_RBUTTONUP,
    WM_SETFOCUS, WM_TIMER, WNDCLASSW, WS_BORDER, WS_CAPTION, WS_CHILD, WS_DISABLED,
    WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_GROUP, WS_OVERLAPPEDWINDOW, WS_POPUP,
    WS_SYSMENU, WS_VISIBLE, WS_VSCROLL,
};

/// The control id of the text field.
const TEXT: i32 = 1;
/// The control id of the password field.
const PASSWORD: i32 = 2;
/// The control id of the mouse pad.
const PAD_ID: i32 = 3;
/// Asks an edit control for its selection.
const EM_GETSEL: u32 = 0x00B0;
/// Asks an edit control for the first line it shows.
const EM_GETFIRSTVISIBLELINE: u32 = 0x00CE;

unsafe extern "system" fn procedure(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_SETFOCUS {
        // SAFETY: the text field is this window's child; focusing it is allowed from the
        // window's own thread, where this runs.
        unsafe {
            if let Ok(edit) = GetDlgItem(Some(window), TEXT) {
                let _ = SetFocus(Some(edit));
                return LRESULT(0);
            }
        }
    }
    // SAFETY: passes on exactly what this procedure received.
    unsafe { DefWindowProcW(window, message, wparam, lparam) }
}

/// What the pad has seen of the mouse since it was last cleared.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PadCounts {
    /// Left button presses, a double-click's second one aside.
    pub left_down: u32,
    /// Left button releases.
    pub left_up: u32,
    /// Double-clicks of the left button, as Windows tells them.
    pub left_double: u32,
    /// Right button presses, double-clicks included.
    pub right_down: u32,
    /// Right button releases.
    pub right_up: u32,
    /// Middle button presses, double-clicks included.
    pub middle_down: u32,
    /// Middle button releases.
    pub middle_up: u32,
    /// Where the pointer last moved over the pad, from its top-left corner.
    pub last_move: (i32, i32),
}

static PAD: Mutex<PadCounts> = Mutex::new(PadCounts {
    left_down: 0,
    left_up: 0,
    left_double: 0,
    right_down: 0,
    right_up: 0,
    middle_down: 0,
    middle_up: 0,
    last_move: (-1, -1),
});

fn pad_counts() -> std::sync::MutexGuard<'static, PadCounts> {
    PAD.lock().unwrap_or_else(PoisonError::into_inner)
}

unsafe extern "system" fn pad_procedure(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    // The pointer's place is in the low and high halves, each signed.
    let at = (
        i32::from(lparam.0 as u16 as i16),
        i32::from((lparam.0 >> 16) as u16 as i16),
    );
    {
        let mut pad = pad_counts();
        match message {
            WM_LBUTTONDOWN => pad.left_down += 1,
            WM_LBUTTONUP => pad.left_up += 1,
            WM_LBUTTONDBLCLK => pad.left_double += 1,
            WM_RBUTTONDOWN | WM_RBUTTONDBLCLK => pad.right_down += 1,
            WM_RBUTTONUP => pad.right_up += 1,
            WM_MBUTTONDOWN | WM_MBUTTONDBLCLK => pad.middle_down += 1,
            WM_MBUTTONUP => pad.middle_up += 1,
            WM_MOUSEMOVE => pad.last_move = at,
            _ => {}
        }
    }
    // SAFETY: passes on exactly what this procedure received.
    unsafe { DefWindowProcW(window, message, wparam, lparam) }
}

/// The test window. Its handles are plain numbers, so it can be read from any thread.
#[derive(Debug, Clone, Copy)]
pub struct FixtureWindow {
    window: isize,
    text: isize,
    password: isize,
    pad: isize,
}

fn hwnd(value: isize) -> HWND {
    HWND(value as *mut std::ffi::c_void)
}

fn create(
    class: PCWSTR,
    title: PCWSTR,
    style: WINDOW_STYLE,
    ex: WINDOW_EX_STYLE,
    [x, y, width, height]: [i32; 4],
    parent: Option<HWND>,
    id: i32,
) -> Option<HWND> {
    // SAFETY: a null name asks for this executable's own module handle.
    let module = unsafe { GetModuleHandleW(None) }.ok()?;
    let menu = (id != 0).then_some(HMENU(id as isize as *mut std::ffi::c_void));
    // SAFETY: class and title are NUL-terminated; for a child window the menu argument is
    // its control id.
    unsafe {
        CreateWindowExW(
            ex,
            class,
            title,
            style,
            x,
            y,
            width,
            height,
            parent,
            menu,
            Some(HINSTANCE(module.0)),
            None,
        )
    }
    .ok()
}

impl FixtureWindow {
    /// Creates and shows the window, topmost, on the calling thread.
    pub fn create() -> Option<Self> {
        dpi_aware();
        let class = w!("dewee-selftest");
        // SAFETY: a null name asks for this executable's own module handle.
        let module = unsafe { GetModuleHandleW(None) }.ok()?;
        let definition = WNDCLASSW {
            lpfnWndProc: Some(procedure),
            hInstance: HINSTANCE(module.0),
            lpszClassName: class,
            ..Default::default()
        };
        // SAFETY: the structure is initialised and its procedure lives as long as the
        // program. A second registration fails, which the creation below tolerates.
        unsafe { RegisterClassW(&definition) };
        let window = create(
            class,
            w!("dewee self-test"),
            WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            WS_EX_TOPMOST,
            [80, 80, 640, 480],
            None,
            0,
        )?;
        let field = WS_CHILD | WS_VISIBLE | WS_BORDER;
        let multiline =
            WS_VSCROLL | WINDOW_STYLE((ES_MULTILINE | ES_AUTOVSCROLL | ES_WANTRETURN) as u32);
        let text = create(
            w!("EDIT"),
            w!(""),
            field | multiline,
            WINDOW_EX_STYLE(0),
            [10, 10, 600, 260],
            Some(window),
            TEXT,
        )?;
        let hidden = WINDOW_STYLE((ES_PASSWORD | ES_AUTOHSCROLL) as u32);
        let password = create(
            w!("EDIT"),
            w!(""),
            field | hidden,
            WINDOW_EX_STYLE(0),
            [10, 290, 600, 30],
            Some(window),
            PASSWORD,
        )?;
        let pad_class = w!("dewee-selftest-pad");
        let definition = WNDCLASSW {
            style: CS_DBLCLKS,
            lpfnWndProc: Some(pad_procedure),
            hInstance: HINSTANCE(module.0),
            lpszClassName: pad_class,
            ..Default::default()
        };
        // SAFETY: as above.
        unsafe { RegisterClassW(&definition) };
        let pad = create(
            pad_class,
            w!(""),
            field,
            WINDOW_EX_STYLE(0),
            [10, 340, 600, 80],
            Some(window),
            PAD_ID,
        )?;
        Some(Self {
            window: window.0 as isize,
            text: text.0 as isize,
            password: password.0 as isize,
            pad: pad.0 as isize,
        })
    }

    /// The middle of the mouse pad, in OS coordinates.
    pub fn pad_center(&self) -> Option<OsPoint> {
        Self::center(self.pad)
    }

    /// Where `at`, in OS coordinates, lies from the pad's top-left corner.
    pub fn in_pad(&self, at: OsPoint) -> Option<(i32, i32)> {
        dpi_aware();
        let mut p = POINT {
            x: at.x as i32,
            y: at.y as i32,
        };
        // SAFETY: `p` is writable; a window that is gone makes the call fail.
        unsafe { ScreenToClient(hwnd(self.pad), &mut p) }
            .as_bool()
            .then_some((p.x, p.y))
    }

    /// What the pad has seen since [`Self::clear_pad`].
    pub fn pad(&self) -> PadCounts {
        *pad_counts()
    }

    /// Forgets what the pad has seen.
    pub fn clear_pad(&self) {
        *pad_counts() = PadCounts {
            last_move: (-1, -1),
            ..PadCounts::default()
        };
    }

    /// The window's handle, as `windows.list` names it first.
    pub fn handle(&self) -> u32 {
        self.window as usize as u32
    }

    fn center(control: isize) -> Option<OsPoint> {
        dpi_aware();
        let mut r = RECT::default();
        // SAFETY: `r` is writable; a window that is gone makes the call fail.
        unsafe { GetWindowRect(hwnd(control), &mut r) }.ok()?;
        Some(OsPoint {
            x: f64::from(r.left + r.right) / 2.0,
            y: f64::from(r.top + r.bottom) / 2.0,
        })
    }

    /// The middle of the text field, in OS coordinates.
    pub fn text_center(&self) -> Option<OsPoint> {
        Self::center(self.text)
    }

    /// The top-left corner of the text field, in OS coordinates.
    pub fn text_origin(&self) -> Option<OsPoint> {
        dpi_aware();
        let mut r = RECT::default();
        // SAFETY: `r` is writable; a window that is gone makes the call fail.
        unsafe { GetWindowRect(hwnd(self.text), &mut r) }.ok()?;
        Some(OsPoint {
            x: f64::from(r.left),
            y: f64::from(r.top),
        })
    }

    /// The first line the text field shows, counted from 0.
    pub fn first_visible_line(&self) -> usize {
        // SAFETY: a message with no pointers.
        let result = unsafe {
            SendMessageW(
                hwnd(self.text),
                EM_GETFIRSTVISIBLELINE,
                Some(WPARAM(0)),
                Some(LPARAM(0)),
            )
        };
        usize::try_from(result.0).unwrap_or(0)
    }

    /// The middle of the password field, in OS coordinates.
    pub fn password_center(&self) -> Option<OsPoint> {
        Self::center(self.password)
    }

    fn read(control: isize) -> String {
        let mut buffer = vec![0u16; 4096];
        // SAFETY: the call writes at most the slice's length; for a control of this process
        // it asks the window's thread, which is pumping messages.
        let n = unsafe { GetWindowTextW(hwnd(control), &mut buffer) };
        String::from_utf16_lossy(&buffer[..usize::try_from(n).unwrap_or(0)])
    }

    /// The text field's content. Lines end with `\r\n`.
    pub fn text(&self) -> String {
        Self::read(self.text)
    }

    /// The password field's content.
    pub fn password(&self) -> String {
        Self::read(self.password)
    }

    /// Replaces the text field's content.
    pub fn set_text(&self, value: &str) {
        let value: Vec<u16> = value.encode_utf16().chain(Some(0)).collect();
        // SAFETY: a NUL-terminated string alive for the call.
        let _ = unsafe { SetWindowTextW(hwnd(self.text), PCWSTR(value.as_ptr())) };
    }

    /// The text field's selection, in UTF-16 units; both are the caret when nothing is
    /// selected. Exact for text shorter than 65536 units.
    pub fn selection(&self) -> (u32, u32) {
        // SAFETY: EM_GETSEL with null pointers returns the selection in the result.
        let result =
            unsafe { SendMessageW(hwnd(self.text), EM_GETSEL, Some(WPARAM(0)), Some(LPARAM(0))) };
        let both = result.0 as usize as u32;
        (both & 0xFFFF, both >> 16)
    }
}

/// How often [`run_until`] has found nothing left to do.
static IDLE: AtomicU64 = AtomicU64::new(0);

/// Waits until this process's windows have handled the input that was waiting for them: a
/// message asking for a window's text is answered before queued input is, so reading at
/// once can see only part of what was typed. False when they did not come to rest.
pub fn wait_idle() -> bool {
    let from = IDLE.load(Ordering::SeqCst);
    let started = Instant::now();
    while IDLE.load(Ordering::SeqCst) < from + 3 {
        if started.elapsed() > Duration::from_secs(10) {
            return false;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    true
}

/// Runs the calling thread's windows until `done` is set.
pub fn run_until(done: &AtomicBool) {
    let mut message = MSG::default();
    while !done.load(Ordering::SeqCst) {
        // SAFETY: `message` is writable, and each message peeked is dispatched once.
        unsafe {
            while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
        IDLE.fetch_add(1, Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(2));
    }
}

/// Asks the window `handle` names to close, as its close button does.
pub fn close_window(handle: u32) {
    let window = super::shell::handle(handle);
    // SAFETY: a posted message with no pointers; a window that is gone makes it fail.
    let _ = unsafe { PostMessageW(Some(window), WM_CLOSE, WPARAM(0), LPARAM(0)) };
}

/// Sends an event without the backend's mark, so it counts as the person's.
pub fn act_as_person(event: &InputEvent) -> Result<(), ProviderError> {
    dpi_aware();
    input::send(event, 0)
}

/// Windows reports the virtual key `vk` as down.
pub fn key_is_down(vk: u16) -> bool {
    // SAFETY: a query on a key number.
    let state = unsafe { GetAsyncKeyState(i32::from(vk)) };
    state < 0
}

/// The class of the background fixture's windows.
const BACKGROUND_CLASS: PCWSTR = w!("dewee-selftest-background");

/// The control ids of the background fixture.
pub mod background {
    /// The single-line "Name" field.
    pub const NAME: i32 = 101;
    /// The password field.
    pub const PASSWORD: i32 = 103;
    /// The multi-line "Notes" field.
    pub const NOTES: i32 = 105;
    /// The "Apply" push button.
    pub const APPLY: i32 = 106;
    /// The "Subscribe" check box.
    pub const SUBSCRIBE: i32 = 107;
    /// The "Alpha" radio button.
    pub const ALPHA: i32 = 108;
    /// The "Beta" radio button.
    pub const BETA: i32 = 109;
    /// The disabled button.
    pub const LOCKED: i32 = 110;
    /// The button that brings its own window to the front.
    pub const FRONT: i32 = 111;
    /// Shows `clicks=N activations=N password=N`.
    pub const STATUS: i32 = 120;
    /// The dialog's "OK" button.
    pub const OK: i32 = 201;
    /// Asks the window to destroy its "Name" field and make another in its place.
    pub const REBUILD: u32 = 0x8001;
    /// Asks the window to open its modal dialog.
    pub const ASK: u32 = 0x8002;
    /// Asks the window to come to the front, as when the person picks it.
    pub const COME_FORWARD: u32 = 0x8003;
    /// Asks the window to keep itself out of screen captures.
    pub const PROTECT: u32 = 0x8004;
    /// Asks the window to let itself be captured again.
    pub const UNPROTECT: u32 = 0x8005;
    /// Holds the window's thread for as many seconds as the message's value says.
    pub const HANG: u32 = 0x8006;
    /// Adds as many push buttons as the message's value says.
    pub const BULK: u32 = 0x8007;
}

static CLICKS: AtomicU32 = AtomicU32::new(0);
static ACTIVATIONS: AtomicU32 = AtomicU32::new(0);
static DIALOG: AtomicIsize = AtomicIsize::new(0);

fn child(window: HWND, id: i32) -> Option<HWND> {
    // SAFETY: a query that accepts any handle value.
    unsafe { GetDlgItem(Some(window), id) }.ok()
}

fn set_window_text(window: HWND, value: &str) {
    let value: Vec<u16> = value.encode_utf16().chain(Some(0)).collect();
    // SAFETY: a NUL-terminated string alive for the call.
    let _ = unsafe { SetWindowTextW(window, PCWSTR(value.as_ptr())) };
}

fn name_field(window: HWND) -> Option<HWND> {
    let style = WS_CHILD | WS_VISIBLE | WS_BORDER | WINDOW_STYLE(ES_AUTOHSCROLL as u32);
    create(
        w!("EDIT"),
        w!(""),
        style,
        WINDOW_EX_STYLE(0),
        [90, 10, 300, 26],
        Some(window),
        background::NAME,
    )
}

/// The control id of the first of the [`background::BULK`] buttons.
const BULK_ID: i32 = 1_000;

/// Push buttons named `Row 0`, `Row 1` and so on, most of them below the window.
fn add_buttons(window: HWND, count: usize) {
    for (row, id) in (0..count.min(900)).zip(BULK_ID..) {
        let title: Vec<u16> = format!("Row {row}").encode_utf16().chain(Some(0)).collect();
        let at = i32::try_from(row).unwrap_or(0);
        let _ = create(
            w!("BUTTON"),
            PCWSTR(title.as_ptr()),
            WS_CHILD | WS_VISIBLE | WINDOW_STYLE(BS_PUSHBUTTON as u32),
            WINDOW_EX_STYLE(0),
            [10 + 100 * (at % 4), 340 + 24 * (at / 4), 90, 22],
            Some(window),
            id,
        );
    }
}

fn open_dialog(owner: HWND) {
    // SAFETY: the owner is a window of this thread.
    unsafe {
        let _ = EnableWindow(owner, false);
    }
    let Some(dialog) = create(
        BACKGROUND_CLASS,
        w!("dewee background dialog"),
        WS_POPUP | WS_CAPTION | WS_SYSMENU | WS_VISIBLE,
        WINDOW_EX_STYLE(0),
        [600, 420, 260, 140],
        Some(owner),
        0,
    ) else {
        return;
    };
    let _ = create(
        w!("BUTTON"),
        w!("OK"),
        WS_CHILD | WS_VISIBLE,
        WINDOW_EX_STYLE(0),
        [80, 40, 90, 30],
        Some(dialog),
        background::OK,
    );
    DIALOG.store(dialog.0 as isize, Ordering::SeqCst);
    // SAFETY: a window this thread just made.
    let _ = unsafe { ShowWindow(dialog, SW_SHOW) };
}

fn close_dialog(dialog: HWND) {
    // SAFETY: the dialog and its owner are windows of this thread.
    unsafe {
        if let Ok(owner) = GetWindow(dialog, GW_OWNER) {
            let _ = EnableWindow(owner, true);
        }
        let _ = DestroyWindow(dialog);
    }
    DIALOG.store(0, Ordering::SeqCst);
}

unsafe extern "system" fn background_procedure(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    let id = (wparam.0 & 0xFFFF) as i32;
    let clicked = (wparam.0 >> 16) as u32 == BN_CLICKED;
    let dialog = DIALOG.load(Ordering::SeqCst) == window.0 as isize;
    match message {
        WM_ACTIVATEAPP if wparam.0 != 0 => {
            ACTIVATIONS.fetch_add(1, Ordering::SeqCst);
        }
        WM_COMMAND if clicked && id == background::APPLY => {
            CLICKS.fetch_add(1, Ordering::SeqCst);
        }
        WM_COMMAND if clicked && id == background::FRONT => {
            // SAFETY: this thread's own window.
            let _ = unsafe { SetForegroundWindow(window) };
        }
        WM_COMMAND if clicked && id == background::OK && dialog => close_dialog(window),
        WM_CLOSE if dialog => close_dialog(window),
        background::REBUILD => {
            if let Some(old) = child(window, background::NAME) {
                // SAFETY: a child of this thread's window.
                let _ = unsafe { DestroyWindow(old) };
                let _ = name_field(window);
            }
        }
        background::ASK => open_dialog(window),
        background::HANG => std::thread::sleep(Duration::from_secs(wparam.0 as u64)),
        background::BULK => add_buttons(window, wparam.0),
        background::PROTECT | background::UNPROTECT => {
            let affinity = if message == background::PROTECT {
                WDA_EXCLUDEFROMCAPTURE
            } else {
                WDA_NONE
            };
            // SAFETY: this thread's own window.
            let _ = unsafe { SetWindowDisplayAffinity(window, affinity) };
        }
        background::COME_FORWARD => {
            // SAFETY: this thread's own window.
            let _ = unsafe { SetForegroundWindow(window) };
        }
        WM_TIMER => {
            let password = child(window, background::PASSWORD).map_or(0, |c| {
                // SAFETY: a query on this process's own control.
                unsafe { GetWindowTextLengthW(c) }
            });
            if let Some(status) = child(window, background::STATUS) {
                set_window_text(
                    status,
                    &format!(
                        "clicks={} activations={} password={password}",
                        CLICKS.load(Ordering::SeqCst),
                        ACTIVATIONS.load(Ordering::SeqCst)
                    ),
                );
            }
        }
        // SAFETY: passes on exactly what this procedure received.
        _ => return unsafe { DefWindowProcW(window, message, wparam, lparam) },
    }
    LRESULT(0)
}

fn background_window() -> Option<HWND> {
    // SAFETY: a null name asks for this executable's own module handle.
    let module = unsafe { GetModuleHandleW(None) }.ok()?;
    let definition = WNDCLASSW {
        lpfnWndProc: Some(background_procedure),
        hInstance: HINSTANCE(module.0),
        lpszClassName: BACKGROUND_CLASS,
        ..Default::default()
    };
    // SAFETY: the structure is initialised and its procedure lives as long as the program.
    unsafe { RegisterClassW(&definition) };
    let window = create(
        BACKGROUND_CLASS,
        w!("dewee background fixture"),
        WS_OVERLAPPEDWINDOW | WS_VISIBLE,
        WINDOW_EX_STYLE(0),
        [560, 260, 420, 440],
        None,
        0,
    )?;
    let base = WS_CHILD | WS_VISIBLE;
    let edit = base | WS_BORDER | WINDOW_STYLE(ES_AUTOHSCROLL as u32);
    let hidden = edit | WINDOW_STYLE(ES_PASSWORD as u32);
    let lines =
        base | WS_BORDER | WINDOW_STYLE((ES_MULTILINE | ES_AUTOVSCROLL | ES_WANTRETURN) as u32);
    let button = |style: i32| base | WINDOW_STYLE(style as u32);
    let add = |class, text, style, rect, id| {
        create(
            class,
            text,
            style,
            WINDOW_EX_STYLE(0),
            rect,
            Some(window),
            id,
        )
    };
    add(w!("STATIC"), w!("Name:"), base, [10, 12, 70, 22], 100)?;
    name_field(window)?;
    add(w!("STATIC"), w!("Password:"), base, [10, 46, 70, 22], 102)?;
    let password = add(
        w!("EDIT"),
        w!(""),
        hidden,
        [90, 44, 300, 26],
        background::PASSWORD,
    )?;
    add(w!("STATIC"), w!("Notes:"), base, [10, 80, 70, 22], 104)?;
    add(
        w!("EDIT"),
        w!(""),
        lines,
        [90, 78, 300, 80],
        background::NOTES,
    )?;
    let push = button(BS_PUSHBUTTON);
    add(
        w!("BUTTON"),
        w!("Apply"),
        push,
        [10, 170, 100, 30],
        background::APPLY,
    )?;
    let check = button(BS_AUTOCHECKBOX);
    add(
        w!("BUTTON"),
        w!("Subscribe"),
        check,
        [130, 170, 120, 30],
        background::SUBSCRIBE,
    )?;
    let first = button(BS_AUTORADIOBUTTON) | WS_GROUP;
    add(
        w!("BUTTON"),
        w!("Alpha"),
        first,
        [10, 210, 100, 30],
        background::ALPHA,
    )?;
    let next = button(BS_AUTORADIOBUTTON);
    // The group starts with Alpha chosen, so choosing Beta has to take that back.
    if let Some(alpha) = child(window, background::ALPHA) {
        // SAFETY: a message to this thread's own control.
        unsafe { SendMessageW(alpha, BM_SETCHECK, Some(WPARAM(1)), None) };
    }
    add(
        w!("BUTTON"),
        w!("Beta"),
        next,
        [130, 210, 100, 30],
        background::BETA,
    )?;
    let off = push | WS_DISABLED | WS_GROUP;
    add(
        w!("BUTTON"),
        w!("Locked"),
        off,
        [10, 250, 100, 30],
        background::LOCKED,
    )?;
    add(
        w!("BUTTON"),
        w!("Front"),
        push,
        [130, 250, 100, 30],
        background::FRONT,
    )?;
    add(
        w!("STATIC"),
        w!(""),
        base,
        [10, 300, 380, 22],
        background::STATUS,
    )?;
    if let Some(name) = child(window, background::NAME) {
        set_window_text(name, "Ada");
    }
    set_window_text(password, "hunter2");
    // SAFETY: a timer on this thread's window, ended with it.
    unsafe { SetTimer(Some(window), 1, 50, None) };
    Some(window)
}

/// Runs the background fixture: a second application with classic Win32 controls. It
/// prints its window handle and ends when its input closes.
pub fn run_background_fixture() -> bool {
    dpi_aware();
    let Some(window) = background_window() else {
        return false;
    };
    println!("window={}", super::shell::number(window));
    let done = Arc::new(AtomicBool::new(false));
    let closed = Arc::clone(&done);
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
        closed.store(true, Ordering::SeqCst);
    });
    run_until(&done);
    true
}

/// The colour of the cover fixture's window, as (red, green, blue): what no picture of
/// another application's window may show.
pub const COVER_COLOUR: (u8, u8, u8) = (0xff, 0x8c, 0x00);

unsafe extern "system" fn cover_procedure(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    // SAFETY: passes on exactly what this procedure received.
    unsafe { DefWindowProcW(window, message, wparam, lparam) }
}

/// Runs the cover fixture: a window of one colour of its own, over everything at
/// `x,y,width,height` without taking the focus, or, when `parent` names a window, inside
/// that window of another program. It prints its window handle and ends when its input
/// closes.
pub fn run_cover_fixture(rect: [i32; 4], parent: u32) -> bool {
    dpi_aware();
    let class = w!("dewee-selftest-cover");
    // SAFETY: a null name asks for this executable's own module handle.
    let Ok(module) = (unsafe { GetModuleHandleW(None) }) else {
        return false;
    };
    let (red, green, blue) = COVER_COLOUR;
    let colour = u32::from(red) | u32::from(green) << 8 | u32::from(blue) << 16;
    let definition = WNDCLASSW {
        lpfnWndProc: Some(cover_procedure),
        hInstance: HINSTANCE(module.0),
        lpszClassName: class,
        // SAFETY: a brush of a plain colour, kept as long as the program.
        hbrBackground: unsafe { CreateSolidBrush(COLORREF(colour)) },
        ..Default::default()
    };
    // SAFETY: the structure is initialised and its procedure lives as long as the program.
    unsafe { RegisterClassW(&definition) };
    let parent = (parent != 0).then(|| super::shell::handle(parent));
    let (style, ex) = if parent.is_some() {
        (WS_CHILD | WS_VISIBLE, WINDOW_EX_STYLE(0))
    } else {
        (
            WS_POPUP,
            WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
        )
    };
    let Some(window) = create(class, w!("dewee cover"), style, ex, rect, parent, 0) else {
        return false;
    };
    // SAFETY: a window this thread just made.
    let _ = unsafe { ShowWindow(window, SW_SHOWNOACTIVATE) };
    println!("window={}", super::shell::number(window));
    let done = Arc::new(AtomicBool::new(false));
    let closed = Arc::clone(&done);
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
        closed.store(true, Ordering::SeqCst);
    });
    run_until(&done);
    true
}

/// The visible frame of the window `handle`, as `[x, y, width, height]`.
pub fn window_frame(handle: u32) -> Option<[i32; 4]> {
    dpi_aware();
    let r = super::shell::frame_of(super::shell::handle(handle))?;
    Some([r.left, r.top, r.right - r.left, r.bottom - r.top])
}

/// The colour the screen shows at `(x, y)`, as (red, green, blue).
pub fn screen_colour(x: i32, y: i32) -> Option<(u8, u8, u8)> {
    dpi_aware();
    // SAFETY: the DC of the whole virtual screen, released below.
    let screen = unsafe { GetDC(None) };
    if screen.is_invalid() {
        return None;
    }
    // SAFETY: a query on a valid device context.
    let colour = unsafe { GetPixel(screen, x, y) }.0;
    // SAFETY: the DC taken above.
    unsafe { ReleaseDC(None, screen) };
    (colour != CLR_INVALID).then(|| {
        let byte = |shift: u32| (colour >> shift) as u8;
        (byte(0), byte(8), byte(16))
    })
}

/// Minimises the window `handle`, or puts it back, without giving it the focus.
pub fn set_minimized(handle: u32, minimized: bool) {
    let window = super::shell::handle(handle);
    let show = if minimized {
        SW_SHOWMINNOACTIVE
    } else {
        SW_SHOWNOACTIVATE
    };
    // SAFETY: accepts any handle value.
    let _ = unsafe { ShowWindowAsync(window, show) };
}

/// The text of control `id` of the window `handle`, of another process too.
pub fn control_text(handle: u32, id: i32) -> Option<String> {
    let control = child(super::shell::handle(handle), id)?;
    let mut buffer = vec![0u16; 4096];
    let mut length = 0usize;
    // SAFETY: the buffer is writable for the length passed and outlives the call.
    let sent = unsafe {
        SendMessageTimeoutW(
            control,
            WM_GETTEXT,
            WPARAM(buffer.len()),
            LPARAM(buffer.as_mut_ptr() as isize),
            SMTO_ABORTIFHUNG,
            2_000,
            Some(&mut length),
        )
    };
    (sent.0 != 0).then(|| String::from_utf16_lossy(&buffer[..length.min(buffer.len())]))
}

/// Whether the check box or radio button `id` of the window `handle` is checked.
pub fn control_checked(handle: u32, id: i32) -> Option<bool> {
    let control = child(super::shell::handle(handle), id)?;
    let mut state = 0usize;
    // SAFETY: `state` is writable; the message carries no pointers.
    let sent = unsafe {
        SendMessageTimeoutW(
            control,
            BM_GETCHECK,
            WPARAM(0),
            LPARAM(0),
            SMTO_ABORTIFHUNG,
            2_000,
            Some(&mut state),
        )
    };
    (sent.0 != 0).then_some(state == 1)
}

/// Posts `message` to the window `handle`.
pub fn post(handle: u32, message: u32) {
    post_value(handle, message, 0);
}

/// Posts `message` with the number `value` to the window `handle`.
pub fn post_value(handle: u32, message: u32, value: usize) {
    let window = super::shell::handle(handle);
    // SAFETY: a posted message with no pointers; a window that is gone makes it fail.
    let _ = unsafe { PostMessageW(Some(window), message, WPARAM(value), LPARAM(0)) };
}

/// What a background action must leave alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DesktopSample {
    /// The window in front.
    pub foreground: u32,
    /// The window with keyboard focus in it.
    pub focus: u32,
    /// The pointer.
    pub cursor: (i32, i32),
    /// The clipboard's change count.
    pub clipboard: u32,
}

/// The foreground, keyboard focus, pointer and clipboard now.
pub fn desktop_sample() -> DesktopSample {
    dpi_aware();
    let mut info = GUITHREADINFO {
        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    let mut cursor = POINT::default();
    // SAFETY: both are writable and `info` says its size; thread 0 is the foreground's.
    unsafe {
        let _ = GetGUIThreadInfo(0, &mut info);
        let _ = GetCursorPos(&mut cursor);
        DesktopSample {
            foreground: super::shell::number(GetForegroundWindow()),
            focus: super::shell::number(info.hwndFocus),
            cursor: (cursor.x, cursor.y),
            clipboard: GetClipboardSequenceNumber(),
        }
    }
}

/// The window `handle` by its class and process, for saying which one a check found.
pub fn window_label(handle: u32) -> String {
    let window = super::shell::handle(handle);
    format!(
        "{handle} ({:?} of process {:?})",
        super::shell::class_of(window),
        super::shell::process_of(window)
    )
}

/// How long after the person's last input Windows keeps other programs from taking the
/// foreground.
pub fn foreground_lock_timeout() -> Option<u32> {
    let mut ms = 0u32;
    // SAFETY: for this action the pointer is a writable DWORD.
    unsafe {
        SystemParametersInfoW(
            SPI_GETFOREGROUNDLOCKTIMEOUT,
            0,
            Some((std::ptr::addr_of_mut!(ms)).cast()),
            SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
        )
    }
    .ok()?;
    Some(ms)
}

/// Sets [`foreground_lock_timeout`] until the next sign-in; 0 lets any program take the
/// foreground at any time, the worst case for a background action.
pub fn set_foreground_lock_timeout(ms: u32) -> bool {
    // SAFETY: for this action the pointer argument is the number itself.
    unsafe {
        SystemParametersInfoW(
            SPI_SETFOREGROUNDLOCKTIMEOUT,
            0,
            Some(ms as usize as *mut std::ffi::c_void),
            SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
        )
    }
    .is_ok()
}

/// A job that ends every process in it, and lets one leave that asks, as the host's job for
/// the broker does.
#[derive(Debug)]
pub struct KillJob(Owned<HANDLE>);

impl KillJob {
    /// A job holding the process `process` is a handle to.
    pub fn around(process: std::os::windows::io::RawHandle) -> windows::core::Result<Self> {
        // SAFETY: no security attributes and no name; the handle is owned below.
        let job = unsafe { Owned::new(CreateJobObjectW(None, PCWSTR::null())?) };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
        // SAFETY: `limits` is the structure this information class takes, with its size.
        unsafe {
            SetInformationJobObject(
                *job,
                JobObjectExtendedLimitInformation,
                std::ptr::addr_of!(limits).cast(),
                std::mem::size_of_val(&limits) as u32,
            )?;
            AssignProcessToJobObject(*job, HANDLE(process))?;
        }
        Ok(Self(job))
    }

    /// Ends every process in the job now.
    pub fn end(&self) -> windows::core::Result<()> {
        // SAFETY: the job handle is open.
        unsafe { TerminateJobObject(*self.0, 1) }
    }
}
