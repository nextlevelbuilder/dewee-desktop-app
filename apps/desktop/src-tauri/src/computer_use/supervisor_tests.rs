//! The supervisor against a fake broker (in-memory pipes, or a real short-lived process
//! where the operating system's part matters), a fake server and a fake consent prompt.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, ReadHalf, WriteHalf};
use tokio::sync::{mpsc, oneshot, watch};

use super::consent::Screen;
use super::consent::{Dismiss, Done, FolderPicker, Locale, Picked, Prompt, Prompter};
use super::enrolments::{self, Enrolments};
use super::gateway::{Gateway, GatewayFailure, Pending};
use super::indicator::{Event, Events, Indicator, Seen, Words};
use super::keep_awake::{self, Hold, Power, Refused};
use super::opt_in::OptInStore;
use super::process::{LaunchError, Launched, Launcher, Os, Process, SidecarLauncher};
use super::supervisor::{
    start, Backoff, Command, Config, Deps, Handle, IndicatorTimes, MAX_SWITCH_FAILURES,
};
use super::view::{
    ComputerUseView, GrantFailed, IndicatorNotice, NotConnected, ServerSwitch, Status, Unavailable,
};
use crate::auth::issuer::Issuer;
use crate::auth::secret::Secret;
use crate::auth::session::{ComputerTicket, Installation};

#[path = "supervisor_host_tests.rs"]
mod host;
#[path = "supervisor_virtual_tests.rs"]
mod virtual_screen;

const WORKSPACE: &str = "ws_acme";
const DEVICE: &str = "0b6f3c1e-8d2a-4c55-9b1e-2f4a6c8d0e12";
const RELAY_KEY: &str = "dcr_relay_key_value";
const WAIT: Duration = Duration::from_secs(5);

/// The broker's ends of its pipes, and whether the host ended it.
struct FakeBroker {
    from_host: BufReader<ReadHalf<DuplexStream>>,
    to_host: WriteHalf<DuplexStream>,
    killed: Arc<AtomicBool>,
}

impl FakeBroker {
    /// The host's next line.
    async fn recv(&mut self) -> Value {
        let mut line = String::new();
        let read = tokio::time::timeout(WAIT, self.from_host.read_line(&mut line))
            .await
            .expect("a line from the host in time")
            .unwrap();
        assert!(read > 0, "the host closed stdin");
        serde_json::from_str(&line).unwrap()
    }

    /// Whether the host wrote nothing more within a short wait.
    async fn quiet(&mut self) -> bool {
        let mut line = String::new();
        tokio::time::timeout(
            Duration::from_millis(150),
            self.from_host.read_line(&mut line),
        )
        .await
        .is_err()
    }

    async fn send(&mut self, message: Value) {
        let line = format!("{message}\n");
        self.to_host.write_all(line.as_bytes()).await.unwrap();
        self.to_host.flush().await.unwrap();
    }

    /// Reads `hello`, answers `ready`, and reads the `public_key` request that follows.
    async fn start(&mut self) -> Value {
        let hello = self.recv().await;
        assert_eq!(hello["type"], "hello");
        self.send(
            json!({"type": "ready", "broker_version": "0.1.0", "actions": ["screen.capture"],
                "reads_windows": true}),
        )
        .await;
        assert_eq!(self.recv().await, json!({"type": "public_key"}));
        hello
    }
}

struct FakeProcess(Arc<AtomicBool>);

