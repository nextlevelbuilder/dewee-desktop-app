//! Grants and the local authority check at the side effect.

use crate::folders::{FolderId, FolderOwner, Folders, PickedFolder, MAX_FOLDERS};
use crate::in_flight::ControlSlot;
use crate::journal::{
    JournalError, JournalLink, JournalRecord, LaneScope, LoadError, LoadOutcome, PersistedLane,
    StoreJournal,
};
use crate::lease::{GenerationWentBack, LeaseTable};
use crate::policy::{
    decide, Approval, Policy, PolicyPass, PolicyRequest, UsedApprovals, MAX_APPROVAL_LIFETIME_MS,
};
use crate::stop::{restore_stop_clock, stop_clock, Admission, AdmittedLanes, LaneState, StopLane};
use dewee_device_protocol::{
    is_file_action, is_folder_resource, Access, ActionName, AgentId, CommandEnvelope, DeviceId,
    FailureCode, GrantId, Mode, Presence, PrincipalId, ResourceRef, SessionId, TargetId, TenantId,
    MAX_DEADLINE_WINDOW_MS,
};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// The shortest lifetime a grant may have, 60 seconds (contract v1).
pub const MIN_GRANT_DURATION_MS: u64 = 60 * 1000;

/// The longest lifetime a grant may have, 8 hours (contract v1).
pub const MAX_GRANT_DURATION_MS: u64 = 8 * 60 * 60 * 1000;

/// The longest lifetime of a foreground control grant, 1 hour (contract v1).
pub const MAX_FOREGROUND_CONTROL_MS: u64 = 60 * 60 * 1000;

/// True for the clipboard actions, which a grant may only list on their own.
fn is_clipboard_action(name: &ActionName) -> bool {
    matches!(name.as_str(), "clipboard.read" | "clipboard.write")
}

/// True when a grant of mode `grant` covers a command of mode `cmd`. Presence must match.
/// A control grant also covers the observe actions it lists by name; an observe grant never
/// covers control.
pub fn mode_covers(grant: Mode, cmd: Mode) -> bool {
    grant.presence == cmd.presence
        && (grant.access == cmd.access
            || (grant.access == Access::Control && cmd.access == Access::Observe))
}

/// A grant (contract v1). The device creates it only after the person consents in the
/// native dialog; the Gateway records it. A command matches it only when every bound field
/// below is equal, except that the mode follows [`mode_covers`]. `target_id` is not bound:
/// the check resolves it inside `resource` instead. Enrollment of a device creates no grant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Grant {
    /// Grant id.
    pub grant_id: GrantId,
    /// Workspace.
    pub tenant_id: TenantId,
    /// Verified requester.
    pub principal_id: PrincipalId,
    /// The installation or isolated target it is valid on.
    pub device_id: DeviceId,
    /// The agent it is issued to.
    pub agent_id: AgentId,
    /// The agent session it is bound to.
    pub session_id: SessionId,
    /// Exact mode (observe or control, background or foreground).
    pub mode: Mode,
    /// Exact resource.
    pub resource: ResourceRef,
    /// Permitted action names from the action table. Never empty. A grant that lists a
    /// clipboard action lists only clipboard actions. A folder grant lists only the
    /// `files.*` actions, and only a folder grant lists them.
    pub actions: BTreeSet<ActionName>,
    /// Issue time, Unix milliseconds.
    pub issued_at_ms: u64,
    /// Expiry, Unix milliseconds; the grant is expired at and after this instant.
    pub expires_at_ms: u64,
    /// Policy epoch it was evaluated under.
    pub policy_epoch: u64,
    /// Lease generation of `resource` it was issued under.
    pub lease_generation: u64,
}

impl Grant {
    /// The longest lifetime this grant's mode allows.
    fn max_lifetime_ms(&self) -> u64 {
        if self.mode.access == Access::Control && self.mode.presence == Presence::Foreground {
            MAX_FOREGROUND_CONTROL_MS
        } else {
            MAX_GRANT_DURATION_MS
        }
    }

    /// Checks the grant's own shape, and its lifetime against the broker's clock: the
    /// remaining lifetime is capped from `now_ms`, so a grant stamped with a future issue
    /// time cannot stretch past the cap.
    fn validate(&self, now_ms: u64) -> Result<(), GrantError> {
        if self.actions.is_empty() {
            return Err(GrantError::Invalid("no actions"));
        }
        let clipboard = self
            .actions
            .iter()
            .filter(|a| is_clipboard_action(a))
            .count();
        if clipboard > 0 && clipboard < self.actions.len() {
            return Err(GrantError::Invalid("clipboard actions mixed with others"));
        }
        let folder = is_folder_resource(self.resource.as_str(), false);
        if self
            .actions
            .iter()
            .any(|a| is_file_action(a.as_str()) != folder)
        {
            return Err(GrantError::Invalid(
                "folder grants list only files actions, and only they do",
            ));
        }
        if self.expires_at_ms <= self.issued_at_ms {
            return Err(GrantError::Invalid("expiry not after issue time"));
        }
        let lifetime = self.expires_at_ms - self.issued_at_ms;
        if lifetime < MIN_GRANT_DURATION_MS {
            return Err(GrantError::Invalid("lifetime too short"));
        }
        let max = self.max_lifetime_ms();
        if lifetime > max || self.expires_at_ms.saturating_sub(now_ms) > max {
            return Err(GrantError::Invalid("lifetime too long"));
        }
        Ok(())
    }
}

/// What the broker's own view of the desktop says a command's `target_id` is right now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resolved {
    /// The whole screen (`screen`).
    Screen,
    /// A display that exists (`display:<id>`).
    Display,
    /// A window that exists (`window:<id>`) and the app that owns it.
    Window {
        /// The owning app's id, as used in an `app:<id>` resource.
        app_id: String,
    },
    /// A folder the person picked, open and still the directory they picked
    /// (`folder:<folder_id>`, the same text as the resource).
    Folder,
    /// An application named as its own target (`app:<id>`, the same text as the resource),
    /// by a background element action that names no window.
    App {
        /// The application's id.
        app_id: String,
    },
    /// The target does not exist, or the broker could not resolve it.
    Missing,
}

/// The resolution of one target, made by the broker from the desktop at the moment of a
/// check. A resolution for a different `target_id` than the command's never matches.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TargetState {
    /// The target that was resolved.
    pub target_id: TargetId,
    /// What it resolved to.
    pub resolved: Resolved,
}

impl TargetState {
    /// True when `target_id` names what was resolved and lies inside `resource` on
    /// `device`: any existing screen, display or window target for `desktop:<device>`, only
    /// a window of the app or the app itself for `app:<id>`, and only the folder itself for
    /// `folder:<folder_id>`. Every other resource kind is refused.
    pub(crate) fn inside(
        &self,
        target_id: &TargetId,
        resource: &ResourceRef,
        device: &DeviceId,
    ) -> bool {
        if self.target_id != *target_id {
            return false;
        }
        let id = target_id.as_str();
        let shape_ok = match &self.resolved {
            Resolved::Screen => id == "screen",
            Resolved::Display => id.strip_prefix("display:").is_some_and(|d| !d.is_empty()),
            Resolved::Window { .. } => id.strip_prefix("window:").is_some_and(|w| !w.is_empty()),
            Resolved::Folder => id == resource.as_str() && is_folder_resource(id, false),
            Resolved::App { app_id } => {
                id == resource.as_str() && id.strip_prefix("app:") == Some(app_id.as_str())
            }
            Resolved::Missing => false,
        };
        if !shape_ok {
            return false;
        }
        // A folder holds only itself, and a desktop or app resource holds no folder.
        if is_folder_resource(resource.as_str(), false) != (self.resolved == Resolved::Folder) {
            return false;
        }
        if !resource_on_device(resource, device) {
            return false;
        }
        match resource.as_str().strip_prefix("app:") {
            Some(app) => matches!(
                &self.resolved,
                Resolved::Window { app_id } | Resolved::App { app_id } if app_id == app
            ),
            None => true,
        }
    }
}

/// True for a v1 resource this device can hold: `desktop:<this device>`, `app:<id>` with
/// a non-empty id, or `folder:<folder_id>` (whose folder the store must also know, see
/// [`GrantStore::insert`]). Every other shape, `folder:pick` included, is refused.
fn resource_on_device(resource: &ResourceRef, device: &DeviceId) -> bool {
    let r = resource.as_str();
    if let Some(d) = r.strip_prefix("desktop:") {
        return d == device.as_str();
    }
    is_folder_resource(r, false) || r.strip_prefix("app:").is_some_and(|app| !app.is_empty())
}

/// PROPOSAL: what the broker knows to be true at the moment of a check, from its own
/// sources: the verified connection (tenant and principal), its own installation identity,
/// the latest policy epoch, its clock, and the current capability flag. Build a fresh one
/// for every check; never reuse one from an earlier step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthorityContext {
    /// Tenant of the verified connection, never the command.
    pub tenant_id: TenantId,
    /// Principal of the verified connection, never the command.
    pub principal_id: PrincipalId,
    /// This installation, from its own install identity.
    pub device_id: DeviceId,
    /// The current policy epoch, from the latest policy the broker holds.
    pub policy_epoch: u64,
    /// Now, Unix milliseconds, from the broker's own clock.
    pub now_ms: u64,
    /// When this broker received the command, on its own clock. The command's deadline is
    /// this plus the command's window; the Gateway's absolute times are never compared with
    /// the device clock.
    pub received_at_ms: u64,
    /// The command's `target_id` as resolved from the desktop at the moment of the check.
    pub target: TargetState,
    /// The Computer Use capability as currently negotiated. False when the flag is off,
    /// the kill switch is on, or the tenant narrowed it away.
    pub capability_enabled: bool,
}

/// How long a minted consent may be used, 5 minutes: long enough for the Gateway to create
/// the grant and send it back.
pub const CONSENT_TTL_MS: u64 = 5 * 60 * 1000;

/// The most unexpired consents a store holds. Minting more is refused until some expire.
pub const MAX_CONSENTS: usize = 32;

/// A consent the person gave in the trusted consent window on this device, minted by
/// [`GrantStore::mint_consent`]: `cns-` and 128 random bits from the OS, as 32 lowercase
/// hex digits. The device's grant creation carries it as `consent_id`, and the Gateway
/// echoes it on the grant.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ConsentId(String);

