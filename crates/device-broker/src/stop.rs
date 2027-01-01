//! The independent local stop lane.

use crate::grants::{AuthorityContext, Grant, GrantStore, TargetState};
use crate::journal::{JournalLink, JournalRecord, LaneScope, PersistedLane};
use crate::policy::PolicyPass;
use dewee_device_protocol::{params_digest, CommandEnvelope, FailureCode, TargetId};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

/// Source of lane ids, unique within the process.
static NEXT_LANE_ID: AtomicU64 = AtomicU64::new(1);

/// Orders stops and consents within the process: every stop takes the next mark, and a
/// consent records the latest mark when it is minted, so a consent minted after a stop is
/// known to be after it.
static STOP_CLOCK: AtomicU64 = AtomicU64::new(0);

/// The latest stop mark. A consent minted now records it.
pub(crate) fn stop_clock() -> u64 {
    STOP_CLOCK.load(Ordering::SeqCst)
}

/// Moves the stop clock to at least `mark`, a mark saved before a restart, so every stop
/// and consent from now on is later than it.
pub(crate) fn restore_stop_clock(mark: u64) {
    STOP_CLOCK.fetch_max(mark, Ordering::SeqCst);
}

/// Where a stop lane stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LaneState {
    /// Dispatch allowed (subject to every other check).
    Running,
    /// Nothing dispatches until a trusted local resume.
    Paused,
    /// Nothing dispatches on this lane. Only a grant the person consented to on this device
    /// after the latest stop reopens it, and never the device lane.
    Stopped,
}

const RUNNING: u64 = 0;
const PAUSED: u64 = 1;
const STOPPED: u64 = 2;
const STATE_MASK: u64 = 0b11;

fn unpack(word: u64) -> (LaneState, u64) {
    let state = match word & STATE_MASK {
        RUNNING => LaneState::Running,
        PAUSED => LaneState::Paused,
        _ => LaneState::Stopped,
    };
    (state, word >> 2)
}

fn pack(state: u64, epoch: u64) -> u64 {
    (epoch << 2) | state
}

/// Proof that a command was admitted on one lane while it was running, at a given lane
/// epoch. It is valid only on the lane that issued it, and any pause, resume or stop since
/// then invalidates it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LaneTicket {
    lane: u64,
    word: u64,
}

/// PROPOSAL: a local stop latch for one scope: the whole device, a session, an agent or a
/// resource. The broker holds one per scope it can stop independently.
///
/// It is a single atomic word: [`StopLane::stop`] does no I/O, takes no lock and never
/// waits on the network, so it works offline and while a dispatch is in progress.
/// After `stop`, no admitted or new command passes [`StopLane::check`]. Stop prevents
/// further dispatch; it does not undo effects that already ran, and releasing held input
/// belongs to the provider, which this crate does not include.
///
/// No public operation clears a stop, so neither an agent nor a remote message can restart
/// a stopped lane. In a [`crate::GrantStore`] only a grant whose consent the person gave
/// on this device after the latest stop reopens it, in place (see
/// [`crate::GrantStore::insert`]): every handle to the lane keeps stopping the
/// live lane, and a command admitted before the stop stays refused as stopped. The device
/// lane is never reopened.
///
/// Pause is separate: [`StopLane::resume`] clears it, and it must be called only from the
/// trusted local UI, never from the relay or an agent. Resuming advances the lane
/// epoch, so commands admitted before the pause never run after it; they must be admitted
/// again, ask policy again and pass every lane and grant check again: a policy pass
/// carries the admission it was decided under (see [`execute_guarded`]).
#[derive(Debug)]
pub struct StopLane {
    id: u64,
    word: AtomicU64,
    /// The mark of the latest stop; 0 until the first one. It is set before the lane
    /// changes state, so whoever sees a stopped state also sees at least its mark.
    stopped_at: AtomicU64,
    /// The lane epoch the latest stop moved to, written before the state changes, so a
    /// ticket from before it is reported as stopped rather than paused, also once the lane
    /// is reopened.
    stopped_epoch: AtomicU64,
    /// Where a store with a journal records this lane's changes. A failed write poisons
    /// the journal, and the store then refuses every command.
    journal: Option<(Arc<JournalLink>, LaneScope)>,
}

impl Default for StopLane {
    fn default() -> Self {
        Self {
            id: NEXT_LANE_ID.fetch_add(1, Ordering::Relaxed),
            word: AtomicU64::new(pack(RUNNING, 0)),
            stopped_at: AtomicU64::new(0),
            stopped_epoch: AtomicU64::new(0),
            journal: None,
        }
    }
}

impl StopLane {
    /// A running lane with its own id.
    pub fn new() -> Self {
        Self::default()
    }

    /// A lane of a store with a journal, in `state` with its latest stop at `mark`. Its
    /// changes are recorded under `scope`.
    pub(crate) fn journaled(
        link: Arc<JournalLink>,
        scope: LaneScope,
        state: LaneState,
        mark: u64,
    ) -> Self {
        let state = match state {
            LaneState::Running => RUNNING,
            LaneState::Paused => PAUSED,
            LaneState::Stopped => STOPPED,
        };
        restore_stop_clock(mark);
        Self {
            word: AtomicU64::new(pack(state, 0)),
            stopped_at: AtomicU64::new(mark),
            journal: Some((link, scope)),
            ..Self::default()
        }
    }

    /// The mark of the latest stop; 0 if it never stopped.
    pub(crate) fn stop_mark(&self) -> u64 {
        self.stopped_at.load(Ordering::SeqCst)
    }

    /// True when the lane is stopped and its latest stop came no later than `clock`.
    pub(crate) fn stopped_by(&self, clock: u64) -> bool {
        let mark = self.stop_mark();
        self.state() == LaneState::Stopped && mark != 0 && mark <= clock
    }

