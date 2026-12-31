//! Runs the broker while, and only while, Computer Use may run: someone is signed in, the
//! open workspace reports Computer Use `on`, and the person opted in on this device. When
//! either switch turns off, or the account or workspace changes, the broker is stopped.
//!
//! One task owns all state and handles one input at a time: the WebView's commands, the
//! broker's lines, server answers, the person's consent answers and timers. Every input
//! from a broker run carries that run's number, so nothing of an earlier run acts on a
//! later one.
//!
//! The computer is kept awake (`keep_awake`) only for the person's choice, only while an
//! agent holds access, and never past the time they chose; a stop, a lock, the end of the
//! access or Computer Use turning off ends it.
//!
//! This computer is unenrolled (`enrolments`) when the person turns the opt-in off or
//! removes it in the app, and by the session when they sign out. A removal that fails is
//! tried again while that account is signed in.
//!
//! The virtual screen (`Screen::Virtual`) runs as a supervisor of its own beside the
//! desktop's: its own broker, enrolment and grants. It runs only while the desktop's does
//! (`Command::Gate`), and when its access ends its broker is started afresh, which closes
//! the virtual screen and every program on it.
//!
//! A broker that never says `ready` leaves Computer Use unavailable, with the reason, and is
//! not started again until something changes (the opt-in, the workspace, the account) or
//! the person asks to try again. A broker that ends after `ready` is started again with a
//! growing delay, a bounded number of times.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tokio::io::AsyncWriteExt;
use tokio::sync::{mpsc, oneshot};

use super::consent::{self, Dismiss, FolderPicker, Locale, Prompter, Screen};
use super::enrolments::Enrolments;
use super::gateway::{Gateway, GatewayFailure};
use super::indicator::{self, Event, Indicator, Seen, Standing, Words};
use super::keep_awake::{self, Hold, Power, Refused};
use super::opt_in::OptInStore;
use super::process::{read_line, LaunchError, Launched, Launcher, Os, Process, Read};
use super::relay_url::{self, SocketRefused};
use super::view::{
    ComputerUseView, GrantFailed, IndicatorNotice, KeepAwake, KeepAwakeEnded, LastActivity,
    NotConnected, PausedBy, ServerSwitch, Status, Unavailable,
};
use super::wire::{
    self, Answer, ApprovalRequest, BrokerEvent, ConsentRequest, HostLine, ShownAccess,
};
use crate::auth::issuer::Issuer;
use crate::auth::session::{ComputerTicket, Installation};

/// How long the broker may take to say `ready`. On Linux the desktop portal asks the
/// person to share the screen before the provider starts, so this allows for an answer.
pub const READY_TIMEOUT: Duration = Duration::from_secs(180);
/// How long a consent prompt waits for an answer before it counts as a deny.
pub const CONSENT_TIMEOUT: Duration = Duration::from_secs(120);
/// How long an approval prompt waits for the person: the Gateway's own answer window.
pub const APPROVAL_TIMEOUT: Duration = Duration::from_secs(300);
/// How long a stopped broker has to end on its own before it is ended.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(3);
/// How long a virtual broker ended while it starts has before it is ended: its window manager
/// alone may take 10 seconds.
const VIRTUAL_START_GRACE: Duration = Duration::from_secs(15);
/// The longest wait for an ended virtual broker's stdout to close before the next is started
/// all the same.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(6);
/// How often the server switch is read again while a workspace is open.
pub const SWITCH_POLL: Duration = Duration::from_secs(30);
/// How many switch reads in a row may fail before the switch counts as unconfirmed and the
/// broker stops (with the periodic read, about two minutes). The kill switch wins: the host
/// does not run on a switch it cannot confirm.
pub const MAX_SWITCH_FAILURES: u32 = 4;
/// How often the access indicator is looked at while it shows.
const INDICATOR_TICK: Duration = Duration::from_secs(1);
/// How long the indicator may take to appear, or to come back, before the app says it is not
/// on screen, and how long its window may not answer before it counts as gone. The broker
/// holds every command from the start of the first, and from the end of the second.
const INDICATOR_WAIT: Duration = Duration::from_secs(3);
/// How long a stop may take before the indicator says it is not confirmed.
const STOP_CONFIRM: Duration = Duration::from_secs(2);
/// How long the indicator says how the access ended.
const RESULT_SHOWN: Duration = Duration::from_secs(6);
/// The most consent requests kept waiting behind the one shown; more are denied.
const MAX_QUEUED_CONSENTS: usize = 8;

/// How often the lock and the time limit are checked while keeping awake is chosen.
const KEEP_AWAKE_TICK: Duration = Duration::from_secs(2);
/// The longest a lock read may take: past it, a lock could not be noticed.
const LOCK_READ_LIMIT: Duration = Duration::from_secs(20);
/// The shortest wait before a removal that failed is tried again.
const REMOVAL_RETRY: Duration = Duration::from_secs(60);

/// How often the server is told of one ended grant while it cannot be reached.
const REVOKE_ATTEMPTS: u32 = 5;

/// A random UUID (version 4), the idempotency key of one of the person's presses.
fn random_uuid() -> Option<String> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).ok()?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|byte| format!("{byte:02x}")).collect();
    Some(format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}

/// Restarts after the broker ended while it ran.
#[derive(Clone, Copy, Debug)]
pub struct Backoff {
    /// The first delay; each next one doubles, up to `max`.
    pub first: Duration,
    pub max: Duration,
    /// How many restarts in a row before Computer Use shows as unavailable.
    pub attempts: u32,
    /// A run at least this long resets the count.
    pub stable_after: Duration,
}

impl Backoff {
    fn delay(&self, attempt: u32) -> Duration {
        let factor = 1u32 << attempt.saturating_sub(1).min(16);
        self.first.saturating_mul(factor).min(self.max)
    }
}

/// Timings and the system the supervisor works with.
#[derive(Clone, Debug)]
pub struct Config {
    /// This build's identifier: `hello`'s `build`, which also names the broker's secure-store
    /// service.
    pub build: String,
    /// The broker's own data folder, for its grant journal.
    pub data_dir: Option<PathBuf>,
    pub os: Os,
    /// The person's own screen, or the virtual one beside it.
    pub screen: Screen,
    pub ready_timeout: Duration,
    pub consent_timeout: Duration,
    pub approval_timeout: Duration,
    pub backoff: Backoff,
    /// The shortest time between two relay keys, and the wait after a server failure.
    pub ticket_gap: Duration,
    /// How often the session is checked for an account change.
    pub session_poll: Duration,
    /// How often the open workspace's switch is read again, so a switch turned off on the
    /// server stops the broker within this time (plus the read itself).
    pub switch_poll: Duration,
    pub indicator: IndicatorTimes,
    pub keep_awake_tick: Duration,
    /// One minute of the time the person chooses for keeping awake.
    pub keep_awake_minute: Duration,
    pub lock_read_limit: Duration,
    pub removal_retry: Duration,
}

/// The access indicator's timings.
#[derive(Clone, Copy, Debug)]
pub struct IndicatorTimes {
    pub tick: Duration,
    pub wait: Duration,
    pub stop_confirm: Duration,
    pub result_shown: Duration,
}

impl Config {
    pub fn new(build: String, data_dir: Option<PathBuf>, os: Os) -> Self {
        Self {
            build,
            data_dir,
            os,
            screen: Screen::Desktop,
            ready_timeout: READY_TIMEOUT,
            consent_timeout: CONSENT_TIMEOUT,
            approval_timeout: APPROVAL_TIMEOUT,
            backoff: Backoff {
                first: Duration::from_secs(1),
                max: Duration::from_secs(60),
                attempts: 5,
                stable_after: Duration::from_secs(120),
            },
            // The server allows 20 relay keys a minute per person.
            ticket_gap: Duration::from_secs(5),
            session_poll: Duration::from_secs(5),
            switch_poll: SWITCH_POLL,
            keep_awake_tick: KEEP_AWAKE_TICK,
            keep_awake_minute: Duration::from_secs(60),
            lock_read_limit: LOCK_READ_LIMIT,
            removal_retry: REMOVAL_RETRY,
            indicator: IndicatorTimes {
                tick: INDICATOR_TICK,
                wait: INDICATOR_WAIT,
                stop_confirm: STOP_CONFIRM,
                result_shown: RESULT_SHOWN,
            },
        }
    }
}

/// What the supervisor works through.
pub struct Deps {
    pub launcher: Arc<dyn Launcher>,
    /// None in a build without sign-in.
    pub gateway: Option<Arc<dyn Gateway>>,
    pub prompter: Arc<dyn Prompter>,
    /// The folder picker for requests that ask the person to pick a folder.
    pub picker: Arc<dyn FolderPicker>,
    /// Shows who has access, with Stop, while Dewee's window may be hidden.
    pub indicator: Arc<dyn Indicator>,
    pub opt_in: OptInStore,
    /// What this computer is enrolled as.
    pub enrolments: Arc<Enrolments>,
    /// Keeps the computer awake.
    pub power: Arc<dyn Power>,
    /// Told of every view change.
    pub notify: Arc<dyn Fn(&ComputerUseView) + Send + Sync>,
}

