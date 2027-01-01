//! The broker core: one control session over one OS provider, the grant store with its
//! journal and stop lanes, the consent window, and the install identity's connection.
//!
//! Every command goes through [`ControlSession::run`], which admits it on the store's
//! stop lanes, checks enablement, policy and the grant, and checks the lanes and the grant
//! again at the effect. A grant enters the store only through [`Broker::accept_grant`],
//! which needs a consent minted in [`Broker::answer_consent`] from the person's answer in
//! the native prompt. So with no consented grant, or with the device stopped, every
//! command is refused; nothing here reaches the provider another way.

use crate::expiry::ExpiryWatch;
use crate::ipc::{
    ActiveGrant, Answer, ApprovalAnswer, ApprovalPrompt, ConsentAnswer, ConsentRequest, LiveGrant,
    PausedBy, ShownAccess, MAX_LISTED_GRANTS,
};
use crate::output::encode_output;
use crate::relay::pin::CertificatePin;
use crate::relay::wire::{ApprovalResolve, Decision};
use dewee_desktop_control::{
    action_access, is_high_risk, parse_approval_cancelled, parse_approval_request,
    parse_grant_request, ActionOutput, AppId, ApprovalPreview, ApprovalRequest, Clock,
    ControlSession, DesktopAction, DesktopProvider, ElementAction, ElementJob, ElementOutcome,
    Enablement, FilesAction, FolderProvider, GrantCreate, GrantRequest, Received, Request,
    RunError, TakeoverSupport, WindowId, MAX_CONTROL_GRANT_TTL_SECONDS, MAX_ELEMENT_LANES,
    MAX_GRANT_TTL_SECONDS, MIN_GRANT_TTL_SECONDS,
};
use dewee_device_broker::{
    Approval, ApproverKind, AuthorityContext, ConsentError, ConsentScope, ConsentWindow, FolderId,
    FolderOwner, GenerationWentBack, Grant, GrantError, GrantStore, JournalError, LaneState,
    LoadOutcome, Policy, Resolved, Restriction, Risk, StopLane, StoreJournal, TargetState,
    MAX_APPROVAL_LIFETIME_MS, MAX_CONSENTS,
};
use dewee_device_protocol::{
    is_element_action, is_folder_resource, parse_command, Access, ActionName, AgentId, ApprovalId,
    CommandEnvelope, CommandId, DeviceId, FailureCode, GrantId, OutgoingMessage, ParsedCommand,
    Presence, PrincipalId, RequestId, ResourceRef, TargetId, TenantId, UnknownReason, FOLDER_PICK,
};
use std::collections::{BTreeSet, VecDeque};
use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// The most grant requests waiting for the person's answer. A new one beyond it replaces
/// the oldest, whose prompt the host then no longer can answer.
pub const MAX_PENDING_CONSENTS: usize = 8;

/// How long a consent request stays pending without an answer: the Gateway's own grant
/// request lifetime, after which it no longer creates the grant either.
pub const CONSENT_REQUEST_TTL_MS: u64 = 120_000;

/// The most approval requests waiting for the person's answer, as the Gateway caps them
/// per installation; a new one beyond it is refused `busy`.
pub const MAX_PENDING_APPROVALS: usize = 16;

/// The longest an approval request waits for the person: the Gateway's own answer
/// window. It never waits past the request's own `expires_at_ms`, so a request sent again
/// after a re-attach does not wait longer. Unanswered, it expires: no decision is sent,
/// and the agent's next call asks again.
pub const APPROVAL_REQUEST_TTL_MS: u64 = 5 * 60_000;

/// How long an approval the person gave waits for its command, after which it is gone.
pub const APPROVAL_VALID_MS: u64 = 5 * 60_000;

/// The most approvals given and not used yet; a new one beyond it drops the oldest.
pub const MAX_GIVEN_APPROVALS: usize = 32;

/// How long an approved input or element action's command is waited for before an element
/// approval that had to wait is put to the person anyway.
const APPROVED_COMMAND_WAIT_MS: u64 = 10_000;

/// What an approval request asks of the host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApprovalAsk {
    /// Show this prompt.
    Prompt(ApprovalPrompt),
    /// Its prompt is already open: nothing to do.
    AlreadyOpen,
    /// An element action's prompt waits its turn: see [`Broker::next_waiting_prompt`].
    Waiting,
    /// Its answer time is over: nothing to show.
    Expired,
    /// The person already approved it, and the Gateway, which sends open requests again
    /// after a re-attach, never got the answer: send it again.
    AlreadyApproved(ApprovalResolve),
}

/// An approval request waiting for the person's answer in the approval prompt.
#[derive(Debug)]
struct PendingApproval {
    request: ApprovalRequest,
    owner: FolderOwner,
    until_ms: u64,
}

/// An approval the person gave in the approval prompt, waiting for its one command.
#[derive(Debug)]
struct GivenApproval {
    request: ApprovalRequest,
    /// The person signed in when they gave it.
    owner: FolderOwner,
    expires_at_ms: u64,
}

/// A grant request waiting for the person's answer in the consent prompt.
#[derive(Debug)]
struct PendingConsent {
    request: GrantRequest,
    /// What the prompt says about the person taking over.
    takeover: TakeoverSupport,
    /// Broker time after which it has ended unanswered.
    until_ms: u64,
}

/// What the person was shown when they allowed a request.
#[derive(Debug, Clone)]
struct Shown {
    /// The agent's name in the request. Untrusted text: shown, never decided on.
    agent_name: String,
    /// What the prompt said about the person taking over.
    takeover: TakeoverSupport,
}

/// A grant this device holds, as the host shows it.
#[derive(Debug)]
struct HeldGrant {
    grant: Grant,
    /// What the person saw when they allowed it.
    shown: Option<Shown>,
}

/// How much `grant` lets its agent do, to show the person the strongest one they have
/// live: control of the desktop or an app, then seeing it, then the clipboard alone, then a
/// folder. Within one kind, control before observe, the whole desktop before one app, and
/// the one that lasts longest first.
fn strength(grant: &Grant) -> (u8, bool, bool, u64) {
    let control = grant.mode.access == Access::Control;
    let kind = if is_folder_resource(grant.resource.as_str(), true) {
        0
    } else if grant
        .actions
        .iter()
        .all(|a| a.as_str().starts_with("clipboard."))
    {
        1
    } else if !control {
        2
    } else {
        3
    };
    let whole_desktop = grant.resource.as_str().starts_with("desktop:");
    (kind, control, whole_desktop, grant.expires_at_ms)
}

/// The most grants kept to show, unless more are live. The expired ones past it are revoked
/// in the store as well, longest expired first.
pub const MAX_HELD_GRANTS: usize = 64;

/// How many answered control commands are remembered, so one sent again is answered with
/// its first outcome instead of acting twice. Observe commands are not remembered: they
/// have no effect, so one sent again runs again, and no capture is kept in memory.
pub const ANSWERED_COMMANDS: usize = 256;
/// The grant lifetime used when the person picked none: one hour, the longest a
/// foreground control grant may have.
pub const DEFAULT_GRANT_TTL_SECONDS: u64 = MAX_CONTROL_GRANT_TTL_SECONDS;

/// What the stop control keeps for the threads that use it.
#[derive(Default)]
struct Control {
    /// The interrupt lane stays paused: a stop, a pause or the broker's end.
    held: bool,
    /// The person's pause paused the device lane, not a takeover.
    paused_by_person: bool,
    /// Pauses read from the host that the broker has yet to handle.
    pauses_ahead: usize,
    /// What the command running now in each slot was issued under: slot 0 is the broker's
    /// own thread, the others are the element lanes.
    running: [Option<Running>; SLOTS],
    /// Grants the person stopped, or the Gateway revoked, that the store has not revoked yet.
    stopped_grants: Vec<GrantId>,
    /// What the current relay's Gateway has ended.
    ended: GatewayEnds,
    /// The pins the current relay connects under, and the flag that stops it.
    socket: Option<(Vec<CertificatePin>, Arc<AtomicBool>)>,
    /// The pins of the last `connect` or `pins` line read from the host.
    read_pins: Option<Vec<CertificatePin>>,
}

/// The broker's own thread and each element lane run one command at a time.
const SLOTS: usize = MAX_ELEMENT_LANES + 1;

/// The slot of the command the broker's own thread runs.
const MAIN_SLOT: usize = 0;

/// What a running command was issued under, so that its end can cut it short.
struct Running {
    grant_id: GrantId,
    lease_generation: u64,
    policy_epoch: u64,
    /// Why it was cut short, once it was. Kept until it ends, so that a resume or a new
    /// connection never lets its result through.
    cut: Option<FailureCode>,
}

/// The newest lease generation and policy epoch relay `link` announced. Anything issued under
/// an earlier one has ended.
#[derive(Default)]
struct GatewayEnds {
    link: u64,
    lease_generation: u64,
    policy_epoch: u64,
    /// The Gateway no longer serves this installation: Computer Use was switched off.
    switched_off: bool,
}

impl GatewayEnds {
    fn code(&self, running: &Running) -> Option<FailureCode> {
        if self.switched_off {
            Some(FailureCode::CapabilityOff)
        } else if running.lease_generation < self.lease_generation {
            Some(FailureCode::StaleGeneration)
        } else if running.policy_epoch < self.policy_epoch {
            Some(FailureCode::StalePolicyEpoch)
        } else {
            None
        }
    }
}

struct StopInner {
    /// One per slot, given to that slot's provider: it ends a long action between two input
    /// events once this lane is not running. Paused on every stop and pause and while a
    /// command of a stopped grant runs, and resumed after, as a stopped lane never runs
    /// again.
    interrupts: [Arc<StopLane>; SLOTS],
    control: Mutex<Control>,
    /// The current store's device lane.
    device: Mutex<Arc<StopLane>>,
    /// A stop that has not reached the store yet.
    tripped: AtomicBool,
    /// How many times the host has said its indicator is gone, read and not handled yet.
    indicator_gone: AtomicUsize,
    on_trip: Box<dyn Fn() + Send + Sync>,
}

/// The stop control, for the OS stop hotkey and anything else that must stop the broker
/// from another thread. [`StopSwitch::trip`] stops dispatch at once without any lock on
/// the store; the broker then completes the device stop (revoking every grant and
/// releasing held input) before it handles anything else.
///
/// The person's pause and the stop of one grant come through it too, so each takes effect
/// while an action runs. So do the Gateway's revoke of a grant, its lease fence and its new
/// policy epoch, which the relay's thread reports here as soon as it reads them. Each
/// reaches every command running, on the broker's thread and on every element lane.
#[derive(Clone)]
pub struct StopSwitch(Arc<StopInner>);

impl fmt::Debug for StopSwitch {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StopSwitch")
            .field("tripped", &self.0.tripped.load(Ordering::SeqCst))
            .finish()
    }
}

