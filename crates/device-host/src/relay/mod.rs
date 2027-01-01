//! The Gateway relay: the `/ws` socket opened with the relay key, the attach signed with
//! the install key, heartbeats, and commands and grant requests passed to the broker.
//!
//! Each `connect` from the host starts a [`Relay`]: a thread that owns the socket
//! ([`link`]) and posts what the Gateway sends into the broker's own event queue as
//! [`RelayNote`]s, so the broker handles them one at a time on its thread, in order with
//! the host's messages and the stop control. The broker queues what goes back
//! ([`Outbound`]) through [`Relay::send`]. A later `connect` (the relay key rotates at
//! least every ten minutes) replaces the relay; the old thread ends on its own.
//!
//! The socket is `wss://`, or `ws://` to this machine's loopback only ([`url`]). The relay
//! key is presented once, in `connect`, and is never logged: neither the key nor the frame
//! carrying it is ever printed.
//!
//! What the Gateway sends besides the command envelope and the grant request is read with
//! the shapes in [`wire`].
//!
//! The device's own check of a command ([`authority`], [`governed`] and [`COMMAND_INPUTS`])
//! never allows more than the Gateway decided: a command runs only under a live grant the
//! person consented to, whose actions include it, in a mode that covers it, at the current
//! policy epoch and lease generation, with an approval digest that matches its arguments
//! when it carries an approval. A Gateway that states the workspace policy has it checked
//! again here: a denied action is refused, and one it asks about runs only with this
//! device's own approval. The lease generation is the Gateway's: the store adopts it from
//! the attach answer and from every fence, and it only goes up.

mod link;
pub mod pin;
mod wait;

pub(crate) use link::SharedBackoff;
pub mod wire;

use crate::broker::StopSwitch;
use crate::broker::{local_ms, CommandInputs};
use crate::host::Event;
use crate::install_key::InstallKey;
use crate::ipc::RelayKey;
use dewee_desktop_control::{
    Capability, Clock, DesktopAction, DisplayInfo, ElementAction, FilesAction, GrantCreate,
    RuleRisk,
};
use dewee_device_broker::{
    GovernanceMode, Grant, Matcher, Policy, PolicyLayer, Restriction, Risk, Rule, UnknownRisk,
};
use dewee_device_protocol::{
    ActionName, CommandId, DeviceId, GrantId, OutgoingMessage, PrincipalId, RequestId, ResourceRef,
    TenantId, ELEMENT_CAPTURE_ACTION,
};
use dewee_relay_url::RelayUrl;
use rustls::client::danger::ServerCertVerifier;
use std::collections::VecDeque;
use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};
use wire::{
    CapabilityEffects, DevicePolicy, DeviceRule, Effect, LaneReport, Lease, RuleEffect, WireGrant,
};

/// How often an attached broker heartbeats: every 20 s, and the Gateway detaches an
/// installation after 60 s without one (`adr-039`, section 3).
pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(20);

/// How many cancelled command ids are remembered until the command arrives.
pub const MAX_CANCELLED: usize = 256;

/// Gateway events kept while the attach is answered: the Gateway registers the
/// installation just before it answers, so a command or grant request can arrive first.
/// Past this many, later ones are dropped (a command never acknowledged ends
/// `device_offline` at the Gateway, not run).
pub const MAX_EARLY_EVENTS: usize = 32;

