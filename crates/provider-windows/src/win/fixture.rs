//! For the self-test only: a window of its own with a text field and a password field, the
//! message pump that runs it, and input sent as if by the person.
//!
//! The window's thread must be inside [`run_until`] while another thread reads or drives it.

use super::{dpi_aware, input};
use crate::backend::InputEvent;
use dewee_desktop_control::{OsPoint, ProviderError};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, SetFocus};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetDlgItem, GetWindowRect, GetWindowTextW,
    PeekMessageW, PostMessageW, RegisterClassW, SendMessageW, SetWindowTextW, TranslateMessage,
    ES_AUTOHSCROLL, ES_AUTOVSCROLL, ES_MULTILINE, ES_PASSWORD, ES_WANTRETURN, HMENU, MSG,
    PM_REMOVE, WINDOW_EX_STYLE, WINDOW_STYLE, WM_CLOSE, WM_SETFOCUS, WNDCLASSW, WS_BORDER,
    WS_CHILD, WS_EX_TOPMOST, WS_OVERLAPPEDWINDOW, WS_VISIBLE, WS_VSCROLL,
};

/// The control id of the text field.
const TEXT: i32 = 1;
/// The control id of the password field.
const PASSWORD: i32 = 2;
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

/// The test window. Its handles are plain numbers, so it can be read from any thread.
#[derive(Debug, Clone, Copy)]
pub struct FixtureWindow {
    window: isize,
    text: isize,
    password: isize,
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
            [80, 80, 640, 420],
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
        Some(Self {
            window: window.0 as isize,
            text: text.0 as isize,
            password: password.0 as isize,
        })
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