impl StopSwitch {
    /// A switch that calls `on_trip` after each trip, from the tripping thread, for
    /// example to wake the broker's loop.
    pub fn new(on_trip: impl Fn() + Send + Sync + 'static) -> Self {
        Self(Arc::new(StopInner {
            interrupts: std::array::from_fn(|_| Arc::new(StopLane::new())),
            control: Mutex::new(Control::default()),
            device: Mutex::new(Arc::new(StopLane::new())),
            tripped: AtomicBool::new(false),
            indicator_gone: AtomicUsize::new(0),
            on_trip: Box::new(on_trip),
        }))
    }

    /// The lane to give the provider's `interrupt_on`.
    pub fn interrupt_lane(&self) -> Arc<StopLane> {
        Arc::clone(&self.0.interrupts[MAIN_SLOT])
    }

    /// The lane to give the provider of element lane `lane`, counted from 0.
    pub(crate) fn lane_interrupt(&self, lane: usize) -> Arc<StopLane> {
        Arc::clone(&self.0.interrupts[lane + 1])
    }

    fn interrupt_all(&self) {
        for interrupt in &self.0.interrupts {
            interrupt.pause();
        }
    }

    /// Cuts short every running command `why` names a code for.
    fn cut(&self, control: &mut Control, why: impl Fn(usize, &Running) -> Option<FailureCode>) {
        for (slot, running) in control.running.iter_mut().enumerate() {
            let Some(running) = running else {
                continue;
            };
            if let Some(code) = why(slot, running) {
                running.cut = Some(code);
                self.0.interrupts[slot].pause();
            }
        }
    }

    /// Stops dispatch now: every provider's interrupt lane and the store's device lane.
    pub fn trip(&self) {
        // Every lane before anything that could wait.
        self.interrupt_all();
        // The journal write comes last: the broker hears of the stop without waiting for
        // the disk, and no disk write lies between the stop and that news for a resume to
        // slip into.
        self.device_lane().stop_then(|| {
            self.0.tripped.store(true, Ordering::SeqCst);
            {
                let mut control = self.control();
                control.held = true;
                self.cut(&mut control, |_, _| Some(FailureCode::Stopped));
            }
            (self.0.on_trip)();
        });
    }

    fn control(&self) -> MutexGuard<'_, Control> {
        self.0
            .control
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn pause_locked(&self, control: &mut Control) {
        control.held = true;
        self.interrupt_all();
        if self.device_lane().pause() {
            control.paused_by_person = true;
            self.cut(control, |_, _| Some(FailureCode::Paused));
        }
    }

    /// The person's pause: the running actions end between two input events, and nothing
    /// runs until [`Broker::resume`]. Grants stay.
    pub fn pause(&self) {
        self.pause_locked(&mut self.control());
    }

    /// The host's `pause` was read: it pauses now, ahead of its turn in the queue.
    pub(crate) fn pause_read(&self) {
        let mut control = self.control();
        control.pauses_ahead += 1;
        self.pause_locked(&mut control);
    }

    fn pause_handled(&self) {
        let mut control = self.control();
        control.pauses_ahead = control.pauses_ahead.saturating_sub(1);
    }

    /// Ends the running actions between two input events, without pausing the device:
    /// the broker is about to end.
    pub(crate) fn hold(&self) {
        let mut control = self.control();
        control.held = true;
        self.interrupt_all();
    }

    /// Stops one grant: its running actions end between two input events, and the broker
    /// revokes it before it runs anything else.
    pub fn stop_grant(&self, grant_id: &GrantId) {
        let mut control = self.control();
        if !control.stopped_grants.contains(grant_id) {
            control.stopped_grants.push(grant_id.clone());
        }
        self.cut(&mut control, |_, r| {
            (&r.grant_id == grant_id).then_some(FailureCode::GrantRevoked)
        });
    }

    /// Relay `link` is about to start: what an earlier one's Gateway ended says nothing
    /// about its commands.
    pub(crate) fn relay_started(&self, link: u64) {
        self.control().ended = GatewayEnds {
            link,
            ..GatewayEnds::default()
        };
    }

    /// Relay `link` read that the lease is fenced at `generation`: every command issued
    /// under an earlier one ends between two input events.
    pub(crate) fn lease_fenced(&self, link: u64, generation: u64) {
        self.end_under(link, |ended| {
            ended.lease_generation = ended.lease_generation.max(generation);
        });
    }

    /// Relay `link` read a new policy epoch: every command issued under an earlier one
    /// ends between two input events.
    pub(crate) fn policy_advanced(&self, link: u64, epoch: u64) {
        self.end_under(link, |ended| {
            ended.policy_epoch = ended.policy_epoch.max(epoch);
        });
    }

    /// Relay `link` could not attach again because the Gateway no longer serves this
    /// installation, as after Computer Use is switched off: the running command ends
    /// between two input events, and none starts until it attaches.
    pub(crate) fn server_off(&self, link: u64) {
        self.end_under(link, |ended| ended.switched_off = true);
    }

    /// Relay `link` attached: the Gateway serves this installation.
    pub(crate) fn server_on(&self, link: u64) {
        self.end_under(link, |ended| ended.switched_off = false);
    }

    /// The grant of the command running in `slot` has expired: it ends between two input
    /// events.
    fn grant_expired(&self, slot: usize) {
        let mut control = self.control();
        if let Some(running) = &mut control.running[slot] {
            running.cut.get_or_insert(FailureCode::GrantExpired);
            self.0.interrupts[slot].pause();
        }
    }

    fn end_under(&self, link: u64, advance: impl FnOnce(&mut GatewayEnds)) {
        let mut control = self.control();
        if control.ended.link != link {
            return;
        }
        advance(&mut control.ended);
        for (slot, running) in control.running.iter().enumerate() {
            let ended = running.as_ref().and_then(|r| control.ended.code(r));
            if ended.is_some() {
                self.0.interrupts[slot].pause();
            }
        }
    }

    /// Relay `link` attached and the Gateway says only the grants in `live` still
    /// authorize: a running command of any other ends between two input events.
    pub(crate) fn only_live(&self, link: u64, live: &[GrantId]) {
        let gone: Vec<GrantId> = {
            let control = self.control();
            if control.ended.link != link {
                return;
            }
            control
                .running
                .iter()
                .flatten()
                .map(|r| r.grant_id.clone())
                .filter(|g| !live.contains(g))
                .collect()
        };
        for grant_id in gone {
            self.stop_grant(&grant_id);
        }
    }

    /// `cmd` is about to run in `slot`: from now on the end of its grant, lease or policy
    /// epoch cuts it short. Returns the grants to revoke first, and the code of a lease or
    /// epoch of `cmd` that ended before the broker's loop reached it: a control action is
    /// then not started, so an effect that sends no input does not happen either.
    fn begin(&self, slot: usize, cmd: &CommandEnvelope) -> (Vec<GrantId>, Option<FailureCode>) {
        let mut control = self.control();
        let running = Running {
            grant_id: cmd.grant_id.clone(),
            lease_generation: cmd.lease_generation,
            policy_epoch: cmd.policy_epoch,
            cut: None,
        };
        let ended = control.ended.code(&running);
        control.running[slot] = Some(running);
        (std::mem::take(&mut control.stopped_grants), ended)
    }

    fn end(&self, slot: usize) {
        let mut control = self.control();
        control.running[slot] = None;
        if !control.held {
            self.0.interrupts[slot].resume();
        }
    }

    /// The grants stopped or revoked since the last look, for the broker to revoke.
    fn take_stopped_grants(&self) -> Vec<GrantId> {
        std::mem::take(&mut self.control().stopped_grants)
    }

    /// The broker revoked `grant_id`.
    fn grant_revoked(&self, grant_id: &GrantId) {
        let mut control = self.control();
        control.stopped_grants.retain(|g| g != grant_id);
        self.cut(&mut control, |_, r| {
            (&r.grant_id == grant_id).then_some(FailureCode::GrantRevoked)
        });
    }

    /// The broker adopted lease generation `generation`: a command an element lane runs
    /// under an earlier one ends.
    fn lanes_fenced(&self, generation: u64) {
        let mut control = self.control();
        self.cut(&mut control, |slot, r| {
            (slot != MAIN_SLOT && r.lease_generation < generation)
                .then_some(FailureCode::StaleGeneration)
        });
    }

    /// The connection is gone: a command an element lane runs ends.
    fn lanes_detached(&self) {
        let mut control = self.control();
        self.cut(&mut control, |slot, _| {
            (slot != MAIN_SLOT).then_some(FailureCode::CapabilityOff)
        });
    }

    /// Why the command in `slot` must not go on to its effect, when something does.
    fn cut_short(&self, slot: usize) -> Option<FailureCode> {
        let control = self.control();
        let running = control.running[slot].as_ref()?;
        running.cut.or_else(|| control.ended.code(running))
    }

    fn paused_by_person(&self) -> bool {
        self.control().paused_by_person
    }

    /// What the person or the Gateway did about the command running in `slot`, of
    /// `grant_id`, or about the device, that its result must not get past: the code to
    /// answer with instead. A takeover is not one: the action reports that itself.
    fn overruled(&self, slot: usize, grant_id: &GrantId) -> Option<FailureCode> {
        let control = self.control();
        if control.stopped_grants.contains(grant_id) {
            return Some(FailureCode::GrantRevoked);
        }
        match self.device_lane().state() {
            LaneState::Stopped => Some(FailureCode::Stopped),
            LaneState::Paused if control.paused_by_person => Some(FailureCode::Paused),
            _ => control.running[slot]
                .as_ref()
                .and_then(|r| r.cut.or_else(|| control.ended.code(r))),
        }
    }

    /// Runs `resume` and lets actions run again, unless a pause was read that the broker
    /// has yet to handle: that pause came after this resume and overtakes it. A slot still
    /// running a command that was cut short stays interrupted until it ends.
    fn resume_with<E>(&self, resume: impl FnOnce() -> Result<(), E>) -> Result<(), E> {
        let mut control = self.control();
        if control.pauses_ahead > 0 {
            return Ok(());
        }
        resume()?;
        control.held = false;
        control.paused_by_person = false;
        for (slot, interrupt) in self.0.interrupts.iter().enumerate() {
            if control.running[slot].is_none() {
                interrupt.resume();
            }
        }
        Ok(())
    }

    /// The relay now connects under `pins`; `stop` ends it. Pins read from the host since
    /// its `connect` was queued end it at once.
    pub(crate) fn guard_socket(&self, pins: Vec<CertificatePin>, stop: Arc<AtomicBool>) {
        let mut control = self.control();
        if control.read_pins.as_ref().is_some_and(|read| *read != pins) {
            stop.store(true, Ordering::SeqCst);
        }
        control.socket = Some((pins, stop));
    }

