//! The broker's side of the host IPC: a reader thread turns stdin into [`Event`]s, and
//! [`run`] handles them one at a time on the thread that owns the broker, writing replies
//! to stdout. The OS stop hotkey sends [`Event::Stop`] into the same queue after tripping
//! the [`StopSwitch`], so the stop takes effect at once and is reported in order. The
//! Gateway relay posts what the Gateway sends into the same queue too ([`Event::Relay`]).

use crate::broker::{
    ApprovalAsk, Broker, CommandOutcome, Connection, ConsentAnswerError, Inbound, PendingCommand,
    Started, StopSwitch, MAX_PENDING_CONSENTS,
};
use crate::install_key::{InstallKey, SecretStore};
use crate::ipc::{
    parse_host_message, read_line, write_message, BrokerMessage, Connect, ErrorCode, GrantFailure,
    Hello, HostMessage, IpcError, PausedBy, RelayRefusal, RelayState, StateReport,
};
use crate::lanes::{LaneNote, LanePool, Running};
use crate::relay::pin::CertificatePin;
use crate::relay::wire::{capabilities, LaneReport, REASON_TAKEN_OVER};
use crate::relay::{
    authority, governed, local_grant, unread, Attached, CapabilitiesSnapshot, DisplaySnapshot,
    Outbound, Relay, RelayEvent, RelayNote, RelayOptions, RelayParams, RelaySetup, SharedBackoff,
    WorkspacePolicy, COMMAND_INPUTS,
};
use dewee_desktop_control::{
    action_access, is_elements_command, Clock, DesktopProvider, ElementOutcome, Enablement,
    GrantCreate, RunError,
};
use dewee_device_broker::{
    CommandQueue, FileJournal, LoadOutcome, Lock, QueueTicket, TargetState, CONSENT_TTL_MS,
    MAX_QUEUED_PER_SESSION,
};
use dewee_device_protocol::{
    Access, CommandEnvelope, FailureCode, OutgoingMessage, PrincipalId, RequestId, TenantId,
};
use dewee_relay_url::RelayUrl;
use std::collections::VecDeque;
use std::io::{self, BufRead, Write};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// The grant journal's file name in the host's data directory.
pub const JOURNAL_FILE: &str = "computer-use-grants.journal";

/// This broker's version, reported in `ready`.
pub const BROKER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// How often an element approval that waits for its prompt is looked at again. After an
/// answer it goes up at once, as every message is followed by a look.
const WAITING_PROMPT_POLL: Duration = Duration::from_millis(500);

/// The longest wait between two looks at the live grants' expiry: it is a wall-clock time,
/// which moves on while the computer sleeps or its clock is set, and a wait does not.
const GRANT_POLL: Duration = Duration::from_secs(5);

/// The longest the broker waits for its element lanes when it ends.
const LANE_END_WAIT: Duration = Duration::from_secs(3);

/// Something the broker's loop handles.
#[derive(Debug)]
pub enum Event {
    /// A host line, parsed or refused.
    Line(Result<HostMessage, IpcError>),
    /// The host closed stdin.
    End,
    /// The stop switch was tripped from another thread.
    Stop,
    /// The Gateway relay.
    Relay(RelayNote),
    /// An element lane.
    Lane(LaneNote),
}

/// Reads host lines from `input` until it ends or a line is refused, sending each as an
/// [`Event`]. A refused line is the last one read.
///
/// A stop also trips `switch` here, so it does not wait behind an action the broker's thread
/// is still running; so do a pause, the stop of one grant and a change of the server's
/// pins. When the broker is about to end, that action ends too: nobody would be shown that
/// it goes on. When the host's indicator is gone, no queued command starts, but
/// the running action is left to finish.
pub fn spawn_reader<R: BufRead + Send + 'static>(
    mut input: R,
    events: Sender<Event>,
    switch: StopSwitch,
) -> io::Result<JoinHandle<()>> {
    std::thread::Builder::new()
        .name("host-ipc-reader".into())
        .spawn(move || loop {
            let event = match read_line(&mut input) {
                Ok(Some(line)) => Event::Line(parse_host_message(&line)),
                Ok(None) => Event::End,
                Err(e) => Event::Line(Err(e)),
            };
            let last = !matches!(event, Event::Line(Ok(_)));
            match &event {
                Event::Line(Ok(HostMessage::Stop)) => switch.trip(),
                Event::Line(Ok(HostMessage::Pause)) => switch.pause_read(),
                Event::Line(Ok(HostMessage::StopGrant(id))) => switch.stop_grant(id),
                Event::Line(Ok(HostMessage::Pins(pins))) => switch.repin(pins),
                Event::Line(Ok(HostMessage::Connect(connect))) => switch.repin(&connect.pins),
                Event::Line(Ok(HostMessage::Indicator(None))) => switch.indicator_gone(),
                Event::Line(Ok(HostMessage::Shutdown)) => switch.hold(),
                _ if last => switch.hold(),
                _ => {}
            }
            if events.send(event).is_err() || last {
                return;
            }
        })
}

/// How the broker ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Exit {
    /// `shutdown` or the end of input.
    Clean,
    /// An error was reported, or stdout failed.
    Failed,
}

/// What the provider factory gets when `hello` arrives.
pub struct ProviderSetup<'a> {
    /// The host's `hello`.
    pub hello: &'a Hello,
    /// This build's secure store, for state the provider keeps across runs (the Wayland
    /// portal's restore token).
    pub secrets: &'a dyn SecretStore,
    /// The stop switch, for the provider's interrupt lane and the OS stop hotkey.
    pub switch: &'a StopSwitch,
}

/// Opens this build's secure store, given the build name.
pub type SecretStoreFactory = Box<dyn Fn(&str) -> Box<dyn SecretStore>>;

/// What the loop needs besides the host's messages.
pub struct HostOptions {
    /// This broker's OS as `hello` names it.
    pub platform: &'static str,
    /// Whether this is a beta build compiled against a non-production issuer.
    pub staging_build: bool,
    /// Whether the person may pick folders for agents here. A virtual session has none:
    /// its grant never covers the person's files.
    pub folders: bool,
    /// The broker's clock.
    pub clock: Clock,
    /// The secure store for a build name.
    pub secrets: SecretStoreFactory,
    /// The Gateway relay's event queue and timings. Without it `connect` is only
    /// recorded and the relay stays `offline`.
    pub relay: Option<RelaySetup>,
}

/// Whether the loop goes on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Flow {
    /// Handle the next event.
    Continue,
    /// End the broker.
    Exit(Exit),
}

/// An attached socket session of the relay.
#[derive(Debug)]
struct Session {
    id: u64,
    tenant_id: TenantId,
    principal_id: PrincipalId,
    clock_offset_ms: i128,
    /// The newest policy epoch heard of on this socket.
    policy_epoch: u64,
    /// What the Gateway said of the workspace policy on this socket.
    policy: WorkspacePolicy,
}

/// An acknowledged command and the socket session it came on.
struct Queued {
    session: u64,
    pending: Box<PendingCommand>,
}

