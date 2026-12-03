//! Fixture window for the Computer Use P0 spike.
//!
//! A small classic Win32 window with an edit box (id 101), a Submit button (102)
//! and a checkbox (103). It is shown without activation and never asks for the
//! foreground. Every state change is reported on stdout as a JSON line, which is
//! the ground truth the harness checks effects against. Commands from the harness
//! arrive on stdin: `state`, `recreate_edit`, `open_modal`, `close_modal`, `quit`.
//! When stdin closes (the supervisor is gone) the fixture exits.

#[cfg(not(windows))]
fn main() {
    eprintln!("the fixture is Windows-only");
    std::process::exit(2);
}

#[cfg(windows)]
fn main() {
    if let Err(e) = win::run() {
        eprintln!("fixture error: {e}");
        std::process::exit(1);
    }
}

#[cfg(windows)]
mod win {
    use cu_p0_spike::{emit, now_us};
    use serde_json::json;
    use std::cell::RefCell;
    use std::io::BufRead;
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::Graphics::Gdi::{GetStockObject, GetSysColorBrush, BLACK_BRUSH, COLOR_WINDOW, HBRUSH};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::HiDpi::{
        GetDpiForWindow, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{EnableWindow, IsWindowEnabled};
    use windows::Win32::UI::WindowsAndMessaging::*;

    const ID_EDIT: i32 = 101;
    const ID_SUBMIT: i32 = 102;
    const ID_CHECK: i32 = 103;
    const WM_APP_STATE: u32 = WM_APP + 1;
    const WM_APP_RECREATE: u32 = WM_APP + 2;
    const WM_APP_OPEN_MODAL: u32 = WM_APP + 3;
    const WM_APP_CLOSE_MODAL: u32 = WM_APP + 4;
    const WM_APP_QUIT: u32 = WM_APP + 5;
    const EN_CHANGE: u32 = 0x0300;
    const BN_CLICKED: u32 = 0;
    const ES_AUTOHSCROLL: u32 = 0x0080;
    const BS_PUSHBUTTON: u32 = 0x0000;
    const BS_AUTOCHECKBOX: u32 = 0x0003;
    const BM_GETCHECK: u32 = 0x00F0;

    #[derive(Default)]
    struct State {
        label: String,
        main: Option<HWND>,
        edit: Option<HWND>,
        check: Option<HWND>,
        modal: Option<HWND>,
        submits: u64,
        text_events: u64,
    }

    thread_local! {
        static STATE: RefCell<State> = RefCell::new(State::default());
    }

    fn arg(name: &str) -> Option<String> {
        let mut it = std::env::args();
        while let Some(a) = it.next() {
            if a == name {
                return it.next();
            }
        }
        None
    }

    fn window_text(h: HWND) -> String {
        let mut buf = vec![0u16; 4096];
        // SAFETY: the buffer is valid for its whole length.
        let n = unsafe { GetWindowTextW(h, &mut buf) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }

    fn checked(h: HWND) -> bool {
        // SAFETY: plain message to a control this thread owns.
        unsafe { SendMessageW(h, BM_GETCHECK, None, None) }.0 == 1
    }

    fn create_edit(parent: HWND) -> windows::core::Result<HWND> {
        // SAFETY: standard child-control creation on the UI thread.
        unsafe {
            let hinst = GetModuleHandleW(None)?;
            CreateWindowExW(
                WS_EX_CLIENTEDGE,
                w!("EDIT"),
                w!(""),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | WINDOW_STYLE(ES_AUTOHSCROLL),
                12,
                12,
                400,
                28,
                Some(parent),
                Some(HMENU(ID_EDIT as isize as *mut _)),
                Some(hinst.into()),
                None,
            )
        }
    }

    fn emit_state() {
        STATE.with(|s| {
            let s = s.borrow();
            let text = s.edit.map(window_text).unwrap_or_default();
            let chk = s.check.map(checked).unwrap_or(false);
            // Enabled state and extended style of the main window, so a provider
            // that changes them and fails to restore them (for example when it is
            // killed mid-action) leaves visible residue.
            // SAFETY: read-only queries of our own window.
            let (enabled, exstyle) = s.main.map(|m| unsafe {
                (IsWindowEnabled(m).as_bool(), GetWindowLongPtrW(m, GWL_EXSTYLE) as i64)
            }).unwrap_or((false, 0));
            emit(&json!({"ev": "state", "label": s.label, "text": text, "checked": chk,
                "submits": s.submits, "text_events": s.text_events, "modal": s.modal.is_some(),
                "enabled": enabled, "exstyle": exstyle, "ts": now_us()}));
        });
    }

    extern "system" fn wndproc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        match msg {
            WM_COMMAND => {
                let id = (wparam.0 & 0xFFFF) as i32;
                let code = ((wparam.0 >> 16) & 0xFFFF) as u32;
                STATE.with(|s| {
                    let mut s = s.borrow_mut();
                    match (id, code) {
                        (ID_EDIT, EN_CHANGE) => {
                            s.text_events += 1;
                            let text = s.edit.map(window_text).unwrap_or_default();
                            emit(&json!({"ev": "text", "label": s.label, "text": text, "ts": now_us()}));
                        }
                        (ID_SUBMIT, BN_CLICKED) => {
                            s.submits += 1;
                            let text = s.edit.map(window_text).unwrap_or_default();
                            let chk = s.check.map(checked).unwrap_or(false);
                            emit(&json!({"ev": "submit", "label": s.label, "count": s.submits,
                                "text": text, "checked": chk, "ts": now_us()}));
                        }
                        (ID_CHECK, BN_CLICKED) => {
                            let chk = s.check.map(checked).unwrap_or(false);
                            emit(&json!({"ev": "check", "label": s.label, "checked": chk, "ts": now_us()}));
                        }
                        _ => {}
                    }
                });
                LRESULT(0)
            }
            WM_ACTIVATE => {
                // Any activation of the fixture is evidence of a focus change the
                // spike promised not to cause, so it is always reported.
                if (wparam.0 & 0xFFFF) != 0 {
                    STATE.with(|s| emit(&json!({"ev": "activate", "label": s.borrow().label, "ts": now_us()})));
                }
                // SAFETY: default handling for this message.
                unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
            }
            WM_APP_STATE => {
                emit_state();
                LRESULT(0)
            }
            WM_APP_RECREATE => {
                // Destroying and creating a control sends notifications back to
                // this window procedure, so no borrow of STATE is held across them.
                let old = STATE.with(|s| s.borrow_mut().edit.take());
                if let Some(old) = old {
                    // SAFETY: the control belongs to this window and thread.
                    let _ = unsafe { DestroyWindow(old) };
                }
                let created = create_edit(hwnd);
                STATE.with(|s| {
                    let mut s = s.borrow_mut();
                    match created {
                        Ok(h) => {
                            s.edit = Some(h);
                            emit(&json!({"ev": "recreated", "label": s.label, "edit_hwnd": h.0 as isize, "ts": now_us()}));
                        }
                        Err(e) => emit(&json!({"ev": "error", "what": "recreate_edit", "err": e.to_string()})),
                    }
                });
                LRESULT(0)
            }
            WM_APP_OPEN_MODAL => {
                // A modal state without a system dialog: an owned popup shown
                // without activation and the owner disabled, which is exactly
                // what a modal dialog does to its owner.
                if STATE.with(|s| s.borrow().modal.is_some()) {
                    return LRESULT(0);
                }
                {
                    // SAFETY: window creation on the UI thread with a valid owner.
                    let popup = unsafe {
                        CreateWindowExW(
                            WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                            w!("STATIC"),
                            w!("Fixture modal"),
                            WS_POPUP | WS_CAPTION | WS_VISIBLE,
                            40,
                            40,
                            240,
                            80,
                            Some(hwnd),
                            None,
                            None,
                            None,
                        )
                    };
                    match popup {
                        Ok(p) => {
                            // SAFETY: owner window is ours.
                            let _ = unsafe { EnableWindow(hwnd, false) };
                            STATE.with(|s| {
                                let mut s = s.borrow_mut();
                                s.modal = Some(p);
                                emit(&json!({"ev": "modal_open", "label": s.label, "ts": now_us()}));
                            });
                        }
                        Err(e) => emit(&json!({"ev": "error", "what": "open_modal", "err": e.to_string()})),
                    }
                }
                LRESULT(0)
            }
            WM_APP_CLOSE_MODAL => {
                let popup = STATE.with(|s| s.borrow_mut().modal.take());
                if let Some(p) = popup {
                    // SAFETY: both windows are ours.
                    unsafe {
                        let _ = EnableWindow(hwnd, true);
                        let _ = DestroyWindow(p);
                    }
                    STATE.with(|s| emit(&json!({"ev": "modal_closed", "label": s.borrow().label, "ts": now_us()})));
                }
                LRESULT(0)
            }
            WM_APP_QUIT | WM_CLOSE => {
                // SAFETY: destroying our own top-level window.
                let _ = unsafe { DestroyWindow(hwnd) };
                LRESULT(0)
            }
            WM_DESTROY => {
                // SAFETY: ends this thread's message loop.
                unsafe { PostQuitMessage(0) };
                LRESULT(0)
            }
            // SAFETY: default handling.
            _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
        }
    }

    pub fn run() -> windows::core::Result<()> {
        let label = arg("--label").unwrap_or_else(|| "A".into());
        let x: i32 = arg("--x").and_then(|v| v.parse().ok()).unwrap_or(40);
        let y: i32 = arg("--y").and_then(|v| v.parse().ok()).unwrap_or(40);
        // --dark: an all-black, captionless window with its controls hidden. Its
        // PrintWindow result is near-black, which is what sends a capture ladder to
        // its fallbacks; the occlusion test uses it for that reason.
        let dark = std::env::args().any(|a| a == "--dark");

        // SAFETY: Win32 window setup on this thread, which then owns the loop.
        unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            let hinst = GetModuleHandleW(None)?;
            let class = w!("CuP0Fixture");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(wndproc),
                hInstance: hinst.into(),
                lpszClassName: class,
                hbrBackground: if dark { HBRUSH(GetStockObject(BLACK_BRUSH).0) } else { GetSysColorBrush(COLOR_WINDOW) },
                hCursor: LoadCursorW(None, IDC_ARROW)?,
                ..Default::default()
            };
            if RegisterClassW(&wc) == 0 {
                return Err(windows::core::Error::from_thread());
            }
            let title: Vec<u16> = format!("Dewee CU P0 fixture {label}\0").encode_utf16().collect();
            // WS_EX_NOACTIVATE: the fixture must never take the foreground from the
            // person using this machine.
            // The dark variant is topmost so that, in the occlusion test, only the
            // spike's own cover window (created later, also topmost) is above it.
            let main = CreateWindowExW(
                if dark { WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TOOLWINDOW } else { WS_EX_NOACTIVATE },
                class,
                PCWSTR(title.as_ptr()),
                if dark { WS_POPUP } else { WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU },
                x,
                y,
                440,
                170,
                None,
                None,
                Some(hinst.into()),
                None,
            )?;
            let edit = create_edit(main)?;
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("BUTTON"),
                w!("Submit"),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | WINDOW_STYLE(BS_PUSHBUTTON),
                12,
                52,
                120,
                30,
                Some(main),
                Some(HMENU(ID_SUBMIT as isize as *mut _)),
                Some(hinst.into()),
                None,
            )?;
            let check = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("BUTTON"),
                w!("Đồng ý (agree)"),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | WINDOW_STYLE(BS_AUTOCHECKBOX),
                150,
                52,
                200,
                30,
                Some(main),
                Some(HMENU(ID_CHECK as isize as *mut _)),
                Some(hinst.into()),
                None,
            )?;
            STATE.with(|s| {
                let mut s = s.borrow_mut();
                s.label = label.clone();
                s.main = Some(main);
                s.edit = Some(edit);
                s.check = Some(check);
            });
            if dark {
                let mut child = GetWindow(main, GW_CHILD).ok();
                while let Some(c) = child {
                    let _ = ShowWindow(c, SW_HIDE);
                    child = GetWindow(c, GW_HWNDNEXT).ok();
                }
            }
            let _ = ShowWindow(main, SW_SHOWNOACTIVATE);

            emit(&json!({"ev": "ready", "label": label, "pid": std::process::id(),
                "hwnd": main.0 as isize, "edit_hwnd": edit.0 as isize, "dpi": GetDpiForWindow(main), "ts": now_us()}));

            // Commands arrive on stdin and are marshalled onto the UI thread.
            let main_raw = main.0 as isize;
            std::thread::spawn(move || {
                let post = |m: u32| {
                    // SAFETY: posting to a window handle; a stale handle just fails.
                    let _ = PostMessageW(Some(HWND(main_raw as *mut _)), m, WPARAM(0), LPARAM(0));
                };
                for line in std::io::stdin().lock().lines() {
                    let Ok(line) = line else { break };
                    match line.trim() {
                        "state" => post(WM_APP_STATE),
                        "recreate_edit" => post(WM_APP_RECREATE),
                        "open_modal" => post(WM_APP_OPEN_MODAL),
                        "close_modal" => post(WM_APP_CLOSE_MODAL),
                        "quit" => break,
                        _ => {}
                    }
                }
                // stdin closed or quit: the supervisor is gone or asked us to go.
                post(WM_APP_QUIT);
                std::thread::sleep(std::time::Duration::from_secs(2));
                std::process::exit(0);
            });

            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        Ok(())
    }
}