impl ConsentId {
    /// The id as sent in `consent_id`.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for ConsentId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// The capability to mint consents for one store. [`GrantStore::consent_window`] hands it
/// out once, and the host gives it to the trusted native consent window and nothing else.
/// It cannot be copied, cloned or built outside this crate:
///
/// ```compile_fail
/// fn copy(w: &dewee_device_broker::ConsentWindow) -> dewee_device_broker::ConsentWindow {
///     w.clone()
/// }
/// ```
///
/// ```compile_fail
/// let _ = dewee_device_broker::ConsentWindow { store: 1 };
/// ```
#[derive(Debug)]
pub struct ConsentWindow {
    store: u64,
}

/// Exactly what the person consented to: the grant may be no broader. It names the agent,
/// session and resource, the mode, the actions, and the longest lifetime.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConsentScope {
    /// The agent the grant is for.
    pub agent: AgentId,
    /// The agent session the grant is bound to.
    pub session: SessionId,
    /// The resource the grant names.
    pub resource: ResourceRef,
    /// The strongest mode the grant may have (see [`mode_covers`]).
    pub mode: Mode,
    /// The actions the grant may list; it may list fewer.
    pub actions: BTreeSet<ActionName>,
    /// The longest lifetime the grant may have, in milliseconds.
    pub max_ttl_ms: u64,
}

/// Why a consent could not be minted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConsentError {
    /// The consent window belongs to another store.
    OtherStore,
    /// [`MAX_CONSENTS`] unexpired consents are held already.
    TooMany,
    /// The OS's secure random source failed, so no id could be drawn.
    NoRandomness,
    /// The consent could not be recorded in the store's journal, so it was not minted.
    NotRecorded,
    /// The folder is not one the registry can keep: an empty or overlong path, or a label
    /// that is not short plain text.
    InvalidFolder,
    /// The consent names a folder the registry does not know.
    UnknownFolder,
}

impl fmt::Display for ConsentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::OtherStore => "consent window of another store",
            Self::TooMany => "too many consents pending",
            Self::NoRandomness => "secure random source failed",
            Self::NotRecorded => "consent could not be recorded",
            Self::InvalidFolder => "folder not kept: invalid path or label",
            Self::UnknownFolder => "folder unknown on this device",
        })
    }
}

impl std::error::Error for ConsentError {}

/// What one consent covers, and when it was given.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Consent {
    scope: ConsentScope,
    /// The stop mark when it was minted: stops at or before it came before the consent.
    minted_at: u64,
    /// When it can no longer be used, on the broker's clock.
    expires_at_ms: u64,
    /// The grant it opened, once used. A consent opens one grant.
    used_by: Option<GrantId>,
    /// When it may be forgotten: its expiry while unused, then its grant's expiry, so the
    /// grant can be sent again until it expires.
    keep_until_ms: u64,
}

/// Source of store ids, so a consent window works only on the store that issued it.
static NEXT_STORE_ID: AtomicU64 = AtomicU64::new(1);

/// A grant the store refused to hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GrantError {
    /// The grant is malformed.
    Invalid(&'static str),
    /// A different grant was already held under this id.
    IdReused,
    /// The grant is not valid here and now, for a stable reason.
    Refused(FailureCode),
}

impl GrantError {
    /// The stable failure code to report: a malformed grant or a reused id is an invalid
    /// request; a refusal carries its own code.
    pub fn code(&self) -> FailureCode {
        match self {
            Self::Invalid(_) | Self::IdReused => FailureCode::InvalidCommand,
            Self::Refused(code) => *code,
        }
    }
}

impl fmt::Display for GrantError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(why) => write!(f, "invalid grant: {why}"),
            Self::IdReused => f.write_str("grant id reused"),
            Self::Refused(code) => write!(f, "grant refused: {code}"),
        }
    }
}

impl std::error::Error for GrantError {}

/// The grants this broker holds, their revocations, the lease table, and the stop lanes:
/// one for the device, and one per session, per agent and per resource that holds a grant.
///
/// Revocation is permanent for the id: a revoked grant cannot be inserted again. Fencing a
/// resource makes every grant issued under an earlier generation stale. A side effect runs
/// only through [`crate::execute_guarded`], which checks the stop lanes and then the
/// grant immediately before calling it. That is the only public effect path: the grant-only
/// path is private to this crate, so no caller can skip the lanes.
///
/// A store from [`GrantStore::new`] keeps everything in memory and forgets it with the
/// process. The broker opens its store with [`GrantStore::open`] instead, which keeps the
/// state that must outlive a restart in a [`StoreJournal`]: revocations, lease generations,
/// stopped and paused lanes, the stop clock and the approvals used. Grants are not kept;
/// the Gateway sends them again. Pending consents are not kept either.
///
/// A change that lets an effect run (an approval used, a lane reopened) is recorded before
/// it counts, or is refused with `broker_state_unavailable`. A change that blocks (a
/// revocation, a fence, a stop) holds in memory at once; if its record cannot be written
/// the journal is poisoned, and the store refuses every command with
/// `broker_state_unavailable` until [`GrantStore::compact`] rewrites the journal.
#[derive(Debug)]
pub struct GrantStore {
    id: u64,
    grants: HashMap<GrantId, Grant>,
    /// Revoked grant ids, each with the broker time it may be forgotten: when a grant with
    /// that id has expired anyway. [`UNRESOLVED`] until the store next sees the time.
    revoked: HashMap<GrantId, u64>,
    leases: LeaseTable,
    device_lane: Arc<StopLane>,
    session_lanes: HashMap<SessionId, Arc<StopLane>>,
    agent_lanes: HashMap<AgentId, Arc<StopLane>>,
    resource_lanes: HashMap<ResourceRef, Arc<StopLane>>,
    control: ControlSlot,
    consents: HashMap<ConsentId, Consent>,
    /// The newest broker time seen by the consent checks; consents expire against it, so
    /// a clock that steps back cannot bring one back.
    consent_clock_ms: u64,
    consent_window_issued: bool,
    /// Where durable state is recorded; `None` for a store kept in memory only.
    journal: Option<Arc<JournalLink>>,
    /// The approvals used, behind a lock so [`GrantStore::decide`] needs only a shared
    /// borrow.
    approvals: Mutex<UsedApprovals>,
    /// The newest broker time the store has seen.
    latest_ms: u64,
    /// The folders the person picked on this device, oldest first.
    folders: Folders,
}

/// A time not known yet: resolved to [`MAX_GRANT_DURATION_MS`] after the next time the
/// store sees. Every grant accepted before then expires by then.
const UNRESOLVED: u64 = u64::MAX;

/// True when `grant` is held on the lane of `scope`.
fn held_on(grant: &Grant, scope: &LaneScope) -> bool {
    match scope {
        LaneScope::Device => true,
        LaneScope::Session(s) => grant.session_id == *s,
        LaneScope::Agent(a) => grant.agent_id == *a,
        LaneScope::Resource(r) => grant.resource == *r,
    }
}

impl Default for GrantStore {
    fn default() -> Self {
        Self {
            id: NEXT_STORE_ID.fetch_add(1, Ordering::Relaxed),
            grants: HashMap::new(),
            revoked: HashMap::new(),
            leases: LeaseTable::default(),
            device_lane: Arc::default(),
            session_lanes: HashMap::new(),
            agent_lanes: HashMap::new(),
            resource_lanes: HashMap::new(),
            control: ControlSlot::default(),
            consents: HashMap::new(),
            consent_clock_ms: 0,
            consent_window_issued: false,
            journal: None,
            approvals: Mutex::default(),
            latest_ms: 0,
            folders: Folders::default(),
        }
    }
}

impl GrantStore {
    /// An empty store with a running device lane.
    pub fn new() -> Self {
        Self::default()
    }

    /// Opens the broker's store on `journal`, at broker time `now_ms`, when the broker
    /// starts, and reports how the state saved by the previous run was loaded. A device
    /// that was stopped is still stopped: a restart is not the person resuming it. The host logs anything but
    /// [`LoadOutcome::Clean`].
    ///
    /// After an unclean load (no journal, a corrupt one, a run that did not shut down
    /// cleanly, or a device stop), a stop the previous run made may be missing, and so may
    /// the record of an approval it used. Every consent is forgotten, so no grant from
    /// before the load is accepted again until the person consents again (every grant
    /// needs a consent, see [`GrantStore::insert`]), and every approval that could have
    /// been used before now is refused. A corrupt journal is not read at all: it is set
    /// aside unchanged ([`StoreJournal::set_aside_corrupt`]) before a new one is written.
    ///
    /// The journal is then rewritten from the loaded state, marked as running, so a crash
    /// before [`GrantStore::shutdown`] makes the next load unclean. Fails, writing
    /// nothing, when the journal could not be read (an I/O error, which may pass: the host
    /// retries or reports it), when it names a format version this broker does not read,
    /// or a corrupt one could not be set aside; and fails when the rewrite fails: the
    /// broker must not run without its journal. To tell an unreadable version apart, which
    /// the host shows as "update Dewee" rather than as damage, the host calls
    /// [`StoreJournal::load`] on the failed journal: it reports
    /// [`LoadError::UnsupportedVersion`] and changes nothing.
    pub fn open(
        journal: Arc<dyn StoreJournal>,
        now_ms: u64,
    ) -> Result<(Self, LoadOutcome), JournalError> {
        Self::open_with(journal, now_ms, false)
    }

    /// [`GrantStore::open`] when the person resumes a stopped device: a stopped device lane
    /// never runs again, so the store is closed and opened afresh, and here the device
    /// lane runs. The stop's revocations and fences stay, and so does the unclean load.
    pub fn open_resumed(
        journal: Arc<dyn StoreJournal>,
        now_ms: u64,
    ) -> Result<(Self, LoadOutcome), JournalError> {
        Self::open_with(journal, now_ms, true)
    }

