//! How soon a revoke stops real input on a Windows desktop: the broker with the Windows
//! provider types into a window of this test, and the grant is revoked while it types, by
//! the Gateway (`computer.grant.revoked`) or by the person in the app (the host's `stop`
//! line for one grant), with the processors idle and busy. Measured to the last text sent,
//! to the command returned and to the Gateway having the command's answer, each held to the
//! stop's limit of 250 ms at the 95th percentile. The relay looks for queued messages as
//! seldom as the app's does.
//!
//! It types on this computer's desktop and takes its stop hotkey, so it runs only with
//! `DEWEE_SELFTEST=1`, on a desktop nobody is using. `DEWEE_SELFTEST_TRIALS` sets the trials
//! of each case (40) and `DEWEE_SELFTEST_REPORT` a file for the table.

use super::*;
use dewee_provider_windows::win::{run_until, wait_idle, FixtureWindow, System};
use dewee_provider_windows::{Backend, InputEvent, OwnProcesses, WinProvider};
use std::fmt::Write as _;
use std::process::{Child, Command, Stdio};

const LIMIT_MS: f64 = 250.0;

/// What the provider has sent in the trial now running.
#[derive(Default)]
struct Sent {
    last_text: Option<Instant>,
    underway: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Path {
    Gateway,
    App,
}

impl Path {
    fn name(self) -> &'static str {
        match self {
            Self::Gateway => "Gateway revoke",
            Self::App => "stop of the grant in the app",
        }
    }
}

#[derive(Default)]
struct Case {
    finished_first: usize,
    to_last_text: Vec<f64>,
    to_returned: Vec<f64>,
    to_answer: Vec<f64>,
    parts: Parts,
}

/// Where a revoke's time went, for the trials revoked mid-action. Nothing is judged by
/// these: they tell a slow broker from a test that looked late.
#[derive(Default)]
struct Parts {
    /// From the last text sent to the broker having told the host the command ended.
    text_to_told: Vec<f64>,
    /// From then to the Gateway here having the answer: the relay's share, and this
    /// test's own delay in reading it.
    told_to_answer: Vec<f64>,
    /// From then to this test having seen the host told: its own delay alone.
    told_to_seen: Vec<f64>,
    /// The longest this test's watching thread went between two looks.
    watcher_gap: Vec<f64>,
}

/// The milliseconds from `from` to `to`, negative when `to` came first.
fn between_ms(from: Instant, to: Instant) -> f64 {
    let forward = to.saturating_duration_since(from);
    let backward = from.saturating_duration_since(to);
    (forward.as_secs_f64() - backward.as_secs_f64()) * 1e3
}

/// The nearest-rank percentile `p` of `samples`.
fn percentile(samples: &[f64], p: f64) -> Option<f64> {
    let mut sorted = samples.to_vec();
    sorted.sort_by(f64::total_cmp);
    let rank = ((p / 100.0) * sorted.len() as f64).ceil() as usize;
    sorted.get(rank.saturating_sub(1)).copied()
}

fn cells(samples: &[f64]) -> String {
    let cell = |p| percentile(samples, p).map_or("-".into(), |v| format!("{v:.1}"));
    format!("{} / {} / {}", cell(50.0), cell(95.0), cell(100.0))
}

/// How long this system takes to end a wait as short as the relay's while a command runs:
/// a read of a silent socket with the relay's time-out, which is when the relay next looks
/// for a queued answer, and a sleep of the same length. p50 / p95 / max, ms.
fn waits() -> (String, String) {
    let wait = RelayOptions::default().poll_running;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("a loopback port");
    let mut silent = std::net::TcpStream::connect(listener.local_addr().expect("its address"))
        .expect("a loopback connection");
    let _other = listener.accept().expect("the other end");
    silent.set_read_timeout(Some(wait)).expect("a time-out");
    let (mut reads, mut sleeps) = (Vec::new(), Vec::new());
    for _ in 0..40 {
        let from = Instant::now();
        let read = std::io::Read::read(&mut silent, &mut [0u8; 1]);
        assert!(read.is_err(), "nothing was sent: {read:?}");
        reads.push(from.elapsed().as_secs_f64() * 1e3);
        let from = Instant::now();
        std::thread::sleep(wait);
        sleeps.push(from.elapsed().as_secs_f64() * 1e3);
    }
    (cells(&reads), cells(&sleeps))
}