/// The WebView's requests. None of them can answer consent or grant anything.
pub enum Command {
    /// The open workspace (none when signed out or none is open) and the app's language.
    /// Sent on every change; the host reads the workspace's switch itself.
    Sync {
        workspace_id: Option<String>,
        locale: Locale,
    },
    SetOptIn(bool, oneshot::Sender<Result<(), String>>),
    Stop,
    /// The person ends one grant; the others stay. Nothing where this broker does not hold it.
    StopGrant(String),
    /// The person's pause: the running action ends and no other starts; grants stay.
    Pause,
    Resume,
    /// Try again after Computer Use showed as unavailable.
    Retry,
    /// The person has read that an approval did not take effect.
    DismissGrantFailed,
    /// Keep the computer awake for this many minutes while an agent holds access, or stop
    /// doing so.
    KeepAwake(Option<u32>),
    /// The person removed this computer in the app: the server no longer has `device_id`.
    DeviceRemoved {
        device_id: String,
    },
    /// Their removal of this computer did not happen.
    DeviceKept {
        device_id: String,
    },
    /// Whether the virtual screen may run: only while the desktop's Computer Use does.
    Gate(bool),
    /// Another broker's prompt is on screen, or gone: while it is, the desktop's broker
    /// presses nothing. `applied` is told once no input can run any more.
    Hold {
        on: bool,
        applied: Option<oneshot::Sender<()>>,
    },
}

/// The handle the app keeps.
#[derive(Clone)]
pub struct Handle {
    tx: mpsc::UnboundedSender<Input>,
    view: Arc<Mutex<ComputerUseView>>,
}

impl Handle {
    pub fn send(&self, command: Command) {
        let _ = self.tx.send(Input::Command(command));
    }

    pub fn view(&self) -> ComputerUseView {
        self.view
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }
}

enum Input {
    Command(Command),
    /// Some server was pinned or unpinned.
    PinsChanged,
    Line {
        run: u64,
        read: Read,
    },
    ReadyTimeout {
        run: u64,
    },
    /// An ended virtual broker's stdout did not close in time.
    Drained {
        run: u64,
    },
    Restart {
        run: u64,
    },
    Switch {
        epoch: u64,
        read: u64,
        result: Result<bool, GatewayFailure>,
    },
    Enrolled {
        run: u64,
        account: String,
        workspace_id: String,
        result: Result<String, GatewayFailure>,
    },
    /// A removal of an installation ended.
    Unenrolled {
        account: String,
        device_id: String,
        result: Result<(), GatewayFailure>,
    },
    KeepAwakeTick {
        token: u64,
    },
    /// Whether the screen is locked; none when the system does not say.
    ScreenLocked {
        token: u64,
        locked: Option<bool>,
    },
    Held {
        token: u64,
        result: Result<Hold, Refused>,
    },
    RetryEnrol {
        run: u64,
    },
    Ticket {
        run: u64,
        result: Result<ComputerTicket, GatewayFailure>,
    },
    TicketDue {
        run: u64,
    },
    Consent {
        run: u64,
        request_id: String,
        allow: bool,
    },
    ConsentTimeout {
        run: u64,
        request_id: String,
    },
    /// The person's answer in an approval prompt.
    Approval {
        run: u64,
        approval_id: String,
        allow: bool,
    },
    ApprovalTimeout {
        run: u64,
        approval_id: String,
    },
    /// The folder picker closed: `path` is the folder picked, if any.
    FolderPicked {
        run: u64,
        request_id: String,
        path: Option<String>,
    },
    Poll,
    SwitchPoll,
    /// From the indicator shown as `token`, with its words number `words`.
    Indicator {
        token: u64,
        words: u64,
        event: Event,
    },
    IndicatorTick {
        token: u64,
    },
}

/// Why the access indicator shows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    /// The broker reports a live grant.
    Live,
    /// The person pressed Stop at this time; the broker has not said it stopped.
    Stopping(Instant),
    /// The host is ending this broker run, which held a live grant; at this time it has been
    /// ended if it did not end on its own.
    Ending { run: u64, until: Instant },
    /// How the access ended, shown until this time.
    Result(Standing, Instant),
}

/// The access indicator, from when it shows until it is hidden.
struct Indicated {
    token: u64,
    phase: Phase,
    seen: Seen,
    /// When its window last answered. One that no longer answers cannot be seen for sure, nor
    /// can its Stop be pressed.
    answered_at: Instant,
    /// Since when it has not been on screen.
    unseen_since: Instant,
    /// The access the broker was last told it tells of.
    told: Option<ShownAccess>,
    words: Option<Words>,
    /// Which words it shows now, counted, and which of them were last seen.
    words_number: u64,
    seen_number: u64,
}

impl Indicated {
    /// The person has not been able to see it since `since`: the broker is told, and runs
    /// nothing.
    fn lost(&mut self, since: Instant, broker: Option<&Broker>) {
        if self.seen == Seen::No {
            return;
        }
        self.seen = Seen::No;
        self.unseen_since = since;
        if self.told.take().is_some() {
            if let Some(b) = broker {
                b.send(wire::indicator(None));
            }
        }
    }
}

/// A request for the person's answer in a native prompt.
enum Ask {
    Consent(ConsentRequest),
    /// An approval request and when its answer time ends, counted from its arrival so the
    /// time it waits in line counts too.
    Approval(ApprovalRequest, Instant),
}

/// The key of a shown approval prompt: `/` is in no id, so it never names a consent
/// request.
fn approval_key(approval_id: &str) -> String {
    format!("approval/{approval_id}")
}

/// A broker run.
struct Broker {
    run: u64,
    writer: mpsc::UnboundedSender<HostLine>,
    process: Box<dyn Process>,
    platform: &'static str,
    ready_at: Option<Instant>,
    broker_version: String,
    /// The broker can read this session's windows. Where it cannot, the window list this
    /// app gets is not all of them either (Wayland, XWayland included).
    reads_windows: bool,
    public_key: Option<String>,
    device_id: Option<String>,
    /// The device was enrolled again in this run after the server no longer knew it.
    reenrolled: bool,
    /// The sign-in lacked Computer Use; this is the sign-in it was seen with, so the next
    /// one (signing in again) tries once more.
    sign_in_again: Option<u64>,
    ticket_in_flight: bool,
    ticket_due: bool,
    last_ticket: Option<Instant>,
    /// A `connect` was sent and the broker has not reported a state since.
    connect_pending: bool,
    /// The socket of the last `connect`, the server whose ticket named it, and the
    /// certificate pins the broker holds it to.
    socket: Option<(Issuer, String, Vec<String>)>,
    /// The broker refused a line the host sent; it ends, and is not started again.
    refused_line: Option<Unavailable>,
    /// The request whose prompt is on screen; dropping its `Dismiss` closes the prompt.
    shown_consent: Option<(String, Dismiss)>,
    /// Consent and approval requests waiting behind the prompt shown, one prompt at a time.
    queued_consents: VecDeque<Ask>,
    /// For the request shown, when it asks for a folder: the request while the picker is
    /// open, then the folder picked while its prompt is on screen. The path goes to the
    /// broker with an allow and nowhere else.
    picking: Option<ConsentRequest>,
    picked_path: Option<String>,
}

impl Broker {
    fn send(&self, line: HostLine) {
        let _ = self.writer.send(line);
    }
}

/// The person's choice to keep the computer awake, for one session of access.
struct Awake {
    token: u64,
    until: Instant,
    /// The same end on the wall clock, which moves on while the computer sleeps.
    until_ms: u64,
    /// An agent has held access since it was chosen: the choice ends with that access.
    had_access: bool,
    /// The screen was last seen unlocked. Nothing is held before it was.
    unlocked: bool,
    checking: bool,
    asking: bool,
    hold: Option<Hold>,
}

/// The person's stop, pause or resume.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Lane {
    Stop,
    Pause,
    Resume,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

struct Actor {
    cfg: Config,
    deps: Deps,
    tx: mpsc::UnboundedSender<Input>,
    shared: Arc<Mutex<ComputerUseView>>,
    view: ComputerUseView,
    opt_in: bool,
    locale: Locale,
    workspace: Option<String>,
    session: Option<String>,
    /// Failed reads of the switch in a row; a successful read resets it.
    switch_failures: u32,
    /// Only a switch read started in the current epoch counts. It moves on when the account
    /// or workspace changes, and when the server answers an enrolment or a relay key with
    /// `Off`: a read started before that may still say `On`, and must not start the broker
    /// again.
    epoch: u64,
    /// Switch reads started, and the newest that gave an answer. Reads can overlap, and an
    /// older one that answers last must not undo a newer answer.
    reads: u64,
    newest_read: u64,
    server_on: Option<bool>,
    broker: Option<Broker>,
    runs: u64,
    unavailable: Option<Unavailable>,
    crashes: u32,
    restart_pending: bool,
    indicated: Option<Indicated>,
    indicators: u64,
    awake: Option<Awake>,
    awake_ended: Option<KeepAwakeEnded>,
    awakes: u64,
    /// Removals sent and not yet answered, by account and device.
    removals_in_flight: HashSet<(String, String)>,
    /// When a removal that failed may be tried again.
    removal_after: HashMap<(String, String), Instant>,
    removed_here: bool,
    /// The virtual screen waits for this to be let run; the desktop's is always let.
    gate: bool,
    /// The run of an ended virtual broker whose process is still there: the next waits for
    /// it, as it holds the grant journal.
    draining: Option<u64>,
    /// The virtual screen's access ended, so its broker is started afresh.
    recycle: bool,
    /// The person's stop or pause, until they resume: brokers come and go, and one that was
    /// not ready, or whose journal does not hold it, would start running.
    lane: Option<Lane>,
    /// Another broker's prompt is on screen.
    hold: bool,
    hold_applied: Option<oneshot::Sender<()>>,
}