/// The relay's timings.
#[derive(Debug, Clone)]
pub struct RelayOptions {
    /// Between heartbeats; three intervals with nothing from the Gateway end the socket.
    pub heartbeat: Duration,
    /// The first delay before opening a socket again.
    pub backoff_min: Duration,
    /// The longest delay; the delay doubles up to it and resets after an attach.
    pub backoff_max: Duration,
    /// Opening the socket, and each step of the attach.
    pub io_timeout: Duration,
    /// How often an attached link looks for queued messages and a stop.
    pub poll: Duration,
    /// The same while a command waits for its answer.
    pub poll_running: Duration,
    /// How often the broker compares the provider's display generation while attached.
    pub display_poll: Duration,
    /// How often the broker asks the provider again what it can do in the background while
    /// attached, such as after the person grants or removes the accessibility permission.
    pub capabilities_poll: Duration,
    /// How long the displays must stay unchanged before an update is sent, so a burst of
    /// changes sends only the last list. An update waits at most four times this.
    pub displays_debounce: Duration,
    /// The first wait before an update the Gateway refused as over its limit is sent
    /// again; it doubles up to `displays_retry_max` and resets after an accepted update.
    /// Random jitter only lengthens a wait, so none is shorter than its base.
    pub displays_retry_min: Duration,
    /// The longest wait before a refused update is sent again.
    pub displays_retry_max: Duration,
    /// What decides whether a `wss://` server's chain is trusted, in place of the
    /// operating system's verifier. Only tests set it; pins narrow whichever it is.
    pub base_verifier: Option<Arc<dyn ServerCertVerifier>>,
}

impl Default for RelayOptions {
    fn default() -> Self {
        Self {
            heartbeat: HEARTBEAT_INTERVAL,
            backoff_min: Duration::from_secs(1),
            backoff_max: Duration::from_secs(30),
            io_timeout: Duration::from_secs(10),
            poll: Duration::from_millis(100),
            poll_running: Duration::from_millis(5),
            display_poll: Duration::from_secs(1),
            capabilities_poll: Duration::from_secs(5),
            displays_debounce: Duration::from_millis(500),
            // The Gateway allows 30 updates a minute: one more every 2 s.
            displays_retry_min: Duration::from_secs(2),
            displays_retry_max: Duration::from_secs(60),
            base_verifier: None,
        }
    }
}

/// What the broker's loop gives each relay: its own event queue and the timings.
#[derive(Debug, Clone)]
pub struct RelaySetup {
    /// The broker's event queue.
    pub events: Sender<Event>,
    /// The timings.
    pub options: RelayOptions,
}

/// An attach the Gateway accepted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attached {
    /// The relay key's tenant, from the Gateway's answer to `connect`.
    pub tenant_id: TenantId,
    /// The relay key's member, from the same answer.
    pub principal_id: PrincipalId,
    /// The policy epoch commands are issued under.
    pub policy_epoch: u64,
    /// The installation's lease.
    pub lease: Lease,
    /// The grants that still authorize; any other held grant ended.
    pub grants: Vec<GrantId>,
    /// The Gateway's clock minus the broker's, in milliseconds, at the attach.
    pub clock_offset_ms: i128,
    /// The workspace policy, as asked for after the attach.
    pub policy: WorkspacePolicy,
}

/// What the Gateway said of the workspace policy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspacePolicy {
    /// A Gateway that does not state it: its own checks are the only policy.
    NotOffered,
    /// The Gateway states it, but it is not read yet: commands wait.
    Unread,
    /// The policy of one epoch.
    Read(DevicePolicy),
}

/// What a relay tells the broker.
#[derive(Debug)]
pub enum RelayEvent {
    /// Opening a socket and attaching.
    Connecting,
    /// Attached; a new session.
    Attached(Box<Attached>),
    /// A `computer.command` envelope, as sent.
    Command(Vec<u8>),
    /// A `computer.grant.request`, as sent.
    GrantRequest(Vec<u8>),
    /// A `computer.approval.request`, as sent.
    ApprovalRequest(Vec<u8>),
    /// A `computer.approval.cancelled`, as sent.
    ApprovalCancelled(Vec<u8>),
    /// The Gateway created a grant from this device's consent.
    GrantCreated(Box<WireGrant>),
    /// The Gateway refused `computer.grant.create` for this consent id, or answered it
    /// with a grant that does not match the consent.
    GrantNotCreated(String),
    /// A grant ended.
    GrantRevoked(GrantId),
    /// A new policy epoch.
    PolicyEpoch(u64),
    /// The workspace policy, read after a new epoch or a failed read.
    Policy(Box<DevicePolicy>),
    /// The installation's lease generation, from a fence or a control state answer.
    Generation {
        /// The Gateway's generation.
        generation: u64,
        /// The lane the Gateway applied, named only by a control state answer.
        lane: Option<LaneReport>,
    },
    /// The socket ended, or none could be opened; the relay opens a new one after a
    /// backoff.
    Offline {
        /// The server's certificate did not match its pins, so nothing was sent to it.
        pin_refused: bool,
    },
    /// The Gateway refused the relay key; the relay ended.
    NeedTicket,
}