    /// Records the lane's state in the store's journal, if it has one. The change already
    /// holds in memory; a write that fails poisons the journal. The state is read under the
    /// journal's write lock, so the last record of the lane is its latest state.
    ///
    /// Recording after the change is safe for every change, not only the ones that block:
    /// - a stop or pause blocks at once, before any write could;
    /// - a reopen or resume lets commands run again, but if its record fails the journal is
    ///   poisoned, and every command is refused until a compaction writes the running state.
    ///   A restart before then loads the older, stopped or paused, record: a lost record of
    ///   a reopen or resume only makes the next load stricter. The revocations a reopen
    ///   depends on are recorded before it (see [`crate::GrantStore::insert`]).
    fn record(&self) {
        if let Some((link, scope)) = &self.journal {
            // A failure is kept in the link, which refuses every later command.
            let _ = link.append_with(|| self.persisted(scope.clone()));
        }
    }

    /// The record of this lane's current state under `scope`.
    pub(crate) fn persisted(&self, scope: LaneScope) -> JournalRecord {
        let state = match self.state() {
            LaneState::Running => PersistedLane::Running,
            LaneState::Paused => PersistedLane::Paused,
            LaneState::Stopped => PersistedLane::Stopped,
        };
        JournalRecord::Lane {
            lane: scope,
            state,
            mark: self.stop_mark(),
        }
    }

    /// The current state.
    pub fn state(&self) -> LaneState {
        unpack(self.word.load(Ordering::SeqCst)).0
    }

    /// Stops the lane. Works in every state. Every stop, even of a stopped lane, takes a
    /// new mark and advances the epoch, so a consent minted before the latest stop cannot
    /// reopen the lane.
    pub fn stop(&self) {
        self.stop_then(|| {});
    }

    /// [`StopLane::stop`], running `then` once the lane is stopped and before the stop is
    /// recorded, so what must follow it at once does not wait for the disk.
    pub fn stop_then(&self, then: impl FnOnce()) {
        // The mark first: a reopen that sees the state this stop sets also sees its mark.
        let mark = STOP_CLOCK.fetch_add(1, Ordering::SeqCst) + 1;
        self.stopped_at.fetch_max(mark, Ordering::SeqCst);
        let mut word = self.word.load(Ordering::SeqCst);
        loop {
            let epoch = unpack(word).1.wrapping_add(1);
            // The stop's epoch before the state, so a command that sees the lane changed
            // since its admission is told `stopped`, never `paused`. If another change wins
            // the race, the next try records a later epoch; a stop always lands.
            self.stopped_epoch.fetch_max(epoch, Ordering::SeqCst);
            match self.word.compare_exchange_weak(
                word,
                pack(STOPPED, epoch),
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => break,
                Err(current) => word = current,
            }
        }
        then();
        // Dispatch is already refused; the record only makes the stop outlive a restart.
        self.record();
    }

    /// Reopens the lane, at a new epoch, when it is stopped and its latest stop came no
    /// later than `clock`, the stop mark a consent recorded when it was minted. Returns
    /// whether it reopened. A stop racing with it either lands first and is seen, or lands
    /// after and stops the reopened lane.
    pub(crate) fn reopen_if_stopped_by(&self, clock: u64) -> bool {
        let mut word = self.word.load(Ordering::SeqCst);
        loop {
            let (state, epoch) = unpack(word);
            if state != LaneState::Stopped {
                return false;
            }
            let mark = self.stopped_at.load(Ordering::SeqCst);
            if mark == 0 || mark > clock {
                return false;
            }
            match self.word.compare_exchange_weak(
                word,
                pack(RUNNING, epoch.wrapping_add(1)),
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => {
                    self.record();
                    return true;
                }
                Err(current) => word = current,
            }
        }
    }

    /// Pauses a running lane. Returns whether it changed.
    pub fn pause(&self) -> bool {
        let changed = self.transition(|state| (state == LaneState::Running).then_some(PAUSED));
        if changed {
            self.record();
        }
        changed
    }

    /// Resumes a paused lane. Returns whether it changed; a stopped lane never resumes.
    /// Trusted local UI only.
    pub fn resume(&self) -> bool {
        let changed = self.transition(|state| (state == LaneState::Paused).then_some(RUNNING));
        if changed {
            self.record();
        }
        changed
    }

    /// Admits a command now. Fails with [`FailureCode::Stopped`] or
    /// [`FailureCode::Paused`] unless the lane is running.
    pub fn admit(&self) -> Result<LaneTicket, FailureCode> {
        let word = self.word.load(Ordering::SeqCst);
        Self::gate(word)?;
        Ok(LaneTicket {
            lane: self.id,
            word,
        })
    }

    /// Checks that `ticket` was issued by this lane and that the lane is still running at
    /// the epoch it was admitted under. A ticket from another lane is refused as stopped.
    pub fn check(&self, ticket: LaneTicket) -> Result<(), FailureCode> {
        if ticket.lane != self.id {
            return Err(FailureCode::Stopped);
        }
        let word = self.word.load(Ordering::SeqCst);
        Self::gate(word)?;
        if word != ticket.word {
            // Stopped and reopened, or paused and resumed, since admission.
            let stopped_since = self.stopped_epoch.load(Ordering::SeqCst) > unpack(ticket.word).1;
            return Err(if stopped_since {
                FailureCode::Stopped
            } else {
                FailureCode::Paused
            });
        }
        Ok(())
    }

    fn gate(word: u64) -> Result<(), FailureCode> {
        match unpack(word).0 {
            LaneState::Running => Ok(()),
            LaneState::Paused => Err(FailureCode::Paused),
            LaneState::Stopped => Err(FailureCode::Stopped),
        }
    }