fn lane_wire(lane: Lane) -> HostLine {
    match lane {
        Lane::Stop => wire::stop(),
        Lane::Pause => wire::pause(),
        Lane::Resume => wire::resume(),
    }
}

/// Starts the supervisor on the current Tokio runtime.
pub fn start(cfg: Config, deps: Deps) -> Handle {
    let (tx, rx) = mpsc::unbounded_channel();
    let opt_in = deps.opt_in.load();
    let view = ComputerUseView::off(cfg.os.platform(), opt_in);
    let shared = Arc::new(Mutex::new(view.clone()));
    let gate = cfg.screen == Screen::Desktop;
    let mut actor = Actor {
        cfg,
        deps,
        tx: tx.clone(),
        shared: shared.clone(),
        view,
        opt_in,
        locale: Locale::En,
        workspace: None,
        session: None,
        switch_failures: 0,
        epoch: 0,
        reads: 0,
        newest_read: 0,
        server_on: None,
        broker: None,
        runs: 0,
        unavailable: None,
        crashes: 0,
        restart_pending: false,
        indicated: None,
        indicators: 0,
        awake: None,
        awake_ended: None,
        awakes: 0,
        removals_in_flight: HashSet::new(),
        removal_after: HashMap::new(),
        removed_here: false,
        gate,
        draining: None,
        recycle: false,
        lane: None,
        hold: false,
        hold_applied: None,
    };
    // Off is off: an installation left from a run that ended before it was removed goes.
    if !opt_in {
        actor.deps.enrolments.remove_all();
    }
    actor.publish();
    if let Some(gateway) = actor.deps.gateway.as_ref() {
        let (mut changes, tx) = (gateway.pin_changes(), tx.clone());
        tokio::spawn(async move {
            while changes.changed().await.is_ok() {
                if tx.send(Input::PinsChanged).is_err() {
                    return;
                }
            }
        });
    }
    every(&tx, actor.cfg.session_poll, || Input::Poll);
    every(&tx, actor.cfg.switch_poll, || Input::SwitchPoll);
    tokio::spawn(actor.run(rx));
    Handle { tx, view: shared }
}

/// Sends an input every `period` until the supervisor ends.
fn every(tx: &mpsc::UnboundedSender<Input>, period: Duration, input: fn() -> Input) {
    let tx = tx.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(period).await;
            if tx.send(input()).is_err() {
                return;
            }
        }
    });
}

/// Sends `input` after `delay`.
fn later(tx: &mpsc::UnboundedSender<Input>, delay: Duration, input: Input) {
    let tx = tx.clone();
    tokio::spawn(async move {
        tokio::time::sleep(delay).await;
        let _ = tx.send(input);
    });
}

impl Actor {
    async fn run(mut self, mut rx: mpsc::UnboundedReceiver<Input>) {
        while let Some(input) = rx.recv().await {
            self.handle(input);
            self.publish();
            // After the publish, so what was said last (a stop) has been shown.
            if std::mem::take(&mut self.recycle) {
                self.end_broker();
                self.reconcile();
                self.publish();
            }
        }
        self.end_broker();
    }

    fn current(&self, run: u64) -> Option<&Broker> {
        self.broker.as_ref().filter(|b| b.run == run)
    }

    fn current_mut(&mut self, run: u64) -> Option<&mut Broker> {
        self.broker.as_mut().filter(|b| b.run == run)
    }

    /// Why Computer Use can never run in this build or on this system.
    fn fixed_unavailable(&self) -> Option<Unavailable> {
        if self.deps.gateway.is_none() {
            return Some(Unavailable::NotInThisBuild);
        }
        self.cfg.os.hello_platform().err()
    }

    fn wanted(&self) -> bool {
        self.gate
            && self.opt_in
            && self.session.is_some()
            && self.workspace.is_some()
            && self.server_on == Some(true)
            && self.fixed_unavailable().is_none()
    }

    /// Forgets what made the broker unavailable, so it may start again.
    fn reset(&mut self) {
        self.unavailable = None;
        self.crashes = 0;
        self.restart_pending = false;
    }

    fn handle(&mut self, input: Input) {
        match input {
            Input::Command(command) => self.command(command),
            Input::PinsChanged => self.pins_changed(),
            Input::Line { run, read } => self.line(run, read),
            Input::ReadyTimeout { run } => {
                if self.current(run).is_some_and(|b| b.ready_at.is_none()) {
                    eprintln!("Computer Use: the broker did not say it was ready in time");
                    self.fail_before_ready(Unavailable::NoAnswer);
                }
            }
            Input::Drained { run } => {
                if self.draining == Some(run) {
                    self.draining = None;
                }
            }
            Input::Restart { run } => {
                if self.runs == run && self.restart_pending {
                    self.restart_pending = false;
                }
            }
            Input::Switch {
                epoch,
                read,
                result,
            } => {
                if epoch == self.epoch && read > self.newest_read {
                    // A failed read says nothing about the switch: an older answer still counts.
                    if !matches!(result, Err(GatewayFailure::Unavailable { .. })) {
                        self.newest_read = read;
                    }
                    match result {
                        // A read that answers again starts the broker again if the switch
                        // is on; nobody has to do anything.
                        Ok(on) => {
                            self.server_on = Some(on);
                            self.switch_failures = 0;
                        }
                        Err(GatewayFailure::SignedOut) => self.session = None,
                        // A failed read leaves the broker running on the switch last read,
                        // until reads have failed `MAX_SWITCH_FAILURES` times in a row: then
                        // the switch is unconfirmed and the broker stops. The periodic read
                        // keeps trying.
                        Err(GatewayFailure::Unavailable { .. }) => {
                            self.switch_failures = self.switch_failures.saturating_add(1);
                            if self.switch_failures >= MAX_SWITCH_FAILURES
                                && self.server_on.is_some()
                            {
                                eprintln!("Computer Use: the workspace's switch could not be read, so Computer Use stops until it can");
                                self.server_on = None;
                            }
                        }
                        Err(_) => self.server_on = Some(false),
                    }
                }
            }
            Input::Enrolled {
                run,
                account,
                workspace_id,
                result,
            } => {
                // Kept even when the run has ended since: the server has the installation.
                if let Ok(device_id) = &result {
                    // Not wanted once the opt-in went off or the account signed out while
                    // the enrolment ran.
                    let signed_in = self.deps.gateway.as_ref().and_then(|g| g.session());
                    let wanted = self.opt_in && signed_in.as_ref() == Some(&account);
                    self.deps
                        .enrolments
                        .record(&account, &workspace_id, device_id, wanted);
                }
                self.enrolled(run, result)
            }
            Input::Unenrolled {
                account,
                device_id,
                result,
            } => self.unenrolled(account, device_id, result),
            Input::KeepAwakeTick { token } => self.keep_awake_tick(token),
            Input::ScreenLocked { token, locked } => {
                if let Some(awake) = self.awake.as_mut().filter(|a| a.token == token) {
                    awake.checking = false;
                    match locked {
                        Some(false) => awake.unlocked = true,
                        Some(true) => self.end_awake(Some(KeepAwakeEnded::Locked)),
                        None => self.end_awake(Some(KeepAwakeEnded::Unavailable)),
                    }
                }
            }
            // A hold answered for a choice that ended is dropped here, which releases it.
            Input::Held { token, result } => {
                if let Some(awake) = self.awake.as_mut().filter(|a| a.token == token) {
                    awake.asking = false;
                    match result {
                        Ok(hold) => awake.hold = Some(hold),
                        Err(Refused) => self.end_awake(Some(KeepAwakeEnded::Unavailable)),
                    }
                }
            }
            Input::RetryEnrol { run } => self.enrol(run),
            Input::Ticket { run, result } => self.ticket(run, result),
            Input::TicketDue { run } => {
                if let Some(b) = self.current_mut(run) {
                    b.ticket_due = false;
                }
                self.fetch_ticket(run);
            }
            Input::Consent {
                run,
                request_id,
                allow,
            } => self.answer(
                run,
                &request_id,
                if allow { Answer::Allow } else { Answer::Deny },
            ),
            Input::ConsentTimeout { run, request_id } => {
                self.answer(run, &request_id, Answer::Deny)
            }
            Input::FolderPicked {
                run,
                request_id,
                path,
            } => self.folder_picked(run, &request_id, path),
            Input::Approval {
                run,
                approval_id,
                allow,
            } => self.answer_approval(
                run,
                &approval_id,
                Some(if allow { Answer::Allow } else { Answer::Deny }),
            ),
            // Unanswered, the request expires: no answer is sent, so it is not the person's
            // refusal, and the agent's next call asks again.
            Input::ApprovalTimeout { run, approval_id } => {
                self.answer_approval(run, &approval_id, None)
            }
            Input::Poll => {
                let session = self.deps.gateway.as_ref().and_then(|g| g.session());
                if session != self.session && self.session.is_some() {
                    // Another account, or signed out: nothing of the previous one runs on.
                    self.change_scope(None, session);
                }
                self.after_sign_in_again();
            }
            Input::SwitchPoll => self.read_switch(),
            Input::Indicator {
                token,
                words,
                event,
            } => self.indicator_event(token, words, event),
            Input::IndicatorTick { token } => {
                if self.indicated.as_ref().is_some_and(|i| i.token == token) {
                    self.deps.indicator.check();
                    later(
                        &self.tx,
                        self.cfg.indicator.tick,
                        Input::IndicatorTick { token },
                    );
                }
            }
        }
        self.reconcile();
        self.retry_removals();
    }

