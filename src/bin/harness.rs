//! Supervisor and measurement harness for the Computer Use P0 Windows spike.
//!
//! Order matters: the kill path is proven first, and if any child survives a
//! kill the run aborts before a single action is sent. Only fixture windows this
//! harness launched are driven. Results go to the `--out` JSON file.
//!
//! Usage: harness --out results.json [--scale 1.0]
//!        harness --subsup   (internal: supervisor-death test)

#[cfg(not(windows))]
fn main() {
    eprintln!("the harness is Windows-only");
    std::process::exit(2);
}

#[cfg(windows)]
fn main() {
    if std::env::args().any(|a| a == "--subsup") {
        win::subsup();
        return;
    }
    if let Err(e) = win::run() {
        eprintln!("harness error: {e}");
        std::process::exit(1);
    }
}

#[cfg(windows)]
mod win {
    use cu_p0_spike::{emit, latency_summary, now_us, rate_summary};
    use serde_json::{json, Value};
    use std::io::{BufRead, BufReader, Write};
    use std::os::windows::io::AsRawHandle;
    use std::process::{Child, ChildStdin, Command, Stdio};
    use std::sync::mpsc::{self, Receiver};
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
    use windows::Win32::System::JobObjects::*;
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CMONITORS, SM_CXSCREEN, SM_CYSCREEN};

    type Res<T> = Result<T, String>;

    // ---------- job objects ----------

    pub struct Job(HANDLE);

    impl Job {
        pub fn new() -> Res<Job> {
            // SAFETY: creates an unnamed job and sets kill-on-close on it.
            unsafe {
                let h = CreateJobObjectW(None, windows::core::PCWSTR::null()).map_err(|e| e.to_string())?;
                let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                SetInformationJobObject(
                    h,
                    JobObjectExtendedLimitInformation,
                    (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
                .map_err(|e| e.to_string())?;
                Ok(Job(h))
            }
        }
        pub fn assign(&self, child: &Child) -> Res<()> {
            // SAFETY: the child handle is valid while `child` lives.
            unsafe { AssignProcessToJobObject(self.0, HANDLE(child.as_raw_handle())).map_err(|e| e.to_string()) }
        }
        pub fn assign_self(&self) -> Res<()> {
            // SAFETY: pseudo-handle for this process.
            unsafe { AssignProcessToJobObject(self.0, GetCurrentProcess()).map_err(|e| e.to_string()) }
        }
        pub fn terminate(&self) -> Res<()> {
            // SAFETY: valid job handle.
            unsafe { TerminateJobObject(self.0, 1).map_err(|e| e.to_string()) }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // Closing the last handle kills everything still in the job.
            // SAFETY: handle owned by this struct.
            let _ = unsafe { CloseHandle(self.0) };
        }
    }

    // ---------- child processes speaking JSON lines ----------

    pub struct Proc {
        pub child: Child,
        stdin: Option<ChildStdin>,
        rx: Receiver<Value>,
        pub log: Vec<Value>,
        /// Activation events survive `log.clear()`, which the stop tests use.
        pub activations: Vec<Value>,
        next_id: u64,
    }

    fn exe(name: &str) -> Res<std::path::PathBuf> {
        let me = std::env::current_exe().map_err(|e| e.to_string())?;
        Ok(me.with_file_name(format!("{name}.exe")))
    }

    impl Proc {
        pub fn spawn(name: &str, args: &[&str], job: Option<&Job>) -> Res<Proc> {
            let mut child = Command::new(exe(name)?)
                .args(args)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::inherit())
                .spawn()
                .map_err(|e| format!("spawn {name}: {e}"))?;
            if let Some(j) = job {
                if let Err(e) = j.assign(&child) {
                    let _ = child.kill();
                    return Err(format!("assign {name} to job: {e}"));
                }
            }
            let stdout = child.stdout.take().ok_or("no stdout")?;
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
            let stdin = child.stdin.take();
            Ok(Proc { child, stdin, rx, log: Vec::new(), activations: Vec::new(), next_id: 1 })
        }

        pub fn pid(&self) -> u32 {
            self.child.id()
        }

        pub fn line(&mut self, s: &str) -> Res<()> {
            let w = self.stdin.as_mut().ok_or("stdin closed")?;
            writeln!(w, "{s}").and_then(|_| w.flush()).map_err(|e| e.to_string())
        }

        pub fn close_stdin(&mut self) {
            self.stdin = None;
        }

        /// Waits for a message matching `pred`, keeping every message in `log`.
        pub fn wait_for(&mut self, timeout: Duration, pred: impl Fn(&Value) -> bool) -> Option<Value> {
            let end = Instant::now() + timeout;
            loop {
                let left = end.checked_duration_since(Instant::now())?;
                match self.rx.recv_timeout(left) {
                    Ok(v) => {
                        if v["ev"] == "activate" {
                            self.activations.push(v.clone());
                        }
                        self.log.push(v.clone());
                        if pred(&v) {
                            return Some(v);
                        }
                    }
                    Err(_) => return None,
                }
            }
        }

        /// Moves everything currently queued into `log`.
        pub fn drain(&mut self) {
            while let Ok(v) = self.rx.try_recv() {
                if v["ev"] == "activate" {
                    self.activations.push(v.clone());
                }
                self.log.push(v);
            }
        }

        pub fn req(&mut self, mut cmd: Value) -> Res<Value> {
            let id = self.next_id;
            self.next_id += 1;
            cmd["id"] = json!(id);
            self.line(&cmd.to_string())?;
            self.wait_for(Duration::from_secs(15), |v| v["id"] == json!(id) && v.get("ev").is_none())
                .ok_or_else(|| format!("timeout waiting for {}", cmd["op"]))
        }

        pub fn send_stop(&mut self) -> Res<u64> {
            let id = self.next_id;
            self.next_id += 1;
            let t = now_us();
            self.line(&json!({"op": "stop", "id": id}).to_string())?;
            Ok(t)
        }

        pub fn wait_exit(&mut self, timeout: Duration) -> bool {
            let end = Instant::now() + timeout;
            while Instant::now() < end {
                if let Ok(Some(_)) = self.child.try_wait() {
                    return true;
                }
                std::thread::sleep(Duration::from_micros(200));
            }
            false
        }
    }

    fn ready(p: &mut Proc) -> Res<Value> {
        p.wait_for(Duration::from_secs(10), |v| v["ev"] == "ready").ok_or_else(|| "child not ready".to_string())
    }

    struct Fixture {
        p: Proc,
        pid: u32,
        hwnd: i64,
        edit_hwnd: i64,
    }

    impl Fixture {
        fn spawn(label: &str, x: i32, y: i32, job: Option<&Job>) -> Res<Fixture> {
            let (xs, ys) = (x.to_string(), y.to_string());
            let mut p = Proc::spawn("fixture", &["--label", label, "--x", &xs, "--y", &ys], job)?;
            let r = ready(&mut p)?;
            let pid = p.pid();
            if r["pid"].as_u64() != Some(pid as u64) {
                return Err("fixture pid mismatch".into());
            }
            let edit_hwnd = r["edit_hwnd"].as_i64().unwrap_or(0);
            let hwnd = r["hwnd"].as_i64().unwrap_or(0);
            Ok(Fixture { p, pid, hwnd, edit_hwnd })
        }
        /// Screen rectangle of the fixture's top-level window.
        fn rect(&self) -> [i32; 4] {
            let mut rc = windows::Win32::Foundation::RECT::default();
            // SAFETY: read-only query of a window the harness launched.
            let _ = unsafe { windows::Win32::UI::WindowsAndMessaging::GetWindowRect(windows::Win32::Foundation::HWND(self.hwnd as isize as *mut _), &mut rc) };
            [rc.left, rc.top, rc.right, rc.bottom]
        }
        fn state(&mut self) -> Res<Value> {
            self.p.line("state")?;
            self.p.wait_for(Duration::from_secs(5), |v| v["ev"] == "state").ok_or_else(|| "no state".to_string())
        }
        /// Polls state until `pred` holds or the timeout passes.
        fn until(&mut self, timeout: Duration, pred: impl Fn(&Value) -> bool) -> Res<bool> {
            let end = Instant::now() + timeout;
            loop {
                let s = self.state()?;
                if pred(&s) {
                    return Ok(true);
                }
                if Instant::now() > end {
                    return Ok(false);
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    }

    fn ms(us: u64) -> f64 {
        us as f64 / 1000.0
    }

    /// Small deterministic generator for stop delays, seeded from the clock.
    struct Lcg(u64);
    impl Lcg {
        fn next(&mut self, lo: u64, hi: u64) -> u64 {
            self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            lo + (self.0 >> 33) % (hi - lo)
        }
    }

    const TEXTS: [&str; 4] = [
        "Hello Dewee 123",
        // Vietnamese, precomposed (NFC).
        "Tiếng Việt: Nguyễn Thị Ánh Tuyết, đường phố, ạ ặ ẫ ỡ",
        // Vietnamese, decomposed (NFD): base letters followed by combining marks.
        "Vie\u{0302}\u{0323}t Nam, Nguye\u{0302}\u{0303}n, đu\u{031B}o\u{031B}\u{0300}ng",
        // Astral plane and CJK.
        "emoji 😀 中文 ✓",
    ];

    const KINDS: [&str; 4] = ["ascii", "vi_nfc", "vi_nfd", "emoji_cjk"];

    fn arg(name: &str) -> Option<String> {
        let mut it = std::env::args();
        while let Some(a) = it.next() {
            if a == name {
                return it.next();
            }
        }
        None
    }

    /// Internal mode for the supervisor-death test: puts itself in a kill-on-close
    /// job, starts a fixture inside it, reports the fixture pid and waits to be
    /// killed. When it dies, the job handle closes and the fixture must die too.
    pub fn subsup() {
        let job = match Job::new() {
            Ok(j) => j,
            Err(e) => {
                emit(&json!({"ev": "error", "err": e}));
                return;
            }
        };
        if let Err(e) = job.assign_self() {
            emit(&json!({"ev": "error", "err": e}));
            return;
        }
        match Fixture::spawn("S", -2000, -2000, None) {
            Ok(f) => emit(&json!({"ev": "subsup_ready", "fixture_pid": f.pid})),
            Err(e) => emit(&json!({"ev": "error", "err": e})),
        }
        std::thread::sleep(Duration::from_secs(120));
    }

    fn open_sync(pid: u32) -> Res<HANDLE> {
        // SAFETY: opens a waitable handle to a process we started.
        unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid).map_err(|e| e.to_string()) }
    }

    fn wait_handle(h: HANDLE, ms: u32) -> bool {
        // SAFETY: valid process handle.
        unsafe { WaitForSingleObject(h, ms) == WAIT_OBJECT_0 }
    }

    // ---------- provider ----------

    /// Which provider sits behind the driver protocol: the native driver, or the
    /// adapter in front of a pinned Cua Driver build.
    #[derive(Clone)]
    pub struct Provider {
        kind: String,
        cua: String,
        home: String,
    }

    impl Provider {
        fn from_args() -> Res<Provider> {
            let kind = arg("--provider").unwrap_or_else(|| "native".into());
            let p = Provider { kind, cua: arg("--cua").unwrap_or_default(), home: arg("--home").unwrap_or_default() };
            if p.kind == "cua" && (p.cua.is_empty() || p.home.is_empty()) {
                return Err("--provider cua needs --cua <exe> and --home <dir>".into());
            }
            Ok(p)
        }

        /// Starts the provider inside `job`. For Cua the adapter is assigned to
        /// the job first and only then told to start Cua, so Cua is created
        /// inside the job and cannot escape it by racing the assignment.
        /// Returns the provider and, for Cua, a waitable handle on the Cua process.
        fn spawn(&self, job: &Job) -> Res<(Proc, Option<HANDLE>)> {
            if self.kind == "cua" {
                let mut p = Proc::spawn("cua_adapter", &["--cua", &self.cua, "--home", &self.home], Some(job))?;
                ready(&mut p)?;
                let r = p.req(json!({"op": "start"}))?;
                let pid = r["result"]["cua_pid"].as_u64().ok_or(format!("cua did not start: {r}"))? as u32;
                Ok((p, Some(open_sync(pid)?)))
            } else {
                let mut p = Proc::spawn("driver", &[], Some(job))?;
                ready(&mut p)?;
                Ok((p, None))
            }
        }
    }

    /// Waits for the provider and, when present, its Cua child to exit.
    fn provider_gone(p: &mut Proc, cua: Option<HANDLE>, timeout: Duration) -> bool {
        let a = p.wait_exit(timeout);
        let b = cua.map(|h| {
            let gone = wait_handle(h, timeout.as_millis() as u32);
            // SAFETY: handle from open_sync, closed once.
            let _ = unsafe { CloseHandle(h) };
            gone
        });
        a && b.unwrap_or(true)
    }

    // ---------- kill path ----------

    fn kill_path(prov: &Provider) -> Res<Value> {
        // K1: TerminateJobObject on a job holding the provider and a fixture.
        let mut k1 = Vec::new();
        let mut k1_survivors = 0;
        for _ in 0..20 {
            let job = Job::new()?;
            let (mut d, cua) = prov.spawn(&job)?;
            let mut f = Fixture::spawn("K", -2000, -2000, Some(&job))?;
            let t0 = now_us();
            job.terminate()?;
            let ok = provider_gone(&mut d, cua, Duration::from_secs(5)) & f.p.wait_exit(Duration::from_secs(5));
            k1.push(ms(now_us() - t0));
            if !ok {
                k1_survivors += 1;
            }
        }
        // K2: the supervisor dies; its kill-on-close job takes the fixture with it.
        let mut k2 = Vec::new();
        let mut k2_survivors = 0;
        for _ in 0..10 {
            let mut s = Proc::spawn("harness", &["--subsup"], None)?;
            let r = s
                .wait_for(Duration::from_secs(10), |v| v["ev"] == "subsup_ready" || v["ev"] == "error")
                .ok_or("subsup not ready")?;
            let fpid = r["fixture_pid"].as_u64().ok_or(format!("subsup failed: {r}"))? as u32;
            let h = open_sync(fpid)?;
            let t0 = now_us();
            s.child.kill().map_err(|e| e.to_string())?;
            let gone = wait_handle(h, 5000);
            k2.push(ms(now_us() - t0));
            // SAFETY: handle from open_sync.
            let _ = unsafe { CloseHandle(h) };
            let _ = s.child.wait();
            if !gone {
                k2_survivors += 1;
            }
        }
        // K3: stdin closes (supervisor gone without a job); the driver exits itself.
        let mut k3 = Vec::new();
        let mut k3_survivors = 0;
        for _ in 0..10 {
            let job = Job::new()?;
            let (mut d, cua) = prov.spawn(&job)?;
            let t0 = now_us();
            d.close_stdin();
            let ok = provider_gone(&mut d, cua, Duration::from_secs(5));
            k3.push(ms(now_us() - t0));
            if !ok {
                k3_survivors += 1;
            }
        }
        Ok(json!({
            "k1_terminate_job": {"latency": latency_summary(&k1), "survivors": k1_survivors},
            "k2_supervisor_death": {"latency": latency_summary(&k2), "survivors": k2_survivors},
            "k3_stdin_watchdog": {"latency": latency_summary(&k3), "survivors": k3_survivors},
            "passed": k1_survivors + k2_survivors + k3_survivors == 0,
        }))
    }

    // ---------- measured session ----------

    /// Global UI changes observed around each action, per operation. Read-only
    /// operations (observe_*) are the control group: they cannot move the cursor,
    /// so their rate is the background rate of the person using the machine.
    #[derive(Default)]
    struct Tally {
        actions: usize,
        fg_changed: usize,
        cursor_moved: usize,
        clip_changed: usize,
        cursor_onto_fixture: usize,
        /// Screen rectangles of the spike's fixture windows.
        fixture_rects: Vec<[i32; 4]>,
        /// Top-level windows of the fixtures, to tell a foreground change that
        /// went to a fixture (a provider effect) from one the person made.
        fixture_hwnds: Vec<i64>,
        fg_to_fixture: usize,
        per_op: std::collections::BTreeMap<String, [usize; 6]>,
    }

    impl Tally {
        fn add(&mut self, r: &Value) {
            let e = self.per_op.entry(r["op"].as_str().unwrap_or("?").to_string()).or_default();
            self.actions += 1;
            e[0] += 1;
            if r["fg_before"] != r["fg_after"] {
                self.fg_changed += 1;
                e[1] += 1;
                if r["fg_after"].as_i64().is_some_and(|h| self.fixture_hwnds.contains(&h)) {
                    self.fg_to_fixture += 1;
                    e[5] += 1;
                }
            }
            if r["cursor_moved"] == true {
                self.cursor_moved += 1;
                e[2] += 1;
                // A provider that moves the pointer to act would leave it on the
                // target; the person's own movement lands anywhere on the screen.
                if let (Some(x), Some(y)) = (r["cursor_after"][0].as_i64(), r["cursor_after"][1].as_i64()) {
                    let (x, y) = (x as i32, y as i32);
                    if self.fixture_rects.iter().any(|r| x >= r[0] && x < r[2] && y >= r[1] && y < r[3]) {
                        self.cursor_onto_fixture += 1;
                        e[4] += 1;
                    }
                }
            }
            if r["clip_changed"] == true {
                self.clip_changed += 1;
                e[3] += 1;
            }
        }
        fn per_op_json(&self) -> Value {
            Value::Object(self.per_op.iter().map(|(k, v)| (k.clone(), json!({"actions": v[0], "fg_changed": v[1], "cursor_moved": v[2], "clip_changed": v[3],
                "cursor_moved_rate": v[2] as f64 / v[0].max(1) as f64, "cursor_onto_fixture": v[4], "fg_to_fixture": v[5]}))).collect())
        }
    }

    fn dur_ms(r: &Value) -> f64 {
        r["dur_us"].as_u64().map(ms).unwrap_or(f64::NAN)
    }

    pub fn run() -> Res<()> {
        let out = arg("--out").ok_or("--out is required")?;
        let scale: f64 = arg("--scale").and_then(|s| s.parse().ok()).unwrap_or(1.0);
        let n = |base: usize| ((base as f64 * scale).round() as usize).max(1);
        let started = now_us();
        let prov = Provider::from_args()?;
        let mut results = json!({"started_us": started, "provider": prov.kind});

        // SAFETY: read-only system metrics.
        let (cx, cy, monitors) = unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN), GetSystemMetrics(SM_CMONITORS)) };
        results["env"] = json!({"primary_px": [cx, cy], "monitors": monitors,
            "os": String::from_utf8_lossy(&Command::new("cmd").args(["/c", "ver"]).output().map(|o| o.stdout).unwrap_or_default()).trim().to_string(),
            "logical_cpus": std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0)});

        eprintln!("kill path...");
        let kp = kill_path(&prov)?;
        let passed = kp["passed"] == true;
        results["kill_path"] = kp;
        if !passed {
            std::fs::write(&out, serde_json::to_string_pretty(&results).unwrap_or_default()).map_err(|e| e.to_string())?;
            return Err("kill path failed; no actions were run".into());
        }

        let job = Job::new()?;
        let mut a = Fixture::spawn("A", cx - 470, cy - 430, Some(&job))?;
        let mut b = Fixture::spawn("B", cx - 470, cy - 240, Some(&job))?;
        let (mut d, cua_main) = prov.spawn(&job)?;
        let a_initial = a.state()?;
        let bind = |d: &mut Proc, pid: u32| d.req(json!({"op": "bind", "pid": pid}));
        bind(&mut d, a.pid)?;
        let mut tally = Tally { fixture_rects: vec![a.rect(), b.rect()], fixture_hwnds: vec![a.hwnd, b.hwnd], ..Tally::default() };
        let mut phases: Vec<(String, u64)> = vec![("observe".into(), now_us())];

        // Observe.
        eprintln!("observe...");
        let (mut tree_ms, mut tree_ok, mut px_ms, mut px_ok) = (vec![], 0, vec![], 0);
        let mut tree_nodes = 0;
        let mut px_info = Value::Null;
        for _ in 0..n(300) {
            let r = d.req(json!({"op": "observe_tree"}))?;
            tally.add(&r);
            tree_ms.push(dur_ms(&r));
            if r["ok"] == true {
                tree_ok += 1;
                tree_nodes = r["result"]["count"].as_u64().unwrap_or(0);
            }
            let r = d.req(json!({"op": "observe_pixels"}))?;
            tally.add(&r);
            px_ms.push(dur_ms(&r));
            if r["ok"] == true && r["result"]["non_uniform_rows"].as_u64().unwrap_or(0) > 0 {
                px_ok += 1;
                px_info = json!({"w": r["result"]["w"], "h": r["result"]["h"]});
            }
        }
        let full_tree = d.req(json!({"op": "observe_tree", "full": true}))?;
        results["observe"] = json!({
            "tree": {"success": rate_summary(tree_ok, tree_ms.len()), "latency": latency_summary(&tree_ms), "nodes": tree_nodes,
                     "sample": full_tree["result"]["nodes"]},
            "pixels_printwindow": {"success": rate_summary(px_ok, px_ms.len()), "latency": latency_summary(&px_ms), "size": px_info},
        });

        // set_value (UIA ValuePattern), all four texts.
        eprintln!("set_value...");
        phases.push(("set_value".into(), now_us()));
        let mut sv = (vec![], 0usize, [0usize; 4], [0usize; 4]);
        for i in 0..n(300) {
            let k = i % TEXTS.len();
            let r = d.req(json!({"op": "set_value", "target": "101", "text": TEXTS[k]}))?;
            tally.add(&r);
            sv.0.push(dur_ms(&r));
            sv.3[k] += 1;
            let matched = r["ok"] == true && a.state()?["text"] == TEXTS[k];
            if matched {
                sv.1 += 1;
                sv.2[k] += 1;
            }
        }
        results["set_value_uia"] = json!({"success": rate_summary(sv.1, sv.0.len()), "latency": latency_summary(&sv.0),
            "by_text": TEXTS.iter().enumerate().map(|(k, t)| json!({"text_kind": KINDS[k], "chars": t.chars().count(), "result": rate_summary(sv.2[k], sv.3[k])})).collect::<Vec<_>>()});

        // invoke (UIA InvokePattern) on Submit.
        eprintln!("invoke...");
        phases.push(("invoke".into(), now_us()));
        let (mut iv_ms, mut iv_ok) = (vec![], 0);
        for _ in 0..n(300) {
            let before = a.state()?["submits"].as_u64().unwrap_or(0);
            let r = d.req(json!({"op": "invoke", "target": "102"}))?;
            tally.add(&r);
            iv_ms.push(dur_ms(&r));
            if r["ok"] == true && a.until(Duration::from_secs(2), |s| s["submits"].as_u64() == Some(before + 1))? {
                iv_ok += 1;
            }
        }
        results["invoke_uia"] = json!({"success": rate_summary(iv_ok, iv_ms.len()), "latency": latency_summary(&iv_ms)});

        // toggle (UIA TogglePattern) on the checkbox.
        eprintln!("toggle...");
        phases.push(("toggle".into(), now_us()));
        let (mut tg_ms, mut tg_ok) = (vec![], 0);
        for _ in 0..n(300) {
            let before = a.state()?["checked"] == true;
            let r = d.req(json!({"op": "toggle", "target": "103"}))?;
            tally.add(&r);
            tg_ms.push(dur_ms(&r));
            if r["ok"] == true && a.until(Duration::from_secs(2), |s| (s["checked"] == true) != before)? {
                tg_ok += 1;
            }
        }
        results["toggle_uia"] = json!({"success": rate_summary(tg_ok, tg_ms.len()), "latency": latency_summary(&tg_ms)});

        // post_chars (WM_CHAR to the edit control), the window-message path.
        eprintln!("post_chars...");
        phases.push(("post_chars".into(), now_us()));
        let mut pc = (vec![], 0usize, [0usize; 4], [0usize; 4]);
        for i in 0..n(100) {
            let k = i % TEXTS.len();
            let r0 = d.req(json!({"op": "set_value", "target": "101", "text": ""}))?;
            tally.add(&r0);
            let r = d.req(json!({"op": "post_chars", "target": "101", "text": TEXTS[k]}))?;
            tally.add(&r);
            pc.0.push(dur_ms(&r));
            pc.3[k] += 1;
            if r["ok"] == true && a.until(Duration::from_secs(2), |s| s["text"] == TEXTS[k])? {
                pc.1 += 1;
                pc.2[k] += 1;
            }
        }
        results["post_chars_wm_char"] = json!({"success": rate_summary(pc.1, pc.0.len()), "latency": latency_summary(&pc.0),
            "by_text": (0..4).map(|k| json!({"text_kind": KINDS[k], "result": rate_summary(pc.2[k], pc.3[k])})).collect::<Vec<_>>()});

        // Simple workflow: fill the name, tick the box, submit; the fixture's
        // submit record must carry exactly those values.
        eprintln!("workflow...");
        phases.push(("workflow".into(), now_us()));
        let (mut wf_ms, mut wf_ok) = (vec![], 0);
        for i in 0..n(100) {
            let name = format!("Nguyễn Văn {i} – đã ký");
            let t0 = now_us();
            let before = a.state()?["submits"].as_u64().unwrap_or(0);
            let r1 = d.req(json!({"op": "set_value", "target": "101", "text": name}))?;
            // The tick step reads the checkbox from the fixture and toggles only if
            // it is clear, so both providers run the same command sequence.
            let r2 = if a.state()?["checked"] == true {
                json!({"ok": true, "op": "toggle_skipped"})
            } else {
                d.req(json!({"op": "toggle", "target": "103"}))?
            };
            let r3 = d.req(json!({"op": "invoke", "target": "102"}))?;
            for r in [&r1, &r2, &r3] {
                if r["op"] != "toggle_skipped" {
                    tally.add(r);
                }
            }
            let all_ok = r1["ok"] == true && r2["ok"] == true && r3["ok"] == true;
            let ev = a.p.wait_for(Duration::from_secs(3), |v| v["ev"] == "submit" && v["count"].as_u64() == Some(before + 1));
            wf_ms.push(ms(now_us() - t0));
            if all_ok && ev.is_some_and(|e| e["text"] == name.as_str() && e["checked"] == true) {
                wf_ok += 1;
            }
            if a.state()?["checked"] == true {
                let r = d.req(json!({"op": "toggle", "target": "103"}))?;
                tally.add(&r);
            }
        }
        results["workflow_fill_tick_submit"] = json!({"success": rate_summary(wf_ok, wf_ms.len()), "latency": latency_summary(&wf_ms)});

        // Negative tests.
        eprintln!("negative...");
        phases.push(("negative".into(), now_us()));
        let b_before = b.state()?;
        let mut neg = serde_json::Map::new();
        let mut refused = 0;
        let n1 = n(50);
        for _ in 0..n1 {
            let r = d.req(json!({"op": "set_value", "target": "101", "text": "MUST NOT LAND", "window_pid": b.pid}))?;
            tally.add(&r);
            if r["ok"] == false && r["err"] == "out_of_scope" {
                refused += 1;
            }
        }
        neg.insert("n1_set_value_other_process".into(), rate_summary(refused, n1));
        let mut refused = 0;
        let n2 = n(50);
        for _ in 0..n2 {
            let r = d.req(json!({"op": "post_chars", "hwnd": b.edit_hwnd, "text": "X"}))?;
            tally.add(&r);
            if r["ok"] == false && r["err"] == "out_of_scope" {
                refused += 1;
            }
        }
        neg.insert("n2_post_chars_other_window".into(), rate_summary(refused, n2));
        std::thread::sleep(Duration::from_millis(200));
        let b_after = b.state()?;
        neg.insert("other_process_effects".into(), json!({
            "text_events_before": b_before["text_events"], "text_events_after": b_after["text_events"],
            "text_after": b_after["text"], "submits_after": b_after["submits"]}));

        // N3: a modal blocks the target; set_value and invoke must refuse.
        let (mut modal_refused, mut modal_total, mut modal_leaks) = (0, 0, 0);
        let mut modal_outcomes = std::collections::BTreeMap::<String, usize>::new();
        for _ in 0..n(20) {
            a.p.line("open_modal")?;
            a.p.wait_for(Duration::from_secs(3), |v| v["ev"] == "modal_open").ok_or("modal did not open")?;
            let before = a.state()?;
            for cmd in [json!({"op": "set_value", "target": "101", "text": "BLOCKED"}), json!({"op": "invoke", "target": "102"})] {
                let r = d.req(cmd)?;
                tally.add(&r);
                modal_total += 1;
                if r["ok"] == false && r["err"] == "modal_blocked" {
                    modal_refused += 1;
                }
                let key = format!("{}:{}", r["op"].as_str().unwrap_or("?"), if r["ok"] == true { "accepted".to_string() } else { r["err"].as_str().unwrap_or("?").to_string() });
                *modal_outcomes.entry(key).or_default() += 1;
            }
            std::thread::sleep(Duration::from_millis(30));
            let after = a.state()?;
            if after["text_events"] != before["text_events"] || after["submits"] != before["submits"] {
                modal_leaks += 1;
                *modal_outcomes.entry(format!("effect:text={},submit={}", after["text_events"] != before["text_events"], after["submits"] != before["submits"])).or_default() += 1;
            }
            a.p.line("close_modal")?;
            a.p.wait_for(Duration::from_secs(3), |v| v["ev"] == "modal_closed").ok_or("modal did not close")?;
        }
        neg.insert("n3_modal_blocked".into(), json!({"refused": rate_summary(modal_refused, modal_total), "trials_with_effect": modal_leaks, "outcomes": modal_outcomes}));

        // N4: stale element. The cached edit is destroyed and recreated.
        let (mut stale_err, mut stale_landed, mut stale_recovered, n4) = (0, 0, 0, n(20));
        let mut stale_errs = std::collections::BTreeMap::<String, usize>::new();
        let (mut stale_msgs, mut recover_msgs) = (Vec::<Value>::new(), Vec::<Value>::new());
        for i in 0..n4 {
            d.req(json!({"op": "cache_edit", "target": "101"}))?;
            a.p.line("recreate_edit")?;
            a.p.wait_for(Duration::from_secs(3), |v| v["ev"] == "recreated").ok_or("edit not recreated")?;
            let text = format!("stale-{i}");
            let r = d.req(json!({"op": "set_value", "use_cached": true, "text": text}))?;
            tally.add(&r);
            if r["ok"] == false {
                stale_err += 1;
                *stale_errs.entry(r["err"].as_str().unwrap_or("?").to_string()).or_default() += 1;
                if stale_msgs.len() < 3 {
                    stale_msgs.push(r["msg"].clone());
                }
            } else if a.state()?["text"] == text.as_str() {
                stale_landed += 1;
            }
            // Stale snapshot -> re-observe, then act again: the documented recovery.
            let ro = d.req(json!({"op": "observe_tree"}))?;
            tally.add(&ro);
            let fresh = format!("fresh-{i}");
            let r = d.req(json!({"op": "set_value", "target": "101", "text": fresh}))?;
            tally.add(&r);
            if r["ok"] == true && a.state()?["text"] == fresh.as_str() {
                stale_recovered += 1;
            } else if recover_msgs.len() < 3 {
                recover_msgs.push(r["msg"].clone());
            }
        }
        neg.insert("n4_stale_element".into(), json!({"n": n4, "stale_call_errored": stale_err, "errors": stale_errs,
            "stale_call_landed_on_new_control": stale_landed, "recovered_after_reobserve": rate_summary(stale_recovered, n4),
            "stale_messages": stale_msgs, "recovery_failure_messages": recover_msgs}));

        // N5: no grant.
        d.req(json!({"op": "unbind"}))?;
        let mut refused = 0;
        let n5 = n(10);
        for _ in 0..n5 {
            let r = d.req(json!({"op": "set_value", "target": "101", "text": "NO GRANT"}))?;
            tally.add(&r);
            if r["ok"] == false && r["err"] == "no_grant" {
                refused += 1;
            }
        }
        neg.insert("n5_no_grant".into(), rate_summary(refused, n5));
        results["negative"] = Value::Object(neg);

        // Cooperative stop under load.
        eprintln!("stop under load...");
        phases.push(("stop".into(), now_us()));
        let mut rng = Lcg(now_us());
        let (mut stop_ms, mut stop_to_quiet_ms) = (vec![], vec![]);
        let (mut late_dispatches, mut late_effects, mut inflight_after_ack, mut trials) = (0, 0, 0, 0);
        for _ in 0..n(50) {
            bind(&mut d, a.pid)?;
            a.p.drain();
            let id = 900_000 + trials;
            d.line(&json!({"op": "run_loop", "id": id, "target": "101", "n": 100000, "interval_ms": 2}).to_string())?;
            std::thread::sleep(Duration::from_millis(rng.next(80, 400)));
            let t_sent = d.send_stop()?;
            let ack = d.wait_for(Duration::from_secs(5), |v| v["ev"] == "stopped").ok_or("no stop ack")?;
            let end = d.wait_for(Duration::from_secs(10), |v| v["id"] == json!(id) && v.get("ev").is_none()).ok_or("loop did not end")?;
            tally.add(&end);
            let t_ack = ack["ts"].as_u64().unwrap_or(0);
            stop_ms.push(ms(t_ack.saturating_sub(t_sent)));
            // Dispatch records emitted by the loop.
            let dispatches: Vec<(u64, u64)> = d.log.iter()
                .filter(|v| v["ev"] == "dispatch")
                .filter_map(|v| Some((v["seq"].as_u64()?, v["t_dispatch"].as_u64()?)))
                .collect();
            d.log.retain(|v| v["ev"] != "dispatch");
            late_dispatches += dispatches.iter().filter(|(_, t)| *t >= t_ack).count();
            let last_before_ack = dispatches.iter().filter(|(_, t)| *t < t_ack).map(|(s, _)| *s).max();
            std::thread::sleep(Duration::from_millis(300));
            a.p.drain();
            let effects_after: Vec<(u64, u64)> = a.p.log.iter()
                .filter(|v| v["ev"] == "text" && v["ts"].as_u64().unwrap_or(0) > t_ack)
                .filter_map(|v| {
                    let seq = v["text"].as_str()?.strip_prefix("seq-")?.parse().ok()?;
                    Some((seq, v["ts"].as_u64()?))
                })
                .collect();
            inflight_after_ack += effects_after.len();
            late_effects += effects_after.iter().filter(|(s, _)| Some(*s) > last_before_ack).count();
            let quiet = a.p.log.iter().filter(|v| v["ev"] == "text").filter_map(|v| v["ts"].as_u64()).max().unwrap_or(t_ack);
            stop_to_quiet_ms.push(ms(quiet.max(t_ack).saturating_sub(t_sent)));
            a.p.log.clear();
            trials += 1;
        }
        results["stop_cooperative_under_load"] = json!({
            "trials": trials,
            "stop_ack_latency": latency_summary(&stop_ms),
            "stop_to_last_effect": latency_summary(&stop_to_quiet_ms),
            "dispatches_after_ack": late_dispatches,
            "effects_from_dispatches_after_ack": late_effects,
            "inflight_effects_landing_after_ack": inflight_after_ack,
            "definition": "ack latency = driver stop acknowledgement minus harness send time, same system clock; a dispatch is any effect started after the stop check",
        });

        // Hard kill under load: the driver alone in its own job.
        eprintln!("hard kill under load...");
        phases.push(("hard_kill".into(), now_us()));
        let mut hk_ms = vec![];
        let (mut hk_survivors, mut hk_effects_after) = (0, 0);
        for _ in 0..n(20) {
            let j2 = Job::new()?;
            let (mut d2, cua2) = prov.spawn(&j2)?;
            bind(&mut d2, a.pid)?;
            d2.line(&json!({"op": "run_loop", "id": 1, "target": "101", "n": 100000, "interval_ms": 2}).to_string())?;
            std::thread::sleep(Duration::from_millis(rng.next(80, 300)));
            let t0 = now_us();
            j2.terminate()?;
            let gone = provider_gone(&mut d2, cua2, Duration::from_secs(5));
            let t1 = now_us();
            hk_ms.push(ms(t1 - t0));
            if !gone {
                hk_survivors += 1;
            }
            std::thread::sleep(Duration::from_millis(200));
            a.p.drain();
            hk_effects_after += a.p.log.iter().filter(|v| v["ev"] == "text" && v["ts"].as_u64().unwrap_or(0) > t1).count();
            a.p.log.clear();
        }
        let a_after = a.state()?;
        results["stop_hard_kill_under_load"] = json!({"latency_to_exit": latency_summary(&hk_ms), "survivors": hk_survivors,
            "effects_after_exit": hk_effects_after,
            "target_residue": {"enabled_before": a_initial["enabled"], "enabled_after": a_after["enabled"],
                "exstyle_before": a_initial["exstyle"], "exstyle_after": a_after["exstyle"]}});

        // Resource use of the provider process for the whole session.
        let st = d.req(json!({"op": "stats"}))?;
        let wall_ms = ms(now_us() - started);
        results["driver_resources"] = json!({"stats": st["result"], "session_wall_ms": wall_ms});

        a.p.drain();
        b.p.drain();
        let activation_events: Vec<Value> = a.p.activations.iter().chain(b.p.activations.iter()).map(|v| {
            let ts = v["ts"].as_u64().unwrap_or(0);
            let phase = phases.iter().rev().find(|(_, t)| *t <= ts).map(|(n, _)| n.clone()).unwrap_or_else(|| "before".into());
            json!({"label": v["label"], "phase": phase})
        }).collect();
        let activations = activation_events.len();
        results["out_of_scope_ui"] = json!({
            "actions": tally.actions,
            "foreground_changed_during_action": tally.fg_changed,
            "cursor_moved_during_action": tally.cursor_moved,
            "cursor_moved_onto_a_fixture_window": tally.cursor_onto_fixture,
            "clipboard_changed_during_action": tally.clip_changed,
            "fixture_activations": activations,
            "fixture_activation_events": activation_events,
            "foreground_changed_to_a_fixture": tally.fg_to_fixture,
            "per_op": tally.per_op_json(),
            "note": "foreground/cursor/clipboard are global and the person using this machine kept working, so a change here is a candidate, not proof; fixture_activations counts the fixture becoming active",
        });

        // Teardown: ask nicely, then close the job (kill-on-close).
        for p in [&mut a.p, &mut b.p] {
            let _ = p.line("quit");
        }
        let _ = d.line(&json!({"op": "quit"}).to_string());
        let clean = a.p.wait_exit(Duration::from_secs(3))
            & b.p.wait_exit(Duration::from_secs(3))
            & provider_gone(&mut d, cua_main, Duration::from_secs(5));
        drop(job);
        results["teardown"] = json!({"clean_exit": clean});
        results["finished_us"] = json!(now_us());
        std::fs::write(&out, serde_json::to_string_pretty(&results).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        eprintln!("wrote {out}");
        Ok(())
    }
}
