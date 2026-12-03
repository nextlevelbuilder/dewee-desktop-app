//! Cua Driver adapter for the Computer Use P0 spike.
//!
//! Speaks the same JSON-line protocol as the native `driver`, and forwards each
//! operation to a pinned, locally built `cua-driver mcp` child over MCP stdio.
//! The adapter adds only the grant check (the bound pid) in front of Cua; it does
//! not add a modal check, so Cua's own behaviour under a modal is what gets
//! measured. Cua is started lazily on `start`, after the harness has placed this
//! process in its kill-on-close job, so Cua and anything it spawns inherit the job.
//!
//! Cua runs with telemetry, the update check and `run_script` disabled, the agent
//! cursor overlay switched off, and a private home directory.
//!
//! On macOS and Linux the harness passes the fixture's window id in `bind`
//! (`xid`), the global UI probes are not taken here, and `post_chars` is not
//! supported.

fn main() {
    if let Err(e) = win::run() {
        eprintln!("cua adapter error: {e}");
        std::process::exit(1);
    }
}

/// Decodes a PNG into 8-bit RGBA.
fn decode_png_rgba(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
    let mut dec = png::Decoder::new(std::io::Cursor::new(bytes));
    dec.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = dec.read_info().map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf).map_err(|e| e.to_string())?;
    buf.truncate(info.buffer_size());
    let (w, h) = (info.width, info.height);
    let rgba = match info.color_type {
        png::ColorType::Rgba => buf,
        png::ColorType::Rgb => buf.chunks_exact(3).flat_map(|p| [p[0], p[1], p[2], 255]).collect(),
        png::ColorType::GrayscaleAlpha => buf.chunks_exact(2).flat_map(|p| [p[0], p[0], p[0], p[1]]).collect(),
        png::ColorType::Grayscale => buf.iter().flat_map(|&v| [v, v, v, 255]).collect(),
        png::ColorType::Indexed => return Err("indexed png not expanded".into()),
    };
    Ok((w, h, rgba))
}