    fn open_with(
        journal: Arc<dyn StoreJournal>,
        now_ms: u64,
        resumed: bool,
    ) -> Result<(Self, LoadOutcome), JournalError> {
        let link = Arc::new(JournalLink::new(journal));
        let (records, mut outcome) = match link.load() {
            Ok(records) => (records, LoadOutcome::Clean),
            Err(LoadError::Missing) => (Vec::new(), LoadOutcome::Missing),
            // A read that failed may work next time: nothing is rewritten over it.
            Err(LoadError::Io(e)) => {
                return Err(JournalError(format!("journal unreadable: {e}")));
            }
            // Another broker's format: reading or replacing it could lose its stops.
            Err(e @ LoadError::UnsupportedVersion { .. }) => {
                return Err(JournalError(e.to_string()));
            }
            Err(e @ LoadError::Corrupt { .. }) => {
                link.set_aside_corrupt(now_ms)?;
                (Vec::new(), LoadOutcome::Corrupt(e))
            }
        };
        let mut store = Self {
            device_lane: Arc::new(StopLane::journaled(
                Arc::clone(&link),
                LaneScope::Device,
                LaneState::Running,
                0,
            )),
            journal: Some(Arc::clone(&link)),
            ..Self::default()
        };
        // Only a run whose last record says it shut down cleanly loaded cleanly.
        let clean = matches!(records.last(), Some(JournalRecord::CleanShutdown));
        let mut lanes: HashMap<LaneScope, (PersistedLane, u64)> = HashMap::new();
        let mut consents: HashMap<ConsentId, Consent> = HashMap::new();
        let approvals = store.approvals.get_mut().unwrap_or_else(|e| e.into_inner());
        approvals.journal = Some(Arc::clone(&link));
        for record in records {
            match record {
                JournalRecord::Running | JournalRecord::CleanShutdown => {}
                JournalRecord::StopClock { mark } => restore_stop_clock(mark),
                JournalRecord::Consent {
                    consent_id,
                    scope,
                    minted_at,
                    expires_at_ms,
                } => {
                    restore_stop_clock(minted_at);
                    consents.insert(
                        ConsentId(consent_id),
                        Consent {
                            scope,
                            minted_at,
                            expires_at_ms,
                            used_by: None,
                            keep_until_ms: expires_at_ms,
                        },
                    );
                }
                JournalRecord::ConsentUsed {
                    consent_id,
                    grant_id,
                    grant_expires_at_ms,
                } => {
                    // A use without its consent cannot open anything; it is dropped.
                    if let Some(c) = consents.get_mut(&ConsentId(consent_id)) {
                        c.used_by = Some(grant_id);
                        c.keep_until_ms = grant_expires_at_ms;
                    }
                }
                JournalRecord::ApprovalsRefusedUntil { at_or_before_ms } => {
                    approvals.refused_until_ms = approvals.refused_until_ms.max(at_or_before_ms);
                }
                JournalRecord::Revoked {
                    grant_id,
                    keep_until_ms,
                } => {
                    let keep = store.revoked.entry(grant_id).or_insert(keep_until_ms);
                    *keep = (*keep).max(keep_until_ms);
                }
                JournalRecord::Fenced {
                    resource,
                    generation,
                } => store.leases.restore(resource, generation),
                JournalRecord::Lane { lane, state, mark } => {
                    lanes.insert(lane, (state, mark));
                }
                JournalRecord::ApprovalUsed {
                    command_id,
                    expires_at_ms,
                } => {
                    approvals.used.insert(command_id, expires_at_ms);
                }
                JournalRecord::ApprovalClock { latest_ms } => {
                    approvals.latest_ms = approvals.latest_ms.max(latest_ms);
                }
                // The registry names folders; it grants nothing, so even an unclean load
                // keeps it. A grant still needs a consent given after the load.
                JournalRecord::Folder {
                    folder_id,
                    owner,
                    folder,
                } => {
                    store.folders.insert(folder_id, owner, folder);
                }
                JournalRecord::FolderForgotten { folder_id } => {
                    store.folders.remove(&folder_id);
                }
            }
        }
        store.latest_ms = approvals.latest_ms;
        let mut device_stopped = false;
        for (scope, (state, mark)) in lanes {
            restore_stop_clock(mark);
            let state = match state {
                // A running lane that never stopped is the default; nothing to restore.
                PersistedLane::Running if mark == 0 => continue,
                // Reopened after a stop: its mark still refuses consents minted before it.
                PersistedLane::Running => LaneState::Running,
                PersistedLane::Paused => LaneState::Paused,
                PersistedLane::Stopped => LaneState::Stopped,
            };
            let lane = Arc::new(StopLane::journaled(
                Arc::clone(&link),
                scope.clone(),
                state,
                mark,
            ));
            match scope {
                // A device stop also counts the load as unclean, so every consent from
                // before it is forgotten. It holds until the person resumes; then only
                // what it did stays, its revocations and fences.
                LaneScope::Device => {
                    device_stopped = state == LaneState::Stopped;
                    if !(device_stopped && resumed) {
                        store.device_lane = lane;
                    }
                }
                LaneScope::Session(id) => {
                    store.session_lanes.insert(id, lane);
                }
                LaneScope::Agent(id) => {
                    store.agent_lanes.insert(id, lane);
                }
                LaneScope::Resource(id) => {
                    store.resource_lanes.insert(id, lane);
                }
            }
        }
        if outcome == LoadOutcome::Clean && !clean {
            outcome = LoadOutcome::NotShutDownCleanly;
        }
        if outcome == LoadOutcome::Clean && device_stopped {
            outcome = LoadOutcome::DeviceStopped;
        }
        store.observe(now_ms);
        if outcome.is_unclean() {
            let now = store.latest_ms;
            let approvals = store.approvals.get_mut().unwrap_or_else(|e| e.into_inner());
            approvals.refused_until_ms = approvals
                .refused_until_ms
                .max(now.saturating_add(MAX_APPROVAL_LIFETIME_MS));
        }
        if !outcome.is_unclean() {
            store.consents = consents;
        }
        store.compact(now_ms)?;
        Ok((store, outcome))
    }

    /// Prunes what has expired by `now_ms` and rewrites the journal from the store's state,
    /// in one step. A journal poisoned by a failed write is whole again once this succeeds.
    /// The host calls it periodically, so the journal stays small. A store kept in memory
    /// only is pruned and nothing is written.
    ///
    /// Pruned: grants that expired (once no command issued under them can still arrive),
    /// revoked ids whose grant has expired anyway, consents that expired unused or whose
    /// grant has expired, used approvals that expired, and stopped session, agent and
    /// resource lanes that no grant is held on, whose handle nobody else holds, and for
    /// which no consent minted before their stop is kept.
    pub fn compact(&mut self, now_ms: u64) -> Result<(), JournalError> {
        self.observe(now_ms);
        self.prune();
        let Some(link) = self.journal.clone() else {
            return Ok(());
        };
        let approvals = self.approvals.get_mut().unwrap_or_else(|e| e.into_inner());
        let used: Vec<JournalRecord> = approvals
            .used
            .iter()
            .map(|(command_id, expires_at_ms)| JournalRecord::ApprovalUsed {
                command_id: command_id.clone(),
                expires_at_ms: *expires_at_ms,
            })
            .collect();
        let refused_until_ms = approvals.refused_until_ms;
        // Built under the journal's write lock, so a lane change racing with it is either
        // in the snapshot or recorded after it.
        link.replace_with(|| {
            let mut records = self.snapshot(refused_until_ms);
            records.extend(used);
            records
        })
    }

    /// Compacts, then records that this run shut down cleanly, so the next
    /// [`GrantStore::open`] loads cleanly. Call it last: any change recorded after it makes
    /// the next load unclean again. A store kept in memory only does nothing.
    pub fn shutdown(&mut self, now_ms: u64) -> Result<(), JournalError> {
        self.compact(now_ms)?;
        match &self.journal {
            // Not if a lane's record failed after the compaction: the journal has a hole.
            Some(link) => link.append_if_whole(&JournalRecord::CleanShutdown),
            None => Ok(()),
        }
    }

    /// The durable state as records, starting with the running marker. The approvals used
    /// are added by the caller.
    fn snapshot(&self, refused_until_ms: u64) -> Vec<JournalRecord> {
        let now = self.latest_ms;
        let mut records = vec![
            JournalRecord::Running,
            JournalRecord::StopClock { mark: stop_clock() },
            JournalRecord::ApprovalClock { latest_ms: now },
        ];
        if refused_until_ms > now {
            records.push(JournalRecord::ApprovalsRefusedUntil {
                at_or_before_ms: refused_until_ms,
            });
        }
        records.extend(
            self.revoked
                .iter()
                .map(|(grant_id, keep)| JournalRecord::Revoked {
                    grant_id: grant_id.clone(),
                    keep_until_ms: *keep,
                }),
        );
        records.extend(
            self.leases
                .fenced()
                .map(|(resource, generation)| JournalRecord::Fenced {
                    resource: resource.clone(),
                    generation,
                }),
        );
        if self.device_lane.state() != LaneState::Running {
            records.push(self.device_lane.persisted(LaneScope::Device));
        }
        for (scope, lane) in self.scoped_lanes_all() {
            // Every lane that ever stopped is kept with its stop mark while a consent minted
            // before that stop is kept, running or not, so a restart cannot let that consent
            // past the stop. Grants need no check of their own: a grant's consent is kept as
            // long as the grant, and a grant from before a stop holds an older consent.
            let mark = lane.stop_mark();
            let older_consent = mark != 0 && self.consents.values().any(|c| c.minted_at < mark);
            if lane.state() != LaneState::Running || older_consent {
                records.push(lane.persisted(scope));
            }
        }
        records.extend(self.folders.iter().map(|e| JournalRecord::Folder {
            folder_id: e.id.clone(),
            owner: e.owner.clone(),
            folder: e.folder.clone(),
        }));
        for (id, c) in &self.consents {
            records.push(JournalRecord::Consent {
                consent_id: id.0.clone(),
                scope: c.scope.clone(),
                minted_at: c.minted_at,
                expires_at_ms: c.expires_at_ms,
            });
            if let Some(grant_id) = &c.used_by {
                records.push(JournalRecord::ConsentUsed {
                    consent_id: id.0.clone(),
                    grant_id: grant_id.clone(),
                    grant_expires_at_ms: c.keep_until_ms,
                });
            }
        }
        records
    }

    /// Every session, agent and resource lane, with its scope.
    fn scoped_lanes_all(&self) -> impl Iterator<Item = (LaneScope, &Arc<StopLane>)> {
        let sessions = self
            .session_lanes
            .iter()
            .map(|(id, lane)| (LaneScope::Session(id.clone()), lane));
        let agents = self
            .agent_lanes
            .iter()
            .map(|(id, lane)| (LaneScope::Agent(id.clone()), lane));
        let resources = self
            .resource_lanes
            .iter()
            .map(|(id, lane)| (LaneScope::Resource(id.clone()), lane));
        sessions.chain(agents).chain(resources)
    }