    fn command(&mut self, command: Command) {
        match command {
            Command::Sync {
                workspace_id,
                locale,
            } => {
                self.locale = locale;
                let session = self.deps.gateway.as_ref().and_then(|g| g.session());
                let workspace = workspace_id.filter(|_| session.is_some());
                if workspace != self.workspace || session != self.session {
                    self.change_scope(workspace, session);
                }
                self.read_switch();
            }
            Command::SetOptIn(on, reply) => {
                let saved = self.deps.opt_in.save(on);
                if saved.is_ok() {
                    self.opt_in = on;
                    self.removed_here = false;
                    // A stop or pause stays: only the person's resume lifts it.
                    self.reset();
                    if !on {
                        self.removal_after.clear();
                        self.deps.enrolments.remove_all();
                    }
                }
                let _ = reply.send(saved);
            }
            Command::Stop => {
                // Before the broker says it stopped: the computer may sleep again now.
                self.end_awake(None);
                // Shown consent prompts no longer matter: a stopped device takes no answer, so
                // the prompt on screen is closed and none queued is shown.
                if let Some(b) = self.broker.as_mut() {
                    b.shown_consent = None;
                    b.queued_consents.clear();
                    b.picking = None;
                    b.picked_path = None;
                }
                self.lane_line(Lane::Stop);
                if let Some(i) = self.indicated.as_mut().filter(|i| i.phase == Phase::Live) {
                    i.phase = Phase::Stopping(Instant::now());
                }
            }
            Command::StopGrant(grant_id) => self.stop_grant(grant_id),
            Command::Pause => self.lane_line(Lane::Pause),
            Command::Resume => self.lane_line(Lane::Resume),
            Command::Gate(open) => self.gate = open,
            Command::Hold { on, applied } => {
                self.hold = on;
                self.hold_applied = None;
                match self.broker.as_ref().filter(|b| b.ready_at.is_some()) {
                    Some(b) => {
                        b.send(wire::hold(on));
                        self.hold_applied = applied;
                    }
                    // No broker runs, so no input does.
                    None => {
                        if let Some(applied) = applied {
                            let _ = applied.send(());
                        }
                    }
                }
            }
            Command::Retry => {
                self.reset();
                self.read_switch();
            }
            Command::DismissGrantFailed => self.view.grant_failed = None,
            Command::KeepAwake(Some(minutes)) => self.keep_awake(minutes),
            Command::KeepAwake(None) => {
                self.end_awake(None);
                self.awake_ended = None;
            }
            Command::DeviceRemoved { device_id } => {
                self.deps.enrolments.removal_settled(&device_id, true);
                if let Err(error) = self.deps.opt_in.save(false) {
                    eprintln!("Computer Use: the opt-in could not be saved: {error}");
                }
                // Off even when it could not be saved: the person removed this computer.
                self.opt_in = false;
                self.removed_here = true;
                self.removal_after.clear();
                self.deps.enrolments.remove_all();
                self.reset();
            }
            Command::DeviceKept { device_id } => {
                self.deps.enrolments.removal_settled(&device_id, false);
                if let Some(run) = self.broker.as_ref().map(|b| b.run) {
                    self.fetch_ticket(run);
                }
            }
        }
    }

    /// Sends the person's stop, pause or resume. A stop or pause is also kept, for every
    /// broker started until they resume.
    fn lane_line(&mut self, lane: Lane) {
        self.lane = match lane {
            Lane::Resume => None,
            // A pause does not lift a stop.
            Lane::Pause if self.lane == Some(Lane::Stop) => self.lane,
            other => Some(other),
        };
        if let Some(b) = self.broker.as_ref().filter(|b| b.ready_at.is_some()) {
            b.send(lane_wire(lane));
        }
    }

    /// Ends one grant: the broker refuses it from this line on, and the server is told, so it
    /// is over everywhere.
    fn stop_grant(&mut self, grant_id: String) {
        // Only a grant this broker listed: the virtual screen's broker is asked too.
        if !self.view.grants.iter().any(|g| g.grant_id == grant_id) {
            return;
        }
        let Some(line) = wire::stop_grant(&grant_id) else {
            return;
        };
        if let Some(b) = self.broker.as_ref().filter(|b| b.ready_at.is_some()) {
            b.send(line);
        }
        let (Some(gateway), Some(workspace)) = (self.deps.gateway.clone(), self.workspace.clone())
        else {
            return;
        };
        let Some(key) = random_uuid() else {
            eprintln!("Computer Use: the server was not told that a grant was ended");
            return;
        };
        let wait = self.cfg.removal_retry;
        tokio::spawn(async move {
            for attempt in 1..=REVOKE_ATTEMPTS {
                let revoke = gateway.revoke_grant(workspace.clone(), grant_id.clone(), key.clone());
                match revoke.await {
                    Ok(()) => return,
                    Err(GatewayFailure::Unavailable { retry_after_ms })
                        if attempt < REVOKE_ATTEMPTS =>
                    {
                        let asked = retry_after_ms.map(Duration::from_millis);
                        tokio::time::sleep(asked.map_or(wait, |a| a.max(wait))).await;
                    }
                    Err(_) => break,
                }
            }
            // The broker still refuses it; the grant ends on the server when it expires.
            eprintln!("Computer Use: the server was not told that a grant was ended");
        });
    }

    /// No broker is left to press anything, so a waiting prompt may show.
    fn release_hold_wait(&mut self) {
        if let Some(applied) = self.hold_applied.take() {
            let _ = applied.send(());
        }
    }

    fn change_scope(&mut self, workspace: Option<String>, session: Option<String>) {
        self.workspace = workspace;
        self.session = session;
        self.epoch += 1;
        self.switch_failures = 0;
        self.server_on = None;
        self.end_broker();
        self.reset();
        self.end_awake(None);
        self.awake_ended = None;
        self.removal_after.clear();
    }

    /// Reads the open workspace's switch again.
    fn read_switch(&mut self) {
        let (Some(gateway), Some(workspace)) = (self.deps.gateway.clone(), self.workspace.clone())
        else {
            return;
        };
        self.reads += 1;
        let (tx, epoch, read) = (self.tx.clone(), self.epoch, self.reads);
        tokio::spawn(async move {
            let result = gateway.server_switch(workspace).await;
            let _ = tx.send(Input::Switch {
                epoch,
                read,
                result,
            });
        });
    }

    /// Starts or stops the broker to match the switches.
    fn reconcile(&mut self) {
        if !self.wanted() {
            self.end_broker();
            return;
        }
        if self.broker.is_none()
            && self.draining.is_none()
            && self.unavailable.is_none()
            && !self.restart_pending
        {
            self.launch();
        }
    }

    fn launch(&mut self) {
        let platform = match self.cfg.os.hello_platform() {
            Ok(p) => p,
            Err(reason) => {
                self.unavailable = Some(reason);
                return;
            }
        };
        let hello = self.cfg.data_dir.as_deref().and_then(|dir| {
            wire::hello(&wire::Hello {
                build: &self.cfg.build,
                platform,
                data_dir: dir,
                server_switch_on: true,
                device_opt_in: true,
            })
        });
        let Some(hello) = hello else {
            eprintln!("Computer Use: this app has no usable data folder for the broker");
            self.unavailable = Some(Unavailable::Failed);
            return;
        };
        let Launched {
            output,
            input,
            process,
        } = match self.deps.launcher.launch() {
            Ok(launched) => launched,
            Err(LaunchError::Missing) => {
                eprintln!("Computer Use: the broker is not part of this build");
                self.unavailable = Some(Unavailable::Missing);
                return;
            }
            Err(LaunchError::Failed) => {
                eprintln!("Computer Use: the broker could not be started");
                self.unavailable = Some(Unavailable::CouldNotStart);
                return;
            }
        };
        self.runs += 1;
        let run = self.runs;
        // Lines are written in order by one task, so a broker that stops reading never
        // holds up the supervisor.
        let (writer, mut lines) = mpsc::unbounded_channel::<HostLine>();
        tokio::spawn(async move {
            let mut input = input;
            while let Some(line) = lines.recv().await {
                if input.write_all(line.as_bytes()).await.is_err() || input.flush().await.is_err() {
                    return;
                }
            }
            // The channel closed: stdin closes, which ends the broker.
            let _ = input.shutdown().await;
        });
        let tx = self.tx.clone();
        tokio::spawn(async move {
            let mut output = output;
            loop {
                let read = read_line(&mut output).await;
                let last = !matches!(read, Read::Line(_));
                if tx.send(Input::Line { run, read }).is_err() || last {
                    return;
                }
            }
        });
        let broker = Broker {
            run,
            writer,
            process,
            platform,
            ready_at: None,
            broker_version: String::new(),
            reads_windows: false,
            public_key: None,
            device_id: None,
            reenrolled: false,
            sign_in_again: None,
            ticket_in_flight: false,
            ticket_due: false,
            last_ticket: None,
            connect_pending: false,
            socket: None,
            refused_line: None,
            shown_consent: None,
            queued_consents: VecDeque::new(),
            picking: None,
            picked_path: None,
        };
        broker.send(hello);
        self.broker = Some(broker);
        later(
            &self.tx,
            self.cfg.ready_timeout,
            Input::ReadyTimeout { run },
        );
    }