/// Set on a process of this test binary that only keeps a processor busy.
const BURN: &str = "DEWEE_REVOKE_BURN";

/// Processes spinning on every processor, two each, until dropped: the load the stop latency
/// is measured under. Each is this test binary running [`burns_when_asked`].
struct Load(Vec<Child>);

impl Load {
    fn start() -> Self {
        let test = std::env::current_exe().expect("this test binary");
        let cores = std::thread::available_parallelism().map_or(2, |n| n.get());
        let burners = (0..cores * 2)
            .map(|_| {
                Command::new(&test)
                    .args(["--exact", "windows_revoke::burns_when_asked", "--nocapture"])
                    .env(BURN, "1")
                    .stdin(Stdio::piped())
                    .stdout(Stdio::null())
                    .spawn()
                    .expect("a busy process")
            })
            .collect();
        // Let them all reach full speed.
        std::thread::sleep(Duration::from_millis(500));
        Self(burners)
    }
}

impl Drop for Load {
    fn drop(&mut self) {
        for burner in &mut self.0 {
            let _ = burner.kill();
            let _ = burner.wait();
        }
    }
}

/// Spins when [`Load`] started this process, until it is killed or whoever started it ends.
/// Does nothing as a test.
#[test]
fn burns_when_asked() {
    if std::env::var_os(BURN).is_none() {
        return;
    }
    std::thread::spawn(|| {
        let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
        std::process::exit(0);
    });
    let mut x = 0u64;
    loop {
        x = std::hint::black_box(x.wrapping_mul(31).wrapping_add(1));
    }
}

fn lock(sent: &Mutex<Sent>) -> std::sync::MutexGuard<'_, Sent> {
    sent.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The broker as the binary builds it on Windows, telling `sent` of the text it sends.
fn broker(sent: Arc<Mutex<Sent>>) -> Broker {
    Broker::polled(
        (
            RelayOptions::default().poll,
            RelayOptions::default().poll_running,
        ),
        "windows",
        // This Gateway answers heartbeats only between the test's own waits on the window,
        // which take seconds with the processors busy.
        Duration::from_secs(20),
        (Duration::from_millis(50), Duration::from_millis(200)),
        Clock::system(),
        None,
        move |setup| {
            let mut system = System::new();
            system.observe_sends(move |event| {
                if matches!(event, InputEvent::Unicode { .. }) {
                    let mut sent = lock(&sent);
                    sent.last_text = Some(Instant::now());
                    sent.underway = true;
                }
            });
            let switch = setup.switch.clone();
            let hotkey = system
                .register_stop_hotkey(move || switch.trip())
                .map_err(|e| e.to_string())?;
            // Registered for as long as this test process runs.
            std::mem::forget(hotkey);
            // The window it types into is this process's own, and it is not the broker.
            Ok(WinProvider::new(system)
                .own_processes(OwnProcesses::new(&[]))
                .interrupt_on(setup.switch.interrupt_lane()))
        },
    )
}

/// The Gateway's side and the host's, on a thread of their own.
struct Drive {
    broker: Broker,
    peer: Peer,
    host: Sender<Value>,
    sent: Arc<Mutex<Sent>>,
    fixture: FixtureWindow,
    window: String,
    trials: u32,
    /// Spreads the revokes over the action.
    seed: u64,
}