/// A [`RelayEvent`] from one relay's socket session.
#[derive(Debug)]
pub struct RelayNote {
    /// The relay it came from; the broker ignores a replaced relay's notes.
    pub link: u64,
    /// The attached socket it came from, numbered from 1; 0 outside one.
    pub session: u64,
    /// What happened.
    pub event: RelayEvent,
}

/// What the broker sends the Gateway.
#[derive(Debug)]
pub enum Outbound {
    /// A command's ACK, result or `outcome_unknown`.
    Device(OutgoingMessage),
    /// A grant after the person's consent.
    GrantCreate(GrantCreate),
    /// The person's decision on an approval request.
    ApprovalResolve(wire::ApprovalResolve),
    /// The local stop lane's state.
    ControlState {
        /// The lane.
        state: LaneReport,
        /// Why it is paused, when the pause fences the lease.
        reason: Option<&'static str>,
    },
    /// The displays changed: the link sends the latest list once they settle.
    DisplaysChanged,
    /// What the installation can do in the background changed: the link declares it again.
    CapabilitiesChanged,
    /// The person declined this grant request.
    GrantDeny(RequestId),
}

/// A message for one socket session. One queued for a socket that already ended is never
/// sent on a later one: the Gateway ended that session's commands itself.
#[derive(Debug)]
pub(crate) struct Queued {
    session: u64,
    body: Outbound,
}

/// The displays the relay reports: at attach, and in `computer.device.displays` when they
/// change while attached. The host refreshes them from the provider, which only its own
/// thread may call, when a relay starts, whenever a socket ends, and when the provider's
/// display generation changes while attached. Where the person chooses what to share (the
/// Wayland portal), only the screens they shared count, and none before they first shared
/// one; the list is then `[]`.
#[derive(Debug, Clone, Default)]
pub struct DisplaySnapshot(Arc<Mutex<Latest>>);

/// A display list and when it last became different.
#[derive(Debug, Default)]
struct Latest {
    list: Vec<wire::Display>,
    changed_at: Option<Instant>,
}

impl DisplaySnapshot {
    /// Replaces the list with `list`, filtered as [`wire::displays`] does.
    pub fn set(&self, list: &[DisplayInfo]) {
        let displays = wire::displays(list);
        let mut latest = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if latest.list != displays {
            latest.list = displays;
            latest.changed_at = Some(Instant::now());
        }
    }

    /// The list as last set.
    pub fn get(&self) -> Vec<wire::Display> {
        self.latest().0
    }

    /// The list as last set, and when it last became different.
    fn latest(&self) -> (Vec<wire::Display>, Option<Instant>) {
        let latest = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        (latest.list.clone(), latest.changed_at)
    }
}

/// What the installation declares with `computer.device.capabilities`: after each attach,
/// and again when it changes while attached. The host refreshes it from the provider.
#[derive(Debug, Clone)]
pub struct CapabilitiesSnapshot(Arc<Mutex<wire::Capabilities>>);

impl CapabilitiesSnapshot {
    /// A snapshot holding `declared`.
    pub fn new(declared: wire::Capabilities) -> Self {
        Self(Arc::new(Mutex::new(declared)))
    }

    /// Replaces the declaration; true when it differs from the last one.
    pub fn set(&self, declared: wire::Capabilities) -> bool {
        let mut latest = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let changed = *latest != declared;
        *latest = declared;
        changed
    }

    /// The declaration as last set.
    pub fn get(&self) -> wire::Capabilities {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }
}