    /// The server's pins are now `pins`: a relay under others sends nothing more.
    pub(crate) fn repin(&self, pins: &[CertificatePin]) {
        let mut control = self.control();
        control.read_pins = Some(pins.to_vec());
        if let Some((held, stop)) = &control.socket {
            if held != pins {
                stop.store(true, Ordering::SeqCst);
            }
        }
    }

    /// The host said its access indicator is no longer on screen. Commands queued ahead of
    /// that line do not run either; the action running now goes on.
    pub fn indicator_gone(&self) {
        self.0.indicator_gone.fetch_add(1, Ordering::SeqCst);
    }

    fn indicator_gone_ahead(&self) -> bool {
        self.0.indicator_gone.load(Ordering::SeqCst) > 0
    }

    /// One such line was handled. A line that did not come through the reader was not counted.
    fn indicator_gone_handled(&self) {
        let waiting = &self.0.indicator_gone;
        let mut n = waiting.load(Ordering::SeqCst);
        while n > 0 {
            match waiting.compare_exchange_weak(n, n - 1, Ordering::SeqCst, Ordering::SeqCst) {
                Ok(_) => break,
                Err(now) => n = now,
            }
        }
    }

    fn device_lane(&self) -> Arc<StopLane> {
        Arc::clone(&self.0.device.lock().unwrap_or_else(|e| e.into_inner()))
    }

    fn set_device_lane(&self, lane: &Arc<StopLane>) {
        *self.0.device.lock().unwrap_or_else(|e| e.into_inner()) = Arc::clone(lane);
    }

    fn take_trip(&self) -> bool {
        self.0.tripped.swap(false, Ordering::SeqCst)
    }
}

/// What the verified Gateway connection says. The relay sets it after attaching; until
/// then every command is refused with `capability_off`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Connection {
    /// The connection's tenant.
    pub tenant_id: TenantId,
    /// The connection's principal.
    pub principal_id: PrincipalId,
    /// The effective policy the Gateway sent; its epoch is the current one.
    pub policy: Policy,
    /// Computer Use as negotiated on the connection: false when the Gateway's flag is
    /// off, its kill switch is on, or the tenant narrowed it away.
    pub capability_enabled: bool,
    /// The Gateway's clock minus the broker's, in milliseconds, measured at the attach.
    pub clock_offset_ms: i128,
}

/// A time on the Gateway's clock moved to the broker's by `clock_offset_ms`, never below 0.
pub fn local_ms(gateway_ms: u64, clock_offset_ms: i128) -> u64 {
    u64::try_from((i128::from(gateway_ms) - clock_offset_ms).max(0)).unwrap_or(u64::MAX)
}

/// What the relay knows about one command beyond its envelope.
#[derive(Debug, Clone, Copy)]
pub struct CommandInputs<'a> {
    /// The Gateway's verified risk classification.
    pub gateway_risk: Risk,
    /// A verified human approval for this exact command, if any.
    pub approval: Option<&'a Approval>,
    /// True when an approved session grant covers this exact resource and action.
    pub within_session_grant: bool,
}

/// A command received and acknowledged, not yet run.
#[derive(Debug)]
pub struct PendingCommand {
    parsed: ParsedCommand,
    received: Received,
    ack: OutgoingMessage,
}

impl PendingCommand {
    /// The ACK to send now, before the command runs.
    pub fn ack(&self) -> &OutgoingMessage {
        &self.ack
    }

    /// The command.
    pub fn command(&self) -> &CommandEnvelope {
        self.parsed.command()
    }
}

/// What the run of one admitted command needs.
struct AdmittedCommand {
    connection: Connection,
    ctx: AuthorityContext,
    /// The approval this device's prompt gave for it.
    approval: Option<Approval>,
    within_session_grant: bool,
    takeover_promised: bool,
}

/// An element command a lane is running, as the broker's thread keeps it.
#[derive(Debug)]
pub(crate) struct LaneCommand {
    parsed: ParsedCommand,
    slot: usize,
    was_paused: bool,
    /// Ends it between two input events once its grant's time runs out.
    watch: Option<ExpiryWatch>,
    tenant_id: TenantId,
    principal_id: PrincipalId,
}

impl LaneCommand {
    /// The command.
    pub(crate) fn command(&self) -> &CommandEnvelope {
        self.parsed.command()
    }
}

/// What [`Broker::start_element_command`] did.
pub(crate) enum Started {
    /// A lane runs it.
    Lane(Box<LaneCommand>, Arc<ElementJob>),
    /// It was answered at once.
    Done(CommandOutcome),
}

/// What [`Broker::receive_command`] decided.
#[derive(Debug)]
pub enum Inbound {
    /// A new command: send its ACK, then run it.
    Fresh(Box<PendingCommand>),
    /// A control command answered before: send this, its first outcome, again. It does
    /// not run.
    Repeat(OutgoingMessage),
}

/// A command's outcome.
#[derive(Debug)]
pub struct CommandOutcome {
    /// The result or `outcome_unknown` to send.
    pub message: OutgoingMessage,
    /// What the host shows, when the command reached the provider.
    pub activity: Option<crate::ipc::Activity>,
}

/// Why a consent answer produced no grant request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConsentAnswerError {
    /// No pending request has this id.
    UnknownRequest,
    /// The device is stopped.
    Stopped,
    /// The lifetime is outside the bounds of the requested mode.
    Lifetime,
    /// The consent could not be minted.
    NotMinted(ConsentError),
    /// The resulting grant request does not pass the Gateway's checks.
    Invalid(FailureCode),
    /// A folder answer that grants nothing: no folder picked for a request to pick one, a
    /// folder sent for a request that names none, or a picked folder this device cannot
    /// open, or no folder access in this build.
    Folder,
}

impl fmt::Display for ConsentAnswerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownRequest => f.write_str("no pending consent request with this id"),
            Self::Stopped => f.write_str("the device is stopped"),
            Self::Lifetime => f.write_str("grant lifetime out of bounds"),
            Self::NotMinted(e) => write!(f, "consent not minted: {e}"),
            Self::Invalid(code) => write!(f, "grant request invalid: {code}"),
            Self::Folder => f.write_str("no usable folder picked"),
        }
    }
}

impl std::error::Error for ConsentAnswerError {}

/// Open prompts a new policy epoch withdrew: each closes unanswered.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct WithdrawnPrompts {
    /// Consent requests, by request id.
    pub consents: Vec<RequestId>,
    /// Approval requests, by approval id.
    pub approvals: Vec<ApprovalId>,
}

/// The broker core over provider `P`.
pub struct Broker<P: DesktopProvider> {
    session: ControlSession<P>,
    store: GrantStore,
    journal: Arc<dyn StoreJournal>,
    window: ConsentWindow,
    clock: Clock,
    switch: StopSwitch,
    /// The device lane was paused because the person took over, not by their pause.
    takeover_pause: bool,
    device_id: Option<DeviceId>,
    connection: Option<Connection>,
    /// The policy epoch of the last connection, kept while there is none.
    policy_epoch: Option<u64>,
    /// While any is pending, no input action runs: an agent must never answer the consent
    /// prompt itself by clicking or typing into it.
    pending: VecDeque<PendingConsent>,
    /// Approval requests waiting for the person; input waits for them too.
    approvals: VecDeque<PendingApproval>,
    /// Element approval requests with no prompt on screen yet, oldest first. They hold no
    /// input back, as there is nothing to answer.
    waiting: VecDeque<PendingApproval>,
    /// Approvals given and not used yet.
    given: VecDeque<GivenApproval>,
    /// Prompts withdrawn and not closed by the host yet.
    withdrawn: WithdrawnPrompts,
    /// What the person saw of the allowed requests whose grant has not come yet, by
    /// consent id, oldest first.
    approved: VecDeque<(String, Shown)>,
    grants: Vec<HeldGrant>,
    /// What the host's access indicator says, while it is on screen. It counts only while a
    /// grant stays live: the host takes it down with the last one.
    indicator: Option<ShownAccess>,
    /// The host shows a prompt of another broker's, so no input is pressed or moved.
    input_held: bool,
    answered: VecDeque<(CommandId, OutgoingMessage)>,
    /// The installation's lease generation last adopted from the Gateway, adopted again
    /// when a resume opens the store afresh.
    installation_generation: Option<u64>,
    /// The target of an authority context outside a command run; the session replaces it
    /// with the command's own target at the effect.
    no_target: TargetState,
}

impl<P: DesktopProvider> fmt::Debug for Broker<P> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Broker")
            .field("device_id", &self.device_id)
            .field("stopped", &self.is_stopped())
            .field("pending", &self.pending.len())
            .field("grants", &self.grants.len())
            .finish()
    }
}

/// Opens the folder `cmd` names, when it is one the person signed in picked on this
/// device. A folder that cannot be opened as picked stays closed, and the run refuses the
/// command. Returns the folder to close after the run.
/// True when `preview`, what the person approved, is exactly the preview of `cmd`'s own
/// arguments.
fn shows_command(preview: &ApprovalPreview, cmd: &CommandEnvelope) -> bool {
    ApprovalPreview::of_command(cmd).as_ref() == Some(preview)
}

fn open_folder<P: DesktopProvider>(
    session: &mut ControlSession<P>,
    store: &GrantStore,
    connection: &Connection,
    cmd: &CommandEnvelope,
) -> Option<FolderId> {
    let id = FolderId::of_resource(&cmd.resource)?;
    let owner = FolderOwner {
        tenant_id: connection.tenant_id.clone(),
        principal_id: connection.principal_id.clone(),
    };
    let folder = store.folder(&id, &owner)?;
    let folders = session.folders_mut()?;
    if folders.open(&id, folder).is_err() {
        folders.close(&id);
        return None;
    }
    Some(id)
}

/// How a store is opened on a journal.
type OpenStore = fn(Arc<dyn StoreJournal>, u64) -> Result<(GrantStore, LoadOutcome), JournalError>;

/// The store, its consent window and its device lane, opened on `journal`: by `open`,
/// [`GrantStore::open`] at start or [`GrantStore::open_resumed`] on a resume.
fn open_store(
    journal: &Arc<dyn StoreJournal>,
    now_ms: u64,
    open: OpenStore,
) -> Result<(GrantStore, ConsentWindow, LoadOutcome), JournalError> {
    let (mut store, outcome) = open(Arc::clone(journal), now_ms)?;
    let window = store
        .consent_window()
        .ok_or_else(|| JournalError("consent window already taken".into()))?;
    Ok((store, window, outcome))
}