impl Drive {
    fn between(&mut self, from: u64, to: u64) -> u64 {
        self.seed ^= self.seed << 13;
        self.seed ^= self.seed >> 7;
        self.seed ^= self.seed << 17;
        from + self.seed % (to - from + 1)
    }

    fn command(id: &str, grant_id: &str, action: &str, args: Value) -> Value {
        command(id, grant_id, "control", action, args, EPOCH, GENERATION)
    }

    /// How much the broker has written to the host so far.
    fn written(&self) -> usize {
        self.broker.out.0.lock().unwrap().len()
    }

    /// When the broker finished the first line since `from` that `is` picks.
    fn wrote_at(&self, from: usize, is: impl Fn(&Value) -> bool) -> Option<Instant> {
        let end = {
            let out = self.broker.out.0.lock().unwrap();
            let mut end = from;
            out[from..]
                .split_inclusive(|b| *b == b'\n')
                .find_map(|line| {
                    end += line.len();
                    let value = serde_json::from_slice(line).ok()?;
                    is(&value).then_some(end)
                })?
        };
        let lines = self.broker.out.1.lock().unwrap();
        lines.iter().find(|(len, _)| *len >= end).map(|(_, at)| *at)
    }

    /// The whole lines the broker has written to the host since `from`.
    fn told_since(&self, from: usize) -> Vec<Value> {
        let out = self.broker.out.0.lock().unwrap();
        String::from_utf8_lossy(&out[from..])
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect()
    }

    /// A new grant, the window focused, a long text being typed, and the grant revoked at a
    /// random moment of it.
    fn trial(&mut self, path: Path, case: &mut Case) {
        self.trials += 1;
        let n = self.trials;
        let grant_id = grant(
            &mut self.broker,
            &mut self.peer,
            n,
            "control",
            json!(["windows.focus", "keyboard.type"]),
            GENERATION,
        );
        let mut focus = Self::command(
            &format!("focus-{n}"),
            &grant_id,
            "windows.focus",
            json!({"window_id": self.window}),
        );
        // A window action names its window as its target too.
        focus["target_id"] = json!(format!("window:{}", self.window));
        let focused = run_command(&mut self.peer, focus);
        assert_eq!(focused["status"], "succeeded", "{focused}");
        self.fixture.set_text("");
        wait_idle();
        *lock(&self.sent) = Sent::default();
        let id = format!("type-{n}");
        let text = "dewee revoke ".repeat(700);
        self.peer.event(
            "computer.command",
            Self::command(&id, &grant_id, "keyboard.type", json!({ "text": text })),
        );
        let ack = self.peer.expect("computer.command.ack");
        self.peer.ok(&ack, json!({}));
        let started = Instant::now();
        while !lock(&self.sent).underway {
            assert!(
                started.elapsed() < WAIT,
                "trial {n}: nothing was typed; the Gateway had {:?}",
                self.peer.requests
            );
            self.peer.pump(Duration::from_millis(1));
        }
        let wait = Duration::from_millis(self.between(10, 500));
        self.peer.pump(wait);

        let written = self.written();
        let revoked = Instant::now();
        match path {
            Path::Gateway => self.peer.event(
                "computer.grant.revoked",
                json!({"grant_id": grant_id, "device_id": DEVICE, "reason": "grant_revoked"}),
            ),
            Path::App => self
                .host
                .send(json!({"type": "stop", "scope": "grant", "grant_id": grant_id}))
                .unwrap(),
        }
        // The command has returned when the broker tells the host so, which it does after
        // releasing what was held: what a revoke is timed to on every system. Its answer
        // reaching the Gateway is noted as well.
        let (mut returned, mut answered) = (None, None);
        let mut outcome = Value::Null;
        let (mut looked, mut gap) = (revoked, Duration::ZERO);
        let ended = |l: &Value| l["type"] == "activity" && l["command_id"] == id.as_str();
        while returned.is_none() || answered.is_none() {
            assert!(
                revoked.elapsed() < WAIT,
                "trial {n}: the command did not end; the Gateway had {outcome}"
            );
            self.peer.pump(Duration::from_millis(1));
            gap = gap.max(looked.elapsed());
            looked = Instant::now();
            if returned.is_none() && self.told_since(written).iter().any(ended) {
                returned = Some(Instant::now());
            }
            while let Some(request) = self.peer.requests.pop_front() {
                self.peer.ok(&request, json!({}));
                if request["params"]["command_id"] == id.as_str() {
                    answered = Some(Instant::now());
                    outcome = request["params"]["outcome"].clone();
                }
            }
        }
        if outcome["status"] == "succeeded" {
            case.finished_first += 1;
        } else {
            let last = lock(&self.sent).last_text;
            let since = |at: Instant| at.saturating_duration_since(revoked).as_secs_f64() * 1e3;
            case.to_last_text.push(last.map_or(0.0, since));
            case.to_returned.extend(returned.map(since));
            case.to_answer.extend(answered.map(since));
            if let (Some(told), Some(seen), Some(answered)) =
                (self.wrote_at(written, ended), returned, answered)
            {
                let parts = &mut case.parts;
                parts
                    .text_to_told
                    .extend(last.map(|at| between_ms(at, told)));
                parts.told_to_answer.push(between_ms(told, answered));
                parts.told_to_seen.push(between_ms(told, seen));
                parts.watcher_gap.push(gap.as_secs_f64() * 1e3);
            }
        }
        // The revoke is in force, also when the command finished before it was read.
        let until = Instant::now() + WAIT;
        while !self
            .told_since(written)
            .iter()
            .any(|l| l["type"] == "state" && l.get("active_grant").is_none())
        {
            assert!(
                Instant::now() < until,
                "trial {n}: the revoke was not reported"
            );
            self.peer.pump(Duration::from_millis(1));
        }
        // Nothing runs under the revoked grant.
        let after = run_command(
            &mut self.peer,
            Self::command(
                &format!("after-{n}"),
                &grant_id,
                "keyboard.type",
                json!({"text": "after"}),
            ),
        );
        refused(&after, "grant_revoked");
    }

