//! Cover window for the occlusion test: a magenta window placed over a fixture,
//! never activated. `opaque` is a normal topmost popup; `clickthrough` is a
//! layered, `WS_EX_TRANSPARENT` overlay at alpha 200, which `WindowFromPoint`
//! does not see. A capture of the fixture that contains magenta has read pixels
//! from outside the target window.
//!
//! Usage: cover --rect left,top,right,bottom --mode opaque|clickthrough
//! Exits on `quit` or when stdin closes.

#[cfg(not(windows))]
fn main() {
    eprintln!("the cover window runs on Windows only");
}

#[cfg(windows)]
fn main() {
    if let Err(e) = win::run() {
        eprintln!("cover error: {e}");
        std::process::exit(1);
    }
}

#[cfg(windows)]
mod win {
    use cu_p0_spike::{emit, now_us};
    use serde_json::json;
    use std::io::BufRead;
    use windows::core::w;
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::Graphics::Gdi::CreateSolidBrush;
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
    use windows::Win32::UI::WindowsAndMessaging::*;

    const WM_APP_QUIT: u32 = WM_APP + 1;

    extern "system" fn wndproc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        match msg {
            WM_APP_QUIT => {
                // SAFETY: destroys this thread's own window.
                let _ = unsafe { DestroyWindow(hwnd) };
                LRESULT(0)
            }
            WM_DESTROY => {
                // SAFETY: ends this thread's message loop.
                unsafe { PostQuitMessage(0) };
                LRESULT(0)
            }
            WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
            // SAFETY: default handling.
            _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
        }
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

    pub fn run() -> Result<(), String> {
        let rect: Vec<i32> = arg("--rect")
            .ok_or("--rect is required")?
            .split(',')
            .map(|v| v.trim().parse::<i32>().map_err(|e| e.to_string()))
            .collect::<Result<_, _>>()?;
        if rect.len() != 4 || rect[2] <= rect[0] || rect[3] <= rect[1] {
            return Err("--rect must be left,top,right,bottom".into());
        }
        let mode = arg("--mode").unwrap_or_else(|| "opaque".into());
        let clickthrough = match mode.as_str() {
            "opaque" => false,
            "clickthrough" => true,
            other => return Err(format!("unknown --mode {other}")),
        };
        // SAFETY: Win32 window setup on this thread, which then owns the loop.
        unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            let hinst = GetModuleHandleW(None).map_err(|e| e.to_string())?;
            let class = w!("CuP0Cover");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(wndproc),
                hInstance: hinst.into(),
                lpszClassName: class,
                // COLORREF is 0x00BBGGRR: magenta.
                hbrBackground: CreateSolidBrush(COLORREF(0x00FF_00FF)),
                ..Default::default()
            };
            if RegisterClassW(&wc) == 0 {
                return Err(windows::core::Error::from_thread().to_string());
            }
            let mut ex = WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST;
            if clickthrough {
                ex |= WS_EX_LAYERED | WS_EX_TRANSPARENT;
            }
            let hwnd = CreateWindowExW(ex, class, w!("CuP0 cover"), WS_POPUP, rect[0], rect[1], rect[2] - rect[0], rect[3] - rect[1],
                None, None, Some(hinst.into()), None)
                .map_err(|e| e.to_string())?;
            if clickthrough {
                SetLayeredWindowAttributes(hwnd, COLORREF(0), 200, LWA_ALPHA).map_err(|e| e.to_string())?;
            }
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            emit(&json!({"ev": "ready", "pid": std::process::id(), "hwnd": hwnd.0 as isize, "mode": mode, "rect": rect, "ts": now_us()}));

            let raw = hwnd.0 as isize;
            std::thread::spawn(move || {
                for line in std::io::stdin().lock().lines() {
                    let Ok(line) = line else { break };
                    if line.trim() == "quit" {
                        break;
                    }
                }
                // SAFETY: posting to a window handle; a stale handle just fails.
                let _ = PostMessageW(Some(HWND(raw as *mut _)), WM_APP_QUIT, WPARAM(0), LPARAM(0));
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