    /// Ends the running broker, if any: `shutdown`, stdin closed, and after a grace period
    /// the process is ended if it is still there.
    fn end_broker(&mut self) {
        let Some(broker) = self.broker.take() else {
            return;
        };
        let Broker {
            run,
            writer,
            mut process,
            ready_at,
            ..
        } = broker;
        if ready_at.is_some() {
            let _ = writer.send(wire::shutdown());
        }
        // Its grants end with it, which the indicator says only once it has ended.
        if let Some(i) = self.indicated.as_mut() {
            if matches!(i.phase, Phase::Live | Phase::Stopping(_)) {
                let until = Instant::now() + SHUTDOWN_GRACE + Duration::from_secs(1);
                i.phase = Phase::Ending { run, until };
            }
        }
        drop(writer);
        // A virtual broker still starting has its X server and bus up but nothing to end
        // them if it is killed now: it is given the time to finish starting, and ends then.
        let grace = if self.cfg.screen == Screen::Virtual && ready_at.is_none() {
            VIRTUAL_START_GRACE
        } else {
            SHUTDOWN_GRACE
        };
        tokio::spawn(async move {
            tokio::time::sleep(grace).await;
            process.kill();
        });
        if self.cfg.screen == Screen::Virtual {
            self.draining = Some(run);
            later(&self.tx, DRAIN_TIMEOUT, Input::Drained { run });
        }
        self.release_hold_wait();
        self.view.clear_broker();
    }

    /// The broker failed before `ready`: it is ended and Computer Use is unavailable.
    fn fail_before_ready(&mut self, reason: Unavailable) {
        if let Some(mut broker) = self.broker.take() {
            broker.process.kill();
        }
        self.release_hold_wait();
        self.access_ended();
        self.view.clear_broker();
        self.unavailable = Some(reason);
    }

    /// The broker ended while it ran: start it again after a delay, a bounded number of
    /// times in a row.
    fn ended_while_running(&mut self, ready_at: Instant) {
        if let Some(mut broker) = self.broker.take() {
            broker.process.kill();
        }
        self.release_hold_wait();
        self.access_ended();
        self.view.clear_broker();
        let backoff = self.cfg.backoff;
        if ready_at.elapsed() >= backoff.stable_after {
            self.crashes = 0;
        }
        self.crashes += 1;
        if self.crashes > backoff.attempts {
            eprintln!("Computer Use: the broker kept ending, so it is not started again");
            self.unavailable = Some(Unavailable::KeptEnding);
            return;
        }
        let delay = backoff.delay(self.crashes);
        eprintln!(
            "Computer Use: the broker ended; starting it again in {} ms",
            delay.as_millis()
        );
        self.restart_pending = true;
        later(&self.tx, delay, Input::Restart { run: self.runs });
    }

    fn line(&mut self, run: u64, read: Read) {
        let ending = matches!(
            self.indicated.as_ref().map(|i| i.phase),
            Some(Phase::Ending { run: r, .. }) if r == run
        );
        if ending && matches!(read, Read::End) {
            self.access_ended();
        }
        if self.draining == Some(run) && !matches!(read, Read::Line(_)) {
            self.draining = None;
        }
        let Some(broker) = self.current(run) else {
            return;
        };
        let ready_at = broker.ready_at;
        let line = match read {
            Read::Line(line) => line,
            Read::TooLong | Read::End => {
                if matches!(read, Read::TooLong) {
                    eprintln!("Computer Use: the broker sent a line over the limit");
                }
                match (ready_at, broker.refused_line) {
                    (None, _) => {
                        eprintln!("Computer Use: the broker ended before it was ready");
                        self.fail_before_ready(Unavailable::EndedEarly);
                    }
                    // Starting it again would send the same line again: stop for good.
                    (Some(_), Some(reason)) => {
                        eprintln!("Computer Use: the broker refused what the host sent, so it is not started again");
                        self.fail_before_ready(reason);
                    }
                    (Some(at), None) => self.ended_while_running(at),
                }
                return;
            }
        };
        match wire::parse_broker_line(&line) {
            BrokerEvent::Ready {
                broker_version,
                reads_windows,
            } if ready_at.is_none() => {
                let (hold, lane) = (self.hold, self.lane);
                if let Some(b) = self.current_mut(run) {
                    b.ready_at = Some(Instant::now());
                    b.broker_version = broker_version;
                    b.reads_windows = reads_windows;
                    b.send(wire::public_key());
                    if hold {
                        b.send(wire::hold(true));
                    }
                    if let Some(lane) = lane {
                        b.send(lane_wire(lane));
                    }
                }
            }
            BrokerEvent::Error { code } if ready_at.is_none() => {
                let reason = match code.as_str() {
                    "unsupported_platform" => Unavailable::UnsupportedPlatform,
                    "provider_unavailable" => Unavailable::NoDesktopAccess,
                    "capability_off" => Unavailable::CapabilityOff,
                    "virtual_display_unavailable" => Unavailable::VirtualDisplayMissing,
                    _ => Unavailable::Failed,
                };
                eprintln!(
                    "Computer Use: the broker refused to start ({})",
                    code_text(&code)
                );
                self.fail_before_ready(reason);
            }
            // Nothing but `ready` or `error` is expected before `ready`.
            _ if ready_at.is_none() => {}
            BrokerEvent::Error { code } => {
                eprintln!("Computer Use: the broker reported {}", code_text(&code));
                match code.as_str() {
                    "secure_store" => self.view.not_connected = Some(NotConnected::SecureStore),
                    // The broker refused a host line and ends. After a `connect`, that is
                    // the Gateway address the server named.
                    "malformed" | "unknown_type" | "line_too_long" => {
                        if let Some(b) = self.current_mut(run) {
                            b.refused_line = Some(if b.connect_pending {
                                Unavailable::GatewayAddressRefused
                            } else {
                                Unavailable::Failed
                            });
                        }
                    }
                    _ => {}
                }
            }
            BrokerEvent::PublicKey { key } => {
                if let Some(b) = self.current_mut(run) {
                    b.public_key = Some(key);
                }
                self.enrol(run);
            }
            BrokerEvent::State(state) => {
                if let Some(b) = self.current_mut(run) {
                    b.connect_pending = false;
                }
                self.view.relay = Some(state.relay);
                self.view.stopped = state.stopped;
                self.view.paused = state.paused;
                self.view.paused_by = match state.paused_by.as_deref() {
                    Some("person") => Some(PausedBy::Person),
                    Some("takeover") => Some(PausedBy::Takeover),
                    _ => None,
                };
                self.view.certificate_refused =
                    state.relay_refusal.as_deref() == Some("certificate_pin");
                let had_access = self.view.active_grant.is_some();
                self.view.active_grant = state.active_grant.map(consent::shown_grant);
                self.view.grants = state
                    .grants
                    .into_iter()
                    .map(consent::shown_live_grant)
                    .collect();
                // The last grant ended: what the agent left open on the virtual screen ends
                // with it.
                if self.cfg.screen == Screen::Virtual
                    && had_access
                    && self.view.active_grant.is_none()
                {
                    self.recycle = true;
                }
            }
            BrokerEvent::ConsentRequest(request) => self.ask(run, Ask::Consent(request)),
            BrokerEvent::ApprovalRequest(request) => {
                let wait = request
                    .wait_ms
                    .map_or(self.cfg.approval_timeout, Duration::from_millis)
                    .min(self.cfg.approval_timeout);
                self.ask(run, Ask::Approval(request, Instant::now() + wait));
            }
            BrokerEvent::ConsentClosed { request_id } => self.close_consent(run, &request_id),
            BrokerEvent::ApprovalClosed { approval_id } => self.close_approval(run, &approval_id),
            BrokerEvent::Activity { action, at_ms } => {
                self.view.last_activity = Some(LastActivity { action, at_ms });
            }
            BrokerEvent::NeedTicket => self.fetch_ticket(run),
            BrokerEvent::Held { on } => {
                if on && self.hold {
                    self.release_hold_wait();
                }
            }
            BrokerEvent::GrantFailed { code } => match GrantFailed::from_code(&code) {
                Some(failed) => {
                    eprintln!("Computer Use: an approval did not take effect ({code})");
                    self.view.grant_failed = Some(failed);
                }
                None => eprintln!(
                    "Computer Use: the broker reported an approval failure this app does not know ({})",
                    code_text(&code)
                ),
            },
            BrokerEvent::Ready { .. } | BrokerEvent::Unknown => {}
        }
    }

    fn enrol(&mut self, run: u64) {
        let (Some(gateway), Some(workspace)) = (self.deps.gateway.clone(), self.workspace.clone())
        else {
            return;
        };
        let Some(b) = self.current(run) else {
            return;
        };
        let Some(key) = b.public_key.clone() else {
            return;
        };
        let (platform, version) = (b.platform, b.broker_version.clone());
        let Some(account) = self.session.clone() else {
            return;
        };
        let tx = self.tx.clone();
        tokio::spawn(async move {
            let result = gateway
                .enroll(account.clone(), workspace.clone(), key, platform, version)
                .await;
            let _ = tx.send(Input::Enrolled {
                run,
                account,
                workspace_id: workspace,
                result,
            });
        });
    }

    /// After a failure the server may tell when to come back; never sooner than the gap.
    fn retry_delay(&self, failure: GatewayFailure) -> Duration {
        let after = match failure {
            GatewayFailure::Unavailable {
                retry_after_ms: Some(ms),
            } => Duration::from_millis(ms),
            _ => Duration::ZERO,
        };
        after.max(self.cfg.ticket_gap.saturating_mul(6))
    }