    fn measure(mut self) {
        let trials: usize = std::env::var("DEWEE_SELFTEST_TRIALS")
            .ok()
            .and_then(|v| v.parse().ok())
            .filter(|n| *n > 0)
            .unwrap_or(40);
        let cores = std::thread::available_parallelism().map_or(0, |n| n.get());
        let mut table = format!(
            "## Windows revoke latency (VM evidence, not a physical machine)\n\n{cores} logical \
             processors. Milliseconds, p50 / p95 / max; limit: p95 <= {LIMIT_MS} to the last \
             text sent, to the command returned and to the answer at the stand-in Gateway, \
             with the relay polling as the app's does.\n\n\
             | Revoke | Load | Mid-action / trials | Revoke to last text sent | Revoke to \
             command returned | Result | Revoke to answer at the Gateway |\n\
             |---|---|---|---|---|---|---|\n"
        );
        let mut failed = Vec::new();
        let mut parts = String::from(
            "\n### Where the time went (diagnostics; p50 / p95 / max, milliseconds)\n\n\
             | Revoke | Load | Last text to host told | Host told to answer at the Gateway | \
             Host told to this test seeing it | Longest between two looks of this test |\n\
             |---|---|---|---|---|---|\n",
        );
        let mut timers = String::from(
            "\n| Load | A read that times out after the relay's wait | A sleep of that length |\n\
             |---|---|---|\n",
        );
        for loaded in [false, true] {
            let load = loaded.then(Load::start);
            let load_name = load.as_ref().map_or_else(
                || "idle".to_owned(),
                |l| format!("{} busy processes", l.0.len()),
            );
            let (read, sleep) = waits();
            let row = format!("| {load_name} | {read} | {sleep} |");
            println!("revoke: waits {row}");
            let _ = writeln!(timers, "{row}");
            for path in [Path::Gateway, Path::App] {
                let mut case = Case::default();
                for _ in 0..trials {
                    self.trial(path, &mut case);
                }
                // At least half must have been revoked mid-action to judge.
                let within =
                    |samples: &[f64]| percentile(samples, 95.0).is_some_and(|p95| p95 <= LIMIT_MS);
                let pass = case.to_returned.len() * 2 >= trials
                    && within(&case.to_returned)
                    && within(&case.to_last_text)
                    && within(&case.to_answer);
                let row = format!(
                    "| {} | {load_name} | {} / {trials} | {} | {} | {} | {} |",
                    path.name(),
                    case.to_returned.len(),
                    cells(&case.to_last_text),
                    cells(&case.to_returned),
                    if pass { "PASS" } else { "FAIL" },
                    cells(&case.to_answer)
                );
                println!("revoke: {row} finished first: {}", case.finished_first);
                let _ = writeln!(table, "{row}");
                let spent = &case.parts;
                let row = format!(
                    "| {} | {load_name} | {} | {} | {} | {} |",
                    path.name(),
                    cells(&spent.text_to_told),
                    cells(&spent.told_to_answer),
                    cells(&spent.told_to_seen),
                    cells(&spent.watcher_gap)
                );
                println!("revoke: {row}");
                let _ = writeln!(parts, "{row}");
                if !pass {
                    failed.push(format!("{} ({load_name})", path.name()));
                }
            }
        }
        table.push_str(&parts);
        table.push_str(&timers);
        println!("\n{table}");
        if let Ok(file) = std::env::var("DEWEE_SELFTEST_REPORT") {
            std::fs::write(file, &table).expect("the report is written");
        }
        self.broker.finish();
        assert!(failed.is_empty(), "over the limit: {failed:?}");
    }
}