/// Commands the Gateway cancelled before they started, recorded by the relay's thread as
/// soon as the cancel arrives.
#[derive(Debug, Default)]
pub struct CancelledCommands(Mutex<VecDeque<CommandId>>);

impl CancelledCommands {
    fn insert(&self, id: CommandId) {
        let mut ids = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if ids.len() >= MAX_CANCELLED {
            ids.pop_front();
        }
        ids.push_back(id);
    }

    /// True, once, when `id` was cancelled.
    fn take(&self, id: &CommandId) -> bool {
        let mut ids = self.0.lock().unwrap_or_else(|e| e.into_inner());
        match ids.iter().position(|c| c == id) {
            Some(i) => {
                ids.remove(i);
                true
            }
            None => false,
        }
    }
}

/// What one relay connects with.
pub struct RelayParams {
    /// The Gateway socket.
    pub url: RelayUrl,
    /// The relay key.
    pub key: RelayKey,
    /// This installation.
    pub device_id: DeviceId,
    /// The install key that signs the attach.
    pub install_key: InstallKey,
    /// `macos` or `linux`.
    pub platform: String,
    /// This broker's version.
    pub broker_version: String,
    /// The provider's actions.
    pub actions: Vec<String>,
    /// The displays each attach reports.
    pub displays: DisplaySnapshot,
    /// What this installation declares.
    pub capabilities: CapabilitiesSnapshot,
    /// The pins of the server `url` names; empty when it has none.
    pub pins: Vec<pin::CertificatePin>,
    /// How long to wait before the first attempt: after a refused relay key, the next
    /// key is tried no sooner than the backoff allows.
    pub first_delay: Duration,
    /// The backoff every attempt to reach the Gateway shares.
    pub(crate) backoff: SharedBackoff,
    /// The broker's stop switch.
    pub(crate) switch: StopSwitch,
}

/// A running relay. Dropping it stops its thread, which then closes its socket.
#[derive(Debug)]
pub struct Relay {
    link: u64,
    outbound: Sender<Queued>,
    stop: Arc<AtomicBool>,
    cancelled: Arc<CancelledCommands>,
    /// Ends the thread's wait, so that what is queued leaves at once.
    wake: Arc<mio::Waker>,
}

impl Relay {
    /// Starts relay `link` on a thread of its own.
    pub fn start(
        link: u64,
        params: RelayParams,
        setup: &RelaySetup,
        clock: Clock,
    ) -> io::Result<Self> {
        let (outbound, queue) = mpsc::channel();
        let stop = Arc::new(AtomicBool::new(false));
        let cancelled = Arc::new(CancelledCommands::default());
        let (waiter, wake) = wait::Waiter::new()?;
        let thread = link::Link {
            url: params.url,
            key: params.key,
            device_id: params.device_id,
            install_key: params.install_key,
            platform: params.platform,
            broker_version: params.broker_version,
            actions: params.actions,
            displays: params.displays,
            capabilities: params.capabilities,
            options: setup.options.clone(),
            first_delay: params.first_delay,
            backoff: params.backoff,
            clock,
            events: setup.events.clone(),
            link,
            outbound: queue,
            stop: Arc::clone(&stop),
            cancelled: Arc::clone(&cancelled),
            switch: params.switch,
            pins: params.pins,
            pin_refused: Arc::new(AtomicBool::new(false)),
            unanswered: Default::default(),
            waiter,
        };
        std::thread::Builder::new()
            .name("gateway-relay".into())
            .spawn(move || thread.run())?;
        Ok(Self {
            link,
            outbound,
            stop,
            cancelled,
            wake,
        })
    }

    /// This relay's number.
    pub fn link(&self) -> u64 {
        self.link
    }