/// A running broker and its connection to the host.
pub struct Host<P: DesktopProvider, W: Write> {
    broker: Broker<P>,
    switch: StopSwitch,
    out: W,
    secrets: Box<dyn SecretStore>,
    clock: Clock,
    platform: String,
    connect: Option<Connect>,
    relay_setup: Option<RelaySetup>,
    relay: Option<Relay>,
    /// The displays each attach reports, refreshed from the provider when a relay starts
    /// and when its socket ends.
    displays: DisplaySnapshot,
    /// The one backoff for every attempt to reach the Gateway, which only an attach
    /// resets. A refused key schedules the earliest next attempt on it too: without that
    /// a host that answers `need_ticket` at once would make the relay refuse keys in a loop.
    backoff: SharedBackoff,
    /// No relay connects before this, after a refused key.
    retry_at: Option<Instant>,
    links: u64,
    session: Option<Session>,
    relay_state: RelayState,
    /// The lane state the Gateway was last told, or reported at attach.
    reported_lane: LaneReport,
    /// The device was stopped and the Gateway has not yet answered that it applied a
    /// stop. Sending the stop is not enough: the socket can end before the Gateway reads it.
    stop_unreported: bool,
    /// The relay link and session that stop was last sent on. It is sent again only on a
    /// later session, so a stop the Gateway refused is not repeated (each applied stop
    /// fences the lease).
    stop_sent_on: Option<(u64, u64)>,
    grant_creates: Vec<GrantCreate>,
    /// Declined grant requests not sent yet: they wait for the next attach.
    grant_denies: Vec<RequestId>,
    /// The consent request each `computer.grant.create` answers, by consent id, with when
    /// the person allowed it, so a grant that does not take effect is reported against the
    /// request the person answered. Oldest first; each is kept until its create has a
    /// result, or for [`ANSWERED_CONSENT_KEEP_MS`] when none comes.
    answered_consents: VecDeque<AnsweredConsent>,
    /// The requests whose create was sent on a socket that ended before the Gateway
    /// answered, to report to the host.
    lost_creates: Vec<RequestId>,
    /// The provider's display generation when the displays were last read.
    display_generation: u64,
    /// When the display generation is next compared, while attached.
    next_display_check: Option<Instant>,
    /// What the running relay declares the provider can do in the background.
    capabilities: Option<CapabilitiesSnapshot>,
    /// When the provider is next asked about it, while attached.
    next_capability_check: Option<Instant>,
    /// Why the relay is not connected, when it refused to.
    relay_refusal: Option<RelayRefusal>,
    /// The state the host was last told, or the one it starts from.
    reported_state: Option<StateReport>,
    /// Background commands waiting for their turn, started between events.
    queue: CommandQueue<Queued>,
    /// The threads background commands run on, when the provider offers them; without,
    /// they run one at a time on this thread.
    lanes: Option<LanePool>,
    /// Commands for this thread that wait until no lane runs one: they use the desktop as
    /// a whole. While any waits, no lane starts another.
    exclusive: VecDeque<Queued>,
}

/// An allowed consent whose `computer.grant.create` has no result yet.
struct AnsweredConsent {
    consent_id: String,
    request_id: RequestId,
    allowed_at_ms: u64,
    /// The socket session its create was sent on; `None` while it waits for an attach.
    sent_on: Option<u64>,
}

/// How long an allowed consent's request is remembered when its create gets no result
/// (the socket ended before the Gateway answered). Twice the consent's lifetime: after
/// that no grant can be created from it, so no result is still to come.
const ANSWERED_CONSENT_KEEP_MS: u64 = 2 * CONSENT_TTL_MS;

/// The lock the element command `cmd` takes, on the window it names when it names one.
/// With lanes it holds its application alone, looking included, under every key the
/// application goes by, and the whole desktop when that cannot be told; a write also holds
/// the document its window shows, when the provider can tell it.
fn lock_of<P: DesktopProvider>(broker: &Broker<P>, cmd: &CommandEnvelope, lanes: bool) -> Lock {
    let control = action_access(cmd.action.as_str()) == Some(Access::Control);
    let window = cmd.args.get("window_id").and_then(|id| id.as_str());
    let lock = if lanes {
        broker
            .application_keys(&cmd.resource)
            .map_or_else(Lock::desktop, Lock::application_keys)
    } else {
        Lock::application(&cmd.resource, control)
    };
    let Some(window) = window else {
        return lock;
    };
    match broker.window_document(&cmd.resource, window) {
        Some(document) if control => lock.window(window).document(&document),
        _ => lock.window(window),
    }
}

fn fail<W: Write>(out: &mut W, code: ErrorCode, message: &'static str) -> Exit {
    let _ = write_message(out, &BrokerMessage::error(code, message));
    Exit::Failed
}