#[test]
fn a_revoke_stops_typing_within_the_limit() {
    if std::env::var("DEWEE_SELFTEST").as_deref() != Ok("1") {
        println!("skipped: set DEWEE_SELFTEST=1 on a desktop nobody is using");
        return;
    }
    // This thread runs the window; another drives the broker.
    let fixture = FixtureWindow::create().expect("the test window");
    let done = Arc::new(AtomicBool::new(false));
    let finished = Arc::clone(&done);
    let worker = std::thread::spawn(move || {
        // Let the window show before it is listed.
        std::thread::sleep(Duration::from_secs(1));
        let system = System::new();
        let displays = system.displays();
        let window = system
            .windows()
            .into_iter()
            .find(|w| w.id.as_str().starts_with(&format!("{}-", fixture.handle())))
            .expect("windows.list shows the test window")
            .id;
        drop(system);

        let sent = Arc::new(Mutex::new(Sent::default()));
        let mut broker = broker(Arc::clone(&sent));
        let key = broker.public_key();
        let gateway = Gateway::new();
        broker.connect(&gateway.url());
        let mut peer = gateway.accept();
        peer.platform = "windows";
        peer.displays = reported(&displays);
        peer.attach(&key, GENERATION, "running", json!([]));
        broker.expect(&mut Some(&mut peer), is_state("attached"));
        let host = broker.read_by_reader();
        // The broker's watch counts its own start as the person's input for a second.
        std::thread::sleep(Duration::from_millis(1_100));
        Drive {
            broker,
            peer,
            host,
            sent,
            fixture,
            window: window.as_str().to_owned(),
            trials: 0,
            seed: now() | 1,
        }
        .measure();
    });
    let watcher = std::thread::spawn(move || {
        let outcome = worker.join();
        finished.store(true, Ordering::SeqCst);
        outcome
    });
    run_until(&done);
    if let Err(panic) = watcher.join().expect("the watcher ends") {
        std::panic::resume_unwind(panic);
    }
}