    /// The flag that stops this relay, for whatever must end its socket from another
    /// thread. Once set, the relay sends nothing more.
    pub(crate) fn stop_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.stop)
    }

    /// True once something stopped this relay.
    pub(crate) fn is_stopped(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }

    /// Queues `body` for socket session `session`.
    pub fn send(&self, session: u64, body: Outbound) {
        // The thread ended only if it was stopped or the key was refused; either way
        // nothing more is sent.
        let _ = self.outbound.send(Queued { session, body });
        // A wake that fails leaves the message to the end of the thread's wait.
        let _ = self.wake.wake();
    }

    /// True, once, when the Gateway cancelled `id` before it started.
    pub fn take_cancelled(&self, id: &CommandId) -> bool {
        self.cancelled.take(id)
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = self.wake.wake();
    }
}

/// The policy the device checks a relayed command against at `epoch`: the session mode,
/// so a command inside the grant needs no approval of its own, and unknown risk denied.
/// It never allows more than the grant: the grant check, the mode, the epoch, the lease
/// generation and the approval digest still apply, and the action table's risk floor
/// (restricted key combinations denied, critical ones asking for an approval the device
/// does not have) can only refuse.
pub fn authority(epoch: u64) -> Policy {
    Policy {
        epoch,
        layers: vec![PolicyLayer {
            mode: Some(GovernanceMode::Session),
            unknown_risk: UnknownRisk::Deny,
            rules: Vec::new(),
        }],
    }
}

/// [`authority`] narrowed by the workspace policy the Gateway stated for `epoch`: an
/// action of a denied capability is refused, and one of a capability that asks runs only
/// with the person's approval of the exact command. Each workspace rule then narrows the
/// actions it selects further, for its agent and resource.
pub fn governed(epoch: u64, capabilities: &CapabilityEffects, workspace: &[DeviceRule]) -> Policy {
    let mut rules: Vec<Rule> = governed_actions()
        .filter_map(|name| {
            let then = match capabilities.of(Capability::of(name)?) {
                Effect::Allow => return None,
                Effect::Ask => Restriction::Ask,
                Effect::Deny => Restriction::Deny,
            };
            Some(Rule {
                when: Matcher {
                    action: Some(ActionName::new(name).ok()?),
                    ..Matcher::default()
                },
                then,
            })
        })
        .collect();
    rules.extend(workspace.iter().flat_map(selected));
    let mut policy = authority(epoch);
    for layer in &mut policy.layers {
        layer.rules.clone_from(&rules);
    }
    policy
}

/// Every action of the pinned table: desktop, folder and background element. An action left
/// out here would run whatever the workspace policy says about it.
fn governed_actions() -> impl Iterator<Item = &'static str> {
    DesktopAction::NAMES
        .iter()
        .chain(FilesAction::NAMES)
        .chain(ElementAction::NAMES)
        .copied()
}

/// `rule` as the broker evaluates it: one rule for each action it selects. A rule on an
/// application never rules the clipboard or files, one on a folder rules only files, and
/// none asks before `observe.wait`, which reads and changes nothing.
fn selected(rule: &DeviceRule) -> impl Iterator<Item = Rule> + '_ {
    let resource = rule.resource.as_ref().map(ResourceRef::as_str);
    governed_actions()
        .filter(move |name| {
            let capability = Capability::of(name);
            let files = FilesAction::NAMES.contains(name);
            let fits = match resource {
                Some(r) if r.starts_with("app:") => !matches!(
                    capability,
                    Some(
                        Capability::ClipboardRead
                            | Capability::ClipboardWrite
                            | Capability::FilesRead
                            | Capability::FilesWrite
                    )
                ),
                Some(_) => files,
                None => true,
            };
            // As the Gateway matches it: a rule written against screen captures also
            // rules window pictures, which are pictures of the same applications.
            let named = rule.action.as_deref().map_or(true, |a| {
                a == *name || (a == "screen.capture" && *name == ELEMENT_CAPTURE_ACTION)
            });
            fits && named
                && rule
                    .capability
                    .map_or(true, |c| capability == Some(c.capability()))
                && rule.risk.map_or(true, |r| RuleRisk::of(name) == r.risk())
                && !(rule.effect == RuleEffect::Ask && *name == "observe.wait")
        })
        .filter_map(|name| {
            Some(Rule {
                when: Matcher {
                    agent: rule.agent_id.clone(),
                    resource: rule.resource.clone(),
                    action: Some(ActionName::new(name).ok()?),
                    ..Matcher::default()
                },
                then: match rule.effect {
                    RuleEffect::Ask => Restriction::Ask,
                    RuleEffect::Deny => Restriction::Deny,
                },
            })
        })
}

