//! Native Windows provider for the Computer Use P0 spike.
//!
//! Reads typed JSON commands on stdin and answers on stdout. It drives only the
//! process it is bound to (`bind`), through UI Automation patterns and, as an
//! alternative path, window messages posted to a control. It never uses
//! SendInput, SetForegroundWindow, cursor moves or the clipboard. Every action
//! records the foreground window, cursor position and clipboard sequence number
//! before and after, so any out-of-scope side effect shows up in the results.
//!
//! Stop lane: `stop` is handled on the stdin thread. It sets a flag that the
//! dispatch loop checks immediately before every effect and acknowledges at
//! once. A stopped driver dispatches nothing until it is bound again. If stdin
//! closes (the supervisor is gone) the driver exits.

#[cfg(not(windows))]
fn main() {
    eprintln!("the driver is Windows-only");
    std::process::exit(2);
}

#[cfg(windows)]
fn main() {
    if let Err(e) = win::run() {
        eprintln!("driver error: {e}");
        std::process::exit(1);
    }
}

#[cfg(windows)]
mod win {
    use cu_p0_spike::{emit, now_us};
    use serde_json::{json, Value};
    use std::io::BufRead;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use windows::core::{BOOL, BSTR};
    use windows::Win32::Foundation::{HWND, LPARAM, POINT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits, ReleaseDC,
        SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HGDIOBJ,
    };
    use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
    use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;
    use windows::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX};
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
    use windows::Win32::UI::Accessibility::*;
    use windows::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
    use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetCursorPos, GetForegroundWindow, GetWindowRect, GetWindowThreadProcessId,
        IsWindowVisible, PostMessageW, WM_CHAR,
    };

    static STOP: AtomicBool = AtomicBool::new(false);
    const PW_RENDERFULLCONTENT: u32 = 0x2;
    const FIXTURE_CLASS: &str = "CuP0Fixture";

    struct Driver {
        uia: IUIAutomation,
        /// The only process this driver may act on. `None` means no grant.
        scope: Option<u32>,
        cached: Option<IUIAutomationElement>,
    }

    /// A refusal or failure with a stable code the harness can count.
    struct Fail(&'static str, String);

    impl From<windows::core::Error> for Fail {
        fn from(e: windows::core::Error) -> Self {
            Fail("os_error", format!("{e}"))
        }
    }

    type R<T> = Result<T, Fail>;

    #[derive(Clone, Copy)]
    struct Probe {
        fg: isize,
        cursor: (i32, i32),
        clip: u32,
    }

    fn probe() -> Probe {
        // SAFETY: read-only queries of global UI state; nothing is changed.
        unsafe {
            let mut pt = POINT::default();
            let _ = GetCursorPos(&mut pt);
            Probe { fg: GetForegroundWindow().0 as isize, cursor: (pt.x, pt.y), clip: GetClipboardSequenceNumber() }
        }
    }

    fn window_pid(h: HWND) -> u32 {
        let mut pid = 0u32;
        // SAFETY: out-pointer to a local.
        unsafe { GetWindowThreadProcessId(h, Some(&mut pid)) };
        pid
    }

    fn class_name(h: HWND) -> String {
        let mut buf = [0u16; 128];
        // SAFETY: buffer valid for its length.
        let n = unsafe { GetClassNameW(h, &mut buf) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }

    /// The fixture's visible top-level window for `pid`.
    fn top_window(pid: u32) -> R<HWND> {
        struct Search {
            pid: u32,
            found: Option<HWND>,
        }
        unsafe extern "system" fn cb(h: HWND, lp: LPARAM) -> BOOL {
            // SAFETY: lp is the &mut Search passed below, alive for the call.
            let s = unsafe { &mut *(lp.0 as *mut Search) };
            // SAFETY: read-only window queries.
            if window_pid(h) == s.pid && unsafe { IsWindowVisible(h) }.as_bool() && class_name(h) == FIXTURE_CLASS {
                s.found = Some(h);
                return BOOL(0);
            }
            BOOL(1)
        }
        let mut s = Search { pid, found: None };
        // SAFETY: the callback only touches `s`, which outlives the call. EnumWindows
        // reports an error when the callback stops early, which is the success case.
        let _ = unsafe { EnumWindows(Some(cb), LPARAM(&mut s as *mut Search as isize)) };
        s.found.ok_or_else(|| Fail("no_window", format!("no fixture window for pid {pid}")))
    }

    impl Driver {
        fn new() -> R<Self> {
            // SAFETY: COM initialisation for this thread, then the UIA client object.
            unsafe {
                CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
                let uia: IUIAutomation = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
                Ok(Driver { uia, scope: None, cached: None })
            }
        }

        /// Grant check: the requested process must be the bound one.
        fn granted(&self, requested: Option<u32>) -> R<u32> {
            let scope = self.scope.ok_or_else(|| Fail("no_grant", "driver is not bound".into()))?;
            let want = requested.unwrap_or(scope);
            if want != scope {
                return Err(Fail("out_of_scope", format!("pid {want} is not the granted pid")));
            }
            Ok(scope)
        }

        fn root(&self, pid: u32) -> R<(HWND, IUIAutomationElement)> {
            let top = top_window(pid)?;
            // SAFETY: UIA call on a live window handle.
            let el = unsafe { self.uia.ElementFromHandle(top)? };
            Ok((top, el))
        }

        fn find(&self, pid: u32, aid: &str) -> R<(HWND, IUIAutomationElement)> {
            let (top, root) = self.root(pid)?;
            // SAFETY: UIA queries; elements are COM objects released on drop.
            unsafe {
                let all = root.FindAll(TreeScope_Descendants, &self.uia.CreateTrueCondition()?)?;
                for i in 0..all.Length()? {
                    let el = all.GetElement(i)?;
                    if el.CurrentAutomationId()?.to_string() == aid {
                        return Ok((top, el));
                    }
                }
            }
            Err(Fail("no_element", format!("automation id {aid} not found")))
        }

        /// Checks made immediately before an effect: the element belongs to the
        /// granted process, its window is not blocked by a modal, and stop is not set.
        fn guard(&self, scope: u32, top: HWND, el: &IUIAutomationElement) -> R<()> {
            // SAFETY: UIA and window queries.
            unsafe {
                let pid = el.CurrentProcessId()? as u32;
                if pid != scope {
                    return Err(Fail("out_of_scope", format!("element pid {pid} is not the granted pid")));
                }
                if !IsWindowEnabled(top).as_bool() {
                    return Err(Fail("modal_blocked", "target window is disabled by a modal".into()));
                }
                if !el.CurrentIsEnabled()?.as_bool() {
                    return Err(Fail("element_disabled", "element is disabled".into()));
                }
            }
            if STOP.load(Ordering::SeqCst) {
                return Err(Fail("stopped", "stop is set".into()));
            }
            Ok(())
        }

        fn set_value(&mut self, cmd: &Value) -> R<Value> {
            let scope = self.granted(cmd["window_pid"].as_u64().map(|v| v as u32))?;
            let text = cmd["text"].as_str().unwrap_or_default();
            let (top, el) = if cmd["use_cached"].as_bool() == Some(true) {
                let el = self.cached.clone().ok_or_else(|| Fail("no_cache", "nothing cached".into()))?;
                (top_window(scope)?, el)
            } else {
                self.find(scope, cmd["target"].as_str().unwrap_or("101"))?
            };
            self.guard(scope, top, &el)?;
            // SAFETY: UIA pattern call on a live element.
            unsafe {
                let vp: IUIAutomationValuePattern = el.GetCurrentPatternAs(UIA_ValuePatternId)?;
                vp.SetValue(&BSTR::from(text))?;
            }
            Ok(json!({}))
        }

        fn invoke(&mut self, cmd: &Value) -> R<Value> {
            let scope = self.granted(cmd["window_pid"].as_u64().map(|v| v as u32))?;
            let (top, el) = self.find(scope, cmd["target"].as_str().unwrap_or("102"))?;
            self.guard(scope, top, &el)?;
            // SAFETY: UIA pattern call on a live element.
            unsafe {
                let ip: IUIAutomationInvokePattern = el.GetCurrentPatternAs(UIA_InvokePatternId)?;
                ip.Invoke()?;
            }
            Ok(json!({}))
        }

        fn toggle(&mut self, cmd: &Value) -> R<Value> {
            let scope = self.granted(cmd["window_pid"].as_u64().map(|v| v as u32))?;
            let (top, el) = self.find(scope, cmd["target"].as_str().unwrap_or("103"))?;
            // SAFETY: UIA pattern calls on a live element.
            unsafe {
                let tp: IUIAutomationTogglePattern = el.GetCurrentPatternAs(UIA_TogglePatternId)?;
                let on = tp.CurrentToggleState()? == ToggleState_On;
                if let Some(want) = cmd["want"].as_bool() {
                    if want == on {
                        return Ok(json!({"changed": false, "on": on}));
                    }
                }
                self.guard(scope, top, &el)?;
                tp.Toggle()?;
                Ok(json!({"changed": true, "was_on": on}))
            }
        }

        /// Alternative background path: WM_CHAR posted to the edit control, one
        /// UTF-16 unit per message. Works only for classic Win32 controls.
        fn post_chars(&mut self, cmd: &Value) -> R<Value> {
            let scope = self.granted(None)?;
            let hwnd = if let Some(raw) = cmd["hwnd"].as_i64() {
                HWND(raw as isize as *mut _)
            } else {
                let (top, el) = self.find(scope, cmd["target"].as_str().unwrap_or("101"))?;
                self.guard(scope, top, &el)?;
                // SAFETY: UIA query.
                unsafe { el.CurrentNativeWindowHandle()? }
            };
            let owner = window_pid(hwnd);
            if owner != scope {
                return Err(Fail("out_of_scope", format!("window pid {owner} is not the granted pid")));
            }
            if STOP.load(Ordering::SeqCst) {
                return Err(Fail("stopped", "stop is set".into()));
            }
            let units: Vec<u16> = cmd["text"].as_str().unwrap_or_default().encode_utf16().collect();
            for u in &units {
                // SAFETY: posting a character message to a window of the granted process.
                unsafe { PostMessageW(Some(hwnd), WM_CHAR, WPARAM(*u as usize), LPARAM(1))? };
            }
            Ok(json!({"units": units.len()}))
        }

        fn cache_edit(&mut self, cmd: &Value) -> R<Value> {
            let scope = self.granted(None)?;
            let (_, el) = self.find(scope, cmd["target"].as_str().unwrap_or("101"))?;
            self.cached = Some(el);
            Ok(json!({}))
        }

        fn observe_tree(&mut self, cmd: &Value) -> R<Value> {
            let scope = self.granted(cmd["window_pid"].as_u64().map(|v| v as u32))?;
            let (_, root) = self.root(scope)?;
            let mut nodes = Vec::new();
            // SAFETY: UIA queries.
            unsafe {
                let all = root.FindAll(TreeScope_Descendants, &self.uia.CreateTrueCondition()?)?;
                let n = all.Length()?;
                for i in 0..n.min(200) {
                    let el = all.GetElement(i)?;
                    let r: RECT = el.CurrentBoundingRectangle()?;
                    nodes.push(json!({
                        "ct": el.CurrentControlType()?.0,
                        "name": el.CurrentName()?.to_string(),
                        "aid": el.CurrentAutomationId()?.to_string(),
                        "pid": el.CurrentProcessId()?,
                        "rect": [r.left, r.top, r.right, r.bottom],
                    }));
                }
            }
            Ok(json!({"count": nodes.len(), "nodes": if cmd["full"].as_bool() == Some(true) { Value::from(nodes) } else { Value::Null }}))
        }

        /// Selected-surface capture: PrintWindow of the granted window only. The
        /// pixels are hashed and dropped; nothing is written to disk.
        fn observe_pixels(&mut self, _cmd: &Value) -> R<Value> {
            let scope = self.granted(None)?;
            let top = top_window(scope)?;
            // SAFETY: GDI resources are created and released within this block.
            unsafe {
                let mut rc = RECT::default();
                GetWindowRect(top, &mut rc)?;
                let (w, h) = (rc.right - rc.left, rc.bottom - rc.top);
                if w <= 0 || h <= 0 {
                    return Err(Fail("capture_failed", "window has no area".into()));
                }
                let screen = GetDC(None);
                let mem = CreateCompatibleDC(Some(screen));
                let bmp = CreateCompatibleBitmap(screen, w, h);
                let old = SelectObject(mem, HGDIOBJ(bmp.0));
                let printed = PrintWindow(top, mem, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool();
                let mut bi = BITMAPINFO {
                    bmiHeader: BITMAPINFOHEADER {
                        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                        biWidth: w,
                        biHeight: -h,
                        biPlanes: 1,
                        biBitCount: 32,
                        biCompression: BI_RGB.0,
                        ..Default::default()
                    },
                    ..Default::default()
                };
                let mut px = vec![0u8; (w.max(0) * h.max(0) * 4) as usize];
                let lines = GetDIBits(mem, bmp, 0, h as u32, Some(px.as_mut_ptr().cast()), &mut bi, DIB_RGB_COLORS);
                SelectObject(mem, old);
                let _ = DeleteObject(HGDIOBJ(bmp.0));
                let _ = DeleteDC(mem);
                ReleaseDC(None, screen);
                if !printed || lines == 0 {
                    return Err(Fail("capture_failed", "PrintWindow or GetDIBits failed".into()));
                }
                let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
                let mut distinct_rows = 0usize;
                for row in px.chunks(w as usize * 4) {
                    if row.iter().any(|b| *b != row[0]) {
                        distinct_rows += 1;
                    }
                    for b in row {
                        hash = (hash ^ *b as u64).wrapping_mul(0x100_0000_01b3);
                    }
                }
                Ok(json!({"w": w, "h": h, "hash": format!("{hash:016x}"), "non_uniform_rows": distinct_rows}))
            }
        }

        /// Repeated set_value dispatches for the stop-under-load measurement. The
        /// dispatch time is taken before the stop check, so every dispatch that
        /// went ahead has a timestamp earlier than the stop acknowledgement.
        fn run_loop(&mut self, cmd: &Value) -> R<Value> {
            let n = cmd["n"].as_u64().unwrap_or(1000);
            let interval = std::time::Duration::from_millis(cmd["interval_ms"].as_u64().unwrap_or(2));
            let mut last = None;
            for i in 0..n {
                let t_dispatch = now_us();
                if STOP.load(Ordering::SeqCst) {
                    break;
                }
                let r = self.set_value(&json!({"target": cmd["target"], "text": format!("seq-{i}")}));
                emit(&json!({"ev": "dispatch", "seq": i, "t_dispatch": t_dispatch, "t_done": now_us(),
                    "ok": r.is_ok(), "err": r.err().map(|f| f.0)}));
                last = Some(i);
                std::thread::sleep(interval);
            }
            Ok(json!({"last_seq": last, "stopped": STOP.load(Ordering::SeqCst)}))
        }

        fn stats(&self) -> R<Value> {
            // SAFETY: queries about this process into locals.
            unsafe {
                let p = GetCurrentProcess();
                use windows::Win32::Foundation::FILETIME;
                let (mut c, mut e, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
                GetProcessTimes(p, &mut c, &mut e, &mut k, &mut u)?;
                let ft = |f: FILETIME| ((f.dwHighDateTime as u64) << 32 | f.dwLowDateTime as u64) as f64 / 10_000.0;
                let mut m = PROCESS_MEMORY_COUNTERS_EX::default();
                let cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
                let _ = K32GetProcessMemoryInfo(p, (&mut m as *mut PROCESS_MEMORY_COUNTERS_EX).cast::<PROCESS_MEMORY_COUNTERS>(), cb);
                let mb = |b: usize| b as f64 / (1024.0 * 1024.0);
                Ok(json!({"cpu_kernel_ms": ft(k), "cpu_user_ms": ft(u),
                    "working_set_mb": mb(m.WorkingSetSize), "peak_working_set_mb": mb(m.PeakWorkingSetSize),
                    "private_mb": mb(m.PrivateUsage)}))
            }
        }

        fn handle(&mut self, cmd: &Value) -> R<Value> {
            match cmd["op"].as_str().unwrap_or("") {
                "bind" => {
                    let pid = cmd["pid"].as_u64().ok_or_else(|| Fail("bad_request", "bind needs pid".into()))? as u32;
                    self.scope = Some(pid);
                    self.cached = None;
                    STOP.store(false, Ordering::SeqCst);
                    Ok(json!({"scope": pid}))
                }
                "unbind" => {
                    self.scope = None;
                    self.cached = None;
                    Ok(json!({}))
                }
                "set_value" => self.set_value(cmd),
                "invoke" => self.invoke(cmd),
                "toggle" => self.toggle(cmd),
                "post_chars" => self.post_chars(cmd),
                "cache_edit" => self.cache_edit(cmd),
                "observe_tree" => self.observe_tree(cmd),
                "observe_pixels" => self.observe_pixels(cmd),
                "run_loop" => self.run_loop(cmd),
                "stats" => self.stats(),
                other => Err(Fail("bad_request", format!("unknown op {other}"))),
            }
        }
    }

    pub fn run() -> Result<(), String> {
        // SAFETY: process-wide DPI setting before any window query.
        let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let (tx, rx) = mpsc::channel::<Value>();
        std::thread::spawn(move || {
            for line in std::io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                let Ok(v) = serde_json::from_str::<Value>(&line) else {
                    emit(&json!({"ev": "bad_line"}));
                    continue;
                };
                if v["op"] == "stop" {
                    STOP.store(true, Ordering::SeqCst);
                    emit(&json!({"ev": "stopped", "id": v["id"], "ts": now_us()}));
                    continue;
                }
                if tx.send(v).is_err() {
                    break;
                }
            }
            // The supervisor is gone: stop dispatching and leave at once.
            STOP.store(true, Ordering::SeqCst);
            std::process::exit(0);
        });

        let mut d = Driver::new().map_err(|f| f.1)?;
        emit(&json!({"ev": "ready", "pid": std::process::id(), "ts": now_us()}));
        for cmd in rx {
            if cmd["op"] == "quit" {
                break;
            }
            let before = probe();
            let t0 = now_us();
            let r = d.handle(&cmd);
            let t1 = now_us();
            let after = probe();
            let mut out = json!({"id": cmd["id"], "op": cmd["op"], "t_start": t0, "dur_us": t1 - t0,
                "fg_before": before.fg, "fg_after": after.fg,
                "cursor_moved": before.cursor != after.cursor, "clip_changed": before.clip != after.clip});
            match r {
                Ok(v) => {
                    out["ok"] = json!(true);
                    out["result"] = v;
                }
                Err(Fail(code, msg)) => {
                    out["ok"] = json!(false);
                    out["err"] = json!(code);
                    out["msg"] = json!(msg);
                }
            }
            emit(&out);
        }
        Ok(())
    }
}