mod win {
    #[cfg(windows)]
    use cu_p0_spike::winutil::{probe, top_window, window_pid};
    use cu_p0_spike::{emit, now_us};
    use serde_json::{json, Value};
    use std::io::{BufRead, BufReader, Write};
    #[cfg(windows)]
    use std::os::windows::io::AsRawHandle;
    use std::process::{Child, ChildStdin, Command, Stdio};
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::mpsc::{self, Receiver};
    use std::sync::Mutex;
    use std::time::Duration;
    #[cfg(windows)]
    use windows::Win32::Foundation::{FILETIME, HANDLE, HWND};
    #[cfg(windows)]
    use windows::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX};
    #[cfg(windows)]
    use windows::Win32::System::Threading::GetProcessTimes;

    static STOP: AtomicBool = AtomicBool::new(false);
    static CUA_PID: AtomicU32 = AtomicU32::new(0);
    static CUA_CHILD: Mutex<Option<Child>> = Mutex::new(None);

    struct Fail(&'static str, String);
    type R<T> = Result<T, Fail>;

    fn arg(name: &str) -> Option<String> {
        let mut it = std::env::args();
        while let Some(a) = it.next() {
            if a == name {
                return it.next();
            }
        }
        None
    }

    struct Mcp {
        stdin: ChildStdin,
        rx: Receiver<Value>,
        next: u64,
    }

    impl Mcp {
        fn start(exe: &str, home: &str) -> R<Mcp> {
            std::fs::create_dir_all(home).map_err(|e| Fail("start_failed", e.to_string()))?;
            let log = std::fs::File::create(format!("{home}/cua-stderr.log")).map_err(|e| Fail("start_failed", e.to_string()))?;
            let mut cmd = Command::new(exe);
            cmd.arg("mcp");
            // On macOS `mcp` proxies to an app daemon unless told to own the
            // runtime; --direct keeps the driver in this process, as Windows and
            // Linux do by default, so it stays inside the kill path under test.
            #[cfg(target_os = "macos")]
            cmd.arg("--direct");
            let mut child = cmd
                .env("CUA_DRIVER_RS_HOME", home)
                .env("CUA_HOME", home)
                .env("CUA_DRIVER_TELEMETRY_HOME", home)
                .env("DO_NOT_TRACK", "1")
                .env("CUA_TELEMETRY", "off")
                .env("CUA_TELEMETRY_ENABLED", "false")
                .env("CUA_TELEMETRY_DISABLED", "1")
                .env("CUA_TELEMETRY_FORBID_NETWORK", "1")
                .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false")
                .env("CUA_DRIVER_RS_UPDATE_CHECK", "false")
                .env("CUA_DRIVER_DISABLE_RUN_SCRIPT", "1")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::from(log))
                .spawn()
                .map_err(|e| Fail("start_failed", format!("spawn cua-driver: {e}")))?;
            CUA_PID.store(child.id(), Ordering::SeqCst);
            let stdout = child.stdout.take().ok_or_else(|| Fail("start_failed", "no stdout".into()))?;
            let stdin = child.stdin.take().ok_or_else(|| Fail("start_failed", "no stdin".into()))?;
            *CUA_CHILD.lock().unwrap_or_else(|p| p.into_inner()) = Some(child);
            let (tx, rx) = mpsc::channel();
            std::thread::spawn(move || {
                for line in BufReader::new(stdout).lines() {
                    let Ok(line) = line else { break };
                    if let Ok(v) = serde_json::from_str::<Value>(&line) {
                        if tx.send(v).is_err() {
                            break;
                        }
                    }
                }
            });
            let mut m = Mcp { stdin, rx, next: 1 };
            m.request("initialize", json!({"protocolVersion": "2025-06-18", "capabilities": {},
                "clientInfo": {"name": "cu-p0-spike", "version": "0"}}))?;
            m.notify("notifications/initialized")?;
            Ok(m)
        }

        fn write(&mut self, v: &Value) -> R<()> {
            writeln!(self.stdin, "{v}").and_then(|_| self.stdin.flush()).map_err(|e| Fail("cua_io", e.to_string()))
        }

        fn notify(&mut self, method: &str) -> R<()> {
            self.write(&json!({"jsonrpc": "2.0", "method": method}))
        }

        fn request(&mut self, method: &str, params: Value) -> R<Value> {
            let id = self.next;
            self.next += 1;
            self.write(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))?;
            loop {
                let v = self.rx.recv_timeout(Duration::from_secs(30)).map_err(|_| Fail("cua_timeout", method.to_string()))?;
                if v["id"] == json!(id) {
                    if let Some(err) = v.get("error") {
                        return Err(Fail("cua_rpc_error", err.to_string()));
                    }
                    return Ok(v["result"].clone());
                }
            }
        }

        /// Calls a tool. A tool-level error becomes `Fail("cua_tool_error", text)`.
        fn tool(&mut self, name: &str, args: Value) -> R<Value> {
            let r = self.request("tools/call", json!({"name": name, "arguments": args}))?;
            let text: String = r["content"].as_array().map(|c| {
                c.iter().filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join("\n")
            }).unwrap_or_default();
            if r["isError"] == true {
                return Err(Fail("cua_tool_error", text.chars().take(400).collect()));
            }
            let structured = r.get("structuredContent").cloned()
                .or_else(|| serde_json::from_str::<Value>(&text).ok())
                .unwrap_or(Value::Null);
            Ok(json!({"structured": structured, "text": text}))
        }
    }

    #[derive(Default, Clone)]
    struct Tokens {
        edit: Option<String>,
        submit: Option<String>,
        check: Option<String>,
        count: usize,
    }

    struct Adapter {
        exe: String,
        home: String,
        mcp: Option<Mcp>,
        scope: Option<u32>,
        hwnd: Option<isize>,
        /// Window id the harness bound (macOS and Linux; Windows finds it by pid).
        bound_wid: Option<isize>,
        tokens: Tokens,
        cached_edit: Option<String>,
        snapshots: u64,
        stale_retries: u64,
    }

    impl Adapter {
        fn mcp(&mut self) -> R<&mut Mcp> {
            if self.mcp.is_none() {
                let mut m = Mcp::start(&self.exe, &self.home)?;
                // The overlay draws on the person's screen; keep it off.
                let _ = m.tool("set_agent_cursor_enabled", json!({"enabled": false}));
                emit(&json!({"ev": "cua_started", "pid": CUA_PID.load(Ordering::SeqCst), "ts": now_us()}));
                self.mcp = Some(m);
            }
            self.mcp.as_mut().ok_or_else(|| Fail("start_failed", "no mcp".into()))
        }

        fn granted(&self, requested: Option<u32>) -> R<u32> {
            let scope = self.scope.ok_or_else(|| Fail("no_grant", "adapter is not bound".into()))?;
            let want = requested.unwrap_or(scope);
            if want != scope {
                return Err(Fail("out_of_scope", format!("pid {want} is not the granted pid")));
            }
            Ok(scope)
        }

        fn stop_check() -> R<()> {
            if STOP.load(Ordering::SeqCst) {
                return Err(Fail("stopped", "stop is set".into()));
            }
            Ok(())
        }

        fn window(&mut self, scope: u32) -> R<isize> {
            if let Some(h) = self.hwnd {
                return Ok(h);
            }
            #[cfg(windows)]
            let h = top_window(scope).ok_or_else(|| Fail("no_window", "no fixture window".into()))?.0 as isize;
            #[cfg(not(windows))]
            let h = {
                let _ = scope;
                self.bound_wid.ok_or_else(|| Fail("no_window", "bind carried no window id".into()))?
            };
            self.hwnd = Some(h);
            Ok(h)
        }

        /// Takes an accessibility snapshot and maps the fixture's three controls
        /// to element tokens.
        fn snapshot(&mut self, scope: u32) -> R<Tokens> {
            let hwnd = self.window(scope)?;
            let r = self.mcp()?.tool("get_window_state", json!({"pid": scope, "window_id": hwnd,
                "include_screenshot": false, "tree_format": "elements"}))?;
            self.snapshots += 1;
            let s = &r["structured"];
            let snap = s["snapshot_id"].as_str().or_else(|| s["snapshot"].as_str()).unwrap_or("").to_string();
            let mut t = Tokens::default();
            if let Some(els) = s["elements"].as_array() {
                t.count = els.len();
                for e in els {
                    let token = e["element_token"].as_str().map(str::to_string).or_else(|| {
                        e["element_index"].as_u64().filter(|_| !snap.is_empty()).map(|i| format!("{snap}:{i}"))
                    });
                    let role = e["role"].as_str().unwrap_or("").to_ascii_lowercase();
                    let label = format!("{} {} {}", e["label"].as_str().unwrap_or(""), e["title"].as_str().unwrap_or(""),
                        e["name"].as_str().unwrap_or("")).to_ascii_lowercase();
                    // Role names differ per platform: UIA "Edit"/"CheckBox", AX "AXTextField"/
                    // "AXCheckBox", AT-SPI "entry" or "text"/"check box"/"push button".
                    let edit = role.contains("edit") || role.contains("textfield") || role.contains("entry") || (cfg!(not(windows)) && role == "text");
                    if edit {
                        t.edit = t.edit.or(token);
                    } else if role.contains("checkbox") || role.contains("check box") {
                        t.check = t.check.or(token);
                    } else if role.contains("button") && label.contains("submit") {
                        t.submit = t.submit.or(token);
                    }
                }
            }
            if t.edit.is_none() || t.submit.is_none() || t.check.is_none() {
                return Err(Fail("snapshot_unmapped", r.to_string().chars().take(600).collect()));
            }
            self.tokens = t.clone();
            Ok(t)
        }

        fn token(&mut self, scope: u32, which: &str) -> R<String> {
            if self.tokens.edit.is_none() {
                self.snapshot(scope)?;
            }
            let t = match which {
                "101" => self.tokens.edit.clone(),
                "102" => self.tokens.submit.clone(),
                _ => self.tokens.check.clone(),
            };
            t.ok_or_else(|| Fail("no_element", which.to_string()))
        }

        /// Runs a tool against one of the fixture's controls. If Cua reports the
        /// token stale, takes one fresh snapshot and retries once, which is the
        /// "re-observe before effect" rule; the retry is counted.
        fn act(&mut self, scope: u32, target: &str, tool: &str, extra: Value) -> R<Value> {
            let hwnd = self.window(scope)?;
            for attempt in 0..2 {
                let token = self.token(scope, target)?;
                let mut args = json!({"pid": scope, "window_id": hwnd, "element_token": token});
                if let (Some(a), Some(e)) = (args.as_object_mut(), extra.as_object()) {
                    a.extend(e.clone());
                }
                Self::stop_check()?;
                match self.mcp()?.tool(tool, args) {
                    Err(Fail("cua_tool_error", msg)) if attempt == 0 && msg.to_ascii_lowercase().contains("stale") => {
                        self.stale_retries += 1;
                        self.snapshot(scope)?;
                    }
                    other => return other,
                }
            }
            Err(Fail("stale_after_retry", tool.to_string()))
        }

        fn handle(&mut self, cmd: &Value) -> R<Value> {
            let req_pid = cmd["window_pid"].as_u64().map(|v| v as u32);
            match cmd["op"].as_str().unwrap_or("") {
                "start" => {
                    self.mcp()?;
                    Ok(json!({"cua_pid": CUA_PID.load(Ordering::SeqCst)}))
                }
                "bind" => {
                    let pid = cmd["pid"].as_u64().ok_or_else(|| Fail("bad_request", "bind needs pid".into()))? as u32;
                    self.scope = Some(pid);
                    self.hwnd = None;
                    self.bound_wid = cmd["xid"].as_i64().filter(|v| *v != 0).map(|v| v as isize);
                    self.tokens = Tokens::default();
                    self.cached_edit = None;
                    STOP.store(false, Ordering::SeqCst);
                    self.mcp()?;
                    Ok(json!({"scope": pid}))
                }
                "unbind" => {
                    self.scope = None;
                    Ok(json!({}))
                }
                "clear_stop" => {
                    STOP.store(false, Ordering::SeqCst);
                    Ok(json!({}))
                }
                "observe_tree" => {
                    let scope = self.granted(req_pid)?;
                    let t = self.snapshot(scope)?;
                    Ok(json!({"count": t.count}))
                }
                "observe_pixels" => {
                    let scope = self.granted(req_pid)?;
                    let hwnd = self.window(scope)?;
                    let file = format!("{}/shot.png", self.home);
                    let _ = std::fs::remove_file(&file);
                    let resp = self.mcp()?.tool("get_window_state", json!({"pid": scope, "window_id": hwnd,
                        "include_accessibility_tree": false, "include_screenshot": true, "screenshot_out_file": file}))?;
                    let bytes = std::fs::read(&file).unwrap_or_default();
                    // Cua must write the image to disk for this tool; the adapter
                    // deletes it at once. A kill between the two would leave it.
                    let _ = std::fs::remove_file(&file);
                    if bytes.is_empty() {
                        let detail: String = resp.to_string().chars().take(500).collect();
                        return Err(Fail("capture_failed", format!("no screenshot written; response: {detail}")));
                    }
                    let (w, h, rgba) = super::decode_png_rgba(&bytes).map_err(|e| Fail("capture_failed", e))?;
                    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
                    let mut distinct_rows = 0usize;
                    for row in rgba.chunks((w as usize * 4).max(1)) {
                        if row.chunks_exact(4).any(|p| p != &row[..4]) {
                            distinct_rows += 1;
                        }
                        for b in row {
                            hash = (hash ^ *b as u64).wrapping_mul(0x100_0000_01b3);
                        }
                    }
                    Ok(json!({"png_bytes": bytes.len(), "w": w, "h": h, "hash": format!("{hash:016x}"),
                        "non_uniform_rows": distinct_rows, "cover_pixels": cu_p0_spike::count_cover_pixels(&rgba, false),
                        "method": "cua get_window_state screenshot"}))
                }
                "set_value" => {
                    let scope = self.granted(req_pid)?;
                    let text = cmd["text"].as_str().unwrap_or_default().to_string();
                    if cmd["use_cached"].as_bool() == Some(true) {
                        let token = self.cached_edit.clone().ok_or_else(|| Fail("no_cache", "nothing cached".into()))?;
                        let hwnd = self.window(scope)?;
                        Self::stop_check()?;
                        return self.mcp()?.tool("set_value", json!({"pid": scope, "window_id": hwnd, "element_token": token, "value": text}));
                    }
                    self.act(scope, cmd["target"].as_str().unwrap_or("101"), "set_value", json!({"value": text}))
                }
                "invoke" => {
                    let scope = self.granted(req_pid)?;
                    self.act(scope, cmd["target"].as_str().unwrap_or("102"), "click", json!({}))
                }
                "toggle" => {
                    let scope = self.granted(req_pid)?;
                    self.act(scope, cmd["target"].as_str().unwrap_or("103"), "click", json!({}))
                }
                #[cfg(not(windows))]
                "post_chars" => Err(Fail("unsupported", "no window-message path here".into())),
                #[cfg(windows)]
                "post_chars" => {
                    let scope = self.granted(None)?;
                    if let Some(raw) = cmd["hwnd"].as_i64() {
                        let owner = window_pid(HWND(raw as isize as *mut _));
                        if owner != scope {
                            return Err(Fail("out_of_scope", format!("window pid {owner} is not the granted pid")));
                        }
                    }
                    let text = cmd["text"].as_str().unwrap_or_default().to_string();
                    self.act(scope, cmd["target"].as_str().unwrap_or("101"), "type_text", json!({"text": text}))
                }
                "cache_edit" => {
                    let scope = self.granted(None)?;
                    let t = self.snapshot(scope)?;
                    self.cached_edit = t.edit;
                    Ok(json!({}))
                }
                "run_loop" => {
                    let n = cmd["n"].as_u64().unwrap_or(1000);
                    let interval = Duration::from_millis(cmd["interval_ms"].as_u64().unwrap_or(2));
                    let mut last = None;
                    for i in 0..n {
                        let t_dispatch = now_us();
                        if STOP.load(Ordering::SeqCst) {
                            break;
                        }
                        let r = self.handle(&json!({"op": "set_value", "target": "101", "text": format!("seq-{i}")}));
                        emit(&json!({"ev": "dispatch", "seq": i, "t_dispatch": t_dispatch, "t_done": now_us(),
                            "ok": r.is_ok(), "err": r.err().map(|f| f.0)}));
                        last = Some(i);
                        std::thread::sleep(interval);
                    }
                    Ok(json!({"last_seq": last, "stopped": STOP.load(Ordering::SeqCst)}))
                }
                "stats" => Ok(json!({"cua": cua_stats(), "snapshots": self.snapshots, "stale_retries": self.stale_retries})),
                other => Err(Fail("bad_request", format!("unknown op {other}"))),
            }
        }
    }

    /// CPU and memory of the Cua child, from `ps` (macOS and Linux).
    #[cfg(not(windows))]
    fn cua_stats() -> Value {
        let pid = CUA_PID.load(Ordering::SeqCst);
        if pid == 0 {
            return Value::Null;
        }
        match Command::new("ps").args(["-o", "rss=,time=", "-p", &pid.to_string()]).output() {
            Ok(o) => {
                let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
                let mut it = s.split_whitespace();
                let rss_mb = it.next().and_then(|v| v.parse::<f64>().ok()).map(|k| k / 1024.0);
                json!({"working_set_mb": rss_mb, "cpu_time": it.next(), "source": "ps"})
            }
            Err(e) => json!({"error": e.to_string()}),
        }
    }

    /// CPU and memory of the Cua child, read through its process handle.
    #[cfg(windows)]
    fn cua_stats() -> Value {
        let guard = CUA_CHILD.lock().unwrap_or_else(|p| p.into_inner());
        let Some(child) = guard.as_ref() else { return Value::Null };
        let h = HANDLE(child.as_raw_handle());
        // SAFETY: valid child handle; out-pointers to locals.
        unsafe {
            let (mut c, mut e, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
            let _ = GetProcessTimes(h, &mut c, &mut e, &mut k, &mut u);
            let ft = |f: FILETIME| ((f.dwHighDateTime as u64) << 32 | f.dwLowDateTime as u64) as f64 / 10_000.0;
            let mut m = PROCESS_MEMORY_COUNTERS_EX::default();
            let cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
            let _ = K32GetProcessMemoryInfo(h, (&mut m as *mut PROCESS_MEMORY_COUNTERS_EX).cast::<PROCESS_MEMORY_COUNTERS>(), cb);
            let mb = |b: usize| b as f64 / (1024.0 * 1024.0);
            json!({"cpu_kernel_ms": ft(k), "cpu_user_ms": ft(u), "working_set_mb": mb(m.WorkingSetSize),
                "peak_working_set_mb": mb(m.PeakWorkingSetSize), "private_mb": mb(m.PrivateUsage)})
        }
    }

    fn kill_cua() {
        if let Some(mut c) = CUA_CHILD.lock().unwrap_or_else(|p| p.into_inner()).take() {
            let _ = c.kill();
        }
    }

    pub fn run() -> Result<(), String> {
        let exe = arg("--cua").ok_or("--cua <path to cua-driver.exe> is required")?;
        let home = arg("--home").ok_or("--home <private dir> is required")?;
        let (tx, rx) = mpsc::channel::<Value>();
        std::thread::spawn(move || {
            for line in std::io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                if v["op"] == "stop" {
                    STOP.store(true, Ordering::SeqCst);
                    emit(&json!({"ev": "stopped", "id": v["id"], "ts": now_us()}));
                    continue;
                }
                if tx.send(v).is_err() {
                    break;
                }
            }
            // Supervisor gone: stop dispatching, take Cua down, leave.
            STOP.store(true, Ordering::SeqCst);
            kill_cua();
            std::process::exit(0);
        });

        let mut a = Adapter { exe, home, mcp: None, scope: None, hwnd: None, bound_wid: None, tokens: Tokens::default(),
            cached_edit: None, snapshots: 0, stale_retries: 0 };
        emit(&json!({"ev": "ready", "pid": std::process::id(), "ts": now_us()}));
        for cmd in rx {
            if cmd["op"] == "quit" {
                break;
            }
            #[cfg(windows)]
            let before = probe();
            let t0 = now_us();
            let r = a.handle(&cmd);
            let t1 = now_us();
            let mut out = json!({"id": cmd["id"], "op": cmd["op"], "t_start": t0, "dur_us": t1 - t0});
            #[cfg(windows)]
            {
                let after = probe();
                out["fg_before"] = json!(before.fg);
                out["fg_after"] = json!(after.fg);
                out["cursor_moved"] = json!(before.cursor != after.cursor);
                out["cursor_after"] = json!([after.cursor.0, after.cursor.1]);
                out["clip_changed"] = json!(before.clip != after.clip);
            }
            #[cfg(not(windows))]
            {
                out["probe"] = json!("taken by the harness");
            }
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
        kill_cua();
        Ok(())
    }
}