    /// Takes in broker time `now_ms`: the newest time seen only moves forward, and the
    /// time kept for a revocation of a grant never held starts from it.
    fn observe(&mut self, now_ms: u64) {
        self.latest_ms = self.latest_ms.max(now_ms);
        let fresh = self.latest_ms.saturating_add(MAX_GRANT_DURATION_MS);
        for keep in self.revoked.values_mut() {
            if *keep == UNRESOLVED {
                *keep = fresh;
            }
        }
        let latest = self.latest_ms;
        let approvals = self.approvals.get_mut().unwrap_or_else(|e| e.into_inner());
        approvals.latest_ms = approvals.latest_ms.max(latest);
        self.latest_ms = approvals.latest_ms;
    }

    /// Forgets what can no longer matter at the newest time seen (see
    /// [`GrantStore::compact`]).
    fn prune(&mut self) {
        let now = self.latest_ms;
        // An expired grant is kept while a command issued under it could still arrive, so
        // that command is told `grant_expired`, not `grant_unknown`.
        self.grants
            .retain(|_, g| g.expires_at_ms.saturating_add(MAX_DEADLINE_WINDOW_MS) > now);
        self.revoked.retain(|_, keep| *keep > now);
        self.prune_consents(now);
        let approvals = self.approvals.get_mut().unwrap_or_else(|e| e.into_inner());
        approvals.used.retain(|_, expires| *expires > now);
        let grants = &self.grants;
        let consents = &self.consents;
        // A stopped lane is forgotten once nothing from before its stop can come back: no
        // grant is held on it and no consent minted before the stop is kept. Every grant
        // needs a consent, so a grant from before the stop is refused without the lane.
        let prunable = |scope: LaneScope, lane: &Arc<StopLane>| {
            let mark = lane.stop_mark();
            lane.state() == LaneState::Stopped
                && Arc::strong_count(lane) == 1
                && !grants.values().any(|g| held_on(g, &scope))
                && !consents.values().any(|c| c.minted_at < mark)
        };
        self.session_lanes
            .retain(|id, lane| !prunable(LaneScope::Session(id.clone()), lane));
        self.agent_lanes
            .retain(|id, lane| !prunable(LaneScope::Agent(id.clone()), lane));
        self.resource_lanes
            .retain(|id, lane| !prunable(LaneScope::Resource(id.clone()), lane));
    }

    /// Records `record` in the journal, if the store has one. A failure poisons it.
    fn record(&self, record: JournalRecord) {
        if let Some(link) = &self.journal {
            // Kept in the link, which refuses every later command.
            let _ = link.append(&record);
        }
    }

    /// `broker_state_unavailable` when a journal write failed and no compaction has
    /// rewritten the journal since.
    fn state_available(&self) -> Result<(), FailureCode> {
        match &self.journal {
            Some(link) if link.poisoned() => Err(FailureCode::BrokerStateUnavailable),
            _ => Ok(()),
        }
    }

    /// A new running lane for `scope`, recording its changes when the store has a journal.
    fn new_lane(&self, scope: LaneScope) -> Arc<StopLane> {
        Arc::new(match &self.journal {
            Some(link) => StopLane::journaled(Arc::clone(link), scope, LaneState::Running, 0),
            None => StopLane::new(),
        })
    }

    /// Decides whether `req`, admitted as `admission`, may proceed now: allowed by policy,
    /// or needing approval and carrying a valid one that this store has not used. A valid
    /// approval is used up here, and its use is recorded before it counts: a use that
    /// cannot be recorded is refused with `broker_state_unavailable`, and so is every
    /// request while the journal is poisoned. Deny is final whatever the approval. Admit
    /// the command first ([`GrantStore::admit`]); the pass carries that admission to the
    /// effect.
    pub fn decide(
        &self,
        policy: &Policy,
        req: &PolicyRequest,
        admission: &Admission,
        approval: Option<&Approval>,
        now_ms: u64,
    ) -> Result<PolicyPass, FailureCode> {
        self.state_available()?;
        // A panic while the set was locked leaves it whole: a use is inserted last.
        let mut used = self.approvals.lock().unwrap_or_else(|e| e.into_inner());
        decide(policy, req, admission, approval, &mut used, now_ms)
    }

    /// The capability to mint consents on this store, once: the host takes it at startup
    /// and gives it to the trusted consent window. Every later call returns `None`.
    pub fn consent_window(&mut self) -> Option<ConsentWindow> {
        if self.consent_window_issued {
            return None;
        }
        self.consent_window_issued = true;
        Some(ConsentWindow { store: self.id })
    }

    /// The device-wide stop lane. Every effect checks it; stopping it is terminal for this
    /// store, and work resumes only in a new store under new grants. Clone the handle so
    /// the stop control can stop it without taking any lock on the store.
    pub fn device_lane(&self) -> &Arc<StopLane> {
        &self.device_lane
    }

    /// The installation's control slot: at most one control command is in flight at a
    /// time, and a second one is refused with the retryable `busy`. Observe commands do not
    /// take it.
    pub fn control_slot(&self) -> &ControlSlot {
        &self.control
    }

    /// The stop lane of `session`, once a grant for it was inserted. Every effect for the
    /// session checks it.
    pub fn session_lane(&self, session: &SessionId) -> Option<&Arc<StopLane>> {
        self.session_lanes.get(session)
    }

    /// The stop lane of `agent`, once a grant for it was inserted. Every effect for the
    /// agent checks it.
    pub fn agent_lane(&self, agent: &AgentId) -> Option<&Arc<StopLane>> {
        self.agent_lanes.get(agent)
    }

    /// The stop lane of `resource`, once a grant for it was inserted. Every effect on the
    /// resource checks it.
    pub fn resource_lane(&self, resource: &ResourceRef) -> Option<&Arc<StopLane>> {
        self.resource_lanes.get(resource)
    }

    /// The session, agent and resource lanes of `cmd`, if grants for all three arrived.
    fn scoped_lanes(&self, cmd: &CommandEnvelope) -> Option<[&Arc<StopLane>; 3]> {
        Some([
            self.session_lanes.get(&cmd.session_id)?,
            self.agent_lanes.get(&cmd.agent_id)?,
            self.resource_lanes.get(&cmd.resource)?,
        ])
    }

    /// Admits `cmd` on the device lane and on its session, agent and resource lanes, all of
    /// which must be running. The caller cannot leave a lane out.
    pub fn admit(&self, cmd: &CommandEnvelope) -> Result<Admission, FailureCode> {
        // The device lane first, so a device stop is reported as such even for a command
        // whose grant never arrived.
        let device = self.device_lane.admit()?;
        let [session, agent, resource] = self.scoped_lanes(cmd).ok_or(FailureCode::GrantUnknown)?;
        let admission = Admission {
            device,
            session: session.admit()?,
            agent: agent.admit()?,
            resource: resource.admit()?,
        };
        // A stop in force is reported first; otherwise nothing runs while the journal is
        // poisoned.
        self.state_available()?;
        Ok(admission)
    }

    /// Checks that the lanes `cmd` was admitted on are all still running at the epochs it
    /// was admitted under: `stopped` or `paused` otherwise. A step that runs long inside an
    /// effect, such as capturing again, calls it before each step.
    pub fn lanes_running(
        &self,
        cmd: &CommandEnvelope,
        admission: &Admission,
    ) -> Result<(), FailureCode> {
        self.device_lane.check(admission.device)?;
        let [session, agent, resource] = self.scoped_lanes(cmd).ok_or(FailureCode::Stopped)?;
        session.check(admission.session)?;
        agent.check(admission.agent)?;
        resource.check(admission.resource)?;
        self.state_available()
    }

    /// The lanes `cmd` was admitted on, for a check off this thread immediately before the
    /// effect: see [`AdmittedLanes::check`]. It does not replace [`crate::execute_guarded`],
    /// which checks the grant as well.
    pub fn admitted_lanes(
        &self,
        cmd: &CommandEnvelope,
        admission: &Admission,
    ) -> Option<AdmittedLanes> {
        let [session, agent, resource] = self.scoped_lanes(cmd)?;
        Some(AdmittedLanes {
            lanes: [
                (Arc::clone(&self.device_lane), admission.device),
                (Arc::clone(session), admission.session),
                (Arc::clone(agent), admission.agent),
                (Arc::clone(resource), admission.resource),
            ],
        })
    }

    /// The local device stop: stops the device lane, revokes every grant held, and advances
    /// the lease generation of every resource a grant was held for, so any command issued
    /// under those grants is stale. The lane stop itself needs no lock: a stop control
    /// holding a clone of [`GrantStore::device_lane`] stops dispatch first, and this follows
    /// when the store is available. A journal keeps the stopped lane, so the next
    /// [`GrantStore::open`] is still stopped, until [`GrantStore::open_resumed`]; either way
    /// only grants the person consents to again are accepted.
    pub fn stop_device(&mut self) {
        self.device_lane.stop();
        let resources: HashSet<ResourceRef> =
            self.grants.values().map(|g| g.resource.clone()).collect();
        self.revoke_all();
        for r in resources {
            self.fence(&r);
        }
    }