impl<P: DesktopProvider> Broker<P> {
    /// The broker over `provider`, with its store on `journal`, under `enablement`.
    /// `switch` is the stop control the OS hotkey trips; give the provider its
    /// [`StopSwitch::interrupt_lane`]. Reports how the journal loaded; the host logs
    /// anything but a clean load.
    pub fn open(
        provider: P,
        journal: Arc<dyn StoreJournal>,
        enablement: Enablement,
        clock: Clock,
        switch: StopSwitch,
    ) -> Result<(Self, LoadOutcome), JournalError> {
        let no_target = TargetState {
            target_id: TargetId::new("screen")
                .map_err(|_| JournalError("no placeholder target".into()))?,
            resolved: Resolved::Missing,
        };
        let (store, window, outcome) = open_store(&journal, clock.now_ms(), GrantStore::open)?;
        switch.set_device_lane(store.device_lane());
        let broker = Self {
            session: ControlSession::new(provider, enablement),
            store,
            journal,
            window,
            clock,
            switch,
            takeover_pause: false,
            device_id: None,
            connection: None,
            policy_epoch: None,
            pending: VecDeque::new(),
            approvals: VecDeque::new(),
            waiting: VecDeque::new(),
            given: VecDeque::new(),
            withdrawn: WithdrawnPrompts::default(),
            approved: VecDeque::new(),
            grants: Vec::new(),
            indicator: None,
            input_held: false,
            answered: VecDeque::new(),
            installation_generation: None,
            no_target,
        };
        Ok((broker, outcome))
    }

    /// Every key the application the resource `resource` names goes by now; `None` when
    /// it is no application or cannot be told apart. No call reaches the application.
    pub(crate) fn application_keys(&self, resource: &ResourceRef) -> Option<Vec<String>> {
        let app = resource.as_str().strip_prefix("app:")?;
        let app = AppId::new(app).ok()?;
        self.session.provider().app_identity(&app)
    }

    /// The document the window `window` of the application `resource` names shows, when
    /// the provider can tell.
    pub(crate) fn window_document(&self, resource: &ResourceRef, window: &str) -> Option<String> {
        let app = AppId::new(resource.as_str().strip_prefix("app:")?).ok()?;
        let window = WindowId::new(window).ok()?;
        self.session.provider().window_document(&app, &window)
    }

    /// Gives the control session folder access. The host does this only in a build that
    /// may enable Computer Use, so no other build has a folder action path or advertises
    /// one.
    pub fn attach_folders(&mut self, folders: Box<dyn FolderProvider + Send>) {
        self.session.set_folders(folders);
    }