    /// Applies `next` atomically; every change advances the epoch.
    fn transition(&self, next: impl Fn(LaneState) -> Option<u64>) -> bool {
        let mut word = self.word.load(Ordering::SeqCst);
        loop {
            let (state, epoch) = unpack(word);
            let Some(target) = next(state) else {
                return false;
            };
            let new = pack(target, epoch.wrapping_add(1));
            match self
                .word
                .compare_exchange_weak(word, new, Ordering::SeqCst, Ordering::SeqCst)
            {
                Ok(_) => return true,
                Err(current) => word = current,
            }
        }
    }
}

/// Resolves a target against the desktop as it is now. The provider implements it; the
/// broker calls it again immediately before the effect.
pub trait ResolveTarget {
    /// What `target` is right now.
    fn resolve(&self, target: &TargetId) -> TargetState;
}

/// The tickets a command was admitted with, on the store's device lane and on the lanes
/// of its session, agent and resource. Only [`GrantStore::admit`] makes one.
///
/// It records the epoch of each lane at admission, so a stop, or a pause and resume, after
/// it refuses the command. It is not tied to one command: the guarded path checks the
/// lanes of the command it runs against these tickets. [`GrantStore::decide`] puts it in the
/// [`PolicyPass`], so the effect runs under the admission policy decided for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Admission {
    pub(crate) device: LaneTicket,
    pub(crate) session: LaneTicket,
    pub(crate) agent: LaneTicket,
    pub(crate) resource: LaneTicket,
}

/// The lanes one command was admitted on, held so that another thread can ask whether they
/// still run, immediately before an effect, without the store. Only
/// [`crate::GrantStore::admitted_lanes`] makes one.
#[derive(Debug, Clone)]
pub struct AdmittedLanes {
    pub(crate) lanes: [(Arc<StopLane>, LaneTicket); 4],
}

impl AdmittedLanes {
    /// `stopped` or `paused` once any of the lanes no longer runs at the epoch the command
    /// was admitted under. It takes no lock and does no I/O.
    pub fn check(&self) -> Result<(), FailureCode> {
        self.lanes
            .iter()
            .try_for_each(|(lane, ticket)| lane.check(*ticket))
    }
}

/// Runs `effect` for `cmd` only if, immediately before the call:
///
/// - `pass` is policy's decision for this exact request: the same command, workspace,
///   agent, device, resource, action and parameters digest (recomputed from the command's
///   `args`), under the command's policy epoch;
/// - an approval the command carries was given for these exact `args`
///   ([`CommandEnvelope::verify_approval`]), else `approval_mismatch`;
/// - the device, session, agent and resource lanes are still running at the epochs of the
///   admission `pass` was decided under;
/// - the grant check passes with `ctx`, including the target resolving inside the granted
///   resource as resolved when `ctx` was built;
/// - the target, resolved again through `desktop`, still lies inside that resource;
/// - and, last of all, after that resolution, the lanes are checked again, so a stop that
///   lands at any point before the effect prevents it.
///
/// The lanes belong to the store, so a caller can neither leave one out nor substitute a
/// fresh lane for a stopped one. A refusal never calls `effect`.
///
/// The admission comes only from the pass, so a pass decided before a stop or a pause is
/// refused after it, and a fresh admission cannot be paired with an old pass.
pub fn execute_guarded<T>(
    store: &GrantStore,
    pass: PolicyPass,
    desktop: &dyn ResolveTarget,
    cmd: &CommandEnvelope,
    ctx: &AuthorityContext,
    effect: impl FnOnce(&Grant) -> T,
) -> Result<T, FailureCode> {
    guarded(store, pass, desktop, cmd, ctx, || {}, || {}, effect)
}

/// True when `pass` was decided for exactly this command.
fn pass_matches(pass: &PolicyPass, cmd: &CommandEnvelope) -> bool {
    let r = pass.request();
    r.command_id == cmd.command_id
        && r.workspace == cmd.tenant_id
        && r.agent == cmd.agent_id
        && r.device == cmd.device_id
        && r.resource == cmd.resource
        && r.action == cmd.action
        && pass.policy_epoch() == cmd.policy_epoch
        && r.params_digest == params_digest(&cmd.args)
}