    /// Records that the person consented, in the trusted consent window on this device,
    /// to a grant no broader than `scope`, and returns the `consent_id` the device's grant
    /// creation carries. Only the holder of this store's [`ConsentWindow`] can call it. The
    /// consent can be used for [`CONSENT_TTL_MS`] from `now_ms`, the broker's clock. With a
    /// journal it is recorded before the id is returned; if that fails, nothing is minted.
    pub fn mint_consent(
        &mut self,
        window: &ConsentWindow,
        scope: ConsentScope,
        now_ms: u64,
    ) -> Result<ConsentId, ConsentError> {
        if window.store != self.id {
            return Err(ConsentError::OtherStore);
        }
        if is_folder_resource(scope.resource.as_str(), true)
            && !FolderId::of_resource(&scope.resource)
                .is_some_and(|id| self.folders.get(&id).is_some())
        {
            return Err(ConsentError::UnknownFolder);
        }
        self.prune_consents(now_ms);
        let pending = self.consents.values().filter(|c| c.used_by.is_none());
        if pending.count() >= MAX_CONSENTS {
            return Err(ConsentError::TooMany);
        }
        let mut bits = [0u8; 16];
        getrandom::getrandom(&mut bits).map_err(|_| ConsentError::NoRandomness)?;
        let id = ConsentId(format!("cns-{}", dewee_device_protocol::lower_hex(&bits)));
        let expires_at_ms = self.consent_clock_ms.saturating_add(CONSENT_TTL_MS);
        let consent = Consent {
            scope,
            minted_at: stop_clock(),
            expires_at_ms,
            used_by: None,
            keep_until_ms: expires_at_ms,
        };
        if let Some(link) = &self.journal {
            link.append(&JournalRecord::Consent {
                consent_id: id.0.clone(),
                scope: consent.scope.clone(),
                minted_at: consent.minted_at,
                expires_at_ms,
            })
            .map_err(|_| ConsentError::NotRecorded)?;
        }
        self.consents.insert(id.clone(), consent);
        Ok(id)
    }

    /// Records a folder `owner` picked in the trusted consent window on this device and
    /// returns its id; only the holder of this store's [`ConsentWindow`] can call it. The
    /// same directory picked again by the same person keeps its id, under the path it was
    /// picked at last; only that person's grants may name it. With
    /// [`MAX_FOLDERS`] kept already, the oldest folder no held grant and no kept consent
    /// names is dropped first; when every one is in use, nothing is kept and the result is
    /// [`ConsentError::TooMany`]. With a journal the folder is recorded before its id is
    /// returned; if that fails, nothing is kept.
    ///
    /// A folder id names a folder; it grants nothing. A grant on it still needs a consent
    /// minted with [`GrantStore::mint_consent`] naming `folder:<folder_id>`.
    pub fn register_folder(
        &mut self,
        window: &ConsentWindow,
        owner: &FolderOwner,
        folder: PickedFolder,
        now_ms: u64,
    ) -> Result<FolderId, ConsentError> {
        if window.store != self.id {
            return Err(ConsentError::OtherStore);
        }
        if !folder.is_valid() {
            return Err(ConsentError::InvalidFolder);
        }
        self.prune_consents(now_ms);
        let id = match self.folders.find(&folder, owner) {
            Some(id) => id.clone(),
            None => {
                if self.folders.len() >= MAX_FOLDERS {
                    let grants = &self.grants;
                    let consents = &self.consents;
                    let in_use = |id: &FolderId| {
                        let resource = id.resource();
                        grants.values().any(|g| g.resource == resource)
                            || consents.values().any(|c| c.scope.resource == resource)
                    };
                    let oldest = self
                        .folders
                        .oldest_unused(in_use)
                        .ok_or(ConsentError::TooMany)?;
                    if let Some(link) = &self.journal {
                        link.append(&JournalRecord::FolderForgotten {
                            folder_id: oldest.clone(),
                        })
                        .map_err(|_| ConsentError::NotRecorded)?;
                    }
                    self.folders.remove(&oldest);
                }
                FolderId::mint().ok_or(ConsentError::NoRandomness)?
            }
        };
        if let Some(link) = &self.journal {
            link.append(&JournalRecord::Folder {
                folder_id: id.clone(),
                owner: owner.clone(),
                folder: folder.clone(),
            })
            .map_err(|_| ConsentError::NotRecorded)?;
        }
        self.folders.insert(id.clone(), owner.clone(), folder);
        Ok(id)
    }

    /// The folder `id` names on this device, if the registry keeps it for `owner`. Its
    /// path is for this device only: opening it, never sending it.
    pub fn folder(&self, id: &FolderId, owner: &FolderOwner) -> Option<&PickedFolder> {
        self.folders
            .get(id)
            .filter(|e| e.owner == *owner)
            .map(|e| &e.folder)
    }

    /// Test only: mints a consent for exactly `grant` at `now_ms`, without the consent
    /// window.
    #[cfg(test)]
    pub(crate) fn consent_for(
        &mut self,
        grant: &Grant,
        now_ms: u64,
    ) -> Result<ConsentId, ConsentError> {
        let scope = ConsentScope {
            agent: grant.agent_id.clone(),
            session: grant.session_id.clone(),
            resource: grant.resource.clone(),
            mode: grant.mode,
            actions: grant.actions.clone(),
            max_ttl_ms: grant
                .expires_at_ms
                .saturating_sub(grant.issued_at_ms)
                .max(grant.expires_at_ms.saturating_sub(now_ms)),
        };
        let window = ConsentWindow { store: self.id };
        self.mint_consent(&window, scope, now_ms)
    }

    /// Test only: mints a consent for exactly `grant` at `ctx.now_ms`, without the consent
    /// window, and inserts the grant with it.
    #[cfg(test)]
    pub(crate) fn insert_fresh(
        &mut self,
        grant: Grant,
        ctx: &AuthorityContext,
    ) -> Result<(), GrantError> {
        let id = self
            .consent_for(&grant, ctx.now_ms)
            .map_err(|_| GrantError::Invalid("no consent"))?;
        self.insert(grant, id.as_str(), ctx)
    }

    /// Forgets consents that expired unused, and used ones whose grant has expired, by the
    /// newest time seen.
    fn prune_consents(&mut self, now_ms: u64) {
        self.consent_clock_ms = self.consent_clock_ms.max(now_ms);
        let now = self.consent_clock_ms;
        self.consents.retain(|_, c| c.keep_until_ms > now);
    }

    /// Accepts a grant from the Gateway, created from the consent `consent_id`, which the
    /// device's grant creation carried and the Gateway echoes. There is no other way in:
    /// every grant needs a consent the person gave on this device.
    ///
    /// The consent must be one this store minted, unexpired and unused, or already used by
    /// this same grant (the Gateway sending it again, also after a restart). A grant sent
    /// again must expire exactly when it did when first accepted; a later expiry under the
    /// same id is refused as a reused id. The grant must
    /// be no broader than it: the same agent, session and resource, a mode the consented
    /// one covers, only consented actions, and a lifetime, both in total and from now, no
    /// longer than the consented one. An unknown, expired or used consent, or a grant
    /// broader than it, is refused as invalid. Then the grant must be well formed, for this
    /// device and connection, unexpired, on the current policy epoch and on the current
    /// lease generation of its resource.
    ///
    /// The consent must have been minted after the latest stop of every lane the grant
    /// touches: the device lane and its session, agent and resource lanes. Otherwise the
    /// grant is from before that stop and is refused as `stopped`, whenever it arrives.
    ///
    /// A session, agent or resource lane that is stopped, by a stop that came before the
    /// consent, is reopened in place, at a new epoch, and every other grant held under it
    /// is revoked first: nothing from before the stop runs again, and commands admitted
    /// before the stop stay refused. The device lane is never reopened: a grant on a
    /// stopped device lane is accepted but never admitted.
    ///
    /// The consent's use is recorded before the grant is held; if it cannot be, or while
    /// the journal is poisoned, the grant is refused with `broker_state_unavailable`.
    /// Inserting the same grant again runs the same checks and changes nothing when they
    /// pass.
    pub fn insert(
        &mut self,
        grant: Grant,
        consent_id: &str,
        ctx: &AuthorityContext,
    ) -> Result<(), GrantError> {
        self.observe(ctx.now_ms);
        self.state_available().map_err(GrantError::Refused)?;
        self.prune_consents(ctx.now_ms);
        let key = ConsentId(consent_id.to_string());
        let now = self.consent_clock_ms;
        let consent = self
            .consents
            .get(&key)
            .filter(|c| match &c.used_by {
                Some(used) => *used == grant.grant_id,
                None => c.expires_at_ms > now,
            })
            .ok_or(GrantError::Invalid("consent unknown, expired or used"))?;
        // The grant a used consent opened comes back only as it was: a later expiry under
        // the same id would extend it past what was accepted.
        if consent.used_by.is_some() && consent.keep_until_ms != grant.expires_at_ms {
            return Err(GrantError::IdReused);
        }
        let scope = &consent.scope;
        if scope.agent != grant.agent_id
            || scope.session != grant.session_id
            || scope.resource != grant.resource
        {
            return Err(GrantError::Invalid("consent was given for another grant"));
        }
        if !mode_covers(scope.mode, grant.mode) || !grant.actions.is_subset(&scope.actions) {
            return Err(GrantError::Invalid("grant broader than the consent"));
        }
        let lifetime = grant.expires_at_ms.saturating_sub(grant.issued_at_ms);
        let remaining = grant.expires_at_ms.saturating_sub(ctx.now_ms);
        if lifetime > scope.max_ttl_ms || remaining > scope.max_ttl_ms {
            return Err(GrantError::Invalid("grant outlives the consent"));
        }
        let minted_at = consent.minted_at;
        let used = consent.used_by.is_some();
        self.accept(&grant, ctx)?;
        let lanes = [
            (
                LaneScope::Session(grant.session_id.clone()),
                self.session_lanes.get(&grant.session_id).cloned(),
            ),
            (
                LaneScope::Agent(grant.agent_id.clone()),
                self.agent_lanes.get(&grant.agent_id).cloned(),
            ),
            (
                LaneScope::Resource(grant.resource.clone()),
                self.resource_lanes.get(&grant.resource).cloned(),
            ),
        ];
        let stopped_since = |lane: &StopLane| lane.stop_mark() > minted_at;
        if stopped_since(&self.device_lane)
            || lanes
                .iter()
                .any(|(_, lane)| lane.as_deref().is_some_and(stopped_since))
        {
            return Err(GrantError::Refused(FailureCode::Stopped));
        }
        if !used {
            if let Some(link) = &self.journal {
                link.append(&JournalRecord::ConsentUsed {
                    consent_id: key.0.clone(),
                    grant_id: grant.grant_id.clone(),
                    grant_expires_at_ms: grant.expires_at_ms,
                })
                .map_err(|_| GrantError::Refused(FailureCode::BrokerStateUnavailable))?;
            }
            if let Some(c) = self.consents.get_mut(&key) {
                c.used_by = Some(grant.grant_id.clone());
                c.keep_until_ms = grant.expires_at_ms;
            }
        }
        for (scope, lane) in lanes {
            let Some(lane) = lane.filter(|l| l.stopped_by(minted_at)) else {
                continue;
            };
            // The grants from before the stop are revoked, and their revocations recorded,
            // before the lane runs again: a restart in between never brings them back.
            self.revoke_where(|g| held_on(g, &scope) && g.grant_id != grant.grant_id);
            self.state_available().map_err(GrantError::Refused)?;
            lane.reopen_if_stopped_by(minted_at);
        }
        self.hold(grant);
        Ok(())
    }