/// The policy at `epoch` while the workspace policy for it is not read: nothing is known,
/// so nothing runs.
pub fn unread(epoch: u64) -> Policy {
    Policy {
        epoch,
        layers: Vec::new(),
    }
}

/// The inputs of a relayed command: the Gateway already evaluated its policy and sends
/// no risk class, so the lowest is given and only the local floor applies; a command
/// runs only under its grant, so it is inside the session grant; and the device holds no
/// approval of its own beyond the one the envelope carries.
pub const COMMAND_INPUTS: CommandInputs<'static> = CommandInputs {
    gateway_risk: Risk::Low,
    approval: None,
    within_session_grant: true,
};

/// A grant the Gateway created, as the store holds it: the connection's tenant and
/// member, and its times on the broker's clock. The Gateway's times are moved by
/// `clock_offset_ms`, and the expiry is capped at the grant's own lifetime from `now_ms`,
/// so a clock that runs ahead never lengthens it.
pub fn local_grant(
    wire: &WireGrant,
    tenant_id: &TenantId,
    principal_id: &PrincipalId,
    clock_offset_ms: i128,
    now_ms: u64,
) -> Grant {
    let local = |ms: u64| local_ms(ms, clock_offset_ms);
    let lifetime = wire.expires_at_ms.saturating_sub(wire.issued_at_ms);
    let expires_at_ms = local(wire.expires_at_ms).min(now_ms.saturating_add(lifetime));
    Grant {
        grant_id: wire.grant_id.clone(),
        tenant_id: tenant_id.clone(),
        principal_id: principal_id.clone(),
        device_id: wire.device_id.clone(),
        agent_id: wire.agent_id.clone(),
        session_id: wire.session_id.clone(),
        mode: wire.mode,
        resource: wire.resource.clone(),
        actions: wire.actions.iter().cloned().collect(),
        issued_at_ms: expires_at_ms.saturating_sub(lifetime),
        expires_at_ms,
        policy_epoch: wire.policy_epoch,
        lease_generation: wire.lease_generation,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dewee_device_protocol::{strict, ActionName};

    fn wire_grant() -> WireGrant {
        strict::from_slice(
            br#"{"grant_id":"g-1","device_id":"dev-1","agent_id":"agent-1",
                "session_id":"sess-1","mode":{"access":"control","presence":"foreground"},
                "resource":"desktop:dev-1","actions":["screen.capture","pointer.click"],
                "consent_id":"cns-1","policy_epoch":7,"lease_generation":3,
                "issued_at_ms":100000,"expires_at_ms":400000}"#,
        )
        .unwrap()
    }

    #[test]
    fn a_wire_grant_moves_to_the_broker_clock() {
        let tenant = TenantId::new("t-1").unwrap();
        let member = PrincipalId::new("usr-1").unwrap();
        // The Gateway runs 5 s ahead.
        let g = local_grant(&wire_grant(), &tenant, &member, 5_000, 95_000);
        assert_eq!((g.issued_at_ms, g.expires_at_ms), (95_000, 395_000));
        assert_eq!(
            (g.tenant_id, g.principal_id),
            (tenant.clone(), member.clone())
        );
        assert_eq!(g.lease_generation, 3);
        assert!(g
            .actions
            .contains(&ActionName::new("pointer.click").unwrap()));
        // An offset that would lengthen it is capped at its lifetime from now.
        let g = local_grant(&wire_grant(), &tenant, &member, -50_000, 100_000);
        assert_eq!((g.issued_at_ms, g.expires_at_ms), (100_000, 400_000));
    }

    #[test]
    fn cancelled_ids_are_taken_once_and_bounded() {
        let c = CancelledCommands::default();
        let id = |n: usize| CommandId::new(format!("cmd-{n}")).unwrap();
        c.insert(id(0));
        assert!(c.take(&id(0)));
        assert!(!c.take(&id(0)));
        for n in 0..=MAX_CANCELLED {
            c.insert(id(n));
        }
        assert!(!c.take(&id(0)));
        assert!(c.take(&id(MAX_CANCELLED)));
    }

    /// Each rule becomes one rule for each action it selects, on its agent and resource.
    #[test]
    fn a_workspace_rule_selects_the_actions_it_names() {
        let selected_by = |rule: serde_json::Value| {
            let rule: DeviceRule = serde_json::from_value(rule).unwrap();
            selected(&rule)
                .map(|r| r.when.action.unwrap().as_str().to_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            selected_by(serde_json::json!({"effect": "ask", "risk": "high"})),
            ["clipboard.read", "files.write"]
        );
        // No ask before `observe.wait`; a deny covers it.
        let low = serde_json::json!({"effect": "ask", "risk": "low"});
        assert!(!selected_by(low).contains(&"observe.wait".to_owned()));
        let low = serde_json::json!({"effect": "deny", "risk": "low"});
        assert!(selected_by(low).contains(&"observe.wait".to_owned()));
        // A rule on screen captures rules window pictures too, and not the other way round.
        assert_eq!(
            selected_by(serde_json::json!({"effect": "deny", "action": "screen.capture"})),
            ["screen.capture", "elements.capture"]
        );
        assert_eq!(
            selected_by(serde_json::json!({"effect": "deny", "action": "elements.capture"})),
            ["elements.capture"]
        );
        // An application rules no clipboard or files; a folder rules only files.
        let app = selected_by(serde_json::json!({"effect": "deny", "resource": "app:a.b"}));
        assert!(app.contains(&"screen.capture".to_owned()));
        assert!(app.contains(&"elements.press".to_owned()));
        assert!(!app
            .iter()
            .any(|a| a.starts_with("clipboard.") || a.starts_with("files.")));
        assert_eq!(
            selected_by(serde_json::json!({"effect": "deny", "resource": "folder:fld-a"})),
            ["files.list", "files.read", "files.write"]
        );
    }

    /// Every action the contract knows is narrowed when its capability is denied, and by a
    /// rule that selects it.
    #[test]
    fn the_policy_governs_every_action_of_the_pinned_table() {
        let path = format!(
            "{}/../protocol/fixtures/v1/policy.capabilities.json",
            env!("CARGO_MANIFEST_DIR")
        );
        let pinned: std::collections::BTreeMap<String, serde_json::Value> =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let deny: CapabilityEffects = serde_json::from_value(serde_json::json!({
            "screen": "deny", "input": "deny", "clipboard_read": "deny",
            "clipboard_write": "deny", "files_read": "deny", "files_write": "deny",
        }))
        .unwrap();
        let policy = governed(1, &deny, &[]);
        for (name, capability) in &pinned {
            if capability.as_str() == Some("") {
                continue;
            }
            assert!(
                policy.layers[0].rules.iter().any(|r| {
                    r.then == Restriction::Deny
                        && r.when.action.as_ref().is_some_and(|a| a.as_str() == name)
                }),
                "{name} is not governed"
            );
            let rule: DeviceRule =
                serde_json::from_value(serde_json::json!({"effect": "deny", "action": name}))
                    .unwrap();
            let reached = if name == "screen.capture" { 2 } else { 1 };
            assert_eq!(selected(&rule).count(), reached, "no rule reaches {name}");
        }
    }

    #[test]
    fn the_authority_is_the_session_mode_at_the_epoch() {
        let p = authority(9);
        assert_eq!(p.epoch, 9);
        assert_eq!(p.layers.len(), 1);
        assert_eq!(p.layers[0].mode, Some(GovernanceMode::Session));
        assert_eq!(p.layers[0].unknown_risk, UnknownRisk::Deny);
    }
}