    /// Once the person signed in again, enrols or fetches a relay key again. The mark also
    /// changes on a token refresh, which then tries once more and is refused the same way:
    /// one request per refresh, never a loop.
    fn after_sign_in_again(&mut self) {
        let Some(gateway) = self.deps.gateway.clone() else {
            return;
        };
        let Some(b) = self.broker.as_mut() else {
            return;
        };
        let Some(mark) = b.sign_in_again else {
            return;
        };
        if gateway.sign_in_mark() == mark {
            return;
        }
        b.sign_in_again = None;
        let (run, enrolled) = (b.run, b.device_id.is_some());
        self.view.not_connected = None;
        if enrolled {
            self.fetch_ticket(run);
        } else {
            self.enrol(run);
        }
    }

    fn server_failure(&mut self, run: u64, failure: GatewayFailure) -> bool {
        match failure {
            GatewayFailure::SignedOut => {
                self.session = None;
                true
            }
            GatewayFailure::Off => {
                self.server_on = Some(false);
                self.epoch += 1;
                true
            }
            GatewayFailure::SignInAgain => {
                eprintln!("Computer Use: this sign-in does not include Computer Use");
                self.view.not_connected = Some(NotConnected::SignInAgain);
                let mark = self.deps.gateway.as_ref().map(|g| g.sign_in_mark());
                if let Some(b) = self.current_mut(run) {
                    b.sign_in_again = mark;
                }
                true
            }
            _ => false,
        }
    }

    fn enrolled(&mut self, run: u64, result: Result<String, GatewayFailure>) {
        if self.current(run).is_none() {
            return;
        }
        match result {
            Ok(device_id) => {
                if let Some(b) = self.current_mut(run) {
                    b.device_id = Some(device_id);
                }
                self.fetch_ticket(run);
            }
            Err(failure) if self.server_failure(run, failure) => {}
            Err(GatewayFailure::EnrolmentRefused) => {
                eprintln!("Computer Use: the server refused to enrol this device");
                self.view.not_connected = Some(NotConnected::EnrolmentRefused);
            }
            // The workspace is gone, or the server will refuse the same request again.
            Err(GatewayFailure::DeviceUnknown | GatewayFailure::Refused) => {
                eprintln!("Computer Use: the server refused the enrolment for good");
                self.view.not_connected = Some(NotConnected::ServerRefused);
            }
            Err(failure) => {
                eprintln!("Computer Use: enrolment failed; trying again");
                self.view.not_connected = Some(NotConnected::ServerUnavailable);
                later(
                    &self.tx,
                    self.retry_delay(failure),
                    Input::RetryEnrol { run },
                );
            }
        }
    }

    /// Fetches a relay key, at most one at a time and never two within the gap.
    fn fetch_ticket(&mut self, run: u64) {
        let (Some(gateway), Some(workspace)) = (self.deps.gateway.clone(), self.workspace.clone())
        else {
            return;
        };
        let gap = self.cfg.ticket_gap;
        let tx = self.tx.clone();
        let Some(b) = self.current_mut(run) else {
            return;
        };
        let Some(device_id) = b.device_id.clone() else {
            return;
        };
        if b.ticket_in_flight || b.ticket_due {
            return;
        }
        if let Some(wait) = b.last_ticket.map(|at| gap.saturating_sub(at.elapsed())) {
            if !wait.is_zero() {
                b.ticket_due = true;
                later(&tx, wait, Input::TicketDue { run });
                return;
            }
        }
        b.ticket_in_flight = true;
        b.last_ticket = Some(Instant::now());
        tokio::spawn(async move {
            let result = gateway.ticket(workspace, device_id).await;
            let _ = tx.send(Input::Ticket { run, result });
        });
    }

    fn ticket(&mut self, run: u64, result: Result<ComputerTicket, GatewayFailure>) {
        let Some(b) = self.current_mut(run) else {
            return;
        };
        b.ticket_in_flight = false;
        let ticket = match result {
            Ok(ticket) => ticket,
            Err(failure) if self.server_failure(run, failure) => return,
            Err(GatewayFailure::DeviceUnknown) => {
                // The person is removing this computer here: it is not enrolled again.
                let removing = self
                    .current(run)
                    .and_then(|b| b.device_id.as_deref())
                    .is_some_and(|d| self.deps.enrolments.is_removing(d));
                if removing {
                    return;
                }
                // The installation was removed: enrol the same key again, once per run.
                let again = self.current_mut(run).is_some_and(|b| {
                    b.device_id = None;
                    !std::mem::replace(&mut b.reenrolled, true)
                });
                if again {
                    self.enrol(run);
                } else {
                    eprintln!("Computer Use: the server no longer knows this device");
                    self.view.not_connected = Some(NotConnected::EnrolmentRefused);
                }
                return;
            }
            Err(GatewayFailure::Refused) => {
                eprintln!("Computer Use: the server refused a relay key for good");
                self.view.not_connected = Some(NotConnected::ServerRefused);
                return;
            }
            Err(failure) => {
                eprintln!("Computer Use: no relay key; trying again");
                self.view.not_connected = Some(NotConnected::ServerUnavailable);
                let delay = self.retry_delay(failure);
                if let Some(b) = self.current_mut(run) {
                    b.ticket_due = true;
                }
                later(&self.tx, delay, Input::TicketDue { run });
                return;
            }
        };
        let same_device = self
            .current(run)
            .is_some_and(|b| b.device_id.as_deref() == Some(ticket.device_id.as_str()));
        if !same_device {
            return;
        }
        let mut socket = None;
        let line = match relay_url::check(ticket.ws_url.as_deref()) {
            Ok(url) => {
                // Read as the line is written; a later change sends `pins`.
                let gateway = self.deps.gateway.as_ref();
                let pins = gateway.map_or_else(Vec::new, |g| g.server_pins(&ticket.server, &url));
                let line = wire::connect(&url, &ticket.relay_key, &ticket.device_id, &pins);
                socket = Some((ticket.server.clone(), url, pins));
                line
            }
            Err(SocketRefused::NotConfigured) => {
                eprintln!("Computer Use: the Gateway has no public URL configured, so the device is not connected");
                self.view.not_connected = Some(NotConnected::NoSocketConfigured);
                return;
            }
            Err(SocketRefused::Insecure) => None,
        };
        let Some(line) = line else {
            eprintln!(
                "Computer Use: the Gateway's socket is not secure, so the device is not connected"
            );
            self.view.not_connected = Some(NotConnected::InsecureSocket);
            return;
        };
        if let Some(b) = self.current_mut(run) {
            b.connect_pending = true;
            b.socket = socket;
            b.send(line);
        }
        self.view.not_connected = None;
    }

    /// Tells the broker when the pins of its socket's server are no longer the ones it has.
    fn pins_changed(&mut self) {
        let Some(gateway) = self.deps.gateway.clone() else {
            return;
        };
        let Some(b) = self.broker.as_mut() else {
            return;
        };
        let Some((server, url, sent)) = b.socket.as_mut() else {
            return;
        };
        let now = gateway.server_pins(server, url);
        if *sent != now {
            sent.clone_from(&now);
            b.send(wire::pins(&now));
        }
    }

    /// Unenrols what is marked for removal for the signed-in account, except where the
    /// person is using Computer Use again, which enrols the same installation.
    fn retry_removals(&mut self) {
        let Some(gateway) = self.deps.gateway.clone() else {
            return;
        };
        let Some(account) = gateway.session() else {
            return;
        };
        let now = Instant::now();
        let in_use = self.workspace.as_deref().filter(|_| self.opt_in);
        for installation in self.deps.enrolments.to_remove(&account, in_use) {
            let key = (account.clone(), installation.device_id.clone());
            if self.removals_in_flight.contains(&key)
                || self.removal_after.get(&key).is_some_and(|at| *at > now)
            {
                continue;
            }
            self.removals_in_flight.insert(key);
            self.unenroll(gateway.clone(), account.clone(), installation);
        }
    }

    fn unenroll(&self, gateway: Arc<dyn Gateway>, account: String, installation: Installation) {
        let tx = self.tx.clone();
        tokio::spawn(async move {
            let device_id = installation.device_id.clone();
            let result = gateway.unenroll(account.clone(), installation).await;
            let _ = tx.send(Input::Unenrolled {
                account,
                device_id,
                result,
            });
        });
    }

    fn unenrolled(
        &mut self,
        account: String,
        device_id: String,
        result: Result<(), GatewayFailure>,
    ) {
        let key = (account, device_id);
        self.removals_in_flight.remove(&key);
        match result {
            Ok(()) => {
                self.removal_after.remove(&key);
                self.deps.enrolments.unenrolled(&key.0, &key.1);
            }
            Err(failure) => {
                eprintln!("Computer Use: this computer could not be unenrolled yet");
                // A server that cannot be reached is asked again soon; one that refused,
                // much later.
                let retry = self.cfg.removal_retry;
                let after = match failure {
                    GatewayFailure::Unavailable {
                        retry_after_ms: Some(ms),
                    } => Duration::from_millis(ms).max(retry),
                    GatewayFailure::Unavailable {
                        retry_after_ms: None,
                    } => retry,
                    _ => retry.saturating_mul(30),
                };
                self.removal_after.insert(key, Instant::now() + after);
            }
        }
    }