    /// Opens the grant's lanes where none exist yet and holds it.
    fn hold(&mut self, grant: Grant) {
        if !self.session_lanes.contains_key(&grant.session_id) {
            let lane = self.new_lane(LaneScope::Session(grant.session_id.clone()));
            self.session_lanes.insert(grant.session_id.clone(), lane);
        }
        if !self.agent_lanes.contains_key(&grant.agent_id) {
            let lane = self.new_lane(LaneScope::Agent(grant.agent_id.clone()));
            self.agent_lanes.insert(grant.agent_id.clone(), lane);
        }
        if !self.resource_lanes.contains_key(&grant.resource) {
            let lane = self.new_lane(LaneScope::Resource(grant.resource.clone()));
            self.resource_lanes.insert(grant.resource.clone(), lane);
        }
        self.grants.insert(grant.grant_id.clone(), grant);
    }

    /// Every check a grant must pass before the store holds it.
    fn accept(&self, grant: &Grant, ctx: &AuthorityContext) -> Result<(), GrantError> {
        grant.validate(ctx.now_ms)?;
        if self.revoked.contains_key(&grant.grant_id) {
            return Err(GrantError::Refused(FailureCode::GrantRevoked));
        }
        if self
            .grants
            .get(&grant.grant_id)
            .is_some_and(|held| held != grant)
        {
            return Err(GrantError::IdReused);
        }
        // An identical grant inserted again passes the same checks as a new one, so a
        // repeat after expiry, an epoch change or with the capability off is refused.
        let refuse = |code| Err(GrantError::Refused(code));
        if !ctx.capability_enabled {
            return refuse(FailureCode::CapabilityOff);
        }
        if grant.tenant_id != ctx.tenant_id {
            return refuse(FailureCode::WrongTenant);
        }
        if grant.principal_id != ctx.principal_id {
            return refuse(FailureCode::WrongPrincipal);
        }
        if grant.device_id != ctx.device_id {
            return refuse(FailureCode::WrongDevice);
        }
        if !resource_on_device(&grant.resource, &ctx.device_id) {
            return refuse(FailureCode::WrongResource);
        }
        let owner = FolderOwner {
            tenant_id: grant.tenant_id.clone(),
            principal_id: grant.principal_id.clone(),
        };
        if is_folder_resource(grant.resource.as_str(), false)
            && !FolderId::of_resource(&grant.resource)
                .is_some_and(|id| self.folders.owned_by(&id, &owner))
        {
            return refuse(FailureCode::WrongResource);
        }
        if ctx.now_ms >= grant.expires_at_ms {
            return refuse(FailureCode::GrantExpired);
        }
        if grant.policy_epoch != ctx.policy_epoch {
            return refuse(FailureCode::StalePolicyEpoch);
        }
        if grant.lease_generation != self.leases.current(&grant.resource) {
            return refuse(FailureCode::StaleGeneration);
        }
        Ok(())
    }

    /// When the held grant `id` expires, on the broker's clock.
    pub fn expires_at_ms(&self, id: &GrantId) -> Option<u64> {
        self.grants.get(id).map(|g| g.expires_at_ms)
    }

    /// Revokes a grant. The id stays revoked even if it was not held, so a grant that
    /// arrives after its revocation is refused, until a grant with that id has expired
    /// anyway. Returns whether it was held. The revocation holds at once; with a journal it
    /// is recorded, and a failed write refuses every command until a compaction.
    pub fn revoke(&mut self, id: &GrantId) -> bool {
        if !self.revoked.contains_key(id) {
            let keep = self.grants.get(id).map_or(UNRESOLVED, |g| g.expires_at_ms);
            self.revoked.insert(id.clone(), keep);
            self.record(JournalRecord::Revoked {
                grant_id: id.clone(),
                keep_until_ms: keep,
            });
        }
        self.grants.remove(id).is_some()
    }

    /// Revokes every grant of a session. Returns how many were held.
    pub fn revoke_session(&mut self, session: &SessionId) -> usize {
        self.revoke_where(|g| g.session_id == *session)
    }

    /// Revokes every grant of an agent. Returns how many were held.
    pub fn revoke_agent(&mut self, agent: &AgentId) -> usize {
        self.revoke_where(|g| g.agent_id == *agent)
    }

    /// Revokes every grant. Returns how many were held.
    pub fn revoke_all(&mut self) -> usize {
        self.revoke_where(|_| true)
    }

    fn revoke_where(&mut self, pick: impl Fn(&Grant) -> bool) -> usize {
        let ids: Vec<GrantId> = self
            .grants
            .values()
            .filter(|g| pick(g))
            .map(|g| g.grant_id.clone())
            .collect();
        for id in &ids {
            self.revoke(id);
        }
        ids.len()
    }

    /// Advances the lease generation of `resource`, fencing every grant and queued command
    /// issued under an earlier one. Returns the new generation.
    pub fn fence(&mut self, resource: &ResourceRef) -> u64 {
        let generation = self.leases.fence(resource);
        self.record(JournalRecord::Fenced {
            resource: resource.clone(),
            generation,
        });
        generation
    }

    /// The current lease generation of `resource`.
    pub fn generation(&self, resource: &ResourceRef) -> u64 {
        self.leases.current(resource)
    }

    /// Adopts the installation's lease generation the Gateway reported, on attach or in a
    /// fence: from now on every resource is at least at it, so grants and commands issued
    /// under an earlier one are stale. It only goes up: a lower generation is refused and
    /// changes nothing. It is not journaled; the Gateway reports it again on every attach,
    /// and a store opened afresh starts from the generations its journal kept.
    pub fn adopt_generation(&mut self, generation: u64) -> Result<(), GenerationWentBack> {
        self.leases.adopt(generation)
    }

    /// The installation's lease generation last adopted, 0 before any.
    pub fn installation_generation(&self) -> u64 {
        self.leases.installation()
    }

    /// Checks that `cmd` is authorised right now. It trusts the command's mode to match its
    /// action: the action table refuses a control action under observe access
    /// (`wrong_mode`) before this check, and no provider may run without it.
    ///
    /// It checks: the capability is on, the command obeys the envelope rules again
    /// (including a deadline window over 0 and at most 120 s), its grant is held,
    /// unrevoked and unexpired, every bound field matches exactly, the grant's mode covers
    /// the command's (see [`mode_covers`]), the target resolves inside the granted resource,
    /// the policy epoch and the lease generation are the current ones, and the local
    /// deadline has not passed. The first failing check gives the code.
    pub fn check(
        &self,
        cmd: &CommandEnvelope,
        ctx: &AuthorityContext,
    ) -> Result<&Grant, FailureCode> {
        use FailureCode as F;
        if !ctx.capability_enabled {
            return Err(F::CapabilityOff);
        }
        // A command built in code never passed the parser, so its window is checked here.
        cmd.check().map_err(|e| e.code)?;
        if self.revoked.contains_key(&cmd.grant_id) {
            return Err(F::GrantRevoked);
        }
        let grant = self.grants.get(&cmd.grant_id).ok_or(F::GrantUnknown)?;
        if ctx.now_ms >= grant.expires_at_ms {
            return Err(F::GrantExpired);
        }
        let checks = [
            (
                grant.tenant_id == ctx.tenant_id && cmd.tenant_id == ctx.tenant_id,
                F::WrongTenant,
            ),
            (
                grant.principal_id == ctx.principal_id && cmd.principal_id == ctx.principal_id,
                F::WrongPrincipal,
            ),
            (
                grant.device_id == ctx.device_id && cmd.device_id == ctx.device_id,
                F::WrongDevice,
            ),
            (cmd.agent_id == grant.agent_id, F::WrongAgent),
            (cmd.session_id == grant.session_id, F::WrongSession),
            (mode_covers(grant.mode, cmd.mode), F::WrongMode),
            (cmd.resource == grant.resource, F::WrongResource),
            (
                ctx.target
                    .inside(&cmd.target_id, &grant.resource, &ctx.device_id),
                F::WrongResource,
            ),
            (grant.actions.contains(&cmd.action), F::ActionNotGranted),
            (
                grant.policy_epoch == ctx.policy_epoch && cmd.policy_epoch == grant.policy_epoch,
                F::StalePolicyEpoch,
            ),
            (
                grant.lease_generation == self.leases.current(&grant.resource)
                    && cmd.lease_generation == grant.lease_generation,
                F::StaleGeneration,
            ),
            (
                ctx.now_ms <= cmd.local_deadline_ms(ctx.received_at_ms),
                F::DeadlineExceeded,
            ),
        ];
        match checks.into_iter().find(|(ok, _)| !ok) {
            Some((_, code)) => Err(code),
            None => Ok(grant),
        }
    }