    /// The provider's actions by wire name, and the folder actions when folder access is
    /// attached.
    pub fn actions(&self) -> Vec<&'static str> {
        let mut actions = self.session.provider().info().actions;
        if self.session.folders().is_some() {
            actions.extend_from_slice(FilesAction::NAMES);
        }
        actions
    }

    /// The control session's provider.
    pub fn session(&self) -> &ControlSession<P> {
        &self.session
    }

    /// The installation id the host enrolled, from `connect`.
    pub fn set_device_id(&mut self, device_id: DeviceId) {
        self.device_id = Some(device_id);
    }

    /// The installation id, once set.
    pub fn device_id(&self) -> Option<&DeviceId> {
        self.device_id.as_ref()
    }

    /// Sets or clears the verified connection. Clearing it refuses every later command.
    pub fn set_connection(&mut self, connection: Option<Connection>) {
        if let Some(c) = &connection {
            // A prompt was asked, and an approval given, under the policy of its epoch.
            // The Gateway forgot both, so an open prompt closes unanswered.
            if self.policy_epoch.is_some_and(|e| e != c.policy.epoch) {
                self.given.clear();
                self.waiting.clear();
                self.withdrawn
                    .consents
                    .extend(self.pending.drain(..).map(|p| p.request.request_id));
                self.withdrawn
                    .approvals
                    .extend(self.approvals.drain(..).map(|p| p.request.approval_id));
            }
            self.policy_epoch = Some(c.policy.epoch);
        } else {
            self.switch.lanes_detached();
        }
        self.connection = connection;
    }

    /// The prompts a new policy epoch withdrew since the last call, for the host to close.
    pub fn take_withdrawn_prompts(&mut self) -> WithdrawnPrompts {
        std::mem::take(&mut self.withdrawn)
    }

    /// Completes a stop the switch started from another thread. Returns whether there was
    /// one, so the caller reports the new state.
    pub fn sync_stop(&mut self) -> bool {
        if self.switch.take_trip() {
            self.stop();
            return true;
        }
        false
    }

    /// The device stop: dispatch ends at once, every grant is revoked, held input is
    /// released and pending consent prompts are dropped. Only [`Broker::resume`] starts
    /// the device again, and then only grants the person consents to afresh run.
    pub fn stop(&mut self) {
        self.switch.hold();
        self.takeover_pause = false;
        self.store.stop_device();
        self.session.halt();
        self.pending.clear();
        self.approvals.clear();
        self.waiting.clear();
        self.given.clear();
        self.approved.clear();
        self.grants.clear();
    }

    /// The person's pause: the running action ends between two input events, held input is
    /// released and commands are refused `paused` until [`Broker::resume`]. Grants stay.
    /// Approval prompts are the caller's to close. A device already paused by a takeover
    /// stays paused as one.
    pub fn pause(&mut self) {
        self.switch.pause_handled();
        self.sync_stop();
        self.switch.pause();
        self.session.halt();
    }

    /// Stops one grant, as the person asked on this device: it is revoked at once, and the
    /// other grants keep working. Returns the approval prompts of its commands, to close.
    /// The Gateway is told by the host, not from here.
    pub fn stop_grant(&mut self, grant_id: &GrantId) -> Vec<ApprovalId> {
        self.revoke_grant(grant_id);
        self.session.halt();
        self.given.retain(|g| &g.request.grant_id != grant_id);
        self.waiting.retain(|p| &p.request.grant_id != grant_id);
        let (ended, kept): (VecDeque<_>, VecDeque<_>) = std::mem::take(&mut self.approvals)
            .into_iter()
            .partition(|p| &p.request.grant_id == grant_id);
        self.approvals = kept;
        ended.into_iter().map(|p| p.request.approval_id).collect()
    }

    /// Resumes after a pause, a takeover or a stop. A stopped device lane never runs
    /// again, so after a stop the store is closed and opened afresh on the same journal,
    /// with no grants and a new consent window: work continues only under new consent. If
    /// the store cannot be opened again, the broker stays stopped. A resume that a later
    /// pause has already overtaken does nothing. What the person did with the mouse or
    /// keyboard before the agent's next input pauses nothing, and that input waits until
    /// they are still: see [`ControlSession::hand_over`].
    pub fn resume(&mut self) -> Result<(), JournalError> {
        self.sync_stop();
        let switch = self.switch.clone();
        switch.resume_with(|| {
            match self.store.device_lane().state() {
                LaneState::Stopped => {
                    let now = self.clock.now_ms();
                    // A failed clean shutdown only makes the next load stricter.
                    let _ = self.store.shutdown(now);
                    let (store, window, _) =
                        open_store(&self.journal, now, GrantStore::open_resumed)?;
                    self.store = store;
                    self.window = window;
                    self.switch.set_device_lane(self.store.device_lane());
                    if let Some(generation) = self.installation_generation {
                        // The new store starts below it; it cannot be lower.
                        let _ = self.store.adopt_generation(generation);
                    }
                }
                LaneState::Paused => {
                    self.store.device_lane().resume();
                }
                LaneState::Running => {}
            }
            self.takeover_pause = false;
            self.session.hand_over();
            Ok(())
        })
    }

    /// True while the device lane is stopped.
    pub fn is_stopped(&self) -> bool {
        self.store.device_lane().state() == LaneState::Stopped
    }

    /// True while the device lane is paused, by the person or by a takeover.
    pub fn is_paused(&self) -> bool {
        self.store.device_lane().state() == LaneState::Paused
    }

    /// Who paused the device; `None` while it is not paused, and for a pause kept from
    /// before a restart, whose cause is not recorded.
    pub fn paused_by(&self) -> Option<PausedBy> {
        if !self.is_paused() {
            None
        } else if self.switch.paused_by_person() {
            Some(PausedBy::Person)
        } else {
            self.takeover_pause.then_some(PausedBy::Takeover)
        }
    }

    /// The grants that can still authorize a command: not expired, and issued under the
    /// policy epoch last known, connected or not.
    fn live_grants(&self) -> impl Iterator<Item = &HeldGrant> {
        let now = self.clock.now_ms();
        // A stop from the hotkey ends the lane before the broker drops its grants.
        let stopped = self.is_stopped();
        self.grants.iter().filter(move |g| {
            !stopped
                && g.grant.expires_at_ms > now
                && Some(g.grant.policy_epoch) == self.policy_epoch
        })
    }

    /// Whether any grant is held, expired ones included: a clock set back makes those live
    /// again.
    pub fn holds_grants(&self) -> bool {
        !self.grants.is_empty()
    }

    /// The strongest live grant (see [`strength`]), with its own agent, scope and expiry,
    /// and how many grants are live for how many agents. A weaker or another agent's grant
    /// never hides it and never lends it anything.
    pub fn active_grant(&self) -> Option<ActiveGrant> {
        let HeldGrant { grant, shown } = self.live_grants().max_by_key(|g| strength(&g.grant))?;
        let agents: BTreeSet<&str> = self
            .live_grants()
            .map(|g| g.grant.agent_id.as_str())
            .collect();
        Some(ActiveGrant {
            grant_id: grant.grant_id.clone(),
            agent_id: grant.agent_id.clone(),
            agent_name: shown.as_ref().map(|s| s.agent_name.clone()),
            mode: grant.mode,
            resource: grant.resource.clone(),
            actions: grant.actions.iter().cloned().collect(),
            expires_at_ms: grant.expires_at_ms,
            live_grants: self.live_grants().count(),
            live_agents: agents.len(),
        })
    }

    /// Every live grant, strongest first, at most [`MAX_LISTED_GRANTS`].
    pub fn live_grant_list(&self) -> Vec<LiveGrant> {
        let mut live: Vec<&HeldGrant> = self.live_grants().collect();
        live.sort_by_key(|g| std::cmp::Reverse(strength(&g.grant)));
        live.into_iter()
            .take(MAX_LISTED_GRANTS)
            .map(|HeldGrant { grant, shown }| LiveGrant {
                grant_id: grant.grant_id.clone(),
                agent_id: grant.agent_id.clone(),
                agent_name: shown.as_ref().map(|s| s.agent_name.clone()),
                mode: grant.mode,
                resource: grant.resource.clone(),
                actions: grant.actions.iter().cloned().collect(),
                expires_at_ms: grant.expires_at_ms,
            })
            .collect()
    }

    /// Refuses input while the host shows a prompt this broker did not ask for, such as the
    /// consent prompt of a virtual session.
    pub fn hold_input(&mut self, held: bool) {
        self.input_held = held;
    }

    /// The host's access indicator is on screen, saying `shown`; or it is not on screen
    /// (`None`). Words about a grant that is no longer live say nothing: the host was late.
    pub fn set_indicator(&mut self, shown: Option<ShownAccess>) {
        match shown {
            None => {
                self.indicator = None;
                self.switch.indicator_gone_handled();
            }
            Some(shown) => {
                if self
                    .live_grants()
                    .any(|g| g.grant.grant_id == shown.grant_id)
                {
                    self.indicator = Some(shown);
                }
            }
        }
    }

    /// True while a command could run under access the person is not told of. With no live
    /// grant there is nothing to show, and the command is refused for that.
    fn indicator_missing(&self) -> bool {
        self.active_grant().is_some_and(|active| {
            self.switch.indicator_gone_ahead()
                || !self.indicator.as_ref().is_some_and(|s| s.tells_of(&active))
        })
    }

    /// How long until the next live grant expires, which changes [`Broker::active_grant`].
    pub fn until_grant_expiry(&self) -> Option<Duration> {
        let now = self.clock.now_ms();
        self.live_grants()
            .map(|g| g.grant.expires_at_ms)
            .min()
            .map(|at| Duration::from_millis(at.saturating_sub(now)))
    }

    fn context(&self, connection: &Connection, device_id: &DeviceId) -> AuthorityContext {
        let now = self.clock.now_ms();
        AuthorityContext {
            tenant_id: connection.tenant_id.clone(),
            principal_id: connection.principal_id.clone(),
            device_id: device_id.clone(),
            policy_epoch: connection.policy.epoch,
            now_ms: now,
            received_at_ms: now,
            target: self.no_target.clone(),
            capability_enabled: connection.capability_enabled,
        }
    }

    /// An agent's grant request from the Gateway, as the consent prompt the host shows.
    /// Refused while stopped, for another installation, or when it does not pass the
    /// Gateway's own checks.
    pub fn consent_request(&mut self, bytes: &[u8]) -> Result<ConsentRequest, FailureCode> {
        self.sync_stop();
        if self.is_stopped() {
            return Err(FailureCode::Stopped);
        }
        let request = parse_grant_request(bytes)?;
        if self.device_id.as_ref() != Some(&request.device_id) {
            return Err(FailureCode::WrongDevice);
        }
        self.end_unanswered_consents();
        if self
            .pending
            .iter()
            .any(|p| p.request.request_id == request.request_id)
        {
            return Err(FailureCode::InvalidCommand);
        }
        if request
            .actions
            .iter()
            .any(|a| self.policy_denies(&request.agent_id, &request.resource, a))
        {
            return Err(FailureCode::PolicyDenied);
        }
        // The person is never asked for background access this device cannot give.
        let background = self.session.provider().background_support();
        if request
            .actions
            .iter()
            .any(|a| is_element_action(a.as_str()) && !background.supports(a.as_str()))
        {
            return Err(FailureCode::UnsupportedEnvironment);
        }
        let folder_label = self.folder_label(&request.resource)?;
        if self.pending.len() >= MAX_PENDING_CONSENTS {
            self.pending.pop_front();
        }
        let takeover = self.session.provider().info().takeover;
        let prompt = ConsentRequest {
            request_id: request.request_id.clone(),
            agent_name: request.agent_name.clone(),
            reason: request.reason.clone(),
            mode: request.mode,
            resource: request.resource.clone(),
            actions: request.actions.clone(),
            folder_label,
            takeover,
        };
        let until_ms = self.clock.now_ms().saturating_add(CONSENT_REQUEST_TTL_MS);
        self.pending.push_back(PendingConsent {
            request,
            takeover,
            until_ms,
        });
        Ok(prompt)
    }

    /// True when the workspace policy read for this connection denies `agent` the
    /// `action` on `resource`.
    fn policy_denies(&self, agent: &AgentId, resource: &ResourceRef, action: &ActionName) -> bool {
        self.connection.as_ref().is_some_and(|c| {
            c.policy.layers.iter().flat_map(|l| &l.rules).any(|r| {
                r.then == Restriction::Deny
                    && r.when.action.as_ref() == Some(action)
                    && r.when.agent.as_ref().map_or(true, |a| a == agent)
                    && r.when
                        .resource
                        .as_ref()
                        .map_or(true, |x| x.as_str().eq_ignore_ascii_case(resource.as_str()))
            })
        })
    }

    /// True while the workspace policy of this connection's epoch is not read: a policy
    /// with no layers, which allows nothing.
    fn policy_unread(&self) -> bool {
        self.connection
            .as_ref()
            .is_some_and(|c| c.policy.layers.is_empty())
    }

    /// The person the current connection is signed in as, who owns the folders they pick.
    fn folder_owner(&self) -> Option<FolderOwner> {
        self.connection.as_ref().map(|c| FolderOwner {
            tenant_id: c.tenant_id.clone(),
            principal_id: c.principal_id.clone(),
        })
    }

    /// For a request naming a folder: refused `unsupported_environment` without folder
    /// access, `wrong_resource` for a folder id this device never minted for the person
    /// signed in. A folder picked before is shown by the name it had then.
    fn folder_label(&self, resource: &ResourceRef) -> Result<Option<String>, FailureCode> {
        if !is_folder_resource(resource.as_str(), true) {
            return Ok(None);
        }
        if self.session.folders().is_none() {
            return Err(FailureCode::UnsupportedEnvironment);
        }
        if resource.as_str() == FOLDER_PICK {
            return Ok(None);
        }
        let folder = FolderId::of_resource(resource)
            .zip(self.folder_owner())
            .and_then(|(id, owner)| self.store.folder(&id, &owner).cloned())
            .ok_or(FailureCode::WrongResource)?;
        Ok(Some(folder.label))
    }

    /// The folder a `folder:pick` answer names, registered for the person signed in, as
    /// the resource the grant then names. Any other request keeps its own resource, and
    /// must not carry a folder.
    fn picked_resource(
        &mut self,
        request: &GrantRequest,
        answer: &ConsentAnswer,
    ) -> Result<ResourceRef, ConsentAnswerError> {
        if request.resource.as_str() != FOLDER_PICK {
            return match answer.folder_path {
                Some(_) => Err(ConsentAnswerError::Folder),
                None => Ok(request.resource.clone()),
            };
        }
        let path = answer
            .folder_path
            .as_deref()
            .ok_or(ConsentAnswerError::Folder)?;
        let owner = self.folder_owner().ok_or(ConsentAnswerError::Folder)?;
        let picked = self
            .session
            .folders()
            .ok_or(ConsentAnswerError::Folder)?
            .inspect(path)
            .map_err(|_| ConsentAnswerError::Folder)?;
        let id = self
            .store
            .register_folder(&self.window, &owner, picked, self.clock.now_ms())
            .map_err(ConsentAnswerError::NotMinted)?;
        Ok(id.resource())
    }

    /// The person's answer. A denial drops the request and returns `None`. An allow mints
    /// a consent for exactly what was asked, for the chosen lifetime (else
    /// [`DEFAULT_GRANT_TTL_SECONDS`]), and returns the `computer.grant.create` the relay
    /// sends; the grant the Gateway sends back then goes to [`Broker::accept_grant`].
    pub fn answer_consent(
        &mut self,
        answer: &ConsentAnswer,
    ) -> Result<Option<GrantCreate>, ConsentAnswerError> {
        self.sync_stop();
        self.end_unanswered_consents();
        let index = self
            .pending
            .iter()
            .position(|p| p.request.request_id == answer.request_id)
            .ok_or(ConsentAnswerError::UnknownRequest)?;
        if self.is_stopped() {
            return Err(ConsentAnswerError::Stopped);
        }
        let ttl = answer.lifetime_s.unwrap_or(DEFAULT_GRANT_TTL_SECONDS);
        let limit = |r: &GrantRequest| match r.mode.access {
            Access::Control => MAX_CONTROL_GRANT_TTL_SECONDS,
            Access::Observe => MAX_GRANT_TTL_SECONDS,
        };
        if answer.answer == Answer::Allow
            && !(MIN_GRANT_TTL_SECONDS..=limit(&self.pending[index].request)).contains(&ttl)
        {
            return Err(ConsentAnswerError::Lifetime);
        }
        let Some(PendingConsent {
            request, takeover, ..
        }) = self.pending.remove(index)
        else {
            return Err(ConsentAnswerError::UnknownRequest);
        };
        if answer.answer == Answer::Deny {
            return Ok(None);
        }
        // For `folder:pick`, the folder picked; the grant names it, never `folder:pick`.
        let resource = self.picked_resource(&request, answer)?;
        let scope = ConsentScope {
            agent: request.agent_id.clone(),
            session: request.session_id.clone(),
            resource: resource.clone(),
            mode: request.mode,
            actions: request.actions.iter().cloned().collect(),
            max_ttl_ms: ttl.saturating_mul(1000),
        };
        let consent = self
            .store
            .mint_consent(&self.window, scope, self.clock.now_ms())
            .map_err(ConsentAnswerError::NotMinted)?;
        let create = GrantCreate {
            device_id: request.device_id,
            agent_id: request.agent_id,
            session_id: request.session_id,
            mode: request.mode,
            resource,
            actions: request.actions,
            ttl_seconds: ttl,
            consent_id: consent.as_str().to_owned(),
        };
        create.check().map_err(ConsentAnswerError::Invalid)?;
        // Allowing input is the person's word on what they did until now. Allowing an agent
        // to look, or into a folder, says nothing about another agent's input.
        if create.mode.access == Access::Control
            && create.mode.presence == Presence::Foreground
            && !is_folder_resource(create.resource.as_str(), false)
        {
            self.session.hand_over();
        }
        // The store holds at most this many unused consents, so the oldest entry beyond it
        // belongs to one that can no longer open a grant.
        if self.approved.len() >= MAX_CONSENTS {
            self.approved.pop_front();
        }
        let shown = Shown {
            agent_name: request.agent_name,
            takeover,
        };
        self.approved.push_back((create.consent_id.clone(), shown));
        Ok(Some(create))
    }

    /// Whether the provider can read windows, and so whose window input would land in.
    pub fn reads_windows(&self) -> bool {
        self.session.provider().info().reads_window_owners
    }

    /// The pending consent requests' ids, oldest first.
    pub fn pending_consents(&mut self) -> Vec<RequestId> {
        self.end_unanswered_consents();
        self.pending
            .iter()
            .map(|p| p.request.request_id.clone())
            .collect()
    }

    /// Drops the consent requests whose time ran out unanswered.
    fn end_unanswered_consents(&mut self) {
        let now = self.clock.now_ms();
        self.pending.retain(|p| now < p.until_ms);
    }

    /// True when `cmd` would press or move input while a prompt waits for the person: any
    /// consent prompt, or an approval prompt this same agent session asked for. The prompt
    /// is the person's alone to answer. Where the provider refuses input into Dewee's own
    /// windows, an ignored approval prompt never blocks another agent's control; where it
    /// cannot tell whose window input lands in (Wayland), any open approval prompt holds
    /// every agent's input.
    fn input_waits_for_consent(&mut self, cmd: &CommandEnvelope) -> bool {
        self.end_unanswered_consents();
        self.end_unanswered_approvals();
        let guarded = self.reads_windows();
        let asked_here = self.approvals.iter().any(|p| {
            !guarded
                || (p.request.agent_id == cmd.agent_id && p.request.session_id == cmd.session_id)
        });
        // A press or a new value in the background could answer a prompt just as input
        // could.
        (self.input_held || !self.pending.is_empty() || asked_here)
            && (DesktopAction::parse(&cmd.action, &cmd.args).is_ok_and(|a| a.uses_input())
                || ElementAction::access_of(cmd.action.as_str()) == Some(Access::Control))
    }

    /// Whether the prompt of the command's grant said that the person using the mouse or
    /// keyboard pauses the agent. A grant whose prompt is not known counts as if it did.
    fn takeover_promised(&self, cmd: &CommandEnvelope) -> bool {
        !self.grants.iter().any(|g| {
            g.grant.grant_id == cmd.grant_id
                && g.shown
                    .as_ref()
                    .is_some_and(|s| s.takeover != TakeoverSupport::Reliable)
        })
    }

    /// The Gateway asks the person to approve one command before it sends it: the prompt
    /// the host shows. The Gateway sends the requests it holds open again after a
    /// re-attach; one whose prompt is open, or that the person already approved, is not
    /// shown again (see [`ApprovalAsk`]). Refused while stopped or paused (a command the
    /// run would refuse is never put to the person), for another installation,
    /// without a connection, for a folder this device never minted for the person signed
    /// in, when it does not pass the checks, and `busy` with [`MAX_PENDING_APPROVALS`]
    /// already open.
    pub fn approval_request(&mut self, bytes: &[u8]) -> Result<ApprovalAsk, FailureCode> {
        self.sync_stop();
        if self.is_stopped() {
            return Err(FailureCode::Stopped);
        }
        if self.is_paused() {
            return Err(FailureCode::Paused);
        }
        let request = parse_approval_request(bytes)?;
        if self.device_id.as_ref() != Some(&request.device_id) {
            return Err(FailureCode::WrongDevice);
        }
        let owner = self.folder_owner().ok_or(FailureCode::CapabilityOff)?;
        if self.policy_denies(&request.agent_id, &request.resource, &request.action) {
            return Err(FailureCode::PolicyDenied);
        }
        let folder_label = self.folder_label(&request.resource)?;
        self.end_unanswered_approvals();
        let id = &request.approval_id;
        let mut open = self.approvals.iter().chain(&self.waiting);
        if open.any(|p| &p.request.approval_id == id) {
            return Ok(ApprovalAsk::AlreadyOpen);
        }
        if self.given.iter().any(|g| &g.request.approval_id == id) {
            return Ok(ApprovalAsk::AlreadyApproved(ApprovalResolve {
                device_id: request.device_id,
                approval_id: request.approval_id,
                decision: Decision::Approved,
            }));
        }
        if self.approvals.len() + self.waiting.len() >= MAX_PENDING_APPROVALS {
            return Err(FailureCode::Busy);
        }
        let now = self.clock.now_ms();
        // The deadline is on the Gateway's clock; moved to this one, a skewed device clock
        // neither shortens nor lengthens the wait.
        let offset = self.connection.as_ref().map_or(0, |c| c.clock_offset_ms);
        let until_ms = now
            .saturating_add(APPROVAL_REQUEST_TTL_MS)
            .min(local_ms(request.expires_at_ms, offset));
        if until_ms <= now {
            return Ok(ApprovalAsk::Expired);
        }
        let element = request.preview.element_id.is_some();
        let asked = PendingApproval {
            request,
            owner,
            until_ms,
        };
        if element && (!self.waiting.is_empty() || self.prompt_or_command_outstanding()) {
            self.waiting.push_back(asked);
            return Ok(ApprovalAsk::Waiting);
        }
        let prompt = self.approval_prompt(&asked.request, folder_label, until_ms - now)?;
        self.approvals.push_back(asked);
        Ok(ApprovalAsk::Prompt(prompt))
    }

    /// The prompt for `request`. An element action is put to the person only with what the
    /// element is, read from it now: one that cannot be named gets no prompt.
    fn approval_prompt(
        &mut self,
        request: &ApprovalRequest,
        folder_label: Option<String>,
        wait_ms: u64,
    ) -> Result<ApprovalPrompt, FailureCode> {
        let target = match request.preview.element_id.as_deref() {
            Some(id) => {
                let now = self.clock.now_ms();
                Some(self.session.element_target(&request.resource, id, now)?)
            }
            None => None,
        };
        Ok(ApprovalPrompt {
            approval_id: request.approval_id.clone(),
            agent_name: request.agent_name.clone(),
            resource: request.resource.clone(),
            action: request.action.clone(),
            folder_label,
            preview: Some(Box::new(request.preview.clone())),
            target,
            wait_ms,
        })
    }

    /// Whether a prompt is on screen, or an input or element action the person just
    /// approved has not reached this device yet. An element cannot be named while a prompt
    /// is up where the OS reports the prompt as one of its own (macOS), and a prompt put up
    /// now would refuse the approved command, which arrives a moment after the answer.
    fn prompt_or_command_outstanding(&mut self) -> bool {
        self.end_unanswered_consents();
        self.end_unanswered_approvals();
        let now = self.clock.now_ms();
        self.input_held
            || !self.pending.is_empty()
            || !self.approvals.is_empty()
            || self.given.iter().any(|g| {
                let action = g.request.action.as_str();
                let given_at_ms = g.expires_at_ms.saturating_sub(APPROVAL_VALID_MS);
                action_access(action) == Some(Access::Control)
                    && !action.starts_with("files.")
                    && now < given_at_ms.saturating_add(APPROVED_COMMAND_WAIT_MS)
            })
    }

    /// Whether an element approval waits for its prompt, so the host has to ask
    /// [`Broker::next_waiting_prompt`] again.
    pub fn has_waiting_prompts(&self) -> bool {
        !self.waiting.is_empty()
    }

    /// The prompt of the oldest waiting element approval that can be named, once nothing
    /// else is outstanding. One that cannot be named now stays, to be tried again until its
    /// answer time is over: what stood in the way, such as the prompt just answered or one
    /// of the OS's own, may still be on screen.
    pub fn next_waiting_prompt(&mut self) -> Option<ApprovalPrompt> {
        if self.waiting.is_empty() {
            return None;
        }
        self.sync_stop();
        if self.is_stopped() || self.is_paused() || self.prompt_or_command_outstanding() {
            return None;
        }
        let owner = self.folder_owner()?;
        for index in 0..self.waiting.len() {
            let Some(asked) = self.waiting.get(index) else {
                break;
            };
            let request = asked.request.clone();
            let now = self.clock.now_ms();
            let wait_ms = asked.until_ms.saturating_sub(now);
            if asked.owner != owner
                || self.policy_denies(&request.agent_id, &request.resource, &request.action)
            {
                continue;
            }
            let Ok(prompt) = self.approval_prompt(&request, None, wait_ms) else {
                continue;
            };
            let asked = self.waiting.remove(index)?;
            self.approvals.push_back(asked);
            return Some(prompt);
        }
        None
    }

    /// The Gateway withdrew an approval request: it is forgotten, and an approval already
    /// given under it is never used. Returns its id when its prompt is open, so the host
    /// closes it. A malformed event, or one for another installation, is refused.
    pub fn cancel_approval(&mut self, bytes: &[u8]) -> Result<Option<ApprovalId>, FailureCode> {
        let cancelled = parse_approval_cancelled(bytes)?;
        if self.device_id.as_ref() != Some(&cancelled.device_id) {
            return Err(FailureCode::WrongDevice);
        }
        let id = cancelled.approval_id;
        self.given.retain(|g| g.request.approval_id != id);
        self.waiting.retain(|p| p.request.approval_id != id);
        let open = self
            .approvals
            .iter()
            .position(|p| p.request.approval_id == id);
        Ok(open.and_then(|i| self.approvals.remove(i)).map(|_| id))
    }

    /// The socket the approval requests came on dropped: every open prompt closes
    /// unanswered, so none outlives a cancellation sent while the socket was down. The
    /// Gateway sends the requests still open again on the next attach. Returns the ids of
    /// the prompts to close.
    pub fn close_approval_prompts(&mut self) -> Vec<ApprovalId> {
        // Those with no prompt yet are forgotten too; there is nothing to close.
        self.waiting.clear();
        self.approvals
            .drain(..)
            .map(|p| p.request.approval_id)
            .collect()
    }

    /// The person's answer in the approval prompt, as the decision the relay sends. An
    /// allow is kept for the one command that names it, for [`APPROVAL_VALID_MS`]; while
    /// stopped, or for another person than the one now signed in, it is a denial.
    pub fn answer_approval(
        &mut self,
        answer: &ApprovalAnswer,
    ) -> Result<ApprovalResolve, ConsentAnswerError> {
        self.sync_stop();
        self.end_unanswered_approvals();
        let index = self
            .approvals
            .iter()
            .position(|p| p.request.approval_id == answer.approval_id)
            .ok_or(ConsentAnswerError::UnknownRequest)?;
        let Some(PendingApproval { request, owner, .. }) = self.approvals.remove(index) else {
            return Err(ConsentAnswerError::UnknownRequest);
        };
        let approved = answer.answer == Answer::Allow
            && !self.is_stopped()
            && self.folder_owner().as_ref() == Some(&owner);
        let resolve = ApprovalResolve {
            device_id: request.device_id.clone(),
            approval_id: request.approval_id.clone(),
            decision: if approved {
                Decision::Approved
            } else {
                Decision::Denied
            },
        };
        if approved {
            // Allowing input is the person's word on what they did until now, the click in
            // this prompt included.
            let action = request.action.as_str();
            if action_access(action) == Some(Access::Control)
                && !action.starts_with("files.")
                && !is_element_action(action)
            {
                self.session.hand_over();
            }
            if self.given.len() >= MAX_GIVEN_APPROVALS {
                self.given.pop_front();
            }
            let expires_at_ms = self.clock.now_ms().saturating_add(APPROVAL_VALID_MS);
            self.given.push_back(GivenApproval {
                request,
                owner,
                expires_at_ms,
            });
        }
        Ok(resolve)
    }

    /// The approval requests' ids still waiting for the person, oldest first.
    pub fn pending_approvals(&mut self) -> Vec<ApprovalId> {
        self.end_unanswered_approvals();
        self.approvals
            .iter()
            .map(|p| p.request.approval_id.clone())
            .collect()
    }

    /// Drops the approval requests whose time ran out unanswered, and the given approvals
    /// no command used in time.
    fn end_unanswered_approvals(&mut self) {
        let now = self.clock.now_ms();
        self.approvals.retain(|p| now < p.until_ms);
        self.waiting.retain(|p| now < p.until_ms);
        self.given.retain(|g| now < g.expires_at_ms);
    }

    /// The approval `cmd` carries, when this device's prompt gave it for exactly this
    /// command's resource, action and parameters, to the person signed in, and it is
    /// still unused and in time. It is used up here: a command sent again under another
    /// id asks again. Any other approval the command carries counts for nothing.
    ///
    /// The person approved what the prompt showed, and the Gateway sent both the preview
    /// and the digest, so the preview is rebuilt from the command's own arguments: an
    /// approval whose prompt showed anything else is spent and refused `approval_mismatch`.
    fn take_approval(
        &mut self,
        cmd: &CommandEnvelope,
        connection: &Connection,
    ) -> Result<Option<Approval>, FailureCode> {
        let Some(carried) = cmd.approval.as_ref() else {
            return Ok(None);
        };
        self.end_unanswered_approvals();
        let owner = FolderOwner {
            tenant_id: connection.tenant_id.clone(),
            principal_id: connection.principal_id.clone(),
        };
        let index = self.given.iter().position(|g| {
            let r = &g.request;
            r.approval_id == carried.approval_id
                && r.params_digest == carried.params_digest
                && r.resource == cmd.resource
                && r.action == cmd.action
                && r.device_id == cmd.device_id
                && r.agent_id == cmd.agent_id
                && r.session_id == cmd.session_id
                && r.grant_id == cmd.grant_id
                && g.owner == owner
        });
        let Some(given) = index.and_then(|i| self.given.remove(i)) else {
            return Ok(None);
        };
        if !shows_command(&given.request.preview, cmd) {
            return Err(FailureCode::ApprovalMismatch);
        }
        // Checked here against the prompt's own time; the store records the use, and an
        // approval given after the store opened outlives anything it may refuse from
        // before a restart.
        let expires_at_ms = self.clock.now_ms().saturating_add(MAX_APPROVAL_LIFETIME_MS);
        Ok(Some(Approval {
            approver_id: owner.principal_id,
            approver_kind: ApproverKind::Human,
            command_id: cmd.command_id.clone(),
            step_up: false,
            workspace: owner.tenant_id,
            agent: cmd.agent_id.clone(),
            device: cmd.device_id.clone(),
            resource: cmd.resource.clone(),
            action: cmd.action.clone(),
            params_digest: given.request.params_digest,
            policy_epoch: connection.policy.epoch,
            expires_at_ms,
        }))
    }

    /// A grant the Gateway created from the consent `consent_id`. The store accepts it
    /// only through a consent it minted and only no broader than that consent; see
    /// [`GrantStore::insert`].
    pub fn accept_grant(&mut self, grant: Grant, consent_id: &str) -> Result<(), GrantError> {
        self.sync_stop();
        let (Some(connection), Some(device_id)) = (&self.connection, &self.device_id) else {
            return Err(GrantError::Refused(FailureCode::CapabilityOff));
        };
        let ctx = self.context(connection, device_id);
        self.store.insert(grant.clone(), consent_id, &ctx)?;
        let approved = self
            .approved
            .iter()
            .position(|(id, _)| id == consent_id)
            .and_then(|i| self.approved.remove(i))
            .map(|(_, shown)| shown);
        // The same grant sent again finds its consent used, and keeps what it had.
        let held = self
            .grants
            .iter()
            .position(|g| g.grant.grant_id == grant.grant_id)
            .and_then(|i| self.grants.remove(i).shown);
        self.grants.push(HeldGrant {
            grant,
            shown: approved.or(held),
        });
        self.let_go_of_expired_grants();
        Ok(())
    }

    /// Keeps at most [`MAX_HELD_GRANTS`] when any have expired. The store checks only the
    /// current time, so an expired grant runs again if the clock is set back: one that is no
    /// longer shown is revoked there first.
    fn let_go_of_expired_grants(&mut self) {
        let now = self.clock.now_ms();
        while self.grants.len() > MAX_HELD_GRANTS {
            let Some(id) = self
                .grants
                .iter()
                .map(|g| &g.grant)
                .filter(|g| g.expires_at_ms <= now)
                .min_by_key(|g| g.expires_at_ms)
                .map(|g| g.grant_id.clone())
            else {
                return;
            };
            self.revoke_grant(&id);
        }
    }

    /// The current lease generation of `resource`. A device stop advances it for every
    /// resource a grant was held on, so a grant or command issued before the stop is stale.
    pub fn lease_generation(&self, resource: &ResourceRef) -> u64 {
        self.store.generation(resource)
    }

    /// Adopts the installation's lease generation the Gateway reported, on attach or in a
    /// fence. Every grant issued under an earlier generation stops authorizing. A lower
    /// generation than the one adopted is refused and changes nothing.
    pub fn adopt_lease_generation(&mut self, generation: u64) -> Result<(), GenerationWentBack> {
        self.store.adopt_generation(generation)?;
        self.switch.lanes_fenced(generation);
        self.installation_generation = Some(generation);
        let store = &self.store;
        self.grants
            .retain(|g| g.grant.lease_generation == store.generation(&g.grant.resource));
        Ok(())
    }

    /// Revokes every held grant not in `live`, the grants the Gateway says still
    /// authorize after an attach. Returns how many it revoked.
    pub fn retain_grants(&mut self, live: &[GrantId]) -> usize {
        let ended: Vec<GrantId> = self
            .grants
            .iter()
            .map(|g| g.grant.grant_id.clone())
            .filter(|id| !live.contains(id))
            .collect();
        for id in &ended {
            self.revoke_grant(id);
        }
        ended.len()
    }

    /// The broker's clock, Unix milliseconds.
    pub fn now_ms(&self) -> u64 {
        self.clock.now_ms()
    }

    /// Revokes a grant, as the Gateway asked. Returns whether it was held.
    pub fn revoke_grant(&mut self, grant_id: &GrantId) -> bool {
        self.switch.grant_revoked(grant_id);
        self.grants.retain(|g| &g.grant.grant_id != grant_id);
        self.store.revoke(grant_id)
    }

    /// Receives a command: stamps it, parses it and builds its ACK. A command answered
    /// before is not run again. A command that does not parse is refused with its code
    /// and gets no ACK.
    pub fn receive_command(&mut self, bytes: &[u8]) -> Result<Inbound, FailureCode> {
        let received = self.clock.receive();
        let parsed = parse_command(bytes).map_err(|e| e.code)?;
        if let Some((_, message)) = self
            .answered
            .iter()
            .find(|(id, _)| id == &parsed.command_id)
        {
            return Ok(Inbound::Repeat(message.clone()));
        }
        let ack = OutgoingMessage::ack(&parsed, received.at_ms());
        Ok(Inbound::Fresh(Box::new(PendingCommand {
            parsed,
            received,
            ack,
        })))
    }

    /// Refuses a received command the Gateway cancelled before it started: it never runs,
    /// and its result is `failed` with `cancelled`. A control command's answer is
    /// remembered like any other, so one sent again gets the same answer.
    pub fn cancel_command(&mut self, pending: Box<PendingCommand>) -> OutgoingMessage {
        self.refuse_command(pending, FailureCode::Cancelled)
    }

    /// Refuses a received command without running it, with `code`. A control command's
    /// answer is remembered, so one sent again gets the same answer.
    pub fn refuse_command(
        &mut self,
        pending: Box<PendingCommand>,
        code: FailureCode,
    ) -> OutgoingMessage {
        let message = OutgoingMessage::failed(&pending.parsed, code);
        self.remember(&pending.parsed, &message);
        message
    }

    fn remember(&mut self, parsed: &ParsedCommand, message: &OutgoingMessage) {
        if action_access(parsed.action.as_str()) != Some(Access::Control) {
            return;
        }
        if self.answered.len() >= ANSWERED_COMMANDS {
            self.answered.pop_front();
        }
        self.answered
            .push_back((parsed.command_id.clone(), message.clone()));
    }

    /// Runs a received command through the control session and returns its result or
    /// `outcome_unknown`.
    pub fn run_command(
        &mut self,
        pending: Box<PendingCommand>,
        inputs: CommandInputs<'_>,
    ) -> CommandOutcome {
        self.sync_stop();
        let PendingCommand {
            parsed, received, ..
        } = *pending;
        let (was_paused, watch, admitted) = self.admit_command(MAIN_SLOT, &parsed, inputs);
        let result = admitted.and_then(|admitted| {
            let connection = &admitted.connection;
            // A folder is open only while one of its commands runs, so nothing holds
            // it open between commands; the run checks the grant and the folder.
            let opened = open_folder(&mut self.session, &self.store, connection, &parsed);
            let result = self.session.run(Request {
                cmd: parsed.command(),
                received: &received,
                ctx: &admitted.ctx,
                store: &self.store,
                policy: &connection.policy,
                approval: admitted.approval.as_ref().or(inputs.approval),
                gateway_risk: inputs.gateway_risk,
                within_session_grant: admitted.within_session_grant,
                takeover_promised: admitted.takeover_promised,
            });
            if let (Some(id), Some(folders)) = (opened, self.session.folders_mut()) {
                folders.close(&id);
            }
            result
        });
        // Ended before the result is read, so the watch cannot change it halfway.
        drop(watch);
        self.conclude(MAIN_SLOT, &parsed, was_paused, result)
    }

    /// Starts a received element command on element lane `lane`: every check that needs no
    /// call to the application. A command that passes is run by the lane with
    /// [`ElementJob::run`], gated by [`Self::gate_element_command`], and ended by
    /// [`Self::finish_element_command`]; any other is answered at once.
    pub(crate) fn start_element_command(
        &mut self,
        lane: usize,
        pending: Box<PendingCommand>,
        inputs: CommandInputs<'_>,
    ) -> Started {
        self.sync_stop();
        let slot = lane + 1;
        let PendingCommand {
            parsed, received, ..
        } = *pending;
        let (was_paused, watch, admitted) = self.admit_command(slot, &parsed, inputs);
        let prepared = admitted.and_then(|admitted| {
            let job = self.session.prepare_elements(Request {
                cmd: parsed.command(),
                received: &received,
                ctx: &admitted.ctx,
                store: &self.store,
                policy: &admitted.connection.policy,
                approval: admitted.approval.as_ref().or(inputs.approval),
                gateway_risk: inputs.gateway_risk,
                within_session_grant: admitted.within_session_grant,
                takeover_promised: admitted.takeover_promised,
            })?;
            Ok((job, admitted.connection))
        });
        match prepared {
            Ok((job, connection)) => Started::Lane(
                Box::new(LaneCommand {
                    parsed,
                    slot,
                    was_paused,
                    watch,
                    tenant_id: connection.tenant_id,
                    principal_id: connection.principal_id,
                }),
                Arc::new(job),
            ),
            Err(e) => {
                drop(watch);
                Started::Done(self.conclude(slot, &parsed, was_paused, Err(e)))
            }
        }
    }

    /// The broker's answer to a lane that is about to act: what has happened since the
    /// command started is applied first (a stop, a revoked grant, a lost connection, a
    /// prompt now open), then the grant and policy checks run against the store as it is.
    pub(crate) fn gate_element_command(
        &mut self,
        command: &LaneCommand,
        job: &ElementJob,
        target: TargetState,
    ) -> Result<(), RunError> {
        self.sync_stop();
        for id in self.switch.take_stopped_grants() {
            self.revoke_grant(&id);
        }
        if let Some(code) = self.switch.cut_short(command.slot) {
            return Err(code.into());
        }
        let connection = self
            .connection
            .clone()
            .filter(|c| c.tenant_id == command.tenant_id && c.principal_id == command.principal_id);
        let (Some(connection), Some(device_id)) = (connection, self.device_id.clone()) else {
            return Err(FailureCode::CapabilityOff.into());
        };
        if self.input_waits_for_consent(command.parsed.command())
            || self.indicator_missing()
            || self.policy_unread()
        {
            return Err(FailureCode::Busy.into());
        }
        let ctx = self.context(&connection, &device_id);
        job.gate(&self.store, &connection.policy, &ctx, target)
    }

    /// Ends an element command a lane ran.
    pub(crate) fn finish_element_command(
        &mut self,
        command: LaneCommand,
        job: &ElementJob,
        outcome: Result<ElementOutcome, RunError>,
    ) -> CommandOutcome {
        self.sync_stop();
        let result = self.session.finish_elements(job, outcome);
        drop(command.watch);
        self.conclude(command.slot, &command.parsed, command.was_paused, result)
    }

    /// What every command goes through before it runs in `slot`. Returns whether the
    /// device was already paused, the watch on its grant's time, and what the run needs or
    /// why there is none. Each call is followed by one [`Self::conclude`] for the same slot,
    /// with the watch dropped first.
    fn admit_command(
        &mut self,
        slot: usize,
        parsed: &ParsedCommand,
        inputs: CommandInputs<'_>,
    ) -> (bool, Option<ExpiryWatch>, Result<AdmittedCommand, RunError>) {
        // Grants stopped or revoked while this command waited are revoked before it runs,
        // and the end of its own from here on ends it between two input events.
        let (revoked, ended) = self.switch.begin(slot, parsed.command());
        for id in revoked {
            self.revoke_grant(&id);
        }
        // Only a control action has an effect to hold back: what an observation reads is
        // dropped below, after the checks that name its refusal.
        let ended =
            ended.filter(|_| action_access(parsed.action.as_str()) == Some(Access::Control));
        let was_paused = self.is_paused();
        // Refused `busy` (try again later). The refusal is remembered by command id, so the
        // same command sent again is still refused; a new command runs once the consent
        // has ended (allowed, denied or timed out), or once the policy is read.
        let consent_pending = self.input_waits_for_consent(parsed.command());
        // The same while the person cannot see who has access: nothing is looked up or spent.
        let indicator_missing = self.indicator_missing();
        let policy_unread = self.policy_unread();
        // The grant's time may run out while the command is in the provider. A watch that
        // cannot be started leaves nothing to end the action then, so it does not run.
        let watch = self
            .store
            .expires_at_ms(&parsed.command().grant_id)
            .map(|at_ms| {
                let switch = self.switch.clone();
                ExpiryWatch::start(self.clock.clone(), at_ms, move || {
                    switch.grant_expired(slot)
                })
            })
            .transpose();
        let (watch, ended) = match watch {
            Ok(watch) => (watch, ended),
            Err(_) => (None, Some(FailureCode::Busy)),
        };
        let admitted = match (ended, self.connection.clone(), self.device_id.clone()) {
            (Some(code), ..) => Err(RunError::Refused(code)),
            _ if consent_pending || indicator_missing || policy_unread => {
                Err(RunError::Refused(FailureCode::Busy))
            }
            // An approval for other arguments is refused before it is looked up, so it
            // spends nothing.
            (_, Some(_), Some(_)) if parsed.command().verify_approval().is_err() => {
                Err(RunError::Refused(FailureCode::ApprovalMismatch))
            }
            (_, Some(connection), Some(device_id)) => 'admit: {
                let ctx = self.context(&connection, &device_id);
                // An approval counts only when this device's own prompt gave it. An action
                // that needs one is never inside the session grant alone.
                let approval = match self.take_approval(parsed.command(), &connection) {
                    Ok(local) => local,
                    Err(code) => break 'admit Err(RunError::Refused(code)),
                };
                let approved_here = is_high_risk(parsed.action.as_str());
                let within_session_grant = inputs.within_session_grant && !approved_here;
                let takeover_promised = self.takeover_promised(parsed.command());
                Ok(AdmittedCommand {
                    connection,
                    ctx,
                    approval,
                    within_session_grant,
                    takeover_promised,
                })
            }
            _ => Err(RunError::Refused(FailureCode::CapabilityOff)),
        };
        (was_paused, watch, admitted)
    }

    /// Turns the run of the command in `slot` into its result message.
    fn conclude(
        &mut self,
        slot: usize,
        parsed: &ParsedCommand,
        was_paused: bool,
        result: Result<ActionOutput, RunError>,
    ) -> CommandOutcome {
        // A stop or pause that arrived while it ran wins: what it observed is not sent, and
        // an action cut short before any input says why. What input did stays as it is.
        let observation = action_access(parsed.action.as_str()) == Some(Access::Observe);
        let result = match (
            self.switch.overruled(slot, &parsed.command().grant_id),
            result,
        ) {
            (Some(code), Ok(_)) if observation => Err(RunError::Refused(code)),
            // A provider that is interrupted before its first event knows no better code
            // than that it could not act: the target gone, a tree or shortcut it could no
            // longer use, or the person at the application.
            (
                Some(code),
                Err(RunError::Refused(
                    FailureCode::TargetUnavailable
                    | FailureCode::UnsupportedEnvironment
                    | FailureCode::Busy,
                )),
            ) => Err(RunError::Refused(code)),
            (_, result) => result,
        };
        self.switch.end(slot);
        // Paused while it ran, and not by the person's pause: they took over.
        if !was_paused && self.is_paused() && !self.switch.paused_by_person() {
            self.takeover_pause = true;
        }
        let at_ms = self.clock.now_ms();
        // An unknown action is refused before any effect, like an observation.
        let control = action_access(parsed.action.as_str()) == Some(Access::Control);
        let activity =
            matches!(result, Ok(_) | Err(RunError::OutcomeUnknown)).then(|| crate::ipc::Activity {
                command_id: parsed.command_id.as_str().to_owned(),
                action: parsed.action.clone(),
                at_ms,
            });
        let message = match result {
            Ok(output) => match encode_output(&output, at_ms)
                .ok_or(())
                .and_then(|map| OutgoingMessage::succeeded(parsed, map).map_err(|_| ()))
            {
                Ok(message) => message,
                // An observation that cannot be encoded had no effect; anything else may
                // have, so its outcome is unknown.
                Err(()) if !control => OutgoingMessage::failed(parsed, FailureCode::ProviderFailed),
                Err(()) => OutgoingMessage::outcome_unknown(parsed, UnknownReason::ResultLost),
            },
            Err(RunError::Refused(code)) => OutgoingMessage::failed(parsed, code),
            Err(RunError::OutcomeUnknown) => {
                OutgoingMessage::outcome_unknown(parsed, UnknownReason::ResultLost)
            }
        };
        self.remember(parsed, &message);
        CommandOutcome { message, activity }
    }

    /// Ends the broker: releases held input and records a clean shutdown in the journal.
    pub fn shutdown(&mut self) -> Result<(), JournalError> {
        self.sync_stop();
        self.session.halt();
        self.store.shutdown(self.clock.now_ms())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dewee_device_broker::{JournalRecord, LoadError, MemoryJournal};

    /// The reader reads ahead of the broker's thread: pins it read after a `connect`
    /// apply to the relay that `connect` starts later.
    #[test]
    fn a_relay_started_under_pins_already_replaced_is_stopped_at_once() {
        let switch = StopSwitch::new(|| {});
        switch.repin(&[]);
        switch.repin(&[CertificatePin([1; 32])]);
        let stale = Arc::new(AtomicBool::new(false));
        switch.guard_socket(Vec::new(), Arc::clone(&stale));
        assert!(stale.load(Ordering::SeqCst));
        let current = Arc::new(AtomicBool::new(false));
        switch.guard_socket(vec![CertificatePin([1; 32])], Arc::clone(&current));
        assert!(!current.load(Ordering::SeqCst));
    }

    /// A journal whose append waits while the test holds `disk`.
    #[derive(Debug, Default)]
    struct SlowJournal {
        inner: MemoryJournal,
        disk: Mutex<()>,
    }

    impl StoreJournal for SlowJournal {
        fn load(&self) -> Result<Vec<JournalRecord>, LoadError> {
            self.inner.load()
        }

        fn append(&self, record: &JournalRecord) -> Result<(), JournalError> {
            let _disk = self.disk.lock().unwrap_or_else(PoisonError::into_inner);
            self.inner.append(record)
        }

        fn replace(&self, records: &[JournalRecord]) -> Result<(), JournalError> {
            self.inner.replace(records)
        }

        fn set_aside_corrupt(&self, now_ms: u64) -> Result<(), JournalError> {
            self.inner.set_aside_corrupt(now_ms)
        }
    }

    #[test]
    fn the_broker_hears_of_a_stop_before_the_stop_is_written() {
        let (tell, heard) = std::sync::mpsc::channel();
        let switch = StopSwitch::new(move || {
            let _ = tell.send(());
        });
        let journal = Arc::new(SlowJournal::default());
        let shared: Arc<dyn StoreJournal> = journal.clone();
        let (store, _, _) = open_store(&shared, 0, GrantStore::open).unwrap();
        switch.set_device_lane(store.device_lane());
        let written = journal.inner.records().len();
        let disk = journal.disk.lock().unwrap();
        let stopper = std::thread::spawn({
            let switch = switch.clone();
            move || switch.trip()
        });
        heard
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("told while the disk is busy");
        assert!(switch.take_trip());
        assert_eq!(store.device_lane().state(), LaneState::Stopped);
        assert_eq!(journal.inner.records().len(), written);
        drop(disk);
        stopper.join().unwrap();
        assert!(journal.inner.records().len() > written);
    }
}