    /// The person chose to keep the computer awake: for a running Computer Use that is not
    /// stopped, for one of the offered times.
    fn keep_awake(&mut self, minutes: u32) {
        if self.view.status != Status::Running
            || self.view.stopped
            || !keep_awake::CHOICES_MIN.contains(&minutes)
        {
            return;
        }
        let time = self.cfg.keep_awake_minute.saturating_mul(minutes);
        self.awakes += 1;
        let token = self.awakes;
        self.awake = Some(Awake {
            token,
            until: Instant::now() + time,
            until_ms: now_ms().saturating_add(u64::try_from(time.as_millis()).unwrap_or(0)),
            had_access: false,
            unlocked: false,
            checking: false,
            asking: false,
            hold: None,
        });
        self.awake_ended = None;
        let _ = self.tx.send(Input::KeepAwakeTick { token });
    }

    /// Ends the choice, which releases a hold. `why` is said to the person.
    fn end_awake(&mut self, why: Option<KeepAwakeEnded>) {
        if self.awake.take().is_some() {
            self.awake_ended = why;
        }
    }

    fn keep_awake_tick(&mut self, token: u64) {
        let Some(awake) = self.awake.as_mut().filter(|a| a.token == token) else {
            return;
        };
        if !awake.checking {
            awake.checking = true;
            let (power, tx) = (self.deps.power.clone(), self.tx.clone());
            let limit = self.cfg.lock_read_limit;
            tokio::spawn(async move {
                let locked = tokio::time::timeout(limit, power.locked())
                    .await
                    .unwrap_or(None);
                let _ = tx.send(Input::ScreenLocked { token, locked });
            });
        }
        later(
            &self.tx,
            self.cfg.keep_awake_tick,
            Input::KeepAwakeTick { token },
        );
    }

    /// Holds or releases to match what the broker reports in `view`, and puts the choice in
    /// it.
    fn sync_keep_awake(&mut self, view: &mut ComputerUseView) {
        if let Some(awake) = self.awake.as_mut() {
            let access = view.active_grant.is_some();
            if view.status != Status::Running || view.stopped {
                self.end_awake(None);
            } else if Instant::now() >= awake.until || now_ms() >= awake.until_ms {
                self.end_awake(Some(KeepAwakeEnded::Expired));
            } else if awake.had_access && !access {
                self.end_awake(None);
            } else {
                awake.had_access |= access;
                // Not held past the grant's own expiry while the broker has yet to report it.
                let live = view
                    .active_grant
                    .as_ref()
                    .is_some_and(|g| g.expires_at_ms > now_ms());
                // Paused, or with the indicator not on screen, the agent can do nothing.
                let wanted = awake.unlocked
                    && live
                    && !view.paused
                    && view.indicator != Some(IndicatorNotice::NotShown);
                if !wanted {
                    awake.hold = None;
                } else if awake.hold.is_none() && !awake.asking {
                    awake.asking = true;
                    let token = awake.token;
                    let limit = awake.until.saturating_duration_since(Instant::now());
                    let reason = keep_awake::reason(self.locale);
                    let (power, tx) = (self.deps.power.clone(), self.tx.clone());
                    tokio::spawn(async move {
                        let result = power.hold(reason, limit).await;
                        let _ = tx.send(Input::Held { token, result });
                    });
                }
            }
        }
        view.keep_awake = self.awake.as_ref().map(|a| KeepAwake {
            until_ms: a.until_ms,
            holding: a.hold.is_some(),
        });
        view.keep_awake_ended = self.awake_ended;
    }

    /// Shows the request's prompt, or queues it behind the one on screen. Beyond the queue's
    /// bound it is denied.
    fn ask(&mut self, run: u64, ask: Ask) {
        let Some(b) = self.current_mut(run) else {
            return;
        };
        if b.shown_consent.is_some() {
            if b.queued_consents.len() >= MAX_QUEUED_CONSENTS {
                let line = match &ask {
                    Ask::Consent(r) => wire::consent(&r.request_id, Answer::Deny, None),
                    Ask::Approval(r, _) => wire::approval(&r.approval_id, Answer::Deny),
                };
                if let Some(line) = line {
                    b.send(line);
                }
            } else {
                b.queued_consents.push_back(ask);
            }
            return;
        }
        self.show(run, ask);
    }

    fn show(&mut self, run: u64, mut ask: Ask) {
        loop {
            match ask {
                // Its answer time ran out while it waited in line: the broker has already
                // ended it unanswered, so it never shows.
                Ask::Approval(_, until) if until <= Instant::now() => {
                    let next = self
                        .current_mut(run)
                        .and_then(|b| b.queued_consents.pop_front());
                    match next {
                        Some(next) => ask = next,
                        None => return,
                    }
                }
                Ask::Consent(request) => return self.show_consent(run, request),
                Ask::Approval(request, until) => return self.show_approval(run, request, until),
            }
        }
    }

    /// Shows the approval prompt for one command; unanswered in time, it closes and its
    /// request expires with no answer.
    fn show_approval(&mut self, run: u64, request: ApprovalRequest, until: Instant) {
        let words = match self.cfg.screen {
            Screen::Desktop => consent::approval_prompt,
            Screen::Virtual => consent::virtual_approval_prompt,
        };
        let prompt = words(&request, self.locale, consent::stop_keys(self.cfg.os));
        let approval_id = request.approval_id.clone();
        let tx = self.tx.clone();
        let id = approval_id.clone();
        let dismiss = self.deps.prompter.ask(
            prompt,
            Box::new(move |allow| {
                let _ = tx.send(Input::Approval {
                    run,
                    approval_id: id,
                    allow,
                });
            }),
        );
        if let Some(b) = self.current_mut(run) {
            b.shown_consent = Some((approval_key(&approval_id), dismiss));
        }
        later(
            &self.tx,
            until.saturating_duration_since(Instant::now()),
            Input::ApprovalTimeout { run, approval_id },
        );
    }

    /// The broker withdrew a consent request: its prompt closes, or it leaves the queue,
    /// with no answer sent. The next request in line shows.
    fn close_consent(&mut self, run: u64, request_id: &str) {
        let Some(b) = self.current_mut(run) else {
            return;
        };
        if b.shown_consent.as_ref().map(|(id, _)| id.as_str()) == Some(request_id) {
            // Dropping the prompt's `Dismiss` closes it on screen. An open folder picker
            // cannot be closed from here; its answer is dropped.
            b.shown_consent = None;
            b.picking = None;
            b.picked_path = None;
            if let Some(next) = b.queued_consents.pop_front() {
                self.show(run, next);
            }
            return;
        }
        b.queued_consents
            .retain(|ask| !matches!(ask, Ask::Consent(r) if r.request_id == request_id));
    }

    /// The broker withdrew an approval request: its prompt closes, or it leaves the queue,
    /// with no answer sent. The next request in line shows.
    fn close_approval(&mut self, run: u64, approval_id: &str) {
        let Some(b) = self.current_mut(run) else {
            return;
        };
        let key = approval_key(approval_id);
        if b.shown_consent.as_ref().map(|(id, _)| id.as_str()) == Some(key.as_str()) {
            // Dropping the prompt's `Dismiss` closes it on screen.
            b.shown_consent = None;
            if let Some(next) = b.queued_consents.pop_front() {
                self.show(run, next);
            }
            return;
        }
        b.queued_consents
            .retain(|ask| !matches!(ask, Ask::Approval(r, _) if r.approval_id == approval_id));
    }

    /// The answer to the approval prompt shown, or `None` when its time ran out; any other
    /// is dropped. The prompt closes and the next request in line shows.
    fn answer_approval(&mut self, run: u64, approval_id: &str, answer: Option<Answer>) {
        let Some(b) = self.current_mut(run) else {
            return;
        };
        let key = approval_key(approval_id);
        if b.shown_consent.as_ref().map(|(id, _)| id.as_str()) != Some(key.as_str()) {
            return;
        }
        b.shown_consent = None;
        if let Some(line) = answer.and_then(|a| wire::approval(approval_id, a)) {
            b.send(line);
        }
        if let Some(next) = b.queued_consents.pop_front() {
            self.show(run, next);
        }
    }

    fn show_consent(&mut self, run: u64, request: ConsentRequest) {
        // A new request supersedes the notice that an earlier approval did not take effect.
        self.view.grant_failed = None;
        if request.resource == wire::FOLDER_PICK {
            self.pick_folder(run, request);
            return;
        }
        self.show_prompt(run, request);
    }

    /// Opens the folder picker for a request asking the person to pick a folder. The
    /// request's timeout runs from now; closing the picker is a deny.
    fn pick_folder(&mut self, run: u64, request: ConsentRequest) {
        let request_id = request.request_id.clone();
        let Some(b) = self.current_mut(run) else {
            return;
        };
        // The system picker cannot be closed from here; an answer after a timeout or a
        // stop is dropped.
        b.shown_consent = Some((request_id.clone(), Dismiss::none()));
        b.picking = Some(request);
        let tx = self.tx.clone();
        let id = request_id.clone();
        self.deps.picker.pick(
            consent::picker_title(self.locale),
            Box::new(move |path| {
                let _ = tx.send(Input::FolderPicked {
                    run,
                    request_id: id,
                    path,
                });
            }),
        );
        later(
            &self.tx,
            self.cfg.consent_timeout,
            Input::ConsentTimeout { run, request_id },
        );
    }