/// [`execute_guarded`] with two test hooks: `between`, after the first lane check and
/// before the grant check, and `resolving`, while the target is resolved again.
#[allow(clippy::too_many_arguments)]
fn guarded<T>(
    store: &GrantStore,
    pass: PolicyPass,
    desktop: &dyn ResolveTarget,
    cmd: &CommandEnvelope,
    ctx: &AuthorityContext,
    between: impl FnOnce(),
    resolving: impl FnOnce(),
    effect: impl FnOnce(&Grant) -> T,
) -> Result<T, FailureCode> {
    let admission = *pass.admission();
    // The lanes first, so a stop in force is reported as `stopped` whatever else is wrong.
    store.lanes_running(cmd, &admission)?;
    if !pass_matches(&pass, cmd) {
        return Err(FailureCode::PolicyDenied);
    }
    cmd.verify_approval()?;
    between();
    store.execute(cmd, ctx, |grant| {
        let now = desktop.resolve(&cmd.target_id);
        resolving();
        if !now.inside(&cmd.target_id, &grant.resource, &ctx.device_id) {
            return Err(FailureCode::WrongResource);
        }
        store.lanes_running(cmd, &admission)?;
        Ok(effect(grant))
    })?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fixtures::{command, context, grant, target, NOW};
    use crate::grants::{
        ConsentError, ConsentScope, ConsentWindow, GrantError, Resolved, CONSENT_TTL_MS,
        MAX_CONSENTS,
    };
    use crate::policy::{
        decide, GovernanceMode, Policy, PolicyLayer, PolicyRequest, Risk, UsedApprovals,
    };
    use dewee_device_protocol::{
        Access, ActionName, AgentId, CommandId, GrantId, Presence, ResourceRef, SessionId,
    };
    use std::cell::{Cell, RefCell};
    use std::collections::BTreeSet;

    /// A desktop whose answer the test can change.
    struct Desktop(RefCell<TargetState>);

    impl Desktop {
        fn steady() -> Self {
            Self(RefCell::new(target()))
        }
    }

    impl ResolveTarget for Desktop {
        fn resolve(&self, _: &TargetId) -> TargetState {
            self.0.borrow().clone()
        }
    }

    fn store() -> GrantStore {
        let mut s = GrantStore::new();
        s.insert_fresh(grant(), &context()).unwrap();
        s
    }

    /// A real policy decision for `cmd`, changed by `edit` before deciding.
    fn pass_with(
        admission: Admission,
        cmd: &CommandEnvelope,
        edit: impl FnOnce(&mut PolicyRequest),
    ) -> PolicyPass {
        let policy = Policy {
            epoch: cmd.policy_epoch,
            layers: vec![PolicyLayer {
                mode: Some(GovernanceMode::Adaptive),
                ..Default::default()
            }],
        };
        let mut req = PolicyRequest {
            command_id: cmd.command_id.clone(),
            workspace: cmd.tenant_id.clone(),
            agent: cmd.agent_id.clone(),
            device: cmd.device_id.clone(),
            resource: cmd.resource.clone(),
            action: cmd.action.clone(),
            risk: Risk::Low,
            params_digest: params_digest(&cmd.args),
            within_session_grant: false,
        };
        edit(&mut req);
        decide(
            &policy,
            &req,
            &admission,
            None,
            &mut UsedApprovals::new(),
            0,
        )
        .unwrap()
    }

    fn pass_for(admission: Admission) -> PolicyPass {
        pass_with(admission, &command(), |_| {})
    }

    /// Runs the fixture command and reports whether the effect was called.
    fn run(s: &GrantStore, admission: Admission) -> (Result<(), FailureCode>, bool) {
        let called = Cell::new(false);
        let r = execute_guarded(
            s,
            pass_for(admission),
            &Desktop::steady(),
            &command(),
            &context(),
            |_| called.set(true),
        );
        (r, called.get())
    }

    /// Runs the fixture command with both hooks.
    fn run_hooked(
        s: &GrantStore,
        between: impl FnOnce(),
        resolving: impl FnOnce(),
    ) -> (Result<(), FailureCode>, bool) {
        let admission = s.admit(&command()).unwrap();
        let called = Cell::new(false);
        let r = guarded(
            s,
            pass_for(admission),
            &Desktop::steady(),
            &command(),
            &context(),
            between,
            resolving,
            |_| called.set(true),
        );
        (r, called.get())
    }

    fn session(s: &GrantStore) -> Arc<StopLane> {
        Arc::clone(s.session_lane(&command().session_id).unwrap())
    }

    #[test]
    fn happy_path_runs_while_running() {
        let s = store();
        let a = s.admit(&command()).unwrap();
        assert_eq!(run(&s, a), (Ok(()), true));
    }

    #[test]
    fn stop_after_admission_prevents_the_effect() {
        let s = store();
        let a = s.admit(&command()).unwrap();
        s.device_lane().stop();
        assert_eq!(run(&s, a), (Err(FailureCode::Stopped), false));
        assert_eq!(s.admit(&command()), Err(FailureCode::Stopped));
    }

    #[test]
    fn a_stop_between_the_lane_check_and_the_grant_check_is_honoured() {
        let s = store();
        assert_eq!(
            run_hooked(&s, || s.device_lane().stop(), || {}),
            (Err(FailureCode::Stopped), false)
        );
        let s = store();
        let lane = session(&s);
        assert_eq!(
            run_hooked(&s, || lane.stop(), || {}),
            (Err(FailureCode::Stopped), false)
        );
    }

    #[test]
    fn a_stop_while_the_target_is_resolved_again_is_honoured() {
        let s = store();
        assert_eq!(
            run_hooked(&s, || {}, || s.device_lane().stop()),
            (Err(FailureCode::Stopped), false)
        );
        let s = store();
        let lane = session(&s);
        assert_eq!(
            run_hooked(&s, || {}, || lane.stop()),
            (Err(FailureCode::Stopped), false)
        );
    }

    #[test]
    fn a_stopped_session_agent_or_resource_lane_cannot_be_left_out() {
        let s = store();
        session(&s).stop();
        assert_eq!(s.admit(&command()), Err(FailureCode::Stopped));
        let stops: [fn(&GrantStore); 2] = [
            |s| s.agent_lane(&command().agent_id).unwrap().stop(),
            |s| s.resource_lane(&command().resource).unwrap().stop(),
        ];
        for stop in stops {
            let s = store();
            let a = s.admit(&command()).unwrap();
            stop(&s);
            assert_eq!(run(&s, a), (Err(FailureCode::Stopped), false));
            assert_eq!(s.admit(&command()), Err(FailureCode::Stopped));
            assert_eq!(s.device_lane().state(), LaneState::Running);
        }
    }

    #[test]
    fn a_grant_consented_before_a_stop_is_refused_whenever_it_arrives() {
        type Lane = fn(&GrantStore) -> Arc<StopLane>;
        let lanes: [(&str, Lane); 4] = [
            ("device", |s| Arc::clone(s.device_lane())),
            ("session", session),
            ("agent", |s| {
                Arc::clone(s.agent_lane(&command().agent_id).unwrap())
            }),
            ("resource", |s| {
                Arc::clone(s.resource_lane(&command().resource).unwrap())
            }),
        ];
        for (what, lane) in lanes {
            let (mut s, w) = windowed();
            let in_flight = s.admit(&command()).unwrap();
            // Consented before the stop, sent by the Gateway only after it.
            let consent = mint(&mut s, &w);
            lane(&s).stop();
            let mut fresh = grant();
            fresh.grant_id = GrantId::new("grant-2").unwrap();
            assert_eq!(
                s.insert(fresh.clone(), &consent, &context()),
                Err(GrantError::Refused(FailureCode::Stopped)),
                "{what}"
            );
            assert_eq!(lane(&s).state(), LaneState::Stopped, "{what}");
            let mut cmd = command();
            cmd.grant_id = fresh.grant_id;
            assert_eq!(s.admit(&cmd), Err(FailureCode::Stopped), "{what}");
            assert_eq!(
                run(&s, in_flight),
                (Err(FailureCode::Stopped), false),
                "{what}"
            );
        }
    }

    /// Admits `cmd` now and runs it under a pass for itself; reports whether the effect ran.
    fn run_cmd(s: &GrantStore, cmd: &CommandEnvelope) -> (Result<(), FailureCode>, bool) {
        let called = Cell::new(false);
        let r = s.admit(cmd).and_then(|admission| {
            execute_guarded(
                s,
                pass_with(admission, cmd, |_| {}),
                &Desktop::steady(),
                cmd,
                &context(),
                |_| called.set(true),
            )
        });
        (r, called.get())
    }

    /// The fixture grant under another id, and a command for it.
    fn second_grant() -> (Grant, CommandEnvelope) {
        let mut g = grant();
        g.grant_id = GrantId::new("grant-2").unwrap();
        let mut cmd = command();
        cmd.grant_id = g.grant_id.clone();
        cmd.command_id = CommandId::new("cmd-2").unwrap();
        (g, cmd)
    }

    type Lane = fn(&GrantStore) -> Arc<StopLane>;
    const SCOPED: [(&str, Lane); 3] = [
        ("session", session),
        ("agent", |s| {
            Arc::clone(s.agent_lane(&command().agent_id).unwrap())
        }),
        ("resource", |s| {
            Arc::clone(s.resource_lane(&command().resource).unwrap())
        }),
    ];

    /// What the fixture grant needs: its agent, session, resource, mode, actions and
    /// lifetime.
    fn scope() -> ConsentScope {
        let g = grant();
        ConsentScope {
            agent: g.agent_id,
            session: g.session_id,
            resource: g.resource,
            mode: g.mode,
            actions: g.actions,
            max_ttl_ms: g.expires_at_ms - g.issued_at_ms,
        }
    }

    /// The fixture store and its consent window.
    fn windowed() -> (GrantStore, ConsentWindow) {
        let mut s = store();
        let w = s.consent_window().unwrap();
        (s, w)
    }

    fn mint(s: &mut GrantStore, w: &ConsentWindow) -> String {
        s.mint_consent(w, scope(), NOW)
            .unwrap()
            .as_str()
            .to_string()
    }

    fn invalid(r: Result<(), GrantError>) -> FailureCode {
        r.unwrap_err().code()
    }

    #[test]
    fn a_consent_given_after_a_stop_reopens_the_lane_for_its_grant_only() {
        for (what, lane) in SCOPED {
            let (mut s, w) = windowed();
            let in_flight = s.admit(&command()).unwrap();
            let handle = lane(&s);
            handle.stop();
            let consent = mint(&mut s, &w);
            let (fresh, cmd) = second_grant();
            s.insert(fresh, &consent, &context()).unwrap();
            // The same lane, reopened in place.
            assert!(Arc::ptr_eq(&lane(&s), &handle), "{what}");
            assert_eq!(handle.state(), LaneState::Running, "{what}");
            // The command admitted before the stop never runs.
            assert_eq!(
                run(&s, in_flight),
                (Err(FailureCode::Stopped), false),
                "{what}"
            );
            // The grant from before the stop is revoked, even admitted on the reopened lane.
            assert_eq!(
                run_cmd(&s, &command()),
                (Err(FailureCode::GrantRevoked), false),
                "{what}"
            );
            // The consented grant runs.
            assert_eq!(run_cmd(&s, &cmd), (Ok(()), true), "{what}");
            // A handle taken before the reopen still stops the live lane.
            let admitted = s.admit(&cmd).unwrap();
            handle.stop();
            assert_eq!(lane(&s).state(), LaneState::Stopped, "{what}");
            assert_eq!(s.lanes_running(&cmd, &admitted), Err(FailureCode::Stopped));
            assert_eq!(
                run_cmd(&s, &cmd),
                (Err(FailureCode::Stopped), false),
                "{what}"
            );
        }
    }

    #[test]
    fn a_consent_minted_before_the_stop_reopens_nothing() {
        for (what, lane) in SCOPED {
            let (mut s, w) = windowed();
            let consent = mint(&mut s, &w);
            lane(&s).stop();
            let (fresh, cmd) = second_grant();
            assert_eq!(
                s.insert(fresh, &consent, &context()),
                Err(GrantError::Refused(FailureCode::Stopped)),
                "{what}"
            );
            assert_eq!(lane(&s).state(), LaneState::Stopped, "{what}");
            assert_eq!(
                run_cmd(&s, &cmd),
                (Err(FailureCode::Stopped), false),
                "{what}"
            );
        }
    }

    #[test]
    fn a_consent_minted_before_a_second_stop_of_a_stopped_lane_reopens_nothing() {
        for (what, lane) in SCOPED {
            let (mut s, w) = windowed();
            lane(&s).stop();
            let consent = mint(&mut s, &w);
            // Stopped again, while already stopped: the latest stop is after the consent.
            lane(&s).stop();
            let (fresh, cmd) = second_grant();
            assert_eq!(
                s.insert(fresh, &consent, &context()),
                Err(GrantError::Refused(FailureCode::Stopped)),
                "{what}"
            );
            assert_eq!(lane(&s).state(), LaneState::Stopped, "{what}");
            assert_eq!(
                run_cmd(&s, &cmd),
                (Err(FailureCode::Stopped), false),
                "{what}"
            );
        }
    }

    #[test]
    fn a_grant_with_one_lane_stopped_after_its_consent_reopens_none() {
        let (mut s, w) = windowed();
        session(&s).stop();
        let consent = mint(&mut s, &w);
        let agent = Arc::clone(s.agent_lane(&command().agent_id).unwrap());
        agent.stop();
        let (fresh, cmd) = second_grant();
        assert_eq!(
            s.insert(fresh, &consent, &context()),
            Err(GrantError::Refused(FailureCode::Stopped))
        );
        // Not even the session lane, stopped before the consent, reopened.
        assert_eq!(session(&s).state(), LaneState::Stopped);
        assert_eq!(agent.state(), LaneState::Stopped);
        assert_eq!(run_cmd(&s, &cmd), (Err(FailureCode::Stopped), false));
        // A fresh consent for the same grant reopens the agent lane too.
        let again = mint(&mut s, &w);
        let (fresh, _) = second_grant();
        s.insert(fresh, &again, &context()).unwrap();
        assert_eq!(run_cmd(&s, &cmd), (Ok(()), true));
    }

    #[test]
    fn a_consent_never_reopens_the_device_lane() {
        let (mut s, w) = windowed();
        s.device_lane().stop();
        let consent = mint(&mut s, &w);
        let (fresh, cmd) = second_grant();
        s.insert(fresh, &consent, &context()).unwrap();
        assert_eq!(s.device_lane().state(), LaneState::Stopped);
        assert_eq!(run_cmd(&s, &cmd), (Err(FailureCode::Stopped), false));
    }

    #[test]
    fn a_consent_opens_one_grant_for_exactly_what_was_consented() {
        let (mut s, w) = windowed();
        session(&s).stop();
        let (fresh, _) = second_grant();
        // Never minted here.
        assert_eq!(
            invalid(s.insert(
                fresh.clone(),
                "cns-00000000000000000000000000000000",
                &context()
            )),
            FailureCode::InvalidCommand
        );
        // Minted for another agent, session or resource.
        let others: [fn(&mut ConsentScope); 3] = [
            |c| c.agent = AgentId::new("agent-2").unwrap(),
            |c| c.session = SessionId::new("sess-2").unwrap(),
            |c| c.resource = ResourceRef::new("app:com.example.other").unwrap(),
        ];
        for other in others {
            let mut scope = scope();
            other(&mut scope);
            let id = s.mint_consent(&w, scope, NOW).unwrap();
            assert_eq!(
                invalid(s.insert(fresh.clone(), id.as_str(), &context())),
                FailureCode::InvalidCommand
            );
        }
        assert_eq!(session(&s).state(), LaneState::Stopped);
        // Used once; the same grant again is a no-op, another grant is refused.
        let consent = mint(&mut s, &w);
        s.insert(fresh.clone(), &consent, &context()).unwrap();
        s.insert(fresh, &consent, &context()).unwrap();
        let mut third = grant();
        third.grant_id = GrantId::new("grant-3").unwrap();
        assert_eq!(
            invalid(s.insert(third, &consent, &context())),
            FailureCode::InvalidCommand
        );
    }

    #[test]
    fn a_grant_broader_than_its_consent_is_refused() {
        let narrower: [fn(&mut ConsentScope); 4] = [
            // Fewer actions than the grant lists.
            |c| {
                c.actions = BTreeSet::from([ActionName::new("screen.capture").unwrap()]);
            },
            // Observe only, for a control grant.
            |c| c.mode.access = Access::Observe,
            // Background, for a foreground grant.
            |c| c.mode.presence = Presence::Background,
            // A shorter lifetime than the grant's.
            |c| c.max_ttl_ms -= 1,
        ];
        for narrow in narrower {
            let (mut s, w) = windowed();
            session(&s).stop();
            let mut scope = scope();
            narrow(&mut scope);
            let id = s.mint_consent(&w, scope.clone(), NOW).unwrap();
            let (fresh, _) = second_grant();
            assert_eq!(
                invalid(s.insert(fresh, id.as_str(), &context())),
                FailureCode::InvalidCommand,
                "{scope:?}"
            );
            assert_eq!(session(&s).state(), LaneState::Stopped, "{scope:?}");
        }
        // A grant whose stated lifetime fits but which runs on longer from now.
        let (mut s, w) = windowed();
        let mut scope = scope();
        scope.max_ttl_ms = 60_000;
        let id = s.mint_consent(&w, scope, NOW).unwrap();
        let (mut fresh, _) = second_grant();
        fresh.issued_at_ms = NOW + 30_000;
        fresh.expires_at_ms = NOW + 90_000;
        assert_eq!(
            invalid(s.insert(fresh, id.as_str(), &context())),
            FailureCode::InvalidCommand
        );
        // Narrower than the consent is accepted: fewer actions, observe under control.
        let (mut s, w) = windowed();
        session(&s).stop();
        let id = s.mint_consent(&w, scope_wider(), NOW).unwrap();
        let (mut fresh, _) = second_grant();
        fresh.actions = BTreeSet::from([ActionName::new("screen.capture").unwrap()]);
        s.insert(fresh, id.as_str(), &context()).unwrap();
        assert_eq!(session(&s).state(), LaneState::Running);
    }

    /// More than the fixture grant needs.
    fn scope_wider() -> ConsentScope {
        let mut c = scope();
        c.actions.insert(ActionName::new("keyboard.type").unwrap());
        c.max_ttl_ms += 60_000;
        c
    }

    #[test]
    fn a_consent_expires_and_a_clock_stepping_back_does_not_revive_it() {
        let (mut s, w) = windowed();
        session(&s).stop();
        let consent = mint(&mut s, &w);
        let (fresh, _) = second_grant();
        let mut late = context();
        late.now_ms = NOW + CONSENT_TTL_MS;
        // The grant itself is unexpired at that time.
        let mut later = fresh.clone();
        later.issued_at_ms = late.now_ms - 1_000;
        later.expires_at_ms = late.now_ms + 60_000;
        assert_eq!(
            invalid(s.insert(later, &consent, &late)),
            FailureCode::InvalidCommand
        );
        assert_eq!(
            invalid(s.insert(fresh, &consent, &context())),
            FailureCode::InvalidCommand
        );
        assert_eq!(session(&s).state(), LaneState::Stopped);
    }

    #[test]
    fn consents_are_bounded_and_freed_as_they_expire() {
        let (mut s, w) = windowed();
        for _ in 0..MAX_CONSENTS {
            s.mint_consent(&w, scope(), NOW).unwrap();
        }
        assert_eq!(s.mint_consent(&w, scope(), NOW), Err(ConsentError::TooMany));
        assert!(s.mint_consent(&w, scope(), NOW + CONSENT_TTL_MS).is_ok());
    }

    #[test]
    fn only_the_one_consent_window_of_this_store_mints() {
        let (mut s, w) = windowed();
        assert!(s.consent_window().is_none());
        let mut other = GrantStore::new();
        let theirs = other.consent_window().unwrap();
        assert_eq!(
            s.mint_consent(&theirs, scope(), NOW),
            Err(ConsentError::OtherStore)
        );
        assert!(s.mint_consent(&w, scope(), NOW).is_ok());
    }

    #[test]
    fn consent_ids_are_random_and_fit_the_contract() {
        let (mut s, w) = windowed();
        let mut seen = BTreeSet::new();
        for _ in 0..MAX_CONSENTS {
            let id = mint(&mut s, &w);
            let hex = id.strip_prefix("cns-").expect("cns- prefix");
            assert_eq!(hex.len(), 32, "{id}");
            assert!(
                hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
                "{id}"
            );
            assert!(id.len() <= 64);
            assert!(seen.insert(id));
        }
    }

    #[test]
    fn a_stop_in_force_is_reported_before_any_other_refusal() {
        // A device stop wins over a grant that never arrived.
        let s = GrantStore::new();
        s.device_lane().stop();
        assert_eq!(s.admit(&command()), Err(FailureCode::Stopped));
        // A stop wins over a pass for another request.
        let s = store();
        let a = s.admit(&command()).unwrap();
        session(&s).stop();
        let r = execute_guarded(
            &s,
            pass_with(a, &command(), |r| {
                r.action = ActionName::new("screen.capture").unwrap()
            }),
            &Desktop::steady(),
            &command(),
            &context(),
            |_| (),
        );
        assert_eq!(r, Err(FailureCode::Stopped));
    }

    #[test]
    fn no_lanes_without_a_grant_for_the_session_and_agent() {
        let s = GrantStore::new();
        assert_eq!(s.admit(&command()), Err(FailureCode::GrantUnknown));
    }

    #[test]
    fn admission_from_another_store_is_refused() {
        let s = store();
        let other = store();
        let foreign = other.admit(&command()).unwrap();
        assert_eq!(run(&s, foreign), (Err(FailureCode::Stopped), false));
    }

    #[test]
    fn a_ticket_is_valid_only_on_the_lane_that_issued_it() {
        let a = StopLane::new();
        let b = StopLane::new();
        let ta = a.admit().unwrap();
        assert_eq!(b.check(ta), Err(FailureCode::Stopped));
        assert_eq!(a.check(ta), Ok(()));
    }

    #[test]
    fn a_pass_decided_before_a_pause_never_runs_after_the_resume() {
        for (what, lane) in SCOPED {
            let s = store();
            let early = pass_for(s.admit(&command()).unwrap());
            lane(&s).pause();
            lane(&s).resume();
            // A fresh admission exists, but the pass still carries the old one.
            assert!(s.admit(&command()).is_ok(), "{what}");
            let called = Cell::new(false);
            let r = execute_guarded(
                &s,
                early,
                &Desktop::steady(),
                &command(),
                &context(),
                |_| called.set(true),
            );
            assert_eq!(r, Err(FailureCode::Paused), "{what}");
            assert!(!called.get(), "{what}");
        }
    }

    #[test]
    fn a_pass_for_another_request_is_refused() {
        type Edit = Box<dyn Fn(&mut PolicyRequest)>;
        let edits: Vec<(&str, Edit)> = vec![
            (
                "command",
                Box::new(|r| r.command_id = CommandId::new("cmd-other").unwrap()),
            ),
            (
                "action",
                Box::new(|r| r.action = ActionName::new("screen.capture").unwrap()),
            ),
            (
                "resource",
                Box::new(|r| r.resource = ResourceRef::new("app:com.example.x").unwrap()),
            ),
            (
                "agent",
                Box::new(|r| r.agent = dewee_device_protocol::AgentId::new("agent-2").unwrap()),
            ),
            (
                "workspace",
                Box::new(|r| r.workspace = dewee_device_protocol::TenantId::new("t-2").unwrap()),
            ),
            (
                "device",
                Box::new(|r| r.device = dewee_device_protocol::DeviceId::new("dev-2").unwrap()),
            ),
        ];
        for (what, edit) in edits {
            let s = store();
            let a = s.admit(&command()).unwrap();
            let called = Cell::new(false);
            let r = execute_guarded(
                &s,
                pass_with(a, &command(), |req| edit(req)),
                &Desktop::steady(),
                &command(),
                &context(),
                |_| called.set(true),
            );
            assert_eq!(r, Err(FailureCode::PolicyDenied), "{what}");
            assert!(!called.get());
        }
        // A pass decided under another policy epoch.
        let s = store();
        let a = s.admit(&command()).unwrap();
        let mut moved = command();
        moved.policy_epoch += 1;
        let r = execute_guarded(
            &s,
            pass_with(a, &moved, |_| {}),
            &Desktop::steady(),
            &command(),
            &context(),
            |_| (),
        );
        assert_eq!(r, Err(FailureCode::PolicyDenied));
    }

    #[test]
    fn the_target_is_resolved_again_just_before_the_effect() {
        let mut s = GrantStore::new();
        let mut app = grant();
        app.resource = ResourceRef::new("app:com.example.editor").unwrap();
        s.insert_fresh(app.clone(), &context()).unwrap();
        let mut cmd = command();
        cmd.resource = app.resource;
        cmd.target_id = TargetId::new("window:w-1").unwrap();
        let editor = TargetState {
            target_id: cmd.target_id.clone(),
            resolved: Resolved::Window {
                app_id: "com.example.editor".into(),
            },
        };
        let mut ctx = context();
        ctx.target = editor.clone();
        let run_with = |desktop: &Desktop| {
            let called = Cell::new(false);
            let r = execute_guarded(
                &s,
                pass_with(s.admit(&cmd).unwrap(), &cmd, |_| {}),
                desktop,
                &cmd,
                &ctx,
                |_| called.set(true),
            );
            (r, called.get())
        };
        assert_eq!(run_with(&Desktop(RefCell::new(editor))), (Ok(()), true));
        // At execute time the window was the editor's; by the effect it belongs to another
        // app (the id was reused) or is gone.
        for moved in [
            Resolved::Window {
                app_id: "com.example.browser".into(),
            },
            Resolved::Missing,
        ] {
            let later = Desktop(RefCell::new(TargetState {
                target_id: cmd.target_id.clone(),
                resolved: moved,
            }));
            assert_eq!(run_with(&later), (Err(FailureCode::WrongResource), false));
        }
    }

    #[test]
    fn stopped_wins_over_a_grant_refusal() {
        let mut s = store();
        let a = s.admit(&command()).unwrap();
        s.revoke(&grant().grant_id);
        s.device_lane().stop();
        assert_eq!(run(&s, a), (Err(FailureCode::Stopped), false));
    }

    #[test]
    fn the_device_stop_advances_the_lease_generation() {
        let mut s = store();
        let before = s.generation(&grant().resource);
        s.stop_device();
        assert_eq!(s.device_lane().state(), LaneState::Stopped);
        assert_eq!(s.generation(&grant().resource), before + 1);
        // The old grant is stale even in a store that has not seen the stop, once that
        // store loads the advanced generation.
        let mut fresh = GrantStore::new();
        fresh.fence(&grant().resource);
        assert!(fresh.insert_fresh(grant(), &context()).is_err());
    }

    #[test]
    fn stopped_is_terminal() {
        let lane = StopLane::new();
        lane.stop();
        lane.stop();
        assert!(!lane.resume());
        assert!(!lane.pause());
        assert_eq!(lane.state(), LaneState::Stopped);
    }

    #[test]
    fn pause_blocks_and_resume_requires_fresh_admission() {
        let s = store();
        let lane = s.device_lane();
        let before = s.admit(&command()).unwrap();
        assert!(lane.pause());
        assert!(!lane.pause());
        assert_eq!(s.admit(&command()), Err(FailureCode::Paused));
        assert_eq!(run(&s, before), (Err(FailureCode::Paused), false));
        assert!(lane.resume());
        // Admitted before the pause: never runs after it.
        assert_eq!(run(&s, before), (Err(FailureCode::Paused), false));
        let after = s.admit(&command()).unwrap();
        assert_eq!(run(&s, after), (Ok(()), true));
        // Stop wins over pause.
        assert!(lane.pause());
        lane.stop();
        assert_eq!(lane.state(), LaneState::Stopped);
    }

    #[test]
    fn device_wide_stop_overrides_a_running_session_lane() {
        let s = store();
        let a = s.admit(&command()).unwrap();
        s.device_lane().stop();
        assert_eq!(run(&s, a), (Err(FailureCode::Stopped), false));
        assert_eq!(session(&s).state(), LaneState::Running);
    }

    #[test]
    fn offline_stop_needs_no_lock_or_network_and_wins_over_a_valid_grant() {
        // The stop control holds its own handle: stopping from another thread takes no
        // lock on the store and needs no connection, and the valid grant does not help.
        let s = store();
        let a = s.admit(&command()).unwrap();
        let handle = Arc::clone(s.device_lane());
        std::thread::spawn(move || handle.stop()).join().unwrap();
        assert!(s.check(&command(), &context()).is_ok(), "grant still valid");
        assert_eq!(run(&s, a), (Err(FailureCode::Stopped), false));
    }

    #[test]
    fn grant_refusals_still_apply_on_a_running_lane() {
        let mut s = store();
        let a = s.admit(&command()).unwrap();
        s.revoke(&grant().grant_id);
        assert_eq!(run(&s, a), (Err(FailureCode::GrantRevoked), false));
    }
}