impl<P: DesktopProvider, W: Write> Host<P, W> {
    /// Starts the broker for `hello`: opens the grant journal in its data directory,
    /// starts the provider and opens the store. On failure the error is written to `out`.
    pub fn start(
        hello: Hello,
        mut out: W,
        switch: StopSwitch,
        options: HostOptions,
        make_provider: impl FnOnce(ProviderSetup<'_>) -> Result<P, String>,
    ) -> Result<Self, Exit> {
        if hello.platform != options.platform {
            return Err(fail(
                &mut out,
                ErrorCode::UnsupportedPlatform,
                "hello names another platform",
            ));
        }
        // Off unless this is a beta build against a non-production issuer and both
        // switches are on: nothing is opened, started or shown, and no `ready` is sent.
        if !options.staging_build || !hello.server_switch_on || !hello.device_opt_in {
            return Err(fail(
                &mut out,
                ErrorCode::CapabilityOff,
                "computer use is off",
            ));
        }
        let secrets = (options.secrets)(&hello.build);
        if std::fs::create_dir_all(&hello.data_dir).is_err() {
            return Err(fail(
                &mut out,
                ErrorCode::StateUnavailable,
                "data directory unavailable",
            ));
        }
        let journal = match FileJournal::open(hello.data_dir.join(JOURNAL_FILE)) {
            Ok(j) => Arc::new(j),
            Err(e) => {
                eprintln!("dewee-device-broker: journal: {e}");
                return Err(fail(
                    &mut out,
                    ErrorCode::StateUnavailable,
                    "grant journal unavailable",
                ));
            }
        };
        let provider = match make_provider(ProviderSetup {
            hello: &hello,
            secrets: secrets.as_ref(),
            switch: &switch,
        }) {
            Ok(p) => p,
            Err(e) => {
                eprintln!("dewee-device-broker: provider: {e}");
                return Err(fail(
                    &mut out,
                    ErrorCode::ProviderUnavailable,
                    "desktop provider unavailable",
                ));
            }
        };
        let enablement = Enablement {
            staging_build: options.staging_build,
            server_switch_on: hello.server_switch_on,
            device_consent: hello.device_opt_in,
        };
        let clock = options.clock.clone();
        let stop_control = switch.clone();
        let broker = match Broker::open(provider, journal, enablement, options.clock, switch) {
            Ok((mut broker, outcome)) => {
                if outcome != LoadOutcome::Clean {
                    eprintln!("dewee-device-broker: grant journal loaded: {outcome:?}");
                }
                // Folder access exists only in a build that may enable Computer Use; every
                // other build neither advertises nor runs a folder action.
                if options.staging_build && options.folders {
                    broker.attach_folders(Box::new(dewee_provider_files::FileFolders::new()));
                }
                broker
            }
            Err(e) => {
                eprintln!("dewee-device-broker: journal: {e}");
                return Err(fail(
                    &mut out,
                    ErrorCode::StateUnavailable,
                    "grant journal unavailable",
                ));
            }
        };
        let offered = broker.session().provider().element_lanes();
        let lanes = match (offered, &options.relay) {
            (Some(offered), Some(relay)) => {
                match LanePool::start(offered, &relay.events, &stop_control) {
                    Ok(lanes) => Some(lanes),
                    Err(e) => {
                        eprintln!("dewee-device-broker: element lanes: {e}");
                        None
                    }
                }
            }
            _ => None,
        };
        let mut host = Self {
            broker,
            switch: stop_control,
            out,
            secrets,
            clock,
            platform: hello.platform.clone(),
            connect: None,
            backoff: SharedBackoff::new(
                &options
                    .relay
                    .as_ref()
                    .map_or_else(RelayOptions::default, |s| s.options.clone()),
            ),
            retry_at: None,
            relay_setup: options.relay,
            relay: None,
            displays: DisplaySnapshot::default(),
            links: 0,
            session: None,
            relay_state: RelayState::Offline,
            reported_lane: LaneReport::Running,
            stop_unreported: false,
            stop_sent_on: None,
            grant_creates: Vec::new(),
            grant_denies: Vec::new(),
            answered_consents: VecDeque::new(),
            lost_creates: Vec::new(),
            display_generation: 0,
            next_display_check: None,
            capabilities: None,
            next_capability_check: None,
            relay_refusal: None,
            reported_state: None,
            queue: CommandQueue::default(),
            lanes,
            exclusive: VecDeque::new(),
        };
        host.reported_state = Some(host.state());
        let ready = BrokerMessage::Ready {
            broker_version: BROKER_VERSION.into(),
            actions: host
                .broker
                .actions()
                .into_iter()
                .map(str::to_owned)
                .collect(),
            reads_windows: host.broker.reads_windows(),
        };
        host.send(&ready).map_err(|_| Exit::Failed)?;
        // A stop or pause kept from before this start is said at once: state is otherwise
        // written only when it changes, and offline nothing would show the person that
        // they have to resume.
        if host.lane() != LaneReport::Running {
            host.send_state().map_err(|_| Exit::Failed)?;
        }
        Ok(host)
    }

    /// The broker.
    pub fn broker_mut(&mut self) -> &mut Broker<P> {
        &mut self.broker
    }

    /// What `connect` handed the relay, if it came.
    pub fn connect_params(&self) -> Option<&Connect> {
        self.connect.as_ref()
    }

    /// Sets the relay's state as the host sees it.
    pub fn set_relay(&mut self, relay: RelayState) {
        self.relay_state = relay;
    }

    /// The grant requests made from the person's consent and not sent yet: they wait for
    /// the next attach.
    pub fn take_grant_creates(&mut self) -> Vec<GrantCreate> {
        std::mem::take(&mut self.grant_creates)
    }

    /// Writes one message to the host.
    pub fn send(&mut self, message: &BrokerMessage) -> io::Result<()> {
        write_message(&mut self.out, message)
    }

    /// Where the broker stands.
    fn state(&self) -> StateReport {
        StateReport {
            relay: self.relay_state,
            stopped: self.broker.is_stopped(),
            paused: self.broker.is_paused(),
            paused_by: self.broker.paused_by(),
            active_grant: self.broker.active_grant(),
            grants: self.broker.live_grant_list(),
            relay_refusal: self.relay_refusal,
        }
    }

    /// Writes the broker's state.
    pub fn send_state(&mut self) -> io::Result<()> {
        let state = self.state();
        if state.active_grant.is_none() {
            // The host takes its indicator down on this. A grant that is live later, a clock
            // set back included, waits for it again.
            self.broker.set_indicator(None);
        }
        self.reported_state = Some(state.clone());
        self.send(&BrokerMessage::State(state))
    }

    /// How long until the grant the host shows may change by time alone; `None` with no
    /// grant held.
    pub fn until_grant_check(&self) -> Option<Duration> {
        self.broker.holds_grants().then(|| {
            self.broker
                .until_grant_expiry()
                .map_or(GRANT_POLL, |wait| wait.min(GRANT_POLL))
        })
    }

    /// Tells the host when the state is no longer the one it was last told: a grant
    /// expired, the policy moved past one, or the person took over.
    pub fn check_grants(&mut self) -> io::Result<()> {
        if self.reported_state.as_ref() == Some(&self.state()) {
            return Ok(());
        }
        self.send_state()
    }

    fn reply(&mut self, result: io::Result<()>) -> Flow {
        match result {
            Ok(()) => Flow::Continue,
            Err(_) => Flow::Exit(Exit::Failed),
        }
    }

    fn error(&mut self, code: ErrorCode, message: &'static str) -> Flow {
        let sent = self.send(&BrokerMessage::error(code, message));
        self.reply(sent)
    }

    /// Handles one event, then tells the Gateway if the stop lane changed.
    pub fn handle(&mut self, event: Event) -> Flow {
        let flow = self.dispatch(event);
        if flow != Flow::Continue {
            return flow;
        }
        self.settle()
    }

    /// What follows any change: the Gateway hears of the stop lane, the host of withdrawn
    /// prompts and grants that did not take effect.
    fn settle(&mut self) -> Flow {
        self.sync_lane();
        // A new policy epoch: the prompts asked under the old one close unanswered.
        let withdrawn = self.broker.take_withdrawn_prompts();
        for message in withdrawn
            .consents
            .into_iter()
            .map(BrokerMessage::ConsentClosed)
            .chain(
                withdrawn
                    .approvals
                    .into_iter()
                    .map(BrokerMessage::ApprovalClosed),
            )
        {
            if self.send(&message).is_err() {
                return Flow::Exit(Exit::Failed);
            }
        }
        // A pause (a takeover) closes every open approval prompt: the command it asks
        // about would be refused, and the Gateway withdraws or lets the request expire.
        if self.broker.is_paused() {
            for id in self.broker.close_approval_prompts() {
                if self.send(&BrokerMessage::ApprovalClosed(id)).is_err() {
                    return Flow::Exit(Exit::Failed);
                }
            }
        }
        for request_id in std::mem::take(&mut self.lost_creates) {
            eprintln!("dewee-device-broker: relay: the socket ended before a grant was created");
            if self.grant_not_created(Some(request_id)).is_err() {
                return Flow::Exit(Exit::Failed);
            }
        }
        Flow::Continue
    }

    fn lane(&self) -> LaneReport {
        if self.broker.is_stopped() {
            LaneReport::Stopped
        } else if self.broker.is_paused() {
            LaneReport::Paused
        } else {
            LaneReport::Running
        }
    }

    /// Reports the local stop lane to the Gateway when it differs from what the Gateway
    /// was last told. A stop and a takeover fence the lease there, so a stop that came and
    /// went while the relay was offline is still reported before the current state.
    fn sync_lane(&mut self) {
        let lane = self.lane();
        if lane == LaneReport::Stopped && self.reported_lane != LaneReport::Stopped {
            self.stop_unreported = true;
        }
        let (Some(relay), Some(session)) = (&self.relay, &self.session) else {
            return;
        };
        // A stop not yet applied, and not yet sent on this session, goes first.
        let sent_on = Some((relay.link(), session.id));
        // A takeover fences the lease; the person's pause does not. A pause whose cause is
        // not known counts as a takeover.
        let reason = |state: LaneReport| {
            (state == LaneReport::Paused && self.broker.paused_by() != Some(PausedBy::Person))
                .then_some(REASON_TAKEN_OVER)
        };
        let report = |state| Outbound::ControlState {
            state,
            reason: reason(state),
        };
        if self.stop_unreported && self.stop_sent_on != sent_on {
            relay.send(session.id, report(LaneReport::Stopped));
            self.reported_lane = LaneReport::Stopped;
            self.stop_sent_on = sent_on;
        }
        if lane != self.reported_lane {
            relay.send(session.id, report(lane));
            self.reported_lane = lane;
            if lane == LaneReport::Stopped {
                self.stop_sent_on = sent_on;
            }
        }
    }

    /// The Gateway's lease is stopped: no stop is left to report.
    fn stop_applied(&mut self) {
        self.stop_unreported = false;
        self.stop_sent_on = None;
    }

    fn set_relay_state(&mut self, state: RelayState) -> io::Result<()> {
        self.relay_state = state;
        self.send_state()
    }

    /// Ends the attached session: no command runs until the next attach. A create sent on
    /// it with no answer yet gets none: the person is told it did not take effect, and it
    /// is not sent again. Every open approval prompt closes unanswered, so none outlives a
    /// cancellation the Gateway sent while the socket was down; the Gateway sends the
    /// requests still open again on the next attach.
    fn detach(&mut self) -> io::Result<()> {
        if let Some(ended) = self.session.take() {
            let (lost, kept) = std::mem::take(&mut self.answered_consents)
                .into_iter()
                .partition(|a| a.sent_on == Some(ended.id));
            self.answered_consents = kept;
            self.lost_creates
                .extend(lost.into_iter().map(|a: AnsweredConsent| a.request_id));
        }
        self.next_display_check = None;
        self.next_capability_check = None;
        // Acknowledged commands not yet run never run: the Gateway settles them. One a lane
        // is running does not reach its effect unless it already has.
        self.queue.clear();
        self.exclusive.clear();
        self.broker.set_connection(None);
        for id in self.broker.close_approval_prompts() {
            self.send(&BrokerMessage::ApprovalClosed(id))?;
        }
        Ok(())
    }

    fn connection(session: &Session) -> Connection {
        let epoch = session.policy_epoch;
        let policy = match &session.policy {
            WorkspacePolicy::NotOffered => authority(epoch),
            WorkspacePolicy::Read(p) if p.policy_epoch == epoch => {
                governed(epoch, &p.capabilities, &p.rules)
            }
            WorkspacePolicy::Read(_) | WorkspacePolicy::Unread => unread(epoch),
        };
        Connection {
            tenant_id: session.tenant_id.clone(),
            principal_id: session.principal_id.clone(),
            policy,
            // The Gateway attaches only while Computer Use is on for the tenant, and
            // detaches every installation when it turns off.
            capability_enabled: true,
            clock_offset_ms: session.clock_offset_ms,
        }
    }

    fn attached(&mut self, link: u64, session: u64, a: Attached) -> io::Result<()> {
        let s = Session {
            id: session,
            tenant_id: a.tenant_id,
            principal_id: a.principal_id,
            clock_offset_ms: a.clock_offset_ms,
            policy_epoch: a.policy_epoch,
            policy: a.policy,
        };
        // The key was accepted: the next refusal waits only the shortest backoff.
        self.relay_refusal = None;
        self.backoff.reset();
        self.retry_at = None;
        self.broker.set_connection(Some(Self::connection(&s)));
        // Grants at a lower generation stay refused as stale.
        let lease_behind = self.adopt_generation(a.lease.generation);
        let ended = self.broker.retain_grants(&a.grants);
        if ended > 0 {
            eprintln!("dewee-device-broker: relay: {ended} grant(s) ended while offline");
        }
        self.session = Some(s);
        self.reported_lane = a.lease.state;
        if a.lease.state == LaneReport::Stopped {
            self.stop_applied();
        }
        if let Some(relay) = self.relay.as_ref().filter(|r| r.link() == link) {
            for create in std::mem::take(&mut self.grant_creates) {
                for a in self
                    .answered_consents
                    .iter_mut()
                    .filter(|a| a.consent_id == create.consent_id)
                {
                    a.sent_on = Some(session);
                }
                relay.send(session, Outbound::GrantCreate(create));
            }
            for request_id in std::mem::take(&mut self.grant_denies) {
                relay.send(session, Outbound::GrantDeny(request_id));
            }
            self.next_display_check = Some(Instant::now() + self.display_poll());
            // The relay posts a socket's end before the next socket's attach on this same
            // queue, so the end was handled first and the displays were read again then,
            // however late this broker got to it. The new socket attached with the list read
            // before that; the link sends the latest only if it differs.
            relay.send(session, Outbound::DisplaysChanged);
            self.next_capability_check = Some(Instant::now() + self.capabilities_poll());
        }
        self.set_relay_state(RelayState::Attached)?;
        if lease_behind {
            self.lease_behind()?;
        }
        Ok(())
    }

    /// Adopts the Gateway's lease generation; true when the store refused it as lower than
    /// its own.
    fn adopt_generation(&mut self, generation: u64) -> bool {
        match self.broker.adopt_lease_generation(generation) {
            Ok(()) => false,
            Err(e) => {
                eprintln!(
                    "dewee-device-broker: relay: lease generation went back from {} to {}",
                    e.current, e.reported
                );
                true
            }
        }
    }

    /// Tells the host that grants at the Gateway's generation will not run.
    fn lease_behind(&mut self) -> io::Result<()> {
        self.send(&BrokerMessage::GrantFailed {
            request_id: None,
            code: GrantFailure::LeaseBehind,
        })
    }

    /// Tells the host that the grant for an allowed consent did not take effect.
    fn grant_not_created(&mut self, request_id: Option<RequestId>) -> io::Result<()> {
        self.send(&BrokerMessage::GrantFailed {
            request_id,
            code: GrantFailure::GrantNotCreated,
        })
    }

    /// Remembers the request an allowed consent answers until its create has a result.
    fn remember_answered(
        &mut self,
        consent_id: String,
        request_id: RequestId,
        sent_on: Option<u64>,
    ) {
        let now = self.broker.now_ms();
        while self
            .answered_consents
            .front()
            .is_some_and(|a| now.saturating_sub(a.allowed_at_ms) > ANSWERED_CONSENT_KEEP_MS)
        {
            self.answered_consents.pop_front();
        }
        self.answered_consents.push_back(AnsweredConsent {
            consent_id,
            request_id,
            allowed_at_ms: now,
            sent_on,
        });
    }

    /// The consent request the grant for `consent_id` answers, forgotten once asked for.
    fn answered_request(&mut self, consent_id: &str) -> Option<RequestId> {
        let index = self
            .answered_consents
            .iter()
            .position(|a| a.consent_id == consent_id)?;
        self.answered_consents.remove(index).map(|a| a.request_id)
    }

    /// Takes one relayed command and acknowledges it. A background element command waits
    /// in the queue for [`Self::run_queued`], behind everything already waiting to be
    /// handled; past the queue's bounds it is `busy`. Any other command runs at once,
    /// unless an element lane is running one: then it waits for every lane, ahead of the
    /// queue. A command the Gateway cancelled before it arrived is refused and does not
    /// run.
    fn command(&mut self, session: u64, bytes: &[u8]) -> io::Result<()> {
        let Some(relay) = &self.relay else {
            return Ok(());
        };
        match self.broker.receive_command(bytes) {
            Err(code) => {
                eprintln!("dewee-device-broker: relay: command refused: {code}");
            }
            Ok(Inbound::Repeat(message)) => relay.send(session, Outbound::Device(message)),
            Ok(Inbound::Fresh(pending)) => {
                let cmd = pending.command();
                // The same command sent again while it waits or runs on a lane is
                // acknowledged and runs only once. This comes before the cancel check, so a
                // cancel stays with the first one instead of being spent on the second copy.
                let same = |q: &Queued| q.pending.command().command_id == cmd.command_id;
                if self.queue.waits(same)
                    || self.exclusive.iter().any(same)
                    || self
                        .lanes
                        .as_mut()
                        .is_some_and(|l| l.answer_on(&cmd.command_id, session))
                {
                    relay.send(session, Outbound::Device(pending.ack().clone()));
                    return Ok(());
                }
                if relay.take_cancelled(&cmd.command_id) {
                    let message = self.broker.cancel_command(pending);
                    relay.send(session, Outbound::Device(message));
                    return Ok(());
                }
                relay.send(session, Outbound::Device(pending.ack().clone()));
                if !is_elements_command(cmd) {
                    let lanes_busy = self.lanes.as_ref().is_some_and(LanePool::busy);
                    if !lanes_busy && self.exclusive.is_empty() {
                        return self.run_one(Queued { session, pending });
                    }
                    if self.exclusive.len() >= MAX_QUEUED_PER_SESSION {
                        let message = self.broker.refuse_command(pending, FailureCode::Busy);
                        relay.send(session, Outbound::Device(message));
                        return Ok(());
                    }
                    self.exclusive.push_back(Queued { session, pending });
                    return Ok(());
                }
                let lock = lock_of(&self.broker, cmd, self.lanes.is_some());
                let agent_session = cmd.session_id.as_str().to_owned();
                if let Err(full) =
                    self.queue
                        .push(&agent_session, lock, Queued { session, pending })
                {
                    let message = self.broker.refuse_command(full.pending, FailureCode::Busy);
                    relay.send(session, Outbound::Device(message));
                }
            }
        }
        Ok(())
    }

    /// True while a command waits and could start now.
    pub fn has_queued(&self) -> bool {
        match &self.lanes {
            None => !self.queue.is_empty(),
            Some(lanes) if !self.exclusive.is_empty() => !lanes.busy(),
            Some(lanes) => lanes.free().is_some() && self.queue.ready(),
        }
    }

    /// Starts the next waiting command: on a free element lane, or else runs it here and
    /// sends its result or `outcome_unknown`. Call it only when no event is waiting, so a
    /// stop, a pause, a cancellation and anything else the person or the Gateway sent comes
    /// before background work.
    pub fn run_queued(&mut self) -> Flow {
        let sent = if !self.exclusive.is_empty() {
            if self.lanes.as_ref().is_some_and(LanePool::busy) {
                return Flow::Continue;
            }
            match self.exclusive.pop_front() {
                Some(queued) => self.run_one(queued),
                None => Ok(()),
            }
        } else {
            let lane = match &self.lanes {
                Some(lanes) => match lanes.free() {
                    Some(lane) => Some(lane),
                    None => return Flow::Continue,
                },
                None => None,
            };
            self.relock();
            let Some((ticket, queued)) = self.queue.take_next() else {
                return Flow::Continue;
            };
            match lane {
                Some(lane) => self.start_on_lane(lane, ticket, queued),
                None => {
                    let sent = self.run_one(queued);
                    self.queue.release(ticket);
                    sent
                }
            }
        };
        if sent.is_err() {
            return Flow::Exit(Exit::Failed);
        }
        self.settle()
    }

    /// With lanes, takes each waiting command's lock anew: what its application goes by
    /// may have changed while it waited.
    fn relock(&mut self) {
        if self.lanes.is_some() {
            let broker = &self.broker;
            self.queue
                .relock(|queued| lock_of(broker, queued.pending.command(), true));
        }
    }

    /// The relay a command of socket session `session` is still to be run and answered on.
    fn relay_of(&self, session: u64) -> Option<&Relay> {
        let current = self.session.as_ref().is_some_and(|s| s.id == session);
        self.relay.as_ref().filter(|r| current && !r.is_stopped())
    }

    fn run_one(&mut self, queued: Queued) -> io::Result<()> {
        let Queued { session, pending } = queued;
        let Some(relay) = self.relay_of(session) else {
            return Ok(());
        };
        if relay.take_cancelled(&pending.command().command_id) {
            let message = self.broker.cancel_command(pending);
            self.reply_to(session, message);
            return Ok(());
        }
        let outcome = self.broker.run_command(pending, COMMAND_INPUTS);
        self.send_outcome(session, outcome)
    }

    /// Starts `queued` on the free lane `lane`, holding its application's lock until it
    /// ends.
    fn start_on_lane(
        &mut self,
        lane: usize,
        ticket: QueueTicket,
        queued: Queued,
    ) -> io::Result<()> {
        let Queued { session, pending } = queued;
        let Some(relay) = self.relay_of(session) else {
            self.queue.release(ticket);
            return Ok(());
        };
        if relay.take_cancelled(&pending.command().command_id) {
            self.queue.release(ticket);
            let message = self.broker.cancel_command(pending);
            self.reply_to(session, message);
            return Ok(());
        }
        let (command, job) = match self
            .broker
            .start_element_command(lane, pending, COMMAND_INPUTS)
        {
            Started::Lane(command, job) => (command, job),
            Started::Done(outcome) => {
                self.queue.release(ticket);
                return self.send_outcome(session, outcome);
            }
        };
        let running = Running {
            command: *command,
            job,
            ticket,
            session,
        };
        let given = match &mut self.lanes {
            Some(lanes) => lanes.give(lane, running),
            None => Err(Box::new(running)),
        };
        match given {
            Ok(()) => Ok(()),
            Err(running) => {
                let failed = Err(RunError::Refused(FailureCode::ProviderFailed));
                self.end_on_lane(*running, failed)
            }
        }
    }

    /// Ends the command `running`, which a lane ran, and sends its result.
    fn end_on_lane(
        &mut self,
        running: Running,
        outcome: Result<ElementOutcome, RunError>,
    ) -> io::Result<()> {
        let Running {
            command,
            job,
            ticket,
            session,
        } = running;
        self.queue.release(ticket);
        self.relock();
        let outcome = self.broker.finish_element_command(command, &job, outcome);
        self.send_outcome(session, outcome)
    }

    /// Handles what a lane asked or told.
    fn lane_note(&mut self, note: LaneNote) -> io::Result<()> {
        match note {
            LaneNote::Gate {
                lane,
                target,
                reply,
            } => {
                // A lane that gave up waiting has no use for the answer.
                let _ = reply.send(self.gate_lane(lane, target));
                Ok(())
            }
            LaneNote::Done { lane, outcome } => {
                match self.lanes.as_mut().and_then(|l| l.take(lane)) {
                    Some(running) => self.end_on_lane(running, outcome),
                    None => Ok(()),
                }
            }
        }
    }

    /// Whether the command lane `lane` runs may act on `target`: not after its socket
    /// session ended or the Gateway cancelled it, and then as the broker answers.
    fn gate_lane(&mut self, lane: usize, target: TargetState) -> Result<(), RunError> {
        let gone = || RunError::Refused(FailureCode::Stopped);
        let running = self.lanes.as_ref().and_then(|l| l.running(lane));
        let running = running.ok_or_else(gone)?;
        match self.relay_of(running.session) {
            None => return Err(FailureCode::CapabilityOff.into()),
            Some(relay) if relay.take_cancelled(&running.command.command().command_id) => {
                return Err(FailureCode::Cancelled.into());
            }
            Some(_) => {}
        }
        let running = self.lanes.as_ref().and_then(|l| l.running(lane));
        let running = running.ok_or_else(gone)?;
        self.broker
            .gate_element_command(&running.command, &running.job, target)
    }

    /// Sends `message` on the socket session `session`, if it is still the one attached.
    fn reply_to(&mut self, session: u64, message: OutgoingMessage) {
        if let Some(relay) = self.relay_of(session) {
            relay.send(session, Outbound::Device(message));
        }
    }

    fn send_outcome(&mut self, session: u64, outcome: CommandOutcome) -> io::Result<()> {
        self.reply_to(session, outcome.message);
        match outcome.activity {
            Some(activity) => self.send(&BrokerMessage::Activity(activity)),
            None => Ok(()),
        }
    }

    /// Handles what the relay posted.
    fn relay_event(&mut self, note: RelayNote) -> io::Result<()> {
        let RelayNote {
            link,
            session,
            event,
        } = note;
        // A replaced relay's notes, and a session's after it ended, are stale. So is all a
        // relay stopped for a change of pins had queued: none of its commands runs.
        if self
            .relay
            .as_ref()
            .filter(|r| !r.is_stopped())
            .map(Relay::link)
            != Some(link)
        {
            return Ok(());
        }
        let current = self.session.as_ref().filter(|s| s.id == session).is_some();
        match event {
            RelayEvent::Connecting => {
                self.detach()?;
                self.set_relay_state(RelayState::Connecting)
            }
            RelayEvent::Offline { pin_refused } => {
                self.detach()?;
                // While the next attempt runs, the host still shows why this one failed.
                self.relay_refusal = pin_refused.then_some(RelayRefusal::CertificatePin);
                // The relay waits out its backoff before the next attach, which reports
                // the displays as they are now.
                self.refresh_displays();
                self.set_relay_state(RelayState::Offline)
            }
            RelayEvent::NeedTicket => {
                self.detach()?;
                self.relay = None;
                self.retry_at = Some(Instant::now() + self.backoff.next());
                self.set_relay_state(RelayState::Offline)?;
                self.send(&BrokerMessage::NeedTicket)
            }
            RelayEvent::Attached(a) => self.attached(link, session, *a),
            _ if !current => Ok(()),
            RelayEvent::Command(bytes) => self.command(session, &bytes),
            RelayEvent::GrantRequest(bytes) => match self.broker.consent_request(&bytes) {
                Ok(prompt) => self.send(&BrokerMessage::ConsentRequest(prompt)),
                Err(code) => {
                    eprintln!("dewee-device-broker: relay: grant request refused: {code}");
                    Ok(())
                }
            },
            RelayEvent::ApprovalRequest(bytes) => match self.broker.approval_request(&bytes) {
                Ok(ApprovalAsk::Prompt(prompt)) => {
                    self.send(&BrokerMessage::ApprovalRequest(prompt))
                }
                Ok(ApprovalAsk::AlreadyOpen) => Ok(()),
                // Its prompt goes up from the broker's loop once it can.
                Ok(ApprovalAsk::Waiting) => Ok(()),
                Ok(ApprovalAsk::Expired) => {
                    // Its answer time is over by this device's clock: the Gateway ends it.
                    eprintln!("dewee-device-broker: an approval request arrived past its deadline");
                    Ok(())
                }
                Ok(ApprovalAsk::AlreadyApproved(resolve)) => {
                    if let (Some(relay), Some(session)) = (&self.relay, &self.session) {
                        relay.send(session.id, Outbound::ApprovalResolve(resolve));
                    }
                    Ok(())
                }
                Err(code) => {
                    // Unanswered, the Gateway's request expires.
                    eprintln!("dewee-device-broker: relay: approval request refused: {code}");
                    Ok(())
                }
            },
            RelayEvent::ApprovalCancelled(bytes) => match self.broker.cancel_approval(&bytes) {
                Ok(Some(id)) => self.send(&BrokerMessage::ApprovalClosed(id)),
                Ok(None) => Ok(()),
                Err(code) => {
                    eprintln!("dewee-device-broker: relay: approval cancellation refused: {code}");
                    Ok(())
                }
            },
            RelayEvent::GrantCreated(wire) => {
                let Some(s) = &self.session else {
                    return Ok(());
                };
                let grant = local_grant(
                    &wire,
                    &s.tenant_id,
                    &s.principal_id,
                    s.clock_offset_ms,
                    self.broker.now_ms(),
                );
                let request_id = self.answered_request(&wire.consent_id);
                match self.broker.accept_grant(grant, &wire.consent_id) {
                    Ok(()) => self.send_state(),
                    Err(e) => {
                        eprintln!("dewee-device-broker: relay: grant refused: {e}");
                        self.grant_not_created(request_id)
                    }
                }
            }
            RelayEvent::GrantNotCreated(consent_id) => {
                let request_id = self.answered_request(&consent_id);
                self.grant_not_created(request_id)
            }
            RelayEvent::GrantRevoked(id) => {
                self.broker.revoke_grant(&id);
                self.send_state()
            }
            RelayEvent::PolicyEpoch(epoch) => {
                if let Some(s) = &mut self.session {
                    s.policy_epoch = s.policy_epoch.max(epoch);
                    self.broker.set_connection(Some(Self::connection(s)));
                }
                Ok(())
            }
            RelayEvent::Policy(policy) => {
                if let Some(s) = &mut self.session {
                    let newer = match &s.policy {
                        WorkspacePolicy::NotOffered => false,
                        WorkspacePolicy::Unread => true,
                        WorkspacePolicy::Read(held) => policy.policy_epoch >= held.policy_epoch,
                    };
                    if newer {
                        s.policy_epoch = s.policy_epoch.max(policy.policy_epoch);
                        s.policy = WorkspacePolicy::Read(*policy);
                        self.broker.set_connection(Some(Self::connection(s)));
                    }
                }
                Ok(())
            }
            RelayEvent::Generation { generation, lane } => {
                if lane == Some(LaneReport::Stopped) {
                    self.stop_applied();
                }
                if self.adopt_generation(generation) {
                    self.lease_behind()?;
                }
                self.send_state()
            }
        }
    }

    /// Reads the provider's displays for the next attach. Listing them raises no
    /// permission prompt.
    fn refresh_displays(&mut self) {
        let provider = self.broker.session().provider();
        self.display_generation = provider.display_generation();
        self.displays.set(&provider.displays());
    }

    /// How often the display generation is compared while attached.
    fn display_poll(&self) -> Duration {
        self.relay_setup.as_ref().map_or_else(
            || RelayOptions::default().display_poll,
            |s| s.options.display_poll,
        )
    }

    /// How long until the display generation is next compared; `None` when not attached.
    pub fn until_display_check(&self) -> Option<Duration> {
        self.next_display_check
            .map(|at| at.saturating_duration_since(Instant::now()))
    }

    /// Compares the provider's display generation when it is due, and when it changed
    /// reads the displays again and has the relay report them.
    pub fn check_displays(&mut self) {
        let Some(at) = self.next_display_check else {
            return;
        };
        let now = Instant::now();
        if now < at {
            return;
        }
        self.next_display_check = Some(now + self.display_poll());
        let generation = self.broker.session().provider().display_generation();
        if generation == self.display_generation {
            return;
        }
        self.refresh_displays();
        if let (Some(relay), Some(session)) = (&self.relay, &self.session) {
            relay.send(session.id, Outbound::DisplaysChanged);
        }
    }

    /// How often the background support is read again while attached.
    fn capabilities_poll(&self) -> Duration {
        self.relay_setup.as_ref().map_or_else(
            || RelayOptions::default().capabilities_poll,
            |s| s.options.capabilities_poll,
        )
    }

    /// What the provider can do in the background now, as it is declared to the Gateway.
    fn declared_capabilities(&self) -> crate::relay::wire::Capabilities {
        let provider = self.broker.session().provider();
        capabilities(
            &self.platform,
            provider.info().name,
            BROKER_VERSION,
            &provider.background_support(),
            self.lanes.as_ref().map_or(1, LanePool::len),
        )
    }

    /// How long until the background support is next read; `None` when not attached.
    pub fn until_capability_check(&self) -> Option<Duration> {
        self.next_capability_check
            .map(|at| at.saturating_duration_since(Instant::now()))
    }

    /// Reads the provider's background support when it is due, and has the relay declare
    /// it again when it changed: the person may have granted or removed a permission while
    /// Dewee Desktop runs.
    pub fn check_capabilities(&mut self) {
        let Some(at) = self.next_capability_check else {
            return;
        };
        let now = Instant::now();
        if now < at {
            return;
        }
        self.next_capability_check = Some(now + self.capabilities_poll());
        let declared = self.declared_capabilities();
        let changed = self.capabilities.as_ref().is_some_and(|c| c.set(declared));
        if changed {
            if let (Some(relay), Some(session)) = (&self.relay, &self.session) {
                relay.send(session.id, Outbound::CapabilitiesChanged);
            }
        }
    }

    /// Puts up the prompt of an element approval that had to wait, when it can go up now.
    pub fn release_waiting_prompts(&mut self) -> Flow {
        match self.broker.next_waiting_prompt() {
            Some(prompt) => match self.send(&BrokerMessage::ApprovalRequest(prompt)) {
                Ok(()) => Flow::Continue,
                Err(_) => Flow::Exit(Exit::Failed),
            },
            None => Flow::Continue,
        }
    }

    /// How long until the waiting element approvals are looked at again; `None` when there
    /// are none.
    pub fn until_waiting_prompt_check(&self) -> Option<Duration> {
        self.broker
            .has_waiting_prompts()
            .then_some(WAITING_PROMPT_POLL)
    }

    /// Starts the relay for `connect`, replacing the one running.
    fn start_relay(&mut self, connect: &Connect) -> Flow {
        let Some(setup) = self.relay_setup.clone() else {
            return Flow::Continue;
        };
        let install_key = match InstallKey::load_or_create(self.secrets.as_ref()) {
            Ok(key) => key,
            Err(e) => {
                eprintln!("dewee-device-broker: {e}");
                return self.error(ErrorCode::SecureStore, "install key unavailable");
            }
        };
        let Some(url) = RelayUrl::parse(&connect.ws_url) else {
            return self.error(ErrorCode::Malformed, "the relay address is refused");
        };
        // The running relay stops when dropped; its socket session ends with it.
        self.relay = None;
        self.relay_refusal = None;
        if let Err(e) = self.detach() {
            return self.reply(Err(e));
        }
        self.refresh_displays();
        self.links += 1;
        let declared = CapabilitiesSnapshot::new(self.declared_capabilities());
        self.capabilities = Some(declared.clone());
        let params = RelayParams {
            url,
            key: connect.relay_key.clone(),
            device_id: connect.device_id.clone(),
            install_key,
            platform: self.platform.clone(),
            broker_version: BROKER_VERSION.into(),
            actions: self
                .broker
                .actions()
                .into_iter()
                .map(str::to_owned)
                .collect(),
            displays: self.displays.clone(),
            capabilities: declared,
            pins: connect.pins.clone(),
            backoff: self.backoff.clone(),
            switch: self.switch.clone(),
            first_delay: self.retry_at.map_or(Duration::ZERO, |at| {
                at.saturating_duration_since(Instant::now())
            }),
        };
        self.switch.relay_started(self.links);
        match Relay::start(self.links, params, &setup, self.clock.clone()) {
            Ok(relay) => {
                self.switch
                    .guard_socket(connect.pins.clone(), relay.stop_flag());
                self.relay = Some(relay);
                self.relay_state = RelayState::Connecting;
            }
            Err(e) => {
                eprintln!("dewee-device-broker: relay thread: {e}");
                self.relay_state = RelayState::Offline;
            }
        }
        Flow::Continue
    }

    /// The pins of the server the last `connect` named changed. A relay under the old ones
    /// is replaced by one under these, with the same key.
    fn repin(&mut self, pins: Vec<CertificatePin>) -> Flow {
        let Some(connect) = self.connect.as_mut() else {
            return Flow::Continue;
        };
        // The reader may have stopped the relay for a change that was since taken back.
        if connect.pins == pins && !self.relay.as_ref().is_some_and(Relay::is_stopped) {
            return Flow::Continue;
        }
        connect.pins = pins;
        let connect = connect.clone();
        // A refused key left no relay: the next `connect` brings the pins it needs.
        if self.relay.is_none() {
            return Flow::Continue;
        }
        if let Flow::Exit(exit) = self.start_relay(&connect) {
            return Flow::Exit(exit);
        }
        let sent = self.send_state();
        self.reply(sent)
    }

    fn dispatch(&mut self, event: Event) -> Flow {
        let message = match event {
            Event::End => return Flow::Exit(Exit::Clean),
            Event::Relay(note) => {
                let result = self.relay_event(note);
                return self.reply(result);
            }
            Event::Lane(note) => {
                let result = self.lane_note(note);
                return self.reply(result);
            }
            Event::Stop => {
                self.broker.sync_stop();
                let sent = self.send_state();
                return self.reply(sent);
            }
            Event::Line(Err(e)) => {
                let _ = self.send(&e.reply());
                return Flow::Exit(Exit::Failed);
            }
            Event::Line(Ok(message)) => message,
        };
        // A stop from another thread lands before anything else.
        if self.broker.sync_stop() && self.send_state().is_err() {
            return Flow::Exit(Exit::Failed);
        }
        match message {
            HostMessage::Hello(_) => {
                let _ = self.send(&BrokerMessage::error(
                    ErrorCode::Unexpected,
                    "hello was already received",
                ));
                Flow::Exit(Exit::Failed)
            }
            HostMessage::PublicKey => match InstallKey::load_or_create(self.secrets.as_ref()) {
                Ok(key) => {
                    let sent = self.send(&BrokerMessage::PublicKey {
                        key: key.public_key(),
                    });
                    self.reply(sent)
                }
                Err(e) => {
                    eprintln!("dewee-device-broker: {e}");
                    self.error(ErrorCode::SecureStore, "install key unavailable")
                }
            },
            HostMessage::Connect(connect) => {
                self.broker.set_device_id(connect.device_id.clone());
                if let Flow::Exit(exit) = self.start_relay(&connect) {
                    return Flow::Exit(exit);
                }
                self.connect = Some(connect);
                let sent = self.send_state();
                self.reply(sent)
            }
            HostMessage::Consent(answer) => match self.broker.answer_consent(&answer) {
                Ok(Some(create)) => {
                    let sent_on = self.relay.as_ref().and(self.session.as_ref()).map(|s| s.id);
                    self.remember_answered(
                        create.consent_id.clone(),
                        answer.request_id.clone(),
                        sent_on,
                    );
                    match (&self.relay, &self.session) {
                        (Some(relay), Some(session)) => {
                            relay.send(session.id, Outbound::GrantCreate(create));
                        }
                        // Sent once the relay attaches; the consent lasts five minutes.
                        _ => self.grant_creates.push(create),
                    }
                    Flow::Continue
                }
                Ok(None) => {
                    // The Gateway tells the waiting agent at once. One without the method
                    // refuses it, and its request expires as before.
                    match (&self.relay, &self.session) {
                        (Some(relay), Some(session)) => {
                            relay.send(session.id, Outbound::GrantDeny(answer.request_id));
                        }
                        _ => {
                            if self.grant_denies.len() >= MAX_PENDING_CONSENTS {
                                self.grant_denies.remove(0);
                            }
                            self.grant_denies.push(answer.request_id);
                        }
                    }
                    Flow::Continue
                }
                Err(ConsentAnswerError::UnknownRequest) => {
                    self.error(ErrorCode::UnknownRequest, "no pending consent request")
                }
                Err(ConsentAnswerError::Stopped) => {
                    self.error(ErrorCode::Stopped, "the device is stopped")
                }
                Err(e) => {
                    eprintln!("dewee-device-broker: {e}");
                    self.error(ErrorCode::ConsentFailed, "consent not recorded")
                }
            },
            HostMessage::Approval(answer) => match self.broker.answer_approval(&answer) {
                Ok(resolve) => {
                    // Without an attached socket the decision is not sent; the Gateway's
                    // request then expires unanswered.
                    if let (Some(relay), Some(session)) = (&self.relay, &self.session) {
                        relay.send(session.id, Outbound::ApprovalResolve(resolve));
                    }
                    Flow::Continue
                }
                Err(_) => self.error(ErrorCode::UnknownRequest, "no pending approval request"),
            },
            HostMessage::Hold(on) => {
                self.broker.hold_input(on);
                let sent = self.send(&BrokerMessage::Held { on });
                self.reply(sent)
            }
            HostMessage::Indicator(grant) => {
                self.broker.set_indicator(grant);
                Flow::Continue
            }
            HostMessage::Stop => {
                self.broker.stop();
                let sent = self.send_state();
                self.reply(sent)
            }
            HostMessage::StopGrant(grant_id) => {
                for id in self.broker.stop_grant(&grant_id) {
                    if self.send(&BrokerMessage::ApprovalClosed(id)).is_err() {
                        return Flow::Exit(Exit::Failed);
                    }
                }
                let sent = self.send_state();
                self.reply(sent)
            }
            HostMessage::Pause => {
                self.broker.pause();
                let sent = self.send_state();
                self.reply(sent)
            }
            HostMessage::Pins(pins) => self.repin(pins),
            HostMessage::Resume => {
                if let Err(e) = self.broker.resume() {
                    eprintln!("dewee-device-broker: resume: {e}");
                    let error = BrokerMessage::error(
                        ErrorCode::StateUnavailable,
                        "grant journal unavailable",
                    );
                    if self.send(&error).is_err() {
                        return Flow::Exit(Exit::Failed);
                    }
                }
                let sent = self.send_state();
                self.reply(sent)
            }
            HostMessage::Shutdown => Flow::Exit(Exit::Clean),
        }
    }

    /// Ends the broker: releases held input and records a clean shutdown.
    pub fn finish(mut self) {
        if let Some(lanes) = &mut self.lanes {
            // Nothing a lane still runs may act on once the broker is ending.
            self.switch.hold();
            lanes.close(LANE_END_WAIT);
        }
        if let Err(e) = self.broker.shutdown() {
            eprintln!("dewee-device-broker: shutdown: {e}");
        }
    }
}

/// Runs the broker on `events`, writing to `out`: waits for `hello`, starts the broker
/// with the provider `make_provider` builds, then handles every event until `shutdown`,
/// the end of input or an error.
pub fn run<P: DesktopProvider, W: Write>(
    events: &Receiver<Event>,
    mut out: W,
    switch: StopSwitch,
    options: HostOptions,
    make_provider: impl FnOnce(ProviderSetup<'_>) -> Result<P, String>,
) -> Exit {
    let hello = loop {
        match events.recv().unwrap_or(Event::End) {
            Event::Line(Ok(HostMessage::Hello(hello))) => break hello,
            Event::Line(Ok(_)) => {
                return fail(&mut out, ErrorCode::Unexpected, "hello must come first")
            }
            Event::Line(Err(e)) => {
                let _ = write_message(&mut out, &e.reply());
                return Exit::Failed;
            }
            Event::End => return Exit::Clean,
            // Nothing runs yet; the stop is kept by the switch's lanes.
            Event::Stop => {}
            // No relay or lane runs before the broker starts.
            Event::Relay(_) | Event::Lane(_) => {}
        }
    };
    let mut host = match Host::start(hello, out, switch, options, make_provider) {
        Ok(host) => host,
        Err(exit) => return exit,
    };
    let exit = loop {
        // The wait ends in time to compare the display generation while attached, and to
        // report a grant that expires.
        // With a command queued, only events already waiting come before it.
        let wait = [
            host.until_display_check(),
            host.until_grant_check(),
            host.until_capability_check(),
            host.until_waiting_prompt_check(),
            host.has_queued().then_some(Duration::ZERO),
        ]
        .into_iter()
        .flatten()
        .min();
        let event = match wait {
            Some(wait) => match events.recv_timeout(wait) {
                Ok(event) => Some(event),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => Some(Event::End),
            },
            None => Some(events.recv().unwrap_or(Event::End)),
        };
        let flow = match event {
            Some(event) => host.handle(event),
            None => host.run_queued(),
        };
        if let Flow::Exit(exit) = flow {
            break exit;
        }
        host.check_displays();
        host.check_capabilities();
        if let Flow::Exit(exit) = host.release_waiting_prompts() {
            break exit;
        }
        if host.check_grants().is_err() {
            break Exit::Failed;
        }
    };
    host.finish();
    exit
}