    /// Runs `effect` only if [`GrantStore::check`] passes with `ctx`, immediately before
    /// the call. `ctx` must be built at this moment, after any queueing, approval or
    /// resume, never carried over from dispatch. A refusal never calls `effect`.
    ///
    /// Crate-private: it skips the stop lanes, so callers outside this crate use
    /// [`crate::execute_guarded`].
    pub(crate) fn execute<T>(
        &self,
        cmd: &CommandEnvelope,
        ctx: &AuthorityContext,
        effect: impl FnOnce(&Grant) -> T,
    ) -> Result<T, FailureCode> {
        let grant = self.check(cmd, ctx)?;
        Ok(effect(grant))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fixtures::{command, context, grant, NOW};
    use std::cell::Cell;

    fn store() -> GrantStore {
        let mut s = GrantStore::new();
        s.insert_fresh(grant(), &context()).unwrap();
        s
    }

    /// Runs the command through `execute` and reports whether the effect was called.
    fn run(
        s: &GrantStore,
        cmd: &CommandEnvelope,
        ctx: &AuthorityContext,
    ) -> (Result<(), FailureCode>, bool) {
        let called = Cell::new(false);
        let r = s.execute(cmd, ctx, |_| called.set(true));
        (r, called.get())
    }

    #[test]
    fn happy_path_runs_the_effect_once() {
        let s = store();
        let calls = Cell::new(0);
        let out = s.execute(&command(), &context(), |g| {
            calls.set(calls.get() + 1);
            g.grant_id.to_string()
        });
        assert_eq!(out, Ok("grant-1".to_string()));
        assert_eq!(calls.get(), 1);
    }

    #[test]
    fn each_bound_field_mismatch_has_its_own_code() {
        let s = store();
        type Case = (
            FailureCode,
            Box<dyn Fn(&mut CommandEnvelope, &mut AuthorityContext)>,
        );
        let cases: Vec<Case> = vec![
            (
                FailureCode::WrongTenant,
                Box::new(|c, _| c.tenant_id = TenantId::new("ws-2").unwrap()),
            ),
            (
                FailureCode::WrongTenant,
                Box::new(|_, x| x.tenant_id = TenantId::new("ws-2").unwrap()),
            ),
            (
                FailureCode::WrongPrincipal,
                Box::new(|c, _| c.principal_id = PrincipalId::new("user-2").unwrap()),
            ),
            (
                FailureCode::WrongPrincipal,
                Box::new(|_, x| x.principal_id = PrincipalId::new("user-2").unwrap()),
            ),
            (
                FailureCode::WrongDevice,
                Box::new(|c, _| c.device_id = DeviceId::new("dev-2").unwrap()),
            ),
            (
                FailureCode::WrongDevice,
                Box::new(|_, x| x.device_id = DeviceId::new("dev-2").unwrap()),
            ),
            (
                FailureCode::WrongAgent,
                Box::new(|c, _| c.agent_id = AgentId::new("agent-2").unwrap()),
            ),
            (
                FailureCode::WrongSession,
                Box::new(|c, _| c.session_id = SessionId::new("sess-2").unwrap()),
            ),
            (
                FailureCode::WrongMode,
                Box::new(|c, _| c.mode.presence = Presence::Background),
            ),
            (
                FailureCode::WrongResource,
                Box::new(|c, _| c.resource = ResourceRef::new("desktop:dev-2").unwrap()),
            ),
            (
                FailureCode::WrongResource,
                Box::new(|c, _| c.target_id = TargetId::new("window:w-2").unwrap()),
            ),
            (
                FailureCode::ActionNotGranted,
                Box::new(|c, _| c.action = ActionName::new("keyboard.type").unwrap()),
            ),
            (
                FailureCode::GrantUnknown,
                Box::new(|c, _| c.grant_id = GrantId::new("grant-9").unwrap()),
            ),
            (
                FailureCode::CapabilityOff,
                Box::new(|_, x| x.capability_enabled = false),
            ),
            (
                FailureCode::DeadlineExceeded,
                Box::new(|c, x| x.now_ms = c.local_deadline_ms(x.received_at_ms) + 1),
            ),
        ];
        for (code, mutate) in cases {
            let (mut cmd, mut ctx) = (command(), context());
            mutate(&mut cmd, &mut ctx);
            assert_eq!(run(&s, &cmd, &ctx), (Err(code), false), "{code}");
        }
    }

    #[test]
    fn a_policy_epoch_or_generation_other_than_current_is_stale_either_way() {
        let s = store();
        for epoch in [6, 8] {
            let mut cmd = command();
            cmd.policy_epoch = epoch;
            assert_eq!(
                run(&s, &cmd, &context()).0,
                Err(FailureCode::StalePolicyEpoch)
            );
            let mut ctx = context();
            ctx.policy_epoch = epoch;
            assert_eq!(
                run(&s, &command(), &ctx).0,
                Err(FailureCode::StalePolicyEpoch)
            );
        }
        let mut newer = command();
        newer.lease_generation = 1;
        assert_eq!(
            run(&s, &newer, &context()).0,
            Err(FailureCode::StaleGeneration)
        );
    }

    #[test]
    fn expired_grant_is_refused_at_and_after_expiry() {
        let s = store();
        let mut ctx = context();
        ctx.now_ms = grant().expires_at_ms;
        let mut cmd = command();
        cmd.deadline_ms = cmd.issued_at_ms + 120_000;
        ctx.received_at_ms = ctx.now_ms;
        assert_eq!(run(&s, &cmd, &ctx), (Err(FailureCode::GrantExpired), false));
        ctx.now_ms -= 1;
        assert_eq!(run(&s, &cmd, &ctx), (Ok(()), true));
    }

    #[test]
    fn revoked_between_dispatch_and_effect_never_runs() {
        let mut s = store();
        let cmd = command();
        assert!(s.check(&cmd, &context()).is_ok(), "valid at dispatch");
        assert!(s.revoke(&cmd.grant_id));
        assert_eq!(
            run(&s, &cmd, &context()),
            (Err(FailureCode::GrantRevoked), false)
        );
    }

    #[test]
    fn expired_between_dispatch_and_effect_never_runs() {
        let s = store();
        let cmd = command();
        assert!(s.check(&cmd, &context()).is_ok());
        let mut later = context();
        later.now_ms = grant().expires_at_ms + 1;
        assert_eq!(
            run(&s, &cmd, &later),
            (Err(FailureCode::GrantExpired), false)
        );
    }

    #[test]
    fn fenced_between_dispatch_and_effect_never_runs() {
        let mut s = store();
        let cmd = command();
        assert!(s.check(&cmd, &context()).is_ok());
        assert_eq!(s.fence(&cmd.resource), 1);
        assert_eq!(
            run(&s, &cmd, &context()),
            (Err(FailureCode::StaleGeneration), false)
        );
        // Even a command claiming the new generation fails: its grant is still the old one.
        let mut claims_new = cmd.clone();
        claims_new.lease_generation = 1;
        assert_eq!(
            run(&s, &claims_new, &context()),
            (Err(FailureCode::StaleGeneration), false)
        );
    }

    #[test]
    fn epoch_moved_between_dispatch_and_effect_never_runs() {
        let s = store();
        let cmd = command();
        assert!(s.check(&cmd, &context()).is_ok());
        let mut moved = context();
        moved.policy_epoch = 8;
        assert_eq!(
            run(&s, &cmd, &moved),
            (Err(FailureCode::StalePolicyEpoch), false)
        );
    }

    #[test]
    fn capability_turned_off_between_dispatch_and_effect_never_runs() {
        let s = store();
        let cmd = command();
        assert!(s.check(&cmd, &context()).is_ok());
        let mut off = context();
        off.capability_enabled = false;
        assert_eq!(
            run(&s, &cmd, &off),
            (Err(FailureCode::CapabilityOff), false)
        );
    }

    #[test]
    fn revocation_is_permanent_and_precedes_arrival() {
        let mut s = GrantStore::new();
        assert!(!s.revoke(&grant().grant_id), "not held yet");
        assert_eq!(
            s.insert_fresh(grant(), &context()),
            Err(GrantError::Refused(FailureCode::GrantRevoked))
        );
        assert_eq!(
            run(&s, &command(), &context()).0,
            Err(FailureCode::GrantRevoked)
        );
    }

    #[test]
    fn bulk_revocation_by_session_agent_and_all() {
        let mut s = store();
        let mut other = grant();
        other.grant_id = GrantId::new("grant-2").unwrap();
        other.session_id = SessionId::new("sess-2").unwrap();
        s.insert_fresh(other.clone(), &context()).unwrap();
        assert_eq!(s.revoke_session(&grant().session_id), 1);
        assert!(s.check(&command(), &context()).is_err());
        assert_eq!(s.revoke_agent(&AgentId::new("agent-9").unwrap()), 0);
        assert_eq!(s.revoke_all(), 1);
        let mut cmd2 = command();
        cmd2.grant_id = other.grant_id;
        cmd2.session_id = other.session_id;
        assert_eq!(run(&s, &cmd2, &context()).0, Err(FailureCode::GrantRevoked));
    }

    #[test]
    fn insert_refuses_grants_not_valid_here_and_now() {
        type Case = (GrantError, Box<dyn Fn(&mut Grant, &mut AuthorityContext)>);
        let cases: Vec<Case> = vec![
            (
                GrantError::Invalid("no actions"),
                Box::new(|g, _| g.actions.clear()),
            ),
            (
                GrantError::Invalid("expiry not after issue time"),
                Box::new(|g, _| g.expires_at_ms = g.issued_at_ms),
            ),
            (
                GrantError::Invalid("lifetime too short"),
                Box::new(|g, _| g.expires_at_ms = g.issued_at_ms + MIN_GRANT_DURATION_MS - 1),
            ),
            (
                GrantError::Invalid("lifetime too long"),
                Box::new(|g, _| g.expires_at_ms = g.issued_at_ms + MAX_FOREGROUND_CONTROL_MS + 1),
            ),
            (
                GrantError::Invalid("lifetime too long"),
                Box::new(|g, _| {
                    g.mode.access = Access::Observe;
                    g.expires_at_ms = g.issued_at_ms + MAX_GRANT_DURATION_MS + 1
                }),
            ),
            (
                GrantError::Invalid("lifetime too long"),
                Box::new(|g, x| {
                    // Stamped in the future: the span looks fine, the time left does not.
                    g.issued_at_ms = x.now_ms + MAX_FOREGROUND_CONTROL_MS;
                    g.expires_at_ms = g.issued_at_ms + MIN_GRANT_DURATION_MS;
                }),
            ),
            (
                GrantError::Invalid("clipboard actions mixed with others"),
                Box::new(|g, _| {
                    g.actions.insert(ActionName::new("clipboard.read").unwrap());
                }),
            ),
            (
                GrantError::Refused(FailureCode::CapabilityOff),
                Box::new(|_, x| x.capability_enabled = false),
            ),
            (
                GrantError::Refused(FailureCode::WrongTenant),
                Box::new(|g, _| g.tenant_id = TenantId::new("ws-2").unwrap()),
            ),
            (
                GrantError::Refused(FailureCode::WrongPrincipal),
                Box::new(|g, _| g.principal_id = PrincipalId::new("user-2").unwrap()),
            ),
            (
                GrantError::Refused(FailureCode::WrongDevice),
                Box::new(|g, _| g.device_id = DeviceId::new("dev-2").unwrap()),
            ),
            (
                GrantError::Refused(FailureCode::GrantExpired),
                Box::new(|g, x| x.now_ms = g.expires_at_ms),
            ),
            (
                GrantError::Refused(FailureCode::StalePolicyEpoch),
                Box::new(|g, _| g.policy_epoch = 6),
            ),
            (
                GrantError::Refused(FailureCode::StaleGeneration),
                Box::new(|g, _| g.lease_generation = 1),
            ),
        ];
        for (want, mutate) in cases {
            let (mut g, mut ctx) = (grant(), context());
            mutate(&mut g, &mut ctx);
            assert_eq!(GrantStore::new().insert_fresh(g, &ctx), Err(want), "{want}");
        }
    }

    #[test]
    fn insert_is_idempotent_and_refuses_a_reused_id() {
        let mut s = store();
        assert_eq!(s.insert_fresh(grant(), &context()), Ok(()));
        // A repeat is checked like a new grant.
        let mut off = context();
        off.capability_enabled = false;
        assert_eq!(
            s.insert_fresh(grant(), &off),
            Err(GrantError::Refused(FailureCode::CapabilityOff))
        );
        let mut late = context();
        late.now_ms = grant().expires_at_ms;
        assert!(s.insert_fresh(grant(), &late).is_err());
        let mut moved = context();
        moved.policy_epoch += 1;
        assert_eq!(
            s.insert_fresh(grant(), &moved),
            Err(GrantError::Refused(FailureCode::StalePolicyEpoch))
        );
        let mut changed = grant();
        changed.expires_at_ms = NOW + 120_000;
        assert_eq!(
            s.insert_fresh(changed, &context()),
            Err(GrantError::IdReused)
        );
        s.fence(&grant().resource);
        assert_eq!(
            s.insert_fresh(grant(), &context()),
            Err(GrantError::Refused(FailureCode::StaleGeneration))
        );
    }

    #[test]
    fn a_command_whose_window_breaks_the_envelope_rules_is_refused() {
        let s = store();
        for deadline in [
            command().issued_at_ms + 120_001,
            u64::MAX,
            command().issued_at_ms,
            command().issued_at_ms - 1,
        ] {
            let mut cmd = command();
            cmd.deadline_ms = deadline;
            assert_eq!(
                run(&s, &cmd, &context()),
                (Err(FailureCode::InvalidCommand), false),
                "{deadline}"
            );
        }
    }

    #[test]
    fn the_gateway_generation_is_adopted_and_never_goes_back() {
        let mut s = GrantStore::new();
        // The Gateway's installation is at generation 3: a grant made there is accepted.
        assert_eq!(s.adopt_generation(3), Ok(()));
        let mut current = grant();
        current.lease_generation = 3;
        assert_eq!(s.insert_fresh(current.clone(), &context()), Ok(()));
        // A grant from an earlier generation is stale.
        let mut stale = grant();
        stale.grant_id = GrantId::new("grant-stale").unwrap();
        stale.lease_generation = 2;
        assert_eq!(
            s.insert_fresh(stale, &context()),
            Err(GrantError::Refused(FailureCode::StaleGeneration))
        );
        // A lower generation, from an attach or a fence, is refused and changes nothing.
        assert_eq!(
            s.adopt_generation(2),
            Err(GenerationWentBack {
                current: 3,
                reported: 2
            })
        );
        assert_eq!(s.installation_generation(), 3);
        assert_eq!(s.generation(&current.resource), 3);
        // A fence from the Gateway moves past every grant made before it.
        assert_eq!(s.adopt_generation(4), Ok(()));
        assert_eq!(
            s.insert_fresh(current, &context()),
            Err(GrantError::Refused(FailureCode::StaleGeneration))
        );
    }

    #[test]
    fn a_grant_issued_before_a_fence_is_refused_on_insert() {
        let mut s = GrantStore::new();
        s.fence(&grant().resource);
        assert_eq!(
            s.insert_fresh(grant(), &context()),
            Err(GrantError::Refused(FailureCode::StaleGeneration))
        );
        let mut current = grant();
        current.lease_generation = s.generation(&current.resource);
        assert_eq!(s.insert_fresh(current, &context()), Ok(()));
    }

    #[test]
    fn a_control_grant_covers_the_observe_actions_it_lists_and_not_the_reverse() {
        let s = store();
        let mut observe = command();
        observe.mode.access = Access::Observe;
        observe.action = ActionName::new("screen.capture").unwrap();
        assert_eq!(run(&s, &observe, &context()), (Ok(()), true));

        let mut s = GrantStore::new();
        let mut watch = grant();
        watch.mode.access = Access::Observe;
        s.insert_fresh(watch, &context()).unwrap();
        assert_eq!(
            run(&s, &command(), &context()),
            (Err(FailureCode::WrongMode), false)
        );
        assert!(!mode_covers(
            Mode {
                access: Access::Control,
                presence: Presence::Foreground
            },
            Mode {
                access: Access::Observe,
                presence: Presence::Background
            }
        ));
    }

    #[test]
    fn a_clipboard_only_grant_is_held_next_to_a_control_grant() {
        let mut s = store();
        let mut clip = grant();
        clip.grant_id = GrantId::new("grant-clip").unwrap();
        clip.actions = BTreeSet::from([
            ActionName::new("clipboard.read").unwrap(),
            ActionName::new("clipboard.write").unwrap(),
        ]);
        s.insert_fresh(clip, &context()).unwrap();
        let mut read = command();
        read.grant_id = GrantId::new("grant-clip").unwrap();
        read.action = ActionName::new("clipboard.read").unwrap();
        assert_eq!(run(&s, &read, &context()), (Ok(()), true));
        // Each command needs a grant that lists its action.
        let mut via_control = read.clone();
        via_control.grant_id = grant().grant_id;
        assert_eq!(
            run(&s, &via_control, &context()),
            (Err(FailureCode::ActionNotGranted), false)
        );
    }

    #[test]
    fn the_target_must_resolve_inside_the_granted_resource() {
        let mut s = GrantStore::new();
        let mut app = grant();
        app.resource = ResourceRef::new("app:com.example.editor").unwrap();
        s.insert_fresh(app.clone(), &context()).unwrap();
        let mut cmd = command();
        cmd.resource = app.resource.clone();
        cmd.target_id = TargetId::new("window:w-1").unwrap();
        let at = |resolved: Resolved| {
            let mut ctx = context();
            ctx.target = TargetState {
                target_id: TargetId::new("window:w-1").unwrap(),
                resolved,
            };
            ctx
        };
        let editor = Resolved::Window {
            app_id: "com.example.editor".into(),
        };
        assert_eq!(run(&s, &cmd, &at(editor.clone())), (Ok(()), true));
        for outside in [
            Resolved::Window {
                app_id: "com.example.browser".into(),
            },
            Resolved::Missing,
            Resolved::Screen,
            Resolved::Display,
        ] {
            assert_eq!(
                run(&s, &cmd, &at(outside.clone())),
                (Err(FailureCode::WrongResource), false),
                "{outside:?}"
            );
        }
        // A resolution made for another target never stands in for this one.
        let mut other = at(editor);
        other.target.target_id = TargetId::new("window:w-2").unwrap();
        assert_eq!(
            run(&s, &cmd, &other),
            (Err(FailureCode::WrongResource), false)
        );
        // The whole desktop covers any existing target on this device only.
        let s = store();
        for (id, resolved) in [
            ("screen", Resolved::Screen),
            ("display:1", Resolved::Display),
            (
                "window:w-9",
                Resolved::Window {
                    app_id: "any".into(),
                },
            ),
        ] {
            let mut cmd = command();
            cmd.target_id = TargetId::new(id).unwrap();
            let mut ctx = context();
            ctx.target = TargetState {
                target_id: cmd.target_id.clone(),
                resolved,
            };
            assert_eq!(run(&s, &cmd, &ctx), (Ok(()), true), "{id}");
        }
        let mut cmd = command();
        cmd.target_id = TargetId::new("display:").unwrap();
        let mut ctx = context();
        ctx.target = TargetState {
            target_id: cmd.target_id.clone(),
            resolved: Resolved::Display,
        };
        assert_eq!(run(&s, &cmd, &ctx).0, Err(FailureCode::WrongResource));
    }

    #[test]
    fn the_deadline_is_local_receive_time_plus_the_window() {
        let s = store();
        let mut cmd = command();
        // A Gateway clock far ahead of the device's changes nothing.
        cmd.issued_at_ms += 10_000_000;
        cmd.deadline_ms += 10_000_000;
        let mut ctx = context();
        assert_eq!(run(&s, &cmd, &ctx), (Ok(()), true));
        ctx.now_ms = cmd.local_deadline_ms(ctx.received_at_ms) + 1;
        assert_eq!(run(&s, &cmd, &ctx).0, Err(FailureCode::DeadlineExceeded));
    }

    #[test]
    fn a_grant_for_another_device_or_an_empty_app_is_refused_at_insert() {
        for resource in ["desktop:dev-2", "app:", "folder:reports"] {
            let mut g = grant();
            g.resource = ResourceRef::new(resource).unwrap();
            assert_eq!(
                GrantStore::new().insert_fresh(g, &context()),
                Err(GrantError::Refused(FailureCode::WrongResource)),
                "{resource}"
            );
        }
    }

    #[test]
    fn a_missing_target_under_the_whole_desktop_is_refused() {
        let s = store();
        let mut ctx = context();
        ctx.target.resolved = Resolved::Missing;
        assert_eq!(
            run(&s, &command(), &ctx),
            (Err(FailureCode::WrongResource), false)
        );
    }

    #[test]
    fn a_screen_or_display_is_never_inside_an_app() {
        let mut s = GrantStore::new();
        let mut app = grant();
        app.resource = ResourceRef::new("app:com.example.editor").unwrap();
        s.insert_fresh(app.clone(), &context()).unwrap();
        for (id, resolved) in [
            ("screen", Resolved::Screen),
            ("display:1", Resolved::Display),
        ] {
            let mut cmd = command();
            cmd.resource = app.resource.clone();
            cmd.target_id = TargetId::new(id).unwrap();
            let mut ctx = context();
            ctx.target = TargetState {
                target_id: cmd.target_id.clone(),
                resolved,
            };
            assert_eq!(
                run(&s, &cmd, &ctx),
                (Err(FailureCode::WrongResource), false),
                "{id}"
            );
        }
    }
}