impl Process for FakeProcess {
    fn kill(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// Hands each launched broker's ends to the test.
struct FakeLauncher {
    brokers: mpsc::UnboundedSender<FakeBroker>,
    launches: AtomicUsize,
}

impl Launcher for FakeLauncher {
    fn launch(&self) -> Result<Launched, LaunchError> {
        self.launches.fetch_add(1, Ordering::SeqCst);
        let (host, broker) = tokio::io::duplex(256 * 1024);
        let (host_read, host_write) = tokio::io::split(host);
        let (broker_read, broker_write) = tokio::io::split(broker);
        let killed = Arc::new(AtomicBool::new(false));
        let _ = self.brokers.send(FakeBroker {
            from_host: BufReader::new(broker_read),
            to_host: broker_write,
            killed: killed.clone(),
        });
        Ok(Launched {
            output: Box::new(BufReader::new(host_read)),
            input: Box::new(host_write),
            process: Box::new(FakeProcess(killed)),
        })
    }
}

/// The server's switch and answers, and what was asked of it.
struct ServerState {
    session: Option<String>,
    /// Bumped by each sign-in or refresh.
    sign_in_mark: u64,
    /// Off, the server also refuses enrolments and relay keys, as the Gateway does.
    switch_on: bool,
    /// Holds the next switch read's answer, as it is when the read starts, until released.
    hold_switch_read: Option<oneshot::Receiver<()>>,
    /// Switch reads that fail before one answers.
    switch_failures: u32,
    ticket_failure: Option<GatewayFailure>,
    ws_url: Option<&'static str>,
    /// The pins of the socket's server, and what tells that they changed.
    pins: Vec<String>,
    pins_changed: watch::Sender<()>,
    enrol: Result<(), GatewayFailure>,
    enrolled_keys: Vec<String>,
    tickets: usize,
    /// Removals fail so while set.
    unenroll_failure: Option<GatewayFailure>,
    /// Removals asked, as (account, workspace, device).
    unenrolled: Vec<(String, String, String)>,
    /// The next this many grant revokes find the server unreachable.
    revoke_failures: usize,
    /// Grant revokes asked, as (workspace, grant, key).
    revoked: Vec<(String, String, String)>,
}

const TICKET_SERVER: &str = "https://account.example";

struct FakeGateway(Arc<Mutex<ServerState>>);

impl Gateway for FakeGateway {
    fn server_pins(&self, server: &Issuer, _ws_url: &str) -> Vec<String> {
        // The server of the ticket, not one read from the socket's address.
        assert_eq!(server.as_str(), TICKET_SERVER);
        self.0.lock().unwrap().pins.clone()
    }

    fn pin_changes(&self) -> watch::Receiver<()> {
        self.0.lock().unwrap().pins_changed.subscribe()
    }

    fn session(&self) -> Option<String> {
        self.0.lock().unwrap().session.clone()
    }

    fn sign_in_mark(&self) -> u64 {
        self.0.lock().unwrap().sign_in_mark
    }

    fn revoke_grant(
        &self,
        workspace_id: String,
        grant_id: String,
        key: String,
    ) -> Pending<Result<(), GatewayFailure>> {
        let mut s = self.0.lock().unwrap();
        s.revoked.push((workspace_id, grant_id, key));
        let result = if s.revoke_failures > 0 {
            s.revoke_failures -= 1;
            Err(GatewayFailure::Unavailable {
                retry_after_ms: None,
            })
        } else {
            Ok(())
        };
        Box::pin(async move { result })
    }

    fn server_switch(&self, workspace_id: String) -> Pending<Result<bool, GatewayFailure>> {
        assert_eq!(workspace_id, WORKSPACE);
        let mut s = self.0.lock().unwrap();
        let result = if s.switch_failures > 0 {
            s.switch_failures -= 1;
            Err(GatewayFailure::Unavailable {
                retry_after_ms: None,
            })
        } else {
            Ok(s.switch_on)
        };
        let held = s.hold_switch_read.take();
        Box::pin(async move {
            if let Some(released) = held {
                let _ = released.await;
            }
            result
        })
    }

    fn enroll(
        &self,
        _account_id: String,
        workspace_id: String,
        public_key: String,
        platform: &'static str,
        broker_version: String,
    ) -> Pending<Result<String, GatewayFailure>> {
        assert_eq!(
            (workspace_id.as_str(), platform, broker_version.as_str()),
            (WORKSPACE, "linux", "0.1.0")
        );
        let mut s = self.0.lock().unwrap();
        s.enrolled_keys.push(public_key);
        let result = if s.switch_on {
            s.enrol.map(|()| DEVICE.to_string())
        } else {
            Err(GatewayFailure::Off)
        };
        Box::pin(async move { result })
    }

    fn unenroll(
        &self,
        account_id: String,
        installation: Installation,
    ) -> Pending<Result<(), GatewayFailure>> {
        let mut s = self.0.lock().unwrap();
        s.unenrolled.push((
            account_id,
            installation.workspace_id,
            installation.device_id,
        ));
        let result = s.unenroll_failure.map_or(Ok(()), Err);
        Box::pin(async move { result })
    }

    fn ticket(
        &self,
        workspace_id: String,
        device_id: String,
    ) -> Pending<Result<ComputerTicket, GatewayFailure>> {
        assert_eq!(
            (workspace_id.as_str(), device_id.as_str()),
            (WORKSPACE, DEVICE)
        );
        let mut s = self.0.lock().unwrap();
        s.tickets += 1;
        if !s.switch_on {
            return Box::pin(async move { Err(GatewayFailure::Off) });
        }
        if let Some(failure) = s.ticket_failure {
            return Box::pin(async move { Err(failure) });
        }
        let ticket = ComputerTicket {
            device_id,
            relay_key: Secret::new(RELAY_KEY.into()),
            ws_url: s.ws_url.map(str::to_string),
            server: Issuer::parse(TICKET_SERVER).unwrap(),
        };
        Box::pin(async move { Ok(ticket) })
    }
}

/// Consent prompts shown, and their answers still to give.
#[derive(Default)]
struct FakePrompter {
    shown: Mutex<Vec<Prompt>>,
    answers: Mutex<Vec<Done>>,
    /// Prompts shown and closed, in order: `show 1`, `close 1`, ...
    events: Arc<Mutex<Vec<String>>>,
}

impl Prompter for FakePrompter {
    fn ask(&self, prompt: Prompt, done: Done) -> Dismiss {
        let mut shown = self.shown.lock().unwrap();
        shown.push(prompt);
        let n = shown.len();
        self.answers.lock().unwrap().push(done);
        let events = self.events.clone();
        events.lock().unwrap().push(format!("show {n}"));
        Dismiss::new(move || events.lock().unwrap().push(format!("close {n}")))
    }
}

impl FakePrompter {
    fn events(&self) -> Vec<String> {
        self.events.lock().unwrap().clone()
    }

    fn answer_first(&self, allow: bool) {
        let done = self.answers.lock().unwrap().remove(0);
        done(allow);
    }
}

/// The access indicator: what it says now, and its events still to give.
#[derive(Default)]
struct FakeIndicator {
    shown: Mutex<Option<(Words, Events)>>,
    /// Every line it said, in order, and `hidden`.
    said: Mutex<Vec<String>>,
    checks: AtomicUsize,
    /// What it last answered; it answers the same again when asked.
    last: Mutex<Option<(Events, Seen)>>,
    /// Its window's thread hangs: it answers nothing.
    hangs: AtomicBool,
    /// New words are not drawn yet: it answers for the ones before.
    draws_late: AtomicBool,
}

impl Indicator for FakeIndicator {
    fn show(&self, words: Words, events: Events) {
        self.said.lock().unwrap().push(words.line.clone());
        *self.shown.lock().unwrap() = Some((words, events));
        self.draw();
    }

    fn check(&self) {
        self.checks.fetch_add(1, Ordering::SeqCst);
        if self.hangs.load(Ordering::SeqCst) {
            return;
        }
        if let Some((events, seen)) = self.last.lock().unwrap().clone() {
            events(Event::Seen(seen));
        }
    }

    fn hide(&self) {
        self.said.lock().unwrap().push("hidden".into());
        *self.last.lock().unwrap() = None;
        *self.shown.lock().unwrap() = None;
    }
}

impl FakeIndicator {
    fn words(&self) -> Option<Words> {
        self.shown.lock().unwrap().as_ref().map(|(w, _)| w.clone())
    }

    fn line(&self) -> String {
        self.words().map(|w| w.line).unwrap_or_default()
    }

    fn events(&self) -> Events {
        self.shown.lock().unwrap().as_ref().unwrap().1.clone()
    }

    fn emit(&self, event: Event) {
        if let Event::Seen(seen) = event {
            *self.last.lock().unwrap() = Some((self.events(), seen));
        }
        self.events()(event);
    }

    /// The words it was given last are on screen from now on, if it draws them.
    fn draw(&self) {
        if self.draws_late.load(Ordering::SeqCst) {
            return;
        }
        let events = self.events();
        if let Some((drawn, _)) = self.last.lock().unwrap().as_mut() {
            *drawn = events;
        }
        if !self.hangs.load(Ordering::SeqCst) {
            if let Some((events, seen)) = self.last.lock().unwrap().clone() {
                events(Event::Seen(seen));
            }
        }
    }
}

/// What the host tells the broker once the words about `grant_id` are on screen.
fn told(grant_id: &str, live_grants: u32, live_agents: u32) -> Value {
    json!({"type": "indicator", "grant_id": grant_id, "live_grants": live_grants,
        "live_agents": live_agents})
}

/// Folder pickers opened, by title, and their answers still to give.
#[derive(Default)]
struct FakePicker {
    titles: Mutex<Vec<String>>,
    answers: Mutex<Vec<Picked>>,
}

impl FolderPicker for FakePicker {
    fn pick(&self, title: String, done: Picked) {
        self.titles.lock().unwrap().push(title);
        self.answers.lock().unwrap().push(done);
    }
}

impl FakePicker {
    fn answer_first(&self, path: Option<&str>) {
        let done = self.answers.lock().unwrap().remove(0);
        done(path.map(str::to_owned));
    }
}

/// The system's power controls: what the lock says, and the holds now taken.
struct FakePower {
    locked: Mutex<Option<bool>>,
    /// Lock reads never answer.
    silent: AtomicBool,
    refuse: AtomicBool,
    held: Arc<AtomicUsize>,
    taken: AtomicUsize,
}

impl Default for FakePower {
    fn default() -> Self {
        Self {
            locked: Mutex::new(Some(false)),
            silent: AtomicBool::new(false),
            refuse: AtomicBool::new(false),
            held: Arc::default(),
            taken: AtomicUsize::new(0),
        }
    }
}

impl Power for FakePower {
    fn hold(
        &self,
        _reason: &'static str,
        _limit: Duration,
    ) -> keep_awake::Pending<Result<Hold, Refused>> {
        let result = if self.refuse.load(Ordering::SeqCst) {
            Err(Refused)
        } else {
            self.taken.fetch_add(1, Ordering::SeqCst);
            self.held.fetch_add(1, Ordering::SeqCst);
            let held = self.held.clone();
            Ok(Hold::new(move || {
                held.fetch_sub(1, Ordering::SeqCst);
            }))
        };
        Box::pin(async move { result })
    }

    fn locked(&self) -> keep_awake::Pending<Option<bool>> {
        if self.silent.load(Ordering::SeqCst) {
            return Box::pin(std::future::pending());
        }
        let locked = *self.locked.lock().unwrap();
        Box::pin(async move { locked })
    }
}

struct Harness {
    handle: Handle,
    power: Arc<FakePower>,
    enrolments: Arc<Enrolments>,
    picker: Arc<FakePicker>,
    server: Arc<Mutex<ServerState>>,
    prompter: Arc<FakePrompter>,
    indicator: Arc<FakeIndicator>,
    brokers: mpsc::UnboundedReceiver<FakeBroker>,
    launcher: Option<Arc<FakeLauncher>>,
    events: Arc<Mutex<Vec<ComputerUseView>>>,
    dir: PathBuf,
}

impl Drop for Harness {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn temp_dir() -> PathBuf {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let n = NEXT.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("dewee-cu-sup-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

struct Setup {
    os: Os,
    gateway: bool,
    launcher: Option<Arc<dyn Launcher>>,
    ready_timeout: Duration,
    consent_timeout: Duration,
    /// How often the host reads the switch on its own.
    switch_poll: Duration,
    /// How long the indicator says how the access ended.
    result_shown: Duration,
    /// One minute of a chosen keep-awake time.
    keep_awake_minute: Duration,
    lock_read_limit: Duration,
    /// Enrolments left by an earlier run, as (account, workspace, device) to remove.
    left_to_remove: Vec<(&'static str, &'static str, &'static str)>,
    /// The person's own screen, or the virtual one.
    screen: Screen,
}

impl Default for Setup {
    fn default() -> Self {
        Self {
            os: Os::Linux,
            gateway: true,
            launcher: None,
            ready_timeout: Duration::from_secs(30),
            consent_timeout: Duration::from_secs(30),
            switch_poll: Duration::from_millis(60),
            result_shown: Duration::from_secs(30),
            keep_awake_minute: Duration::from_secs(60),
            lock_read_limit: Duration::from_secs(30),
            left_to_remove: Vec::new(),
            screen: Screen::Desktop,
        }
    }
}

/// The host reads the switch only when the test syncs, never on its own, so the test decides
/// which reads start before the server switch goes off.
fn only_asked_switch_reads() -> Setup {
    Setup {
        switch_poll: Duration::from_secs(3600),
        ..Setup::default()
    }
}

fn harness(setup: Setup) -> Harness {
    let dir = temp_dir();
    let (tx, brokers) = mpsc::unbounded_channel();
    let fake = Arc::new(FakeLauncher {
        brokers: tx,
        launches: AtomicUsize::new(0),
    });
    let (launcher, fake): (Arc<dyn Launcher>, _) = match setup.launcher {
        Some(launcher) => (launcher, None),
        None => (fake.clone(), Some(fake)),
    };
    let server = Arc::new(Mutex::new(ServerState {
        session: Some("acct_lan".into()),
        sign_in_mark: 1,
        switch_on: true,
        hold_switch_read: None,
        switch_failures: 0,
        ticket_failure: None,
        ws_url: Some("wss://gateway.example/ws"),
        enrol: Ok(()),
        enrolled_keys: Vec::new(),
        tickets: 0,
        pins: Vec::new(),
        pins_changed: watch::channel(()).0,
        unenroll_failure: None,
        unenrolled: Vec::new(),
        revoke_failures: 0,
        revoked: Vec::new(),
    }));
    let power = Arc::new(FakePower::default());
    let record = Arc::new(Enrolments::load(Some(dir.join(enrolments::FILE_NAME))));
    for (account, workspace, device) in setup.left_to_remove {
        record.record(account, workspace, device, false);
    }
    let prompter = Arc::new(FakePrompter::default());
    let picker = Arc::new(FakePicker::default());
    let indicator = Arc::new(FakeIndicator::default());
    let events = Arc::new(Mutex::new(Vec::new()));
    let seen = events.clone();
    let mut cfg = Config::new(
        "sh.dewee.desktop.beta".into(),
        Some(dir.join("computer-use")),
        setup.os,
    );
    cfg.screen = setup.screen;
    cfg.ready_timeout = setup.ready_timeout;
    cfg.consent_timeout = setup.consent_timeout;
    cfg.approval_timeout = setup.consent_timeout;
    cfg.backoff = Backoff {
        first: Duration::from_millis(20),
        max: Duration::from_millis(80),
        attempts: 2,
        stable_after: Duration::from_secs(60),
    };
    cfg.ticket_gap = Duration::from_millis(20);
    cfg.session_poll = Duration::from_millis(30);
    cfg.switch_poll = setup.switch_poll;
    cfg.keep_awake_tick = Duration::from_millis(20);
    cfg.keep_awake_minute = setup.keep_awake_minute;
    cfg.lock_read_limit = setup.lock_read_limit;
    cfg.removal_retry = Duration::from_millis(60);
    cfg.indicator = IndicatorTimes {
        tick: Duration::from_millis(20),
        wait: Duration::from_millis(500),
        stop_confirm: Duration::from_millis(100),
        result_shown: setup.result_shown,
    };
    let deps = Deps {
        launcher,
        gateway: setup
            .gateway
            .then(|| Arc::new(FakeGateway(server.clone())) as Arc<dyn Gateway>),
        prompter: prompter.clone(),
        picker: picker.clone(),
        indicator: indicator.clone(),
        opt_in: OptInStore::new(Some(dir.join("opt-in.json"))),
        enrolments: record.clone(),
        power: power.clone(),
        notify: Arc::new(move |view: &ComputerUseView| seen.lock().unwrap().push(view.clone())),
    };
    Harness {
        power,
        enrolments: record,
        handle: start(cfg, deps),
        picker,
        server,
        prompter,
        indicator,
        brokers,
        launcher: fake,
        events,
        dir,
    }
}

impl Harness {
    async fn wait(&self, what: &str, test: impl Fn(&ComputerUseView) -> bool) -> ComputerUseView {
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            let view = self.handle.view();
            if test(&view) {
                return view;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "{what}: still {view:?}"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    async fn opt_in(&self, on: bool) {
        let (reply, answer) = tokio::sync::oneshot::channel();
        self.handle.send(Command::SetOptIn(on, reply));
        answer.await.unwrap().unwrap();
    }

    fn sync(&self, workspace: Option<&str>) {
        self.handle.send(Command::Sync {
            workspace_id: workspace.map(str::to_string),
            locale: Locale::En,
        });
    }

    /// Opted in, with the workspace open: the broker starts.
    async fn switch_on(&mut self) -> FakeBroker {
        self.opt_in(true).await;
        self.sync(Some(WORKSPACE));
        self.next_broker().await
    }

    async fn next_broker(&mut self) -> FakeBroker {
        tokio::time::timeout(WAIT, self.brokers.recv())
            .await
            .expect("a broker started in time")
            .unwrap()
    }

    fn launches(&self) -> usize {
        self.launcher
            .as_ref()
            .map_or(0, |l| l.launches.load(Ordering::SeqCst))
    }

    /// A broker that is ready, enrolled and connected.
    async fn connected(&mut self) -> FakeBroker {
        let mut broker = self.switch_on().await;
        broker.start().await;
        broker
            .send(json!({"type": "public_key", "key": "ed25519:KEY="}))
            .await;
        let connect = broker.recv().await;
        assert_eq!(connect["type"], "connect");
        broker
    }

    /// Starts a switch read that keeps the server's answer of this moment until released.
    async fn start_held_switch_read(&self) -> oneshot::Sender<()> {
        let (release, held) = oneshot::channel();
        self.server.lock().unwrap().hold_switch_read = Some(held);
        self.sync(Some(WORKSPACE));
        self.wait("the read started", |_| {
            self.server.lock().unwrap().hold_switch_read.is_none()
        })
        .await;
        release
    }

    /// The broker's key is enrolled while the server switch is off: the broker is stopped.
    async fn enrolment_finds_the_switch_off(&self, broker: &mut FakeBroker) {
        broker
            .send(json!({"type": "public_key", "key": "ed25519:KEY="}))
            .await;
        assert_eq!(broker.recv().await, json!({"type": "shutdown"}));
        self.wait("off", |v| v.server_switch == ServerSwitch::Off)
            .await;
        assert_eq!(self.server.lock().unwrap().enrolled_keys.len(), 1);
    }

    /// The switch still shows as off and no broker was started after the first.
    fn stays_off_with_no_new_broker(&self) {
        let view = self.handle.view();
        assert_eq!(
            (view.server_switch, view.status),
            (ServerSwitch::Off, Status::Off)
        );
        assert_eq!(self.launches(), 1, "no new broker");
    }

    /// The rest of the app is unaffected: the host still answers and nothing is left running.
    async fn still_answers(&self) {
        self.handle.send(Command::Stop);
        self.handle.send(Command::Resume);
        self.sync(Some(WORKSPACE));
        tokio::time::sleep(Duration::from_millis(50)).await;
        let _ = self.handle.view();
    }
}

// The broker never says `ready`: Computer Use shows as unavailable, says why, is not started
// again on its own, and the rest of the app keeps working.

#[tokio::test(flavor = "multi_thread")]
async fn a_missing_broker_shows_as_unavailable() {
    let launcher = Arc::new(SidecarLauncher {
        program: temp_dir().join("dewee-device-broker"),
        args: Vec::new(),
    });
    let h = harness(Setup {
        launcher: Some(launcher),
        ..Setup::default()
    });
    h.opt_in(true).await;
    h.sync(Some(WORKSPACE));
    let view = h.wait("missing", |v| v.status == Status::Unavailable).await;
    assert_eq!(view.unavailable, Some(Unavailable::Missing));
    assert_eq!(view.server_switch, ServerSwitch::On);
    assert!(view.opt_in);
    h.still_answers().await;
    assert_eq!(h.handle.view().unavailable, Some(Unavailable::Missing));
}

/// A broker the system refuses to load (on Linux, a glibc older than the one it was built
/// against): it starts, then ends at once with nothing on stdout.
fn refused_by_the_loader() -> SidecarLauncher {
    if cfg!(windows) {
        SidecarLauncher {
            program: PathBuf::from(r"C:\Windows\System32\cmd.exe"),
            args: vec!["/C".into(), "exit 1".into()],
        }
    } else {
        SidecarLauncher {
            program: PathBuf::from("/bin/sh"),
            args: vec![
                "-c".into(),
                "echo \"dewee-device-broker: version 'GLIBC_2.39' not found\" >&2; exit 1".into(),
            ],
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_broker_the_loader_refuses_shows_as_unavailable() {
    let h = harness(Setup {
        launcher: Some(Arc::new(refused_by_the_loader())),
        ..Setup::default()
    });
    h.opt_in(true).await;
    h.sync(Some(WORKSPACE));
    let view = h
        .wait("loader refused", |v| v.status == Status::Unavailable)
        .await;
    assert_eq!(view.unavailable, Some(Unavailable::EndedEarly));
    h.still_answers().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_broker_that_ends_before_ready_shows_as_unavailable() {
    let mut h = harness(Setup::default());
    let mut broker = h.switch_on().await;
    h.wait("starting", |v| v.status == Status::Starting).await;
    assert_eq!(broker.recv().await["type"], "hello");
    drop(broker);
    let view = h
        .wait("ended early", |v| v.status == Status::Unavailable)
        .await;
    assert_eq!(view.unavailable, Some(Unavailable::EndedEarly));
    h.still_answers().await;
    assert_eq!(h.launches(), 1, "not started again on its own");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_broker_that_never_says_ready_is_ended_and_shows_as_unavailable() {
    let mut h = harness(Setup {
        ready_timeout: Duration::from_millis(100),
        ..Setup::default()
    });
    let mut broker = h.switch_on().await;
    assert_eq!(broker.recv().await["type"], "hello");
    let view = h
        .wait("no ready", |v| v.status == Status::Unavailable)
        .await;
    assert_eq!(view.unavailable, Some(Unavailable::NoAnswer));
    assert!(broker.killed.load(Ordering::SeqCst), "the broker was ended");
    h.still_answers().await;
    assert_eq!(h.launches(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_broker_that_refuses_to_start_says_why() {
    for (code, reason) in [
        ("unsupported_platform", Unavailable::UnsupportedPlatform),
        ("provider_unavailable", Unavailable::NoDesktopAccess),
        ("capability_off", Unavailable::CapabilityOff),
        ("state_unavailable", Unavailable::Failed),
        ("unexpected", Unavailable::Failed),
        ("malformed", Unavailable::Failed),
        ("a_code_from_a_later_broker", Unavailable::Failed),
    ] {
        let mut h = harness(Setup::default());
        let mut broker = h.switch_on().await;
        assert_eq!(broker.recv().await["type"], "hello");
        broker
            .send(json!({"type": "error", "code": code, "message": "fixed text"}))
            .await;
        let view = h.wait(code, |v| v.status == Status::Unavailable).await;
        assert_eq!(view.unavailable, Some(reason), "{code}");
        drop(broker);
        h.still_answers().await;
        assert_eq!(h.launches(), 1, "{code}: not started again");
        assert_eq!(h.handle.view().unavailable, Some(reason));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn macos_before_12_3_never_starts_the_broker() {
    let h = harness(Setup {
        os: Os::Mac(Some((12, 2))),
        ..Setup::default()
    });
    // Unavailable whatever the switches say, so settings can say why.
    let view = h.wait("too old", |v| v.status == Status::Unavailable).await;
    assert_eq!(view.unavailable, Some(Unavailable::MacosTooOld));
    h.opt_in(true).await;
    h.sync(Some(WORKSPACE));
    h.still_answers().await;
    assert_eq!(h.handle.view().unavailable, Some(Unavailable::MacosTooOld));
    assert_eq!(h.launches(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn windows_and_builds_without_sign_in_never_start_the_broker() {
    let h = harness(Setup {
        os: Os::Other,
        ..Setup::default()
    });
    h.opt_in(true).await;
    h.sync(Some(WORKSPACE));
    h.still_answers().await;
    let view = h.handle.view();
    assert_eq!(view.unavailable, Some(Unavailable::UnsupportedPlatform));
    assert_eq!(h.launches(), 0);

    let h = harness(Setup {
        gateway: false,
        ..Setup::default()
    });
    h.opt_in(true).await;
    h.sync(Some(WORKSPACE));
    h.still_answers().await;
    assert_eq!(
        h.handle.view().unavailable,
        Some(Unavailable::NotInThisBuild)
    );
    assert_eq!(h.launches(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn trying_again_starts_the_broker_once_more() {
    let mut h = harness(Setup::default());
    let mut broker = h.switch_on().await;
    assert_eq!(broker.recv().await["type"], "hello");
    drop(broker);
    h.wait("ended early", |v| v.status == Status::Unavailable)
        .await;
    h.handle.send(Command::Retry);
    let mut again = h.next_broker().await;
    again.start().await;
    h.wait("running", |v| v.status == Status::Running).await;
}

// Supervision under both switches.

#[tokio::test(flavor = "multi_thread")]
async fn starts_only_while_both_switches_are_on_and_says_hello_for_this_build() {
    let mut h = harness(Setup::default());
    // Off by default: nothing starts, even with the server's switch on.
    h.sync(Some(WORKSPACE));
    h.wait("server on", |v| v.server_switch == ServerSwitch::On)
        .await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(h.launches(), 0);
    assert_eq!(h.handle.view().status, Status::Off);
    assert!(!h.handle.view().opt_in);

    h.opt_in(true).await;
    let mut broker = h.next_broker().await;
    let hello = broker.start().await;
    assert_eq!(hello["build"], "sh.dewee.desktop.beta");
    assert_eq!(hello["platform"], "linux");
    assert_eq!(hello["server_switch_on"], true);
    assert_eq!(hello["device_opt_in"], true);
    assert!(PathBuf::from(hello["data_dir"].as_str().unwrap()).is_absolute());
    h.wait("running", |v| v.status == Status::Running).await;

    // The opt-in turned off: the broker is told to shut down and its stdin closes.
    h.opt_in(false).await;
    assert_eq!(broker.recv().await, json!({"type": "shutdown"}));
    h.wait("off", |v| v.status == Status::Off).await;
    let mut rest = String::new();
    assert_eq!(broker.from_host.read_line(&mut rest).await.unwrap(), 0);
    assert!(h
        .events
        .lock()
        .unwrap()
        .iter()
        .any(|v| v.status == Status::Running));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_server_switch_turning_off_stops_the_broker() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    // Nothing tells the host: it reads the switch again on its own.
    h.server.lock().unwrap().switch_on = false;
    assert_eq!(broker.recv().await, json!({"type": "shutdown"}));
    let view = h.wait("off", |v| v.status == Status::Off).await;
    assert_eq!(view.server_switch, ServerSwitch::Off);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_switch_read_that_fails_leaves_the_broker_running() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    h.server.lock().unwrap().switch_failures = MAX_SWITCH_FAILURES - 1;
    // Fewer reads than the limit fail: the broker keeps running on the last answer.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(broker.quiet().await);
    let view = h.handle.view();
    assert_eq!(
        (view.status, view.server_switch),
        (Status::Running, ServerSwitch::On)
    );
    assert_eq!(h.launches(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_success_between_failed_switch_reads_starts_the_count_again() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    for _ in 0..2 {
        h.server.lock().unwrap().switch_failures = MAX_SWITCH_FAILURES - 1;
        // Wait for those reads to fail and one more to answer.
        h.wait("read again", |_| {
            h.server.lock().unwrap().switch_failures == 0
        })
        .await;
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    assert!(broker.quiet().await);
    assert_eq!(h.handle.view().status, Status::Running);
    assert_eq!(h.launches(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_switch_that_cannot_be_read_for_a_while_stops_the_broker_until_it_can() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    h.server.lock().unwrap().switch_failures = u32::MAX;
    // The limit's read fails: the switch is unconfirmed and the broker stops.
    assert_eq!(broker.recv().await, json!({"type": "shutdown"}));
    let view = h
        .wait("unconfirmed", |v| {
            v.server_switch == ServerSwitch::Unconfirmed && v.status == Status::Off
        })
        .await;
    assert!(view.opt_in);
    // A read answers again with the switch on: the broker starts again on its own.
    h.server.lock().unwrap().switch_failures = 0;
    let mut again = h.next_broker().await;
    again.start().await;
    h.wait("running", |v| v.status == Status::Running).await;
    assert_eq!(h.handle.view().server_switch, ServerSwitch::On);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_switch_read_again_as_off_keeps_the_broker_stopped() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    h.server.lock().unwrap().switch_failures = u32::MAX;
    assert_eq!(broker.recv().await, json!({"type": "shutdown"}));
    h.wait("unconfirmed", |v| {
        v.server_switch == ServerSwitch::Unconfirmed
    })
    .await;
    {
        let mut server = h.server.lock().unwrap();
        server.switch_on = false;
        server.switch_failures = 0;
    }
    let view = h
        .wait("off", |v| v.server_switch == ServerSwitch::Off)
        .await;
    assert_eq!(view.status, Status::Off);
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(h.launches(), 1, "not started again");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_gateway_address_the_broker_refuses_stops_for_good() {
    let mut h = harness(Setup::default());
    h.server.lock().unwrap().ws_url = Some("ws://localhost:18790/ws");
    let mut broker = h.connected().await;
    // The broker refuses the `connect` line and ends.
    broker
        .send(json!({"type": "error", "code": "malformed", "message": "malformed message"}))
        .await;
    drop(broker);
    let view = h.wait("refused", |v| v.status == Status::Unavailable).await;
    assert_eq!(view.unavailable, Some(Unavailable::GatewayAddressRefused));
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(h.launches(), 1, "not started again");
    assert_eq!(h.server.lock().unwrap().tickets, 1, "no new relay key");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_enrolment_the_server_refuses_for_good_is_not_tried_again() {
    for failure in [GatewayFailure::Refused, GatewayFailure::DeviceUnknown] {
        let mut h = harness(Setup::default());
        h.server.lock().unwrap().enrol = Err(failure);
        let mut broker = h.switch_on().await;
        broker.start().await;
        broker
            .send(json!({"type": "public_key", "key": "ed25519:KEY="}))
            .await;
        let view = h.wait("refused", |v| v.not_connected.is_some()).await;
        assert_eq!(
            view.not_connected,
            Some(NotConnected::ServerRefused),
            "{failure:?}"
        );
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(broker.quiet().await);
        assert_eq!(
            h.server.lock().unwrap().enrolled_keys.len(),
            1,
            "{failure:?}"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn signing_out_or_changing_workspace_stops_the_broker() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    h.server.lock().unwrap().session = None;
    assert_eq!(broker.recv().await, json!({"type": "shutdown"}));
    h.wait("off", |v| v.status == Status::Off).await;

    h.server.lock().unwrap().session = Some("acct_minh".into());
    h.sync(Some(WORKSPACE));
    let mut broker = h.next_broker().await;
    broker.start().await;
    h.sync(None);
    assert_eq!(broker.recv().await, json!({"type": "shutdown"}));
    h.wait("off", |v| v.status == Status::Off).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_broker_that_ends_while_running_is_restarted_a_bounded_number_of_times() {
    let mut h = harness(Setup::default());
    let broker = h.connected().await;
    drop(broker);
    // Restarted after a delay, with a fresh hello.
    let mut second = h.next_broker().await;
    second.start().await;
    drop(second);
    let mut third = h.next_broker().await;
    third.start().await;
    drop(third);
    // Two restarts allowed in a row; the third end leaves it unavailable.
    let view = h
        .wait("kept ending", |v| v.status == Status::Unavailable)
        .await;
    assert_eq!(view.unavailable, Some(Unavailable::KeptEnding));
    assert_eq!(h.launches(), 3);
}

// Enrolment and relay keys.

#[tokio::test(flavor = "multi_thread")]
async fn enrols_the_brokers_key_and_hands_it_only_the_relay_key_socket_and_device() {
    let mut h = harness(Setup::default());
    let mut broker = h.switch_on().await;
    broker.start().await;
    broker
        .send(json!({"type": "public_key", "key": "ed25519:KEY="}))
        .await;
    let connect = broker.recv().await;
    assert_eq!(
        connect,
        json!({"type": "connect", "ws_url": "wss://gateway.example/ws", "relay_key": RELAY_KEY, "device_id": DEVICE})
    );
    assert_eq!(h.server.lock().unwrap().enrolled_keys, ["ed25519:KEY="]);
    // The relay key never reaches what the WebView sees.
    broker
        .send(json!({"type": "state", "relay": "attached", "stopped": false, "paused": false}))
        .await;
    let view = h
        .wait("attached", |v| {
            v.relay == Some(super::wire::Relay::Attached)
        })
        .await;
    assert!(!serde_json::to_string(&view).unwrap().contains(RELAY_KEY));
    for seen in h.events.lock().unwrap().iter() {
        assert!(!serde_json::to_string(seen).unwrap().contains(RELAY_KEY));
    }

    // An expired key or a closed socket: a new relay key for the same device.
    broker.send(json!({"type": "need_ticket"})).await;
    assert_eq!(broker.recv().await["type"], "connect");
    assert_eq!(h.server.lock().unwrap().tickets, 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_ticket_without_a_secure_socket_leaves_the_device_not_connected() {
    for (ws_url, reason) in [
        (None, NotConnected::NoSocketConfigured),
        (Some(""), NotConnected::NoSocketConfigured),
        (
            Some("ws://gateway.example/ws"),
            NotConnected::InsecureSocket,
        ),
        (
            Some("ws://localhost.evil.example/ws"),
            NotConnected::InsecureSocket,
        ),
    ] {
        let mut h = harness(Setup::default());
        h.server.lock().unwrap().ws_url = ws_url;
        let mut broker = h.switch_on().await;
        broker.start().await;
        broker
            .send(json!({"type": "public_key", "key": "ed25519:KEY="}))
            .await;
        let view = h.wait("not connected", |v| v.not_connected.is_some()).await;
        assert_eq!(view.not_connected, Some(reason), "{ws_url:?}");
        assert_eq!(view.status, Status::Running);
        assert!(broker.quiet().await, "{ws_url:?}: no connect was sent");
    }
    // A Gateway run on this computer, for development.
    let mut h = harness(Setup::default());
    h.server.lock().unwrap().ws_url = Some("ws://127.0.0.1:18790/ws");
    let mut broker = h.switch_on().await;
    broker.start().await;
    broker
        .send(json!({"type": "public_key", "key": "ed25519:KEY="}))
        .await;
    assert_eq!(broker.recv().await["ws_url"], "ws://127.0.0.1:18790/ws");
}

/// Addresses a general URL parser reads as this computer, or as `wss://`, and addresses with
/// a fragment, which the broker's rule refuses: the host refuses them as well, so the broker
/// is never handed one.
#[tokio::test(flavor = "multi_thread")]
async fn a_gateway_address_the_brokers_rule_refuses_is_never_sent() {
    for ws_url in [
        "ws://127.1/ws",
        "ws://0x7f000001/ws",
        "WSS://gateway.example/ws",
        "ws://localhost:/ws",
        // A fragment would reach the broker as given.
        "wss://gateway.example/ws#x",
        "wss://gateway.example/ws#",
    ] {
        let mut h = harness(Setup::default());
        h.server.lock().unwrap().ws_url = Some(ws_url);
        let mut broker = h.switch_on().await;
        broker.start().await;
        broker
            .send(json!({"type": "public_key", "key": "ed25519:KEY="}))
            .await;
        let view = h.wait("not connected", |v| v.not_connected.is_some()).await;
        assert_eq!(
            view.not_connected,
            Some(NotConnected::InsecureSocket),
            "{ws_url}"
        );
        assert_eq!(view.status, Status::Running, "{ws_url}");
        assert!(broker.quiet().await, "{ws_url}: no connect was sent");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_enrolment_the_server_refuses_is_shown_and_not_retried() {
    let mut h = harness(Setup::default());
    h.server.lock().unwrap().enrol = Err(GatewayFailure::EnrolmentRefused);
    let mut broker = h.switch_on().await;
    broker.start().await;
    broker
        .send(json!({"type": "public_key", "key": "ed25519:KEY="}))
        .await;
    let view = h.wait("refused", |v| v.not_connected.is_some()).await;
    assert_eq!(view.not_connected, Some(NotConnected::EnrolmentRefused));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(h.server.lock().unwrap().enrolled_keys.len(), 1);
    assert_eq!(h.server.lock().unwrap().tickets, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_server_switched_off_at_enrolment_stops_the_broker() {
    let mut h = harness(only_asked_switch_reads());
    let mut broker = h.switch_on().await;
    broker.start().await;
    h.server.lock().unwrap().switch_on = false;
    h.enrolment_finds_the_switch_off(&mut broker).await;
    // The next read agrees with the enrolment: the broker stays stopped.
    h.sync(Some(WORKSPACE));
    tokio::time::sleep(Duration::from_millis(150)).await;
    h.stays_off_with_no_new_broker();
}

/// A switch read started while the switch was on can answer after an enrolment found it off.
/// That old answer must not start a broker; a read started later must.
#[tokio::test(flavor = "multi_thread")]
async fn a_switch_read_older_than_an_enrolment_refused_as_off_does_not_turn_it_on() {
    let mut h = harness(only_asked_switch_reads());
    let mut broker = h.switch_on().await;
    broker.start().await;
    let old_read = h.start_held_switch_read().await;
    h.server.lock().unwrap().switch_on = false;
    h.enrolment_finds_the_switch_off(&mut broker).await;

    old_read.send(()).unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;
    h.stays_off_with_no_new_broker();

    // Turned on again on the server: the next read starts a broker, which connects.
    h.server.lock().unwrap().switch_on = true;
    let _again = h.connected().await;
    let view = h.wait("running", |v| v.status == Status::Running).await;
    assert_eq!(view.server_switch, ServerSwitch::On);
    assert_eq!(h.launches(), 2);
}

/// A relay key refused as off is the same news as an enrolment refused as off.
#[tokio::test(flavor = "multi_thread")]
async fn a_switch_read_older_than_a_relay_key_refused_as_off_does_not_turn_it_on() {
    let mut h = harness(only_asked_switch_reads());
    let mut broker = h.connected().await;
    let old_read = h.start_held_switch_read().await;
    h.server.lock().unwrap().switch_on = false;
    broker.send(json!({"type": "need_ticket"})).await;
    assert_eq!(broker.recv().await, json!({"type": "shutdown"}));
    h.wait("off", |v| v.server_switch == ServerSwitch::Off)
        .await;

    old_read.send(()).unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;
    h.stays_off_with_no_new_broker();
}

/// Two switch reads can overlap. The older one, answering last, must not undo the newer one.
#[tokio::test(flavor = "multi_thread")]
async fn a_switch_read_older_than_a_newer_read_that_found_it_off_does_not_turn_it_on() {
    let mut h = harness(only_asked_switch_reads());
    let mut broker = h.connected().await;
    let old_read = h.start_held_switch_read().await;
    h.server.lock().unwrap().switch_on = false;
    h.sync(Some(WORKSPACE));
    assert_eq!(broker.recv().await, json!({"type": "shutdown"}));
    h.wait("off", |v| v.server_switch == ServerSwitch::Off)
        .await;

    old_read.send(()).unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;
    h.stays_off_with_no_new_broker();

    // Turned on again on the server: a read started later still counts.
    h.server.lock().unwrap().switch_on = true;
    let _again = h.connected().await;
    let view = h.wait("running", |v| v.status == Status::Running).await;
    assert_eq!(view.server_switch, ServerSwitch::On);
    assert_eq!(h.launches(), 2);
}

/// A failed read says nothing about the switch, so it must not cancel an older real answer.
#[tokio::test(flavor = "multi_thread")]
async fn a_switch_read_that_found_it_off_still_counts_after_a_newer_read_failed() {
    let mut h = harness(only_asked_switch_reads());
    let mut broker = h.connected().await;
    h.server.lock().unwrap().switch_on = false;
    let old_read = h.start_held_switch_read().await;
    h.server.lock().unwrap().switch_failures = 1;
    h.sync(Some(WORKSPACE));
    h.wait("the newer read failed", |_| {
        h.server.lock().unwrap().switch_failures == 0
    })
    .await;
    assert!(
        broker.quiet().await,
        "one failure leaves the broker running"
    );

    old_read.send(()).unwrap();
    assert_eq!(broker.recv().await, json!({"type": "shutdown"}));
    h.wait("off", |v| v.server_switch == ServerSwitch::Off)
        .await;
    h.stays_off_with_no_new_broker();
}

// Consent, stop and resume.

#[tokio::test(flavor = "multi_thread")]
async fn each_consent_request_gets_a_native_prompt_and_its_answer() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    let request = |id: &str| {
        json!({"type": "consent_request", "request_id": id, "agent_name": "Billing Bot",
            "reason": "Fill in the form", "mode": {"access": "control", "presence": "foreground"},
            "resource": "desktop:dev-1", "actions": ["pointer.click"]})
    };
    broker.send(request("req-1")).await;
    broker.send(request("req-2")).await;
    h.wait("prompt", |_| !h.prompter.shown.lock().unwrap().is_empty())
        .await;
    // One prompt at a time.
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(h.prompter.shown.lock().unwrap().len(), 1);
    assert!(h.prompter.shown.lock().unwrap()[0]
        .message
        .starts_with("“\u{2068}Billing Bot\u{2069}” asks to use this computer."));

    h.prompter.answer_first(true);
    assert_eq!(
        broker.recv().await,
        json!({"type": "consent", "request_id": "req-1", "answer": "allow"})
    );
    // Dismissed or refused is a deny.
    h.wait("second prompt", |_| {
        h.prompter.shown.lock().unwrap().len() == 2
    })
    .await;
    h.prompter.answer_first(false);
    assert_eq!(
        broker.recv().await,
        json!({"type": "consent", "request_id": "req-2", "answer": "deny"})
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unanswered_prompt_is_a_deny_and_a_late_answer_is_dropped() {
    let mut h = harness(Setup {
        consent_timeout: Duration::from_millis(100),
        ..Setup::default()
    });
    let mut broker = h.connected().await;
    broker
        .send(
            json!({"type": "consent_request", "request_id": "req-1", "agent_name": "Bot",
            "mode": {"access": "observe", "presence": "background"},
            "resource": "desktop:dev-1", "actions": ["screen.capture"]}),
        )
        .await;
    assert_eq!(
        broker.recv().await,
        json!({"type": "consent", "request_id": "req-1", "answer": "deny"})
    );
    h.prompter.answer_first(true);
    assert!(broker.quiet().await, "the late allow is dropped");
}

fn folder_pick_request(id: &str) -> Value {
    json!({"type": "consent_request", "request_id": id, "agent_name": "Bot",
        "mode": {"access": "observe", "presence": "foreground"},
        "resource": "folder:pick", "actions": ["files.list", "files.read"]})
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_request_opens_the_picker_then_names_the_folder_picked() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    broker.send(folder_pick_request("req-1")).await;
    h.wait("picker", |_| !h.picker.titles.lock().unwrap().is_empty())
        .await;
    // No prompt until a folder is picked.
    assert!(h.prompter.shown.lock().unwrap().is_empty());
    h.picker.answer_first(Some("/home/someone/Meeting notes"));
    h.wait("prompt", |_| !h.prompter.shown.lock().unwrap().is_empty())
        .await;
    let shown = h.prompter.shown.lock().unwrap()[0].clone();
    assert_eq!(shown.title, "Allow access to a folder?");
    assert!(
        shown.message.contains("On: the folder “Meeting notes”."),
        "{}",
        shown.message
    );
    assert!(!shown.message.contains("/home/someone"));
    h.prompter.answer_first(true);
    assert_eq!(
        broker.recv().await,
        json!({"type": "consent", "request_id": "req-1", "answer": "allow",
            "folder_path": "/home/someone/Meeting notes"})
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_the_picker_or_denying_the_folder_grants_nothing() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    broker.send(folder_pick_request("req-1")).await;
    broker.send(folder_pick_request("req-2")).await;
    h.wait("picker", |_| !h.picker.titles.lock().unwrap().is_empty())
        .await;
    h.picker.answer_first(None);
    assert_eq!(
        broker.recv().await,
        json!({"type": "consent", "request_id": "req-1", "answer": "deny"})
    );
    // The next request opens the picker again; a denied prompt sends no folder.
    h.wait("second picker", |_| {
        h.picker.titles.lock().unwrap().len() == 2
    })
    .await;
    h.picker.answer_first(Some("/home/someone/Private"));
    h.wait("prompt", |_| !h.prompter.shown.lock().unwrap().is_empty())
        .await;
    h.prompter.answer_first(false);
    assert_eq!(
        broker.recv().await,
        json!({"type": "consent", "request_id": "req-2", "answer": "deny"})
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_picked_after_the_timeout_is_dropped() {
    let mut h = harness(Setup {
        consent_timeout: Duration::from_millis(100),
        ..Setup::default()
    });
    let mut broker = h.connected().await;
    broker.send(folder_pick_request("req-1")).await;
    assert_eq!(
        broker.recv().await,
        json!({"type": "consent", "request_id": "req-1", "answer": "deny"})
    );
    h.picker.answer_first(Some("/home/someone/Late"));
    assert!(broker.quiet().await, "the late folder is dropped");
    assert!(h.prompter.shown.lock().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_withdrawn_consent_closes_its_prompt_or_leaves_the_queue_unanswered() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    for id in ["req-1", "req-2", "req-3"] {
        broker
            .send(
                json!({"type": "consent_request", "request_id": id, "agent_name": "Bot",
                "mode": {"access": "control", "presence": "foreground"},
                "resource": "desktop:dev-1", "actions": ["pointer.click"],
                "takeover": "reliable"}),
            )
            .await;
    }
    h.wait("prompt", |_| !h.prompter.shown.lock().unwrap().is_empty())
        .await;
    broker
        .send(json!({"type": "consent_closed", "request_id": "req-2"}))
        .await;
    broker
        .send(json!({"type": "consent_closed", "request_id": "req-1"}))
        .await;
    h.wait("next prompt", |_| {
        h.prompter.shown.lock().unwrap().len() == 2
    })
    .await;
    assert_eq!(h.prompter.events(), ["show 1", "close 1", "show 2"]);
    h.prompter.answer_first(true);
    assert!(broker.quiet().await, "a withdrawn request gets no answer");
    h.prompter.answer_first(true);
    assert_eq!(broker.recv().await["request_id"], "req-3");
}

fn approval_request(id: &str) -> Value {
    json!({"type": "approval_request", "approval_id": id, "agent_name": "Bot",
        "resource": "folder:fld-aaaaaaaaaaaaaaaaaaaaaaaaaa", "action": "files.write",
        "folder_label": "Meeting notes",
        "preview": {"path": "draft.md", "mode": "create", "bytes": 5, "truncated": false,
                    "content_head": "hello"}})
}

#[tokio::test(flavor = "multi_thread")]
async fn a_withdrawn_approval_closes_its_prompt_or_leaves_the_queue_unanswered() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    for id in ["apr-1", "apr-2", "apr-3"] {
        broker.send(approval_request(id)).await;
    }
    h.wait("prompt", |_| !h.prompter.shown.lock().unwrap().is_empty())
        .await;
    // A queued one leaves the queue; the one on screen closes, and the next shows.
    broker
        .send(json!({"type": "approval_closed", "approval_id": "apr-2"}))
        .await;
    broker
        .send(json!({"type": "approval_closed", "approval_id": "apr-1"}))
        .await;
    h.wait("next prompt", |_| {
        h.prompter.shown.lock().unwrap().len() == 2
    })
    .await;
    assert_eq!(h.prompter.events(), ["show 1", "close 1", "show 2"]);
    assert!(h.prompter.shown.lock().unwrap()[1]
        .message
        .contains("hello"));
    // A late answer from the closed prompt is dropped: a withdrawn request gets none.
    h.prompter.answer_first(true);
    assert!(broker.quiet().await, "a withdrawn request gets no answer");
    // The prompt shown is apr-3's: its answer names it.
    h.prompter.answer_first(true);
    assert_eq!(broker.recv().await["approval_id"], "apr-3");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_approval_request_gets_its_own_prompt_in_turn_and_its_answer() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    broker.send(consent_request("req-1")).await;
    broker.send(approval_request("apr-1")).await;
    h.wait("prompt", |_| !h.prompter.shown.lock().unwrap().is_empty())
        .await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    // One prompt at a time: the approval waits behind the consent.
    assert_eq!(h.prompter.shown.lock().unwrap().len(), 1);
    h.prompter.answer_first(false);
    assert_eq!(broker.recv().await["request_id"], "req-1");
    h.wait("approval", |_| h.prompter.shown.lock().unwrap().len() == 2)
        .await;
    let shown = h.prompter.shown.lock().unwrap()[1].clone();
    assert_eq!(shown.title, "Allow this change?");
    assert!(shown
        .message
        .contains("File: draft.md (a new file, 5 bytes)."));
    assert!(shown.message.ends_with("\n│ hello"), "{}", shown.message);
    h.prompter.answer_first(true);
    assert_eq!(
        broker.recv().await,
        json!({"type": "approval", "approval_id": "apr-1", "answer": "allow"})
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unanswered_approval_expires_without_an_answer() {
    let mut h = harness(Setup {
        consent_timeout: Duration::from_millis(100),
        ..Setup::default()
    });
    let mut broker = h.connected().await;
    broker.send(approval_request("apr-1")).await;
    h.wait("closed", |_| h.prompter.events().len() == 2).await;
    assert_eq!(h.prompter.events(), ["show 1", "close 1"]);
    // No answer: the request expires, and is not the person's refusal.
    assert!(broker.quiet().await, "an expired request gets no answer");
    h.prompter.answer_first(true);
    assert!(broker.quiet().await, "the late allow is dropped");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_approval_waits_only_for_the_time_the_broker_gives_it() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    let mut first = approval_request("apr-1");
    first["wait_ms"] = json!(400);
    let mut second = approval_request("apr-2");
    second["wait_ms"] = json!(100);
    broker.send(first).await;
    broker.send(second).await;
    // Closed when the broker's time ends, well before the local five minutes, with no
    // answer.
    h.wait("closed", |_| h.prompter.events().len() == 2).await;
    // The one whose time ran out in line never shows; neither gets an answer.
    assert!(broker.quiet().await, "an expired request gets no answer");
    assert_eq!(h.prompter.events(), ["show 1", "close 1"]);
}

fn consent_request(id: &str) -> Value {
    json!({"type": "consent_request", "request_id": id, "agent_name": "Bot",
        "mode": {"access": "observe", "presence": "background"},
        "resource": "desktop:dev-1", "actions": ["screen.capture"]})
}

#[tokio::test(flavor = "multi_thread")]
async fn a_prompt_that_timed_out_is_closed_before_the_next_shows() {
    let mut h = harness(Setup {
        consent_timeout: Duration::from_millis(100),
        ..Setup::default()
    });
    let mut broker = h.connected().await;
    broker.send(consent_request("req-1")).await;
    broker.send(consent_request("req-2")).await;
    assert_eq!(broker.recv().await["request_id"], "req-1");
    assert_eq!(broker.recv().await["request_id"], "req-2");
    // Never two on screen: each is closed before the next is shown.
    let events = h.prompter.events();
    assert_eq!(events, ["show 1", "close 1", "show 2", "close 2"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answered_prompt_is_closed_and_the_next_is_shown() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    broker.send(consent_request("req-1")).await;
    broker.send(consent_request("req-2")).await;
    h.wait("prompt", |_| !h.prompter.shown.lock().unwrap().is_empty())
        .await;
    h.prompter.answer_first(true);
    assert_eq!(broker.recv().await["answer"], "allow");
    h.wait("second", |_| h.prompter.shown.lock().unwrap().len() == 2)
        .await;
    assert_eq!(h.prompter.events(), ["show 1", "close 1", "show 2"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_closes_the_prompt_and_shows_none_queued() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    broker.send(consent_request("req-1")).await;
    broker.send(consent_request("req-2")).await;
    h.wait("prompt", |_| !h.prompter.shown.lock().unwrap().is_empty())
        .await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    h.handle.send(Command::Stop);
    assert_eq!(broker.recv().await, json!({"type": "stop", "scope": "all"}));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(h.prompter.events(), ["show 1", "close 1"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn turning_the_opt_in_off_closes_the_prompt() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    broker.send(consent_request("req-1")).await;
    h.wait("prompt", |_| !h.prompter.shown.lock().unwrap().is_empty())
        .await;
    h.opt_in(false).await;
    assert_eq!(broker.recv().await, json!({"type": "shutdown"}));
    h.wait("closed", |_| h.prompter.events().len() == 2).await;
    assert_eq!(h.prompter.events(), ["show 1", "close 1"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_and_resume_reach_the_broker_and_its_state_is_shown() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    h.handle.send(Command::Stop);
    assert_eq!(broker.recv().await, json!({"type": "stop", "scope": "all"}));
    broker
        .send(json!({"type": "state", "relay": "attached", "stopped": true, "paused": false}))
        .await;
    h.wait("stopped", |v| v.stopped).await;
    h.handle.send(Command::Resume);
    assert_eq!(broker.recv().await, json!({"type": "resume"}));
    broker
        .send(
            json!({"type": "state", "relay": "attached", "stopped": false, "paused": true,
            "active_grant": {"grant_id": "g-1", "agent_id": "agent-1", "agent_name": "Bot\u{202E}\n",
                "live_grants": 2, "live_agents": 2,
                "mode": {"access": "control", "presence": "foreground"},
                "resource": "desktop:dev-1", "actions": ["pointer.click"], "expires_at_ms": 9}}),
        )
        .await;
    let view = h.wait("paused", |v| v.paused).await;
    assert!(!view.stopped);
    assert_eq!(view.active_grant.as_ref().unwrap().agent_id, "agent-1");
    let shown = serde_json::to_value(&view).unwrap();
    assert_eq!(shown["activeGrant"]["agentId"], "agent-1");
    assert_eq!(shown["activeGrant"]["expiresAtMs"], 9);
    assert_eq!(shown["activeGrant"]["agentName"], "Bot");
    assert_eq!(shown["activeGrant"]["liveGrants"], 2);
    assert_eq!(shown["activeGrant"]["liveAgents"], 2);
    broker
        .send(
            json!({"type": "activity", "command_id": "c-1", "action": "pointer.click", "at_ms": 5}),
        )
        .await;
    let view = h.wait("activity", |v| v.last_activity.is_some()).await;
    assert_eq!(view.last_activity.unwrap().action, "pointer.click");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_person_ends_one_grant_here_and_on_the_server() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    let listed = |ids: &[&str]| {
        let grants: Vec<Value> = ids
            .iter()
            .map(|id| {
                json!({"grant_id": id, "agent_id": "agent-1", "agent_name": "Bot\u{202E}\n",
                    "mode": {"access": "control", "presence": "background"},
                    "resource": "desktop:dev-1", "actions": ["elements.press"],
                    "expires_at_ms": GRANT_ENDS_MS})
            })
            .collect();
        json!({"type": "state", "relay": "attached", "stopped": false, "paused": false,
            "grants": grants})
    };
    broker.send(listed(&["g-1", "g-2"])).await;
    let view = h.wait("both listed", |v| v.grants.len() == 2).await;
    assert_eq!(view.grants[0].agent_name.as_deref(), Some("Bot"));
    h.server.lock().unwrap().revoke_failures = 1;

    // An id this broker does not hold is neither sent to it nor to the server: the next line
    // the broker reads is for the grant it listed.
    h.handle.send(Command::StopGrant("g-9".into()));
    h.handle.send(Command::StopGrant("g-2".into()));
    assert_eq!(
        broker.recv().await,
        json!({"type": "stop", "scope": "grant", "grant_id": "g-2"})
    );
    broker.send(listed(&["g-1"])).await;
    h.wait("one left", |v| v.grants.len() == 1).await;
    // The server is asked again after it could not be reached, under the same key.
    h.wait("the server told twice", |_| {
        h.server.lock().unwrap().revoked.len() == 2
    })
    .await;
    let asked = h.server.lock().unwrap().revoked.clone();
    assert_eq!(
        (asked[0].0.as_str(), asked[0].1.as_str()),
        (WORKSPACE, "g-2")
    );
    assert_eq!(asked[0], asked[1]);
    assert_eq!(asked[0].2.len(), 36);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_approval_that_did_not_take_effect_is_shown_until_dismissed() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    broker.send(consent_request("req-1")).await;
    h.wait("prompt", |_| !h.prompter.shown.lock().unwrap().is_empty())
        .await;
    h.prompter.answer_first(true);
    assert_eq!(broker.recv().await["answer"], "allow");
    broker
        .send(
            json!({"type": "grant_failed", "request_id": "req-1", "code": "grant_not_created",
            "message": "text from the gateway"}),
        )
        .await;
    h.wait("not created", |v| {
        v.grant_failed == Some(GrantFailed::NotCreated)
    })
    .await;
    // A state that follows keeps it: only the person, a new prompt or the broker ending
    // clears it.
    broker
        .send(json!({"type": "state", "relay": "attached", "stopped": false, "paused": false}))
        .await;
    let view = h
        .wait("state", |v| v.relay == Some(super::wire::Relay::Attached))
        .await;
    assert_eq!(view.grant_failed, Some(GrantFailed::NotCreated));
    // Only the host's own code reaches the WebView: no request id, no Gateway text.
    let shown = serde_json::to_value(&view).unwrap();
    assert_eq!(shown["grantFailed"], "not-created");
    let text = shown.to_string();
    assert!(
        !text.contains("req-1") && !text.contains("gateway"),
        "{text}"
    );
    h.handle.send(Command::DismissGrantFailed);
    h.wait("dismissed", |v| v.grant_failed.is_none()).await;
    assert_eq!(h.handle.view().status, Status::Running);
}

#[tokio::test(flavor = "multi_thread")]
async fn access_that_needs_approving_again_is_shown_until_the_next_prompt() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    broker
        .send(json!({"type": "grant_failed", "code": "lease_behind"}))
        .await;
    h.wait("approve again", |v| {
        v.grant_failed == Some(GrantFailed::ApproveAgain)
    })
    .await;
    broker.send(consent_request("req-2")).await;
    h.wait("cleared by the prompt", |v| v.grant_failed.is_none())
        .await;
    assert_eq!(h.prompter.events(), ["show 1"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_same_failure_reported_on_each_attach_shows_once() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    let attached = json!({"type": "state", "relay": "attached", "stopped": false, "paused": false});
    let lease_behind = json!({"type": "grant_failed", "code": "lease_behind"});
    for _ in 0..3 {
        broker.send(attached.clone()).await;
        broker.send(lease_behind.clone()).await;
    }
    broker
        .send(
            json!({"type": "activity", "command_id": "c-1", "action": "pointer.click", "at_ms": 1}),
        )
        .await;
    let view = h.wait("all read", |v| v.last_activity.is_some()).await;
    assert_eq!(view.grant_failed, Some(GrantFailed::ApproveAgain));
    // One notice: it appeared once and was never shown again while it showed.
    let appeared = |h: &Harness| {
        let seen = h.events.lock().unwrap();
        seen.windows(2)
            .filter(|w| w[0].grant_failed.is_none() && w[1].grant_failed.is_some())
            .count()
            + usize::from(seen.first().is_some_and(|v| v.grant_failed.is_some()))
    };
    assert_eq!(appeared(&h), 1);
    // Once dismissed, the next report is a new notice.
    h.handle.send(Command::DismissGrantFailed);
    h.wait("dismissed", |v| v.grant_failed.is_none()).await;
    broker.send(attached).await;
    broker.send(lease_behind).await;
    h.wait("shown again", |v| v.grant_failed.is_some()).await;
    assert_eq!(appeared(&h), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_approval_failure_this_app_does_not_know_changes_nothing() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    for line in [
        json!({"type": "grant_failed", "code": "grant_later"}),
        json!({"type": "grant_failed", "code": "Not A Code"}),
        json!({"type": "grant_failed"}),
    ] {
        broker.send(line).await;
    }
    broker
        .send(json!({"type": "state", "relay": "attached", "stopped": false, "paused": false}))
        .await;
    let view = h
        .wait("state", |v| v.relay == Some(super::wire::Relay::Attached))
        .await;
    assert_eq!(view.grant_failed, None);
    assert_eq!(view.status, Status::Running);
    assert!(broker.quiet().await, "the host answered an unknown failure");
    h.still_answers().await;
    assert_eq!(h.launches(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_without_computer_use_asks_to_sign_in_again_and_keeps_the_app_working() {
    let mut h = harness(Setup::default());
    h.server.lock().unwrap().enrol = Err(GatewayFailure::SignInAgain);
    let mut broker = h.switch_on().await;
    broker.start().await;
    broker
        .send(json!({"type": "public_key", "key": "ed25519:KEY="}))
        .await;
    let view = h.wait("sign in again", |v| v.not_connected.is_some()).await;
    assert_eq!(view.not_connected, Some(NotConnected::SignInAgain));
    // Nothing is signed out or stopped, and it is not retried on its own.
    assert_eq!(view.status, Status::Running);
    assert!(broker.quiet().await);
    assert_eq!(h.server.lock().unwrap().enrolled_keys.len(), 1);
    assert_eq!(
        h.server.lock().unwrap().session.as_deref(),
        Some("acct_lan")
    );

    // The same person signs in again, now with Computer Use: the same broker connects.
    {
        let mut server = h.server.lock().unwrap();
        server.sign_in_mark += 1;
        server.enrol = Ok(());
    }
    assert_eq!(broker.recv().await["type"], "connect");
    let view = h.wait("connected", |v| v.not_connected.is_none()).await;
    assert_eq!(view.status, Status::Running);
    assert_eq!(h.launches(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_token_refresh_of_the_same_account_keeps_the_broker_running() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    h.server.lock().unwrap().sign_in_mark += 1;
    // The session poll runs and finds the same account: nothing is ended or sent.
    assert!(broker.quiet().await);
    assert_eq!(h.handle.view().status, Status::Running);
    assert_eq!(h.launches(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_the_server_no_longer_knows_is_enrolled_again_once() {
    let mut h = harness(Setup::default());
    h.server.lock().unwrap().ticket_failure = Some(GatewayFailure::DeviceUnknown);
    let mut broker = h.switch_on().await;
    broker.start().await;
    broker
        .send(json!({"type": "public_key", "key": "ed25519:KEY="}))
        .await;
    let view = h.wait("refused", |v| v.not_connected.is_some()).await;
    assert_eq!(view.not_connected, Some(NotConnected::EnrolmentRefused));
    tokio::time::sleep(Duration::from_millis(100)).await;
    let server = h.server.lock().unwrap();
    assert_eq!((server.enrolled_keys.len(), server.tickets), (2, 2));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_switch_read_that_failed_is_read_again() {
    let mut h = harness(Setup::default());
    h.server.lock().unwrap().switch_failures = 1;
    // The retry waits six relay-key gaps (120 ms here) before reading again.
    let mut broker = h.switch_on().await;
    broker.start().await;
    h.wait("running", |v| v.status == Status::Running).await;
}

/// The broker's state, with `grant` live when there is one.
/// An expiry far ahead: nothing is held for a grant already past its own.
const GRANT_ENDS_MS: u64 = 4_102_444_800_000;

fn state(grant: Option<&str>, stopped: bool) -> Value {
    let mut state =
        json!({"type": "state", "relay": "attached", "stopped": stopped, "paused": false});
    if let Some(id) = grant {
        state["active_grant"] = json!({"grant_id": id, "agent_id": "agent-1", "agent_name": "Bot",
            "mode": {"access": "control", "presence": "foreground"},
            "resource": "desktop:dev-1", "actions": ["pointer.click"],
            "expires_at_ms": GRANT_ENDS_MS});
    }
    state
}

impl Harness {
    async fn indicator_says(&self, what: &str) {
        self.wait(what, |_| self.indicator.line().contains(what))
            .await;
    }

    async fn indicator_hidden(&self) {
        self.wait("the indicator hidden", |_| self.indicator.words().is_none())
            .await;
    }

    /// A broker with `g-1` live, whose indicator the person can see.
    async fn with_access(&mut self) -> FakeBroker {
        let mut broker = self.connected().await;
        broker.send(state(Some("g-1"), false)).await;
        self.indicator_says("can use this computer until").await;
        self.indicator.emit(Event::Seen(Seen::Yes));
        assert_eq!(broker.recv().await, told("g-1", 1, 1));
        broker
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_broker_hears_of_the_indicator_only_once_the_person_can_see_it() {
    let mut h = harness(only_asked_switch_reads());
    let mut broker = h.connected().await;
    assert_eq!(h.indicator.words(), None);
    broker.send(state(Some("g-1"), false)).await;
    h.indicator_says("“\u{2068}Bot\u{2069}” can use this computer until")
        .await;
    assert!(h.indicator.words().unwrap().can_stop);
    assert!(broker.quiet().await, "asked for is not on screen");
    // The page is told, and the host keeps looking.
    let view = h.wait("not shown", |v| v.indicator.is_some()).await;
    assert_eq!(view.indicator, Some(IndicatorNotice::NotShown));
    assert!(h.indicator.checks.load(Ordering::SeqCst) > 0);

    h.indicator.emit(Event::Seen(Seen::Yes));
    assert_eq!(broker.recv().await, told("g-1", 1, 1));
    h.wait("shown", |v| v.indicator.is_none()).await;

    // Covered or taken away: nothing runs until it is back.
    h.indicator.emit(Event::Seen(Seen::No));
    assert_eq!(broker.recv().await, json!({"type": "indicator"}));
    h.wait("not shown", |v| {
        v.indicator == Some(IndicatorNotice::NotShown)
    })
    .await;
    h.indicator.emit(Event::Seen(Seen::Yes));
    assert_eq!(broker.recv().await, told("g-1", 1, 1));

    // Another grant is told by its own id; the same one is not told twice.
    broker.send(state(Some("g-1"), false)).await;
    broker.send(state(Some("g-2"), false)).await;
    assert_eq!(broker.recv().await, told("g-2", 1, 1));
}

#[tokio::test(flavor = "multi_thread")]
async fn says_when_the_system_cannot_tell_whether_the_indicator_is_covered() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    broker.send(state(Some("g-1"), false)).await;
    h.indicator_says("can use this computer").await;
    h.indicator.emit(Event::Seen(Seen::MayBeCovered));
    assert_eq!(broker.recv().await["grant_id"], "g-1");
    h.wait("may be covered", |v| {
        v.indicator == Some(IndicatorNotice::MayBeCovered)
    })
    .await;
}

/// The window's thread hangs, so its last word is worth nothing: nobody knows what is on
/// screen, and Stop does not answer either.
#[tokio::test(flavor = "multi_thread")]
async fn an_indicator_that_stops_answering_counts_as_gone() {
    let mut h = harness(only_asked_switch_reads());
    let mut broker = h.with_access().await;
    assert!(broker.quiet().await, "it answers when asked");
    h.indicator.hangs.store(true, Ordering::SeqCst);
    assert_eq!(broker.recv().await, json!({"type": "indicator"}));
    h.wait("not shown", |v| {
        v.indicator == Some(IndicatorNotice::NotShown)
    })
    .await;
    // Nor does a new grant count as shown.
    broker.send(state(Some("g-2"), false)).await;
    assert!(broker.quiet().await);
    h.indicator.hangs.store(false, Ordering::SeqCst);
    h.indicator.draw();
    assert_eq!(broker.recv().await, told("g-2", 1, 1));
    h.wait("shown", |v| v.indicator.is_none()).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_second_grant_is_told_only_once_its_words_are_on_screen() {
    let mut h = harness(only_asked_switch_reads());
    let mut broker = h.with_access().await;
    h.indicator.draws_late.store(true, Ordering::SeqCst);
    let mut two = state(Some("g-1"), false);
    two["active_grant"]["live_grants"] = json!(2);
    two["active_grant"]["live_agents"] = json!(2);
    broker.send(two).await;
    h.indicator_says("2 permissions are active").await;
    assert!(broker.quiet().await, "the words before it are on screen");
    h.indicator.draws_late.store(false, Ordering::SeqCst);
    h.indicator.draw();
    assert_eq!(broker.recv().await, told("g-1", 2, 2));
    assert!(broker.quiet().await, "told once");
}

/// On Wayland the app may still get a list of windows, of XWayland's only.
#[tokio::test(flavor = "multi_thread")]
async fn does_not_trust_the_window_list_where_the_broker_reads_no_windows() {
    let mut h = harness(Setup::default());
    let mut broker = h.switch_on().await;
    assert_eq!(broker.recv().await["type"], "hello");
    broker
        .send(json!({"type": "ready", "broker_version": "0.1.0", "actions": []}))
        .await;
    assert_eq!(broker.recv().await["type"], "public_key");
    broker.send(state(Some("g-1"), false)).await;
    h.indicator_says("can use this computer").await;
    h.indicator.emit(Event::Seen(Seen::Yes));
    assert_eq!(broker.recv().await["grant_id"], "g-1");
    let view = h.wait("noticed", |v| v.indicator.is_some()).await;
    assert_eq!(view.indicator, Some(IndicatorNotice::MayBeCovered));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_indicator_goes_with_the_last_live_grant() {
    let mut h = harness(Setup::default());
    let mut broker = h.with_access().await;
    let old = h.indicator.events();
    broker.send(state(Some("g-2"), false)).await;
    assert_eq!(broker.recv().await["grant_id"], "g-2");
    assert!(h.indicator.words().is_some());
    broker.send(state(None, false)).await;
    h.indicator_hidden().await;

    // The next grant's indicator has to be seen itself: a late word from the last is not it.
    broker.send(state(Some("g-3"), false)).await;
    h.indicator_says("can use this computer").await;
    old(Event::Seen(Seen::Yes));
    assert!(broker.quiet().await);
    h.indicator.emit(Event::Seen(Seen::Yes));
    assert_eq!(broker.recv().await["grant_id"], "g-3");
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_on_the_indicator_says_stopped_only_once_the_broker_did() {
    let mut h = harness(Setup {
        result_shown: Duration::from_millis(200),
        ..Setup::default()
    });
    let mut broker = h.with_access().await;
    h.indicator.emit(Event::Stop);
    let stop = json!({"type": "stop", "scope": "all"});
    assert_eq!(broker.recv().await, stop);
    // A state the broker sent before it read the stop.
    broker.send(state(Some("g-1"), false)).await;
    h.indicator_says("not confirmed yet").await;
    // It can be pressed again.
    assert!(h.indicator.words().unwrap().can_stop);
    h.indicator.emit(Event::Stop);
    assert_eq!(broker.recv().await, stop);
    broker.send(state(None, true)).await;
    h.indicator_hidden().await;
    let said = h.indicator.said.lock().unwrap().clone();
    let after: Vec<_> = said
        .iter()
        .skip_while(|l| !l.starts_with("Stopping"))
        .map(|l| l.split('.').next().unwrap().to_owned())
        .collect();
    assert_eq!(
        after,
        [
            "Stopping…",
            "Dewee asked for the stop, but it is not confirmed yet",
            "Stopped",
            "hidden"
        ]
    );
}

/// The person pressed what they saw: an indicator replaced meanwhile still stops.
#[tokio::test(flavor = "multi_thread")]
async fn a_late_press_of_stop_still_stops() {
    let mut h = harness(Setup::default());
    let mut broker = h.with_access().await;
    let old = h.indicator.events();
    broker.send(state(None, false)).await;
    h.indicator_hidden().await;
    broker.send(state(Some("g-2"), false)).await;
    h.indicator_says("can use this computer").await;
    old(Event::Stop);
    assert_eq!(broker.recv().await, json!({"type": "stop", "scope": "all"}));
    h.indicator_says("Stopping").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_by_the_shortcut_shows_on_the_indicator_until_resumed() {
    let mut h = harness(Setup::default());
    let mut broker = h.with_access().await;
    broker.send(state(None, true)).await;
    h.indicator_says("Stopped.").await;
    assert!(!h.indicator.words().unwrap().can_stop);
    broker.send(state(None, false)).await;
    h.indicator_hidden().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn turning_computer_use_off_keeps_the_indicator_until_the_broker_has_ended() {
    let mut h = harness(Setup::default());
    let mut broker = h.with_access().await;
    h.opt_in(false).await;
    assert_eq!(broker.recv().await, json!({"type": "shutdown"}));
    h.indicator_says("Ending the agent’s access").await;
    assert!(!h.indicator.words().unwrap().can_stop);
    drop(broker);
    h.indicator_says("access has ended").await;
}

/// A broker that never closes its end is killed, and its access ended with it.
#[tokio::test(flavor = "multi_thread")]
async fn the_indicator_does_not_say_ending_forever() {
    let mut h = harness(Setup::default());
    let broker = h.with_access().await;
    h.opt_in(false).await;
    h.indicator_says("Ending the agent’s access").await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    h.indicator_says("access has ended").await;
    assert!(broker.killed.load(Ordering::SeqCst));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_broker_that_ends_on_its_own_ends_the_access_it_held() {
    let mut h = harness(Setup::default());
    let broker = h.with_access().await;
    drop(broker);
    h.indicator_says("access has ended").await;
    // The broker started next is told of its own grants, whatever their ids.
    let mut next = h.next_broker().await;
    next.start().await;
    next.send(state(Some("g-1"), false)).await;
    assert_eq!(next.recv().await["grant_id"], "g-1");
}