    /// The picker closed. With a folder, the prompt names it; without, it is a deny.
    fn folder_picked(&mut self, run: u64, request_id: &str, path: Option<String>) {
        let Some(b) = self.current_mut(run) else {
            return;
        };
        let shown = b.shown_consent.as_ref().map(|(id, _)| id.as_str()) == Some(request_id);
        let Some(mut request) = b.picking.take().filter(|_| shown) else {
            return;
        };
        let Some(path) = path else {
            self.answer(run, request_id, Answer::Deny);
            return;
        };
        request.folder_label = Some(consent::folder_label(&path));
        let locale = self.locale;
        let keys = consent::stop_keys(self.cfg.os);
        let prompt = consent::prompt(&request, locale, keys);
        let tx = self.tx.clone();
        let id = request_id.to_owned();
        let dismiss = self.deps.prompter.ask(
            prompt,
            Box::new(move |allow| {
                let _ = tx.send(Input::Consent {
                    run,
                    request_id: id,
                    allow,
                });
            }),
        );
        if let Some(b) = self.current_mut(run) {
            b.shown_consent = Some((request_id.to_owned(), dismiss));
            b.picked_path = Some(path);
        }
    }

    fn show_prompt(&mut self, run: u64, request: ConsentRequest) {
        let words = match self.cfg.screen {
            Screen::Desktop => consent::prompt,
            Screen::Virtual => consent::virtual_prompt,
        };
        let prompt = words(&request, self.locale, consent::stop_keys(self.cfg.os));
        let request_id = request.request_id.clone();
        let tx = self.tx.clone();
        let id = request_id.clone();
        let dismiss = self.deps.prompter.ask(
            prompt,
            Box::new(move |allow| {
                let _ = tx.send(Input::Consent {
                    run,
                    request_id: id,
                    allow,
                });
            }),
        );
        if let Some(b) = self.current_mut(run) {
            b.shown_consent = Some((request_id.clone(), dismiss));
        }
        later(
            &self.tx,
            self.cfg.consent_timeout,
            Input::ConsentTimeout { run, request_id },
        );
    }

    /// The answer to the prompt shown; an answer to anything else (a late one, after a
    /// timeout or a stop) is dropped.
    fn answer(&mut self, run: u64, request_id: &str, answer: Answer) {
        let Some(b) = self.current_mut(run) else {
            return;
        };
        if b.shown_consent.as_ref().map(|(id, _)| id.as_str()) != Some(request_id) {
            return;
        }
        // Closes the prompt (after a timeout it is still on screen) before the next shows.
        b.shown_consent = None;
        b.picking = None;
        let path = b.picked_path.take();
        let line = match wire::consent(request_id, answer, path.as_deref()) {
            Some(line) => Some(line),
            // A folder the broker could not take is no folder: the request is denied.
            None => wire::consent(request_id, Answer::Deny, None),
        };
        if let Some(line) = line {
            b.send(line);
        }
        if let Some(next) = b.queued_consents.pop_front() {
            self.show(run, next);
        }
    }

    fn indicator_event(&mut self, token: u64, words: u64, event: Event) {
        match event {
            // A press is a stop whatever has changed since.
            Event::Stop => self.command(Command::Stop),
            Event::Seen(seen) => {
                let Some(i) = self.indicated.as_mut().filter(|i| i.token == token) else {
                    return;
                };
                i.answered_at = Instant::now();
                if seen == Seen::No {
                    let since = i.answered_at;
                    i.lost(since, self.broker.as_ref());
                } else {
                    i.seen = seen;
                    i.seen_number = words;
                }
            }
        }
    }

    /// The broker is gone, and any grant with it: the indicator, if it shows, says so.
    fn access_ended(&mut self) {
        let shown = self.cfg.indicator.result_shown;
        if let Some(i) = self.indicated.as_mut() {
            if !matches!(i.phase, Phase::Result(..)) {
                i.phase = Phase::Result(Standing::Ended, Instant::now() + shown);
            }
        }
    }

    /// Shows, changes or hides the access indicator to match the broker's report in `view`,
    /// tells the broker once the person can see it, and puts what is wrong with it in `view`.
    fn sync_indicator(&mut self, view: &mut ComputerUseView) {
        let now = Instant::now();
        let times = self.cfg.indicator;
        let live = view.active_grant.is_some() && !view.stopped;
        let phase = match (self.indicated.as_ref().map(|i| i.phase), live) {
            // Until the broker says it stopped, or ends, a stop is only asked for.
            (Some(Phase::Stopping(_)), _) if view.stopped => {
                Some(Phase::Result(Standing::Stopped, now + times.result_shown))
            }
            (Some(phase @ Phase::Stopping(_)), _) => Some(phase),
            (_, true) => Some(Phase::Live),
            // Stopped another way: the shortcut.
            (Some(Phase::Live), false) if view.stopped => {
                Some(Phase::Result(Standing::Stopped, now + times.result_shown))
            }
            (Some(Phase::Ending { until, .. }), false) if until <= now => {
                Some(Phase::Result(Standing::Ended, now + times.result_shown))
            }
            (Some(phase @ Phase::Ending { .. }), false) => Some(phase),
            (Some(Phase::Result(Standing::Stopped, _)), false) if !view.stopped => None,
            (Some(phase @ Phase::Result(_, until)), false) if until > now => Some(phase),
            // The last live grant expired or was revoked, or the result was shown.
            (Some(Phase::Live | Phase::Result(..)) | None, false) => None,
        };
        view.indicator = None;
        let Some(phase) = phase else {
            if self.indicated.take().is_some() {
                self.deps.indicator.hide();
            }
            return;
        };
        let (tx, tick) = (&self.tx, times.tick);
        let next = &mut self.indicators;
        let i = self.indicated.get_or_insert_with(|| {
            *next += 1;
            let token = *next;
            later(tx, tick, Input::IndicatorTick { token });
            Indicated {
                token,
                phase,
                seen: Seen::No,
                answered_at: now,
                unseen_since: now,
                told: None,
                words: None,
                words_number: 0,
                seen_number: 0,
            }
        });
        i.phase = phase;
        let standing = match phase {
            Phase::Live => Standing::Live {
                paused: view.paused,
                by: view.paused_by,
            },
            Phase::Stopping(at) if now.duration_since(at) >= times.stop_confirm => {
                Standing::NotConfirmed
            }
            Phase::Stopping(_) => Standing::Stopping,
            Phase::Ending { .. } => Standing::Ending,
            Phase::Result(standing, _) => standing,
        };
        let words = indicator::words_on(
            self.cfg.screen,
            standing,
            view.active_grant.as_ref(),
            indicator::now_ms(),
            self.locale,
            consent::stop_keys(self.cfg.os).global,
        );
        if i.words.as_ref() != Some(&words) {
            i.words = Some(words.clone());
            i.words_number += 1;
            let (tx, token, number) = (self.tx.clone(), i.token, i.words_number);
            self.deps.indicator.show(
                words,
                Arc::new(move |event| {
                    let _ = tx.send(Input::Indicator {
                        token,
                        words: number,
                        event,
                    });
                }),
            );
        }
        let Some(grant) = view.active_grant.as_ref().filter(|_| phase == Phase::Live) else {
            // The broker counts it only while a grant is live, so the next one is told again.
            i.told = None;
            return;
        };
        if now.duration_since(i.answered_at) >= times.wait {
            // Nobody knows what is on screen while the main thread does not answer.
            let since = i.answered_at;
            i.lost(since, self.broker.as_ref());
        }
        if i.seen == Seen::No {
            if now.duration_since(i.unseen_since) >= times.wait {
                view.indicator = Some(IndicatorNotice::NotShown);
            }
            return;
        }
        if i.seen == Seen::MayBeCovered || !self.broker.as_ref().is_some_and(|b| b.reads_windows) {
            view.indicator = Some(IndicatorNotice::MayBeCovered);
        }
        // The words about this grant have to be on screen, not only asked for.
        let access = ShownAccess::from(grant);
        if i.seen_number == i.words_number && i.told.as_ref() != Some(&access) {
            if let Some(b) = self.broker.as_ref() {
                b.send(wire::indicator(Some(&access)));
            }
            i.told = Some(access);
        }
    }

    fn publish(&mut self) {
        let mut view = self.view.clone();
        view.opt_in = self.opt_in;
        view.server_switch = match self.server_on {
            None if self.switch_failures >= MAX_SWITCH_FAILURES => ServerSwitch::Unconfirmed,
            None => ServerSwitch::Unknown,
            Some(true) => ServerSwitch::On,
            Some(false) => ServerSwitch::Off,
        };
        let (status, unavailable) = if let Some(fixed) = self.fixed_unavailable() {
            (Status::Unavailable, Some(fixed))
        } else if !self.wanted() {
            (Status::Off, None)
        } else if let Some(reason) = self.unavailable {
            (Status::Unavailable, Some(reason))
        } else if self.broker.as_ref().is_some_and(|b| b.ready_at.is_some()) {
            (Status::Running, None)
        } else {
            (Status::Starting, None)
        };
        view.status = status;
        view.unavailable = unavailable;
        if status != Status::Running {
            view.clear_broker();
        }
        self.sync_indicator(&mut view);
        self.sync_keep_awake(&mut view);
        view.removed_here = self.removed_here;
        self.view = view.clone();
        let mut shared = self
            .shared
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if *shared != view {
            *shared = view.clone();
            drop(shared);
            (self.deps.notify)(&view);
        }
    }
}

/// A broker error code for the log: only the contract's code alphabet, never other text.
fn code_text(code: &str) -> &str {
    if !code.is_empty()
        && code.len() <= 32
        && code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
    {
        code
    } else {
        "an unknown error"
    }
}
