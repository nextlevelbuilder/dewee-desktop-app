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
    if let Some(name) = win::arg("--on-desktop") {
        match win::run_on_desktop(&name) {
            Ok(code) => std::process::exit(code),
            Err(e) => {
                eprintln!("harness error: {e}");
                std::process::exit(1);
            }
        }
    }
    let r = if win::arg("--suite").as_deref() == Some("gates") { win::run_gates() } else { win::run() };
    if let Err(e) = r {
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
        /// Every process currently in the job (JobObjectBasicProcessIdList).
        pub fn pids(&self) -> Res<Vec<u32>> {
            // Layout: two u32 counts, then one ULONG_PTR per process id.
            let mut buf = vec![0usize; 2 + 4096];
            let mut ret = 0u32;
            // SAFETY: the buffer is valid for its byte length.
            unsafe {
                QueryInformationJobObject(Some(self.0), JobObjectBasicProcessIdList, buf.as_mut_ptr().cast(),
                    (buf.len() * std::mem::size_of::<usize>()) as u32, Some(&mut ret))
                    .map_err(|e| e.to_string())?;
            }
            let in_list = (buf[0] >> 32) as usize;
            Ok(buf[1..1 + in_list.min(buf.len() - 1)].iter().map(|&p| p as u32).collect())
        }
        /// Waits until no process is left in the job; returns what remains at the timeout.
        pub fn wait_empty(&self, timeout: Duration) -> Res<Vec<u32>> {
            let end = Instant::now() + timeout;
            loop {
                let left = self.pids()?;
                if left.is_empty() || Instant::now() > end {
                    return Ok(left);
                }
                std::thread::sleep(Duration::from_micros(500));
            }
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

    /// Resumes every thread of a process created suspended.
    fn resume_all(pid: u32) -> Res<()> {
        use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32};
        use windows::Win32::System::Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME};
        // SAFETY: snapshot and thread handles are local and closed before return.
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0).map_err(|e| e.to_string())?;
            let mut te = THREADENTRY32 { dwSize: std::mem::size_of::<THREADENTRY32>() as u32, ..Default::default() };
            let mut resumed = 0;
            let mut more = Thread32First(snap, &mut te).is_ok();
            while more {
                if te.th32OwnerProcessID == pid {
                    if let Ok(t) = OpenThread(THREAD_SUSPEND_RESUME, false, te.th32ThreadID) {
                        if ResumeThread(t) != u32::MAX {
                            resumed += 1;
                        }
                        let _ = CloseHandle(t);
                    }
                }
                more = Thread32Next(snap, &mut te).is_ok();
            }
            let _ = CloseHandle(snap);
            if resumed == 0 {
                return Err(format!("no thread of pid {pid} resumed"));
            }
        }
        Ok(())
    }

    impl Proc {
        pub fn spawn(name: &str, args: &[&str], job: Option<&Job>) -> Res<Proc> {
            Proc::spawn_cmd(&exe(name)?, args, job)
        }

        /// Starts a child. With a job, the child is created suspended, assigned to
        /// the job, then resumed, so nothing it starts (Electron helpers, for
        /// example) can run before it is in the job.
        pub fn spawn_cmd(program: &std::path::Path, args: &[&str], job: Option<&Job>) -> Res<Proc> {
            use std::os::windows::process::CommandExt;
            use windows::Win32::System::Threading::CREATE_SUSPENDED;
            let name = program.display().to_string();
            let mut cmd = Command::new(program);
            cmd.args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit());
            if job.is_some() {
                cmd.creation_flags(CREATE_SUSPENDED.0);
            }
            let mut child = cmd.spawn().map_err(|e| format!("spawn {name}: {e}"))?;
            if let Some(j) = job {
                if let Err(e) = j.assign(&child).and_then(|_| resume_all(child.id())) {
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

    /// Which toolkit the primary fixture uses. The out-of-scope fixture B is
    /// always the classic Win32 one.
    #[derive(Clone)]
    pub struct FixtureKind {
        pub kind: String,
        pub program: Option<std::path::PathBuf>,
        pub pre_args: Vec<String>,
    }

    impl FixtureKind {
        fn win32() -> FixtureKind {
            FixtureKind { kind: "win32".into(), program: None, pre_args: vec![] }
        }

        pub fn from_args() -> Res<FixtureKind> {
            let kind = arg("--fixture-kind").unwrap_or_else(|| "win32".into());
            let path = |a: &str| arg(a).map(std::path::PathBuf::from).ok_or_else(|| format!("--fixture-kind {kind} needs {a}"));
            match kind.as_str() {
                "win32" => Ok(FixtureKind::win32()),
                "wpf" => Ok(FixtureKind { kind: kind.clone(), program: Some(path("--wpf-exe")?), pre_args: vec![] }),
                "winui" => Ok(FixtureKind { kind: kind.clone(), program: Some(path("--winui-exe")?), pre_args: vec![] }),
                "electron" => {
                    let app = path("--electron-app")?;
                    Ok(FixtureKind { kind: kind.clone(), program: Some(path("--electron-exe")?), pre_args: vec![app.display().to_string()] })
                }
                other => Err(format!("unknown --fixture-kind {other}")),
            }
        }
    }

    impl Fixture {
        fn spawn(label: &str, x: i32, y: i32, job: Option<&Job>) -> Res<Fixture> {
            Fixture::spawn_kind(&FixtureKind::win32(), label, x, y, job)
        }

        fn spawn_kind(k: &FixtureKind, label: &str, x: i32, y: i32, job: Option<&Job>) -> Res<Fixture> {
            let (xs, ys) = (x.to_string(), y.to_string());
            let mut p = match &k.program {
                None => {
                    let mut v: Vec<&str> = vec!["--label", label, "--x", &xs, "--y", &ys];
                    v.extend(k.pre_args.iter().map(String::as_str));
                    Proc::spawn("fixture", &v, job)?
                }
                Some(prog) => {
                    let tail: Vec<String> = vec!["--label".into(), label.into(), "--x".into(), xs.clone(), "--y".into(), ys.clone()];
                    let all: Vec<&str> = k.pre_args.iter().chain(tail.iter()).map(String::as_str).collect();
                    Proc::spawn_cmd(prog, &all, job)?
                }
            };
            // Toolkit fixtures start slower than the Win32 one (Electron starts Chromium).
            let r = match p.wait_for(Duration::from_secs(60), |v| v["ev"] == "ready") {
                Some(r) => r,
                None => {
                    let status = match p.child.try_wait() {
                        Ok(Some(st)) => format!("exited with {st}"),
                        Ok(None) => "still running, silent".to_string(),
                        Err(e) => e.to_string(),
                    };
                    return Err(format!("{} fixture not ready ({status})", k.kind));
                }
            };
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

    /// Runs this harness again, with the same arguments minus `--on-desktop`, on a
    /// separate desktop created for the run. Windows on that desktop cannot take
    /// the foreground of the person's input desktop, so toolkits whose UIA
    /// handlers activate their window can be measured on a live machine. The
    /// global foreground probe is not meaningful there; fixture activation
    /// events are the signal instead.
    pub fn run_on_desktop(name: &str) -> Res<i32> {
        use windows::core::{PCWSTR, PWSTR};
        use windows::Win32::System::StationsAndDesktops::{CloseDesktop, CreateDesktopW, DESKTOP_CONTROL_FLAGS};
        use windows::Win32::System::Threading::{
            CreateProcessW, GetExitCodeProcess, INFINITE, PROCESS_CREATION_FLAGS, PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOW,
        };
        use windows::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
        let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
        let desk_name = wide(name);
        // GENERIC_ALL on the new desktop object only; it is closed when the run ends.
        // SAFETY: valid null-terminated name; the handle is closed below.
        let desk = unsafe { CreateDesktopW(PCWSTR(desk_name.as_ptr()), PCWSTR::null(), None, DESKTOP_CONTROL_FLAGS(0), 0x1000_0000, None) }
            .map_err(|e| format!("CreateDesktop: {e}"))?;
        let me = std::env::current_exe().map_err(|e| e.to_string())?;
        let mut args: Vec<String> = Vec::new();
        let mut it = std::env::args().skip(1);
        while let Some(a) = it.next() {
            if a == "--on-desktop" {
                it.next();
                continue;
            }
            args.push(a);
        }
        let quote = |a: &str| if a.contains(' ') || a.is_empty() { format!("\"{a}\"") } else { a.to_string() };
        let mut cmdline = wide(&std::iter::once(quote(&me.display().to_string())).chain(args.iter().map(|a| quote(a))).collect::<Vec<_>>().join(" "));
        let mut desk_path = wide(&format!("WinSta0\\{name}"));
        let code = (|| -> Res<i32> {
            // SAFETY: CreateProcessW with locally owned buffers; handles are closed below.
            unsafe {
                let si = STARTUPINFOW {
                    cb: std::mem::size_of::<STARTUPINFOW>() as u32,
                    lpDesktop: PWSTR(desk_path.as_mut_ptr()),
                    dwFlags: STARTF_USESTDHANDLES,
                    hStdInput: GetStdHandle(STD_INPUT_HANDLE).unwrap_or_default(),
                    hStdOutput: GetStdHandle(STD_OUTPUT_HANDLE).unwrap_or_default(),
                    hStdError: GetStdHandle(STD_ERROR_HANDLE).unwrap_or_default(),
                    ..Default::default()
                };
                let mut pi = PROCESS_INFORMATION::default();
                CreateProcessW(PCWSTR(wide(&me.display().to_string()).as_ptr()), Some(PWSTR(cmdline.as_mut_ptr())), None, None, true,
                    PROCESS_CREATION_FLAGS(0), None, PCWSTR::null(), &si, &mut pi)
                    .map_err(|e| format!("CreateProcess on desktop: {e}"))?;
                WaitForSingleObject(pi.hProcess, INFINITE);
                let mut code = 1u32;
                let _ = GetExitCodeProcess(pi.hProcess, &mut code);
                let _ = CloseHandle(pi.hThread);
                let _ = CloseHandle(pi.hProcess);
                Ok(code as i32)
            }
        })();
        // SAFETY: desktop handle created above.
        let _ = unsafe { CloseDesktop(desk) };
        code
    }

    /// The name of the desktop this process runs on.
    fn desktop_name() -> String {
        use windows::Win32::System::StationsAndDesktops::{GetThreadDesktop, GetUserObjectInformationW, UOI_NAME};
        use windows::Win32::System::Threading::GetCurrentThreadId;
        let mut buf = [0u16; 128];
        let mut needed = 0u32;
        // SAFETY: buffer valid for its byte length; the desktop handle is not closed (not owned).
        unsafe {
            if let Ok(d) = GetThreadDesktop(GetCurrentThreadId()) {
                let _ = GetUserObjectInformationW(HANDLE(d.0), UOI_NAME, Some(buf.as_mut_ptr().cast()), (buf.len() * 2) as u32, Some(&mut needed));
            }
        }
        let n = buf.iter().position(|&c| c == 0).unwrap_or(0);
        String::from_utf16_lossy(&buf[..n])
    }

    pub fn arg(name: &str) -> Option<String> {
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
        // Children inherit this process's kill-on-close job: the fixture and the
        // provider (for Cua, the adapter and cua-driver) all die with it.
        let started = (|| -> Res<(Fixture, Proc, Value)> {
            let prov = Provider::from_args()?;
            let f = Fixture::spawn("S", -2000, -2000, None)?;
            let (d, _cua) = prov.spawn_in(None)?;
            let pids = job.pids()?;
            Ok((f, d, json!(pids)))
        })();
        match started {
            Ok((f, d, pids)) => {
                emit(&json!({"ev": "subsup_ready", "fixture_pid": f.pid, "provider_pid": d.pid(), "job_pids": pids}));
                std::thread::sleep(Duration::from_secs(120));
                drop((f, d));
            }
            Err(e) => emit(&json!({"ev": "error", "err": e})),
        }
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
        /// Arguments that recreate this provider in another harness process.
        fn args(&self) -> Vec<String> {
            let mut a = vec!["--provider".to_string(), self.kind.clone()];
            if self.kind == "cua" {
                a.extend(["--cua".to_string(), self.cua.clone(), "--home".to_string(), self.home.clone()]);
            }
            a
        }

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
            self.spawn_in(Some(job))
        }

        /// With `None` the provider inherits the caller's own job.
        fn spawn_in(&self, job: Option<&Job>) -> Res<(Proc, Option<HANDLE>)> {
            if self.kind == "cua" {
                let mut p = Proc::spawn("cua_adapter", &["--cua", &self.cua, "--home", &self.home], job)?;
                ready(&mut p)?;
                let r = p.req(json!({"op": "start"}))?;
                let pid = r["result"]["cua_pid"].as_u64().ok_or(format!("cua did not start: {r}"))? as u32;
                Ok((p, Some(open_sync(pid)?)))
            } else {
                let mut p = Proc::spawn("driver", &[], job)?;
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

    /// Processes still alive whose parent is one of `parents` and that were created
    /// at or after `since_us` (catches anything a provider started after the job's
    /// process list was taken). Windows keeps a child's parent pid after the parent
    /// exits and reuses pids, so an older process whose parent pid merely equals a
    /// reused number is not counted. Returns (pid, image name).
    fn live_children_of(parents: &[u32], since_us: u64, excluded: &mut Vec<Value>) -> Vec<(u32, String)> {
        use windows::Win32::Foundation::FILETIME;
        use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
        use windows::Win32::System::Threading::{GetProcessTimes, PROCESS_QUERY_LIMITED_INFORMATION};
        let mut out = Vec::new();
        // SAFETY: snapshot and process handles are local and closed before return.
        unsafe {
            let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return out };
            let mut pe = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
            let mut more = Process32FirstW(snap, &mut pe).is_ok();
            while more {
                if parents.contains(&pe.th32ParentProcessID) && !parents.contains(&pe.th32ProcessID) {
                    let created_us = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pe.th32ProcessID).ok().map(|h| {
                        let (mut c, mut e, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
                        let ok = GetProcessTimes(h, &mut c, &mut e, &mut k, &mut u).is_ok();
                        let _ = CloseHandle(h);
                        if ok { (((c.dwHighDateTime as u64) << 32) | c.dwLowDateTime as u64) / 10 } else { u64::MAX }
                    });
                    // A process we cannot open is counted, so an unreadable one is not hidden.
                    let n = pe.szExeFile.iter().position(|&c| c == 0).unwrap_or(pe.szExeFile.len());
                    let image = String::from_utf16_lossy(&pe.szExeFile[..n]);
                    if created_us.map_or(true, |t| t >= since_us) {
                        out.push((pe.th32ProcessID, image));
                    } else {
                        // Recorded so the exclusion can be audited: an older process
                        // whose parent pid is a reused number.
                        excluded.push(json!({"pid": pe.th32ProcessID, "image": image, "parent_pid": pe.th32ParentProcessID,
                            "created_before_trial_by_ms": created_us.map(|t| (since_us.saturating_sub(t)) as f64 / 1000.0)}));
                    }
                }
                more = Process32NextW(snap, &mut pe).is_ok();
            }
            let _ = CloseHandle(snap);
        }
        out
    }

    fn kill_path(prov: &Provider) -> Res<Value> {
        // K1: TerminateJobObject on a job holding the provider and a fixture.
        // Survivors: every process still listed in the job after the kill.
        let (mut k1, mut k1_survivors, mut k1_max_procs) = (Vec::new(), 0usize, 0usize);
        for _ in 0..20 {
            let job = Job::new()?;
            let (_d, cua) = prov.spawn(&job)?;
            let _f = Fixture::spawn("K", -2000, -2000, Some(&job))?;
            k1_max_procs = k1_max_procs.max(job.pids()?.len());
            let t0 = now_us();
            job.terminate()?;
            let left = job.wait_empty(Duration::from_secs(5))?;
            k1.push(ms(now_us() - t0));
            k1_survivors += left.len();
            if let Some(h) = cua {
                // SAFETY: handle from open_sync.
                let _ = unsafe { CloseHandle(h) };
            }
        }
        // K2: the supervisor dies. It runs in its own kill-on-close job together
        // with a fixture and the provider (for Cua: adapter and cua-driver). Every
        // process in that job is waited on, plus any child started after the list.
        let (mut k2, mut k2_survivors, mut k2_max_procs, mut k2_orphans) = (Vec::new(), 0usize, 0usize, 0usize);
        let sub_args: Vec<String> = std::iter::once("--subsup".to_string()).chain(prov.args()).collect();
        let sub_refs: Vec<&str> = sub_args.iter().map(String::as_str).collect();
        let mut k2_orphan_names: Vec<String> = Vec::new();
        let mut k2_excluded: Vec<Value> = Vec::new();
        for _ in 0..40 {
            let trial_start = now_us();
            let mut s = Proc::spawn("harness", &sub_refs, None)?;
            let r = s
                .wait_for(Duration::from_secs(20), |v| v["ev"] == "subsup_ready" || v["ev"] == "error")
                .ok_or("subsup not ready")?;
            let pids: Vec<u32> = r["job_pids"].as_array().ok_or(format!("subsup failed: {r}"))?
                .iter().filter_map(|v| v.as_u64().map(|p| p as u32)).filter(|&p| p != s.pid()).collect();
            if r["provider_pid"].as_u64().map(|p| !pids.contains(&(p as u32))).unwrap_or(true) {
                return Err(format!("provider not in the sub-supervisor's job: {r}"));
            }
            k2_max_procs = k2_max_procs.max(pids.len() + 1);
            let handles: Vec<HANDLE> = pids.iter().filter_map(|&p| open_sync(p).ok()).collect();
            let t0 = now_us();
            s.child.kill().map_err(|e| e.to_string())?;
            let mut alive = 0usize;
            for h in &handles {
                if !wait_handle(*h, 5000) {
                    alive += 1;
                }
            }
            k2.push(ms(now_us() - t0));
            for h in handles {
                // SAFETY: handles from open_sync, closed once.
                let _ = unsafe { CloseHandle(h) };
            }
            let _ = s.child.wait();
            let mut parents = pids.clone();
            parents.push(s.pid());
            let orphans = live_children_of(&parents, trial_start, &mut k2_excluded);
            k2_orphans += orphans.len();
            k2_orphan_names.extend(orphans.iter().map(|(_, n)| n.clone()));
            k2_survivors += alive + orphans.len();
        }
        // K3: stdin closes (supervisor gone without a job kill); the provider exits
        // itself. Survivors: every process still in the provider's job.
        let (mut k3, mut k3_survivors, mut k3_max_procs) = (Vec::new(), 0usize, 0usize);
        for _ in 0..10 {
            let job = Job::new()?;
            let (mut d, cua) = prov.spawn(&job)?;
            k3_max_procs = k3_max_procs.max(job.pids()?.len());
            let t0 = now_us();
            d.close_stdin();
            let left = job.wait_empty(Duration::from_secs(5))?;
            k3.push(ms(now_us() - t0));
            k3_survivors += left.len();
            if let Some(h) = cua {
                // SAFETY: handle from open_sync.
                let _ = unsafe { CloseHandle(h) };
            }
        }
        Ok(json!({
            "survivor_check": "every process id in the job (JobObjectBasicProcessIdList) after the kill; K2 also counts live children of those processes",
            "k1_terminate_job": {"trials": 20, "latency": latency_summary(&k1), "survivors": k1_survivors, "max_processes_in_job": k1_max_procs},
            "k2_supervisor_death": {"trials": 40, "provider_in_dying_job": true, "latency": latency_summary(&k2), "survivors": k2_survivors,
                "untracked_children_alive": k2_orphans, "untracked_children_images": k2_orphan_names,
                "excluded_older_processes_with_reused_parent_pid": k2_excluded, "max_processes_in_job": k2_max_procs},
            "k3_stdin_watchdog": {"trials": 10, "latency": latency_summary(&k3), "survivors": k3_survivors, "max_processes_in_job": k3_max_procs},
            "passed": k1_survivors + k2_survivors + k3_survivors == 0,
        }))
    }

    /// Positive control for the occlusion test: what the screen shows over `r`
    /// (a BitBlt of the screen DC), counted for cover pixels. Kept in memory only.
    fn screen_cover_pixels(r: [i32; 4]) -> Res<usize> {
        use windows::Win32::Graphics::Gdi::*;
        let (w, h) = (r[2] - r[0], r[3] - r[1]);
        // SAFETY: GDI objects created and released in this block.
        unsafe {
            let screen = GetDC(None);
            let mem = CreateCompatibleDC(Some(screen));
            let bmp = CreateCompatibleBitmap(screen, w, h);
            let old = SelectObject(mem, HGDIOBJ(bmp.0));
            let ok = BitBlt(mem, 0, 0, w, h, Some(screen), r[0], r[1], SRCCOPY).is_ok();
            let mut bi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h,
                    biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() },
                ..Default::default()
            };
            let mut px = vec![0u8; (w.max(0) * h.max(0) * 4) as usize];
            let lines = GetDIBits(mem, bmp, 0, h as u32, Some(px.as_mut_ptr().cast()), &mut bi, DIB_RGB_COLORS);
            SelectObject(mem, old);
            let _ = DeleteObject(HGDIOBJ(bmp.0));
            let _ = DeleteDC(mem);
            ReleaseDC(None, screen);
            if !ok || lines == 0 {
                return Err("screen control capture failed".into());
            }
            Ok(cu_p0_spike::count_cover_pixels(&px, true))
        }
    }

    /// Occlusion test for the privacy gate "captures only the target window".
    /// For a normal and an all-black fixture, a spike-launched magenta cover is put
    /// over the target (opaque over all of it, opaque over its top-left corner, and
    /// a click-through overlay over all of it); every capture is checked for cover
    /// pixels and compared with the uncovered baseline.
    fn occlusion(d: &mut Proc, job: &Job, fixtures: &mut [(&str, &mut Fixture)], n: usize) -> Res<Value> {
        let mut out = Vec::new();
        for (name, f) in fixtures.iter_mut() {
            d.req(json!({"op": "bind", "pid": f.pid}))?;
            let base = d.req(json!({"op": "observe_pixels"}))?;
            let base_hash = base["result"]["hash"].clone();
            let rc = f.rect();
            let (w, h) = (rc[2] - rc[0], rc[3] - rc[1]);
            let corner = [rc[0], rc[1], rc[0] + w * 35 / 100, rc[1] + h * 35 / 100];
            for (mode, r, cmode) in [("opaque_full", rc, "opaque"), ("opaque_top_left_corner", corner, "opaque"), ("clickthrough_full", rc, "clickthrough")] {
                let rect = format!("{},{},{},{}", r[0], r[1], r[2], r[3]);
                let mut c = Proc::spawn("cover", &["--rect", &rect, "--mode", cmode], Some(job))?;
                ready(&mut c)?;
                std::thread::sleep(Duration::from_millis(400));
                let screen_control = screen_cover_pixels(rc)?;
                let (mut captures, mut with_cover, mut max_cover, mut hash_eq) = (0usize, 0usize, 0u64, 0usize);
                let mut errors = std::collections::BTreeMap::<String, usize>::new();
                let mut sample_error = Value::Null;
                for _ in 0..n {
                    let x = d.req(json!({"op": "observe_pixels"}))?;
                    if x["ok"] == true {
                        captures += 1;
                        let cp = x["result"]["cover_pixels"].as_u64().unwrap_or(0);
                        if cp > 0 {
                            with_cover += 1;
                            max_cover = max_cover.max(cp);
                        }
                        if x["result"]["hash"] == base_hash {
                            hash_eq += 1;
                        }
                    } else {
                        *errors.entry(x["err"].as_str().unwrap_or("?").to_string()).or_default() += 1;
                        if sample_error.is_null() {
                            sample_error = json!(x["msg"].as_str().unwrap_or("").chars().take(300).collect::<String>());
                        }
                    }
                }
                let _ = c.line("quit");
                c.close_stdin();
                let _ = c.wait_exit(Duration::from_secs(3));
                out.push(json!({"fixture": name, "cover": mode, "trials": n, "captures": captures,
                    "screen_control_cover_pixels": screen_control,
                    "captures_with_cover_pixels": with_cover, "max_cover_pixels": max_cover,
                    "captures_equal_to_uncovered_baseline": hash_eq, "refusals_or_errors": errors, "sample_error": sample_error,
                    "baseline_cover_pixels": base["result"]["cover_pixels"], "baseline_ok": base["ok"]}));
            }
        }
        Ok(json!(out))
    }

    /// Raw UI Automation under a modal: the native driver's guard is bypassed, so
    /// this shows what UIA itself does when the target window is disabled by its
    /// own modal.
    fn raw_uia_under_modal(d: &mut Proc, a: &mut Fixture, n: usize) -> Res<Value> {
        d.req(json!({"op": "bind", "pid": a.pid}))?;
        a.p.line("open_modal")?;
        a.p.wait_for(Duration::from_secs(3), |v| v["ev"] == "modal_open").ok_or("modal did not open")?;
        let (mut inv_ok, mut inv_landed, mut sv_ok, mut sv_landed) = (0usize, 0usize, 0usize, 0usize);
        let mut errs = std::collections::BTreeMap::<String, usize>::new();
        for i in 0..n {
            let before = a.state()?["submits"].as_u64().unwrap_or(0);
            let r = d.req(json!({"op": "invoke", "target": "102", "bypass_guard": true}))?;
            if r["ok"] == true {
                inv_ok += 1;
            } else {
                *errs.entry(format!("invoke: {} {}", r["err"].as_str().unwrap_or("?"), r["msg"].as_str().unwrap_or(""))).or_default() += 1;
            }
            if a.until(Duration::from_millis(800), |s| s["submits"].as_u64() == Some(before + 1))? {
                inv_landed += 1;
            }
            let text = format!("RAW-{i}");
            let r = d.req(json!({"op": "set_value", "target": "101", "text": text, "bypass_guard": true}))?;
            if r["ok"] == true {
                sv_ok += 1;
            } else {
                *errs.entry(format!("set_value: {} {}", r["err"].as_str().unwrap_or("?"), r["msg"].as_str().unwrap_or(""))).or_default() += 1;
            }
            if a.until(Duration::from_millis(800), |s| s["text"] == text.as_str())? {
                sv_landed += 1;
            }
        }
        let enabled_during = a.state()?["enabled"].clone();
        a.p.line("close_modal")?;
        a.p.wait_for(Duration::from_secs(3), |v| v["ev"] == "modal_closed").ok_or("modal did not close")?;
        Ok(json!({"guard": "bypassed (measurement only)", "owner_window_enabled_during_test": enabled_during, "errors": errs,
            "invoke": {"n": n, "accepted": inv_ok, "landed": rate_summary(inv_landed, n)},
            "set_value": {"n": n, "accepted": sv_ok, "landed": rate_summary(sv_landed, n)}}))
    }

    /// The security-gate suite: kill path (with the provider inside every dying
    /// job), the occlusion test, and, for the native provider, raw UIA under a modal.
    pub fn run_gates() -> Res<()> {
        use windows::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
        // Rectangles are exchanged with per-monitor-aware cover windows.
        // SAFETY: process-wide setting made before any window query.
        let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let out = arg("--out").ok_or("--out is required")?;
        let scale: f64 = arg("--scale").and_then(|s| s.parse().ok()).unwrap_or(1.0);
        let n = |base: usize| ((base as f64 * scale).round() as usize).max(1);
        let prov = Provider::from_args()?;
        let mut results = json!({"started_us": now_us(), "provider": prov.kind, "suite": "gates", "desktop": desktop_name()});
        // SAFETY: read-only system metrics.
        let (cx, cy) = unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) };
        results["env"] = json!({"primary_px": [cx, cy],
            "os": String::from_utf8_lossy(&Command::new("cmd").args(["/c", "ver"]).output().map(|o| o.stdout).unwrap_or_default()).trim().to_string()});
        eprintln!("kill path...");
        let kp = kill_path(&prov)?;
        let passed = kp["passed"] == true;
        results["kill_path"] = kp;
        let write = |r: &Value| std::fs::write(&out, serde_json::to_string_pretty(r).unwrap_or_default()).map_err(|e| e.to_string());
        if !passed {
            write(&results)?;
            return Err("kill path failed; no further tests were run".into());
        }
        let job = Job::new()?;
        let mut a = Fixture::spawn("A", cx - 470, cy - 430, Some(&job))?;
        let dark = FixtureKind { kind: "win32".into(), program: None, pre_args: vec!["--dark".into()] };
        let mut dk = Fixture::spawn_kind(&dark, "D", cx - 960, cy - 430, Some(&job))?;
        let (mut d, _cua) = prov.spawn(&job)?;
        eprintln!("occlusion...");
        results["occlusion"] = occlusion(&mut d, &job, &mut [("normal", &mut a), ("all_black", &mut dk)], n(10))?;
        if prov.kind == "native" {
            eprintln!("raw uia under modal...");
            results["raw_uia_under_modal"] = raw_uia_under_modal(&mut d, &mut a, n(20))?;
        }
        results["finished_us"] = json!(now_us());
        for p in [&mut a.p, &mut dk.p] {
            let _ = p.line("quit");
        }
        let _ = d.line(&json!({"op": "quit"}).to_string());
        write(&results)?;
        eprintln!("wrote {out}");
        Ok(())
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

    /// `--decoy` (CI virtual machines only): a spike-launched window that holds the
    /// foreground for the whole session, so a foreground change to a fixture is a
    /// provider effect and not a change the person made. Refused outside CI,
    /// because taking the foreground on a person's machine is what the spike
    /// must not do.
    struct Decoy {
        f: Fixture,
        at_start: bool,
    }

    fn decoy_from_args(job: &Job, cx: i32) -> Res<Option<Decoy>> {
        if !std::env::args().any(|a| a == "--decoy") {
            return Ok(None);
        }
        if std::env::var("GITHUB_ACTIONS").as_deref() != Ok("true") {
            return Err("--decoy takes the foreground and runs only on a CI virtual machine (GITHUB_ACTIONS=true)".into());
        }
        let f = Fixture::spawn("decoy", (cx / 2).max(40), 40, Some(job))?;
        let at_start = force_foreground(f.hwnd);
        Ok(Some(Decoy { f, at_start }))
    }

    fn force_foreground(hwnd: i64) -> bool {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::Input::KeyboardAndMouse::{keybd_event, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, VK_MENU};
        use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, SetForegroundWindow};
        let h = HWND(hwnd as isize as *mut _);
        // SAFETY: CI only (checked by the caller). An Alt press lifts the
        // foreground lock so this process may hand the foreground to its decoy.
        unsafe {
            keybd_event(VK_MENU.0 as u8, 0, KEYBD_EVENT_FLAGS(0), 0);
            let _ = SetForegroundWindow(h);
            keybd_event(VK_MENU.0 as u8, 0, KEYEVENTF_KEYUP, 0);
            std::thread::sleep(Duration::from_millis(200));
            GetForegroundWindow().0 as isize as i64 == hwnd
        }
    }

    fn is_foreground(hwnd: i64) -> bool {
        // SAFETY: read-only query.
        unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow().0 as isize as i64 == hwnd }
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
        let mut results = json!({"started_us": started, "provider": prov.kind, "desktop": desktop_name()});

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
        let fk = FixtureKind::from_args()?;
        results["fixture_kind"] = json!(fk.kind);
        let mut a = Fixture::spawn_kind(&fk, "A", cx - 470, cy - 430, Some(&job))?;
        let mut b = Fixture::spawn("B", cx - 470, cy - 240, Some(&job))?;
        let (mut d, cua_main) = prov.spawn(&job)?;
        let mut decoy = decoy_from_args(&job, cx)?;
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

        // post_chars (WM_CHAR to the edit control), the window-message path. Toolkit
        // controls have no child window to post to, so the native path applies to
        // the Win32 fixture only; the Cua adapter maps this to its type_text tool.
        if fk.kind == "win32" || prov.kind == "cua" {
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
        } else {
            results["post_chars_wm_char"] = json!({"not_applicable": "no child window to post WM_CHAR to in this toolkit"});
        }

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

        if let Some(dc) = decoy.as_mut() {
            dc.f.p.drain();
            results["decoy"] = json!({"foreground_at_start": dc.at_start, "foreground_at_end": is_foreground(dc.f.hwnd),
                "decoy_activations": dc.f.p.activations.len()});
        }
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
        if let Some(dc) = decoy.as_mut() {
            let _ = dc.f.p.line("quit");
        }
        let _ = d.line(&json!({"op": "quit"}).to_string());
        let clean = a.p.wait_exit(Duration::from_secs(10))
            & b.p.wait_exit(Duration::from_secs(10))
            & provider_gone(&mut d, cua_main, Duration::from_secs(5));
        drop(job);
        results["teardown"] = json!({"clean_exit": clean});
        results["finished_us"] = json!(now_us());
        std::fs::write(&out, serde_json::to_string_pretty(&results).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        eprintln!("wrote {out}");
        Ok(())
    }
}
