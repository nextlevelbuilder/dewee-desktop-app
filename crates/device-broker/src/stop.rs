//! The independent local stop lane.

use crate::grants::{AuthorityContext, Grant, GrantStore, TargetState};
use crate::policy::PolicyPass;
use dewee_device_protocol::{params_digest, CommandEnvelope, FailureCode, TargetId};
use std::sync::atomic::{AtomicU64, Ordering};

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

/// Where a stop lane stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LaneState {
    /// Dispatch allowed (subject to every other check).
    Running,
    /// Nothing dispatches until a trusted local resume.
    Paused,
    /// Nothing dispatches again on this lane. Terminal.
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
/// Stopped is terminal: there is no operation that clears it, so neither an agent nor a
/// remote message can restart a stopped lane. In a [`crate::GrantStore`] a stopped lane
/// is never cleared; only a grant whose consent the person gave on this device after the
/// stop replaces it with a new lane (see [`crate::GrantStore::insert_consented`]).
///
/// Pause is separate: [`StopLane::resume`] clears it, and it must be called only from the
/// trusted local UI, never from the relay or an agent. Resuming advances the lane
/// epoch, so commands admitted before the pause never run after it; they must be admitted
/// again and pass every lane and grant check again. A policy pass is not bound to the
/// admission yet, so the caller must ask policy again too (see [`execute_guarded`]).
#[derive(Debug)]
pub struct StopLane {
    id: u64,
    word: AtomicU64,
    /// The stop mark taken when the lane stopped; 0 while running or paused, and for the
    /// instant between the stop and taking its mark.
    stopped_at: AtomicU64,
}

impl Default for StopLane {
    fn default() -> Self {
        Self {
            id: NEXT_LANE_ID.fetch_add(1, Ordering::Relaxed),
            word: AtomicU64::new(pack(RUNNING, 0)),
            stopped_at: AtomicU64::new(0),
        }
    }
}

impl StopLane {
    /// A running lane with its own id.
    pub fn new() -> Self {
        Self::default()
    }

    /// The current state.
    pub fn state(&self) -> LaneState {
        unpack(self.word.load(Ordering::SeqCst)).0
    }

    /// Stops the lane. Idempotent; works in every state.
    pub fn stop(&self) {
        if self.transition(|state| (state != LaneState::Stopped).then_some(STOPPED)) {
            // Dispatch is already refused; the mark only orders the stop before later
            // consents. Until it is set the stop counts as later than any consent.
            let mark = STOP_CLOCK.fetch_add(1, Ordering::SeqCst) + 1;
            self.stopped_at.store(mark, Ordering::SeqCst);
        }
    }

    /// True when the lane is stopped and stopped no later than `clock`, the mark a
    /// consent recorded when it was minted.
    pub(crate) fn stopped_by(&self, clock: u64) -> bool {
        let mark = self.stopped_at.load(Ordering::SeqCst);
        self.state() == LaneState::Stopped && mark != 0 && mark <= clock
    }

    /// Pauses a running lane. Returns whether it changed.
    pub fn pause(&self) -> bool {
        self.transition(|state| (state == LaneState::Running).then_some(PAUSED))
    }

    /// Resumes a paused lane. Returns whether it changed; a stopped lane never resumes.
    /// Trusted local UI only.
    pub fn resume(&self) -> bool {
        self.transition(|state| (state == LaneState::Paused).then_some(RUNNING))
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
            // Paused and resumed since admission.
            return Err(FailureCode::Paused);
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
/// lanes of the command it runs against these tickets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Admission {
    pub(crate) device: LaneTicket,
    pub(crate) session: LaneTicket,
    pub(crate) agent: LaneTicket,
    pub(crate) resource: LaneTicket,
}

/// Runs `effect` for `cmd` only if, immediately before the call:
///
/// - `pass` is policy's decision for this exact request: the same command, workspace,
///   agent, device, resource, action and parameters digest (recomputed from the command's
///   `args`), under the command's policy epoch;
/// - an approval the command carries was given for these exact `args`
///   ([`CommandEnvelope::verify_approval`]), else `approval_mismatch`;
/// - the device, session, agent and resource lanes are still running at the epochs
///   `admission` was made under;
/// - the grant check passes with `ctx`, including the target resolving inside the granted
///   resource as resolved when `ctx` was built;
/// - the target, resolved again through `desktop`, still lies inside that resource;
/// - and, last of all, after that resolution, the lanes are checked again, so a stop that
///   lands at any point before the effect prevents it.
///
/// The lanes belong to the store, so a caller can neither leave one out nor substitute a
/// fresh lane for a stopped one. A refusal never calls `effect`.
///
/// The caller must ask policy after admitting the command, never reuse a pass decided
/// before a pause: the pass is not bound to the admission yet, so a pass from before a
/// pause would still be accepted with a fresh admission after resume. Binding the two is
/// required before the first provider.
pub fn execute_guarded<T>(
    store: &GrantStore,
    admission: Admission,
    pass: PolicyPass,
    desktop: &dyn ResolveTarget,
    cmd: &CommandEnvelope,
    ctx: &AuthorityContext,
    effect: impl FnOnce(&Grant) -> T,
) -> Result<T, FailureCode> {
    guarded(
        store,
        admission,
        pass,
        desktop,
        cmd,
        ctx,
        || {},
        || {},
        effect,
    )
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
    admission: Admission,
    pass: PolicyPass,
    desktop: &dyn ResolveTarget,
    cmd: &CommandEnvelope,
    ctx: &AuthorityContext,
    between: impl FnOnce(),
    resolving: impl FnOnce(),
    effect: impl FnOnce(&Grant) -> T,
) -> Result<T, FailureCode> {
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
    use crate::fixtures::{command, context, grant, target};
    use crate::grants::{GrantError, Resolved};
    use crate::policy::{
        decide, GovernanceMode, Policy, PolicyLayer, PolicyRequest, Risk, UsedApprovals,
    };
    use dewee_device_protocol::{ActionName, CommandId, GrantId, ResourceRef};
    use std::cell::{Cell, RefCell};
    use std::sync::Arc;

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
        s.insert(grant(), &context()).unwrap();
        s
    }

    /// A real policy decision for `cmd`, changed by `edit` before deciding.
    fn pass_with(cmd: &CommandEnvelope, edit: impl FnOnce(&mut PolicyRequest)) -> PolicyPass {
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
        decide(&policy, &req, None, &mut UsedApprovals::new(), 0).unwrap()
    }

    fn pass() -> PolicyPass {
        pass_with(&command(), |_| {})
    }

    /// Runs the fixture command and reports whether the effect was called.
    fn run(s: &GrantStore, admission: Admission) -> (Result<(), FailureCode>, bool) {
        let called = Cell::new(false);
        let r = execute_guarded(
            s,
            admission,
            pass(),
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
            admission,
            pass(),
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
    fn a_stopped_lane_stays_stopped_when_a_new_grant_arrives() {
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
            let mut s = store();
            let in_flight = s.admit(&command()).unwrap();
            lane(&s).stop();
            let mut fresh = grant();
            fresh.grant_id = GrantId::new("grant-2").unwrap();
            s.insert(fresh.clone(), &context()).unwrap();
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
                admission,
                pass_with(cmd, |_| {}),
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

    fn mint(s: &mut GrantStore) -> String {
        let c = command();
        s.mint_consent(c.agent_id, c.session_id, c.resource)
            .as_str()
            .to_string()
    }

    #[test]
    fn a_consent_given_after_a_stop_opens_a_new_lane_for_its_grant_only() {
        for (what, lane) in SCOPED {
            let mut s = store();
            let in_flight = s.admit(&command()).unwrap();
            let stopped = lane(&s);
            stopped.stop();
            let consent = mint(&mut s);
            let (fresh, cmd) = second_grant();
            s.insert_consented(fresh, &consent, &context()).unwrap();
            // A new lane, running; the old one stays stopped.
            assert_eq!(lane(&s).state(), LaneState::Running, "{what}");
            assert!(!Arc::ptr_eq(&lane(&s), &stopped), "{what}");
            assert_eq!(stopped.state(), LaneState::Stopped, "{what}");
            // The command admitted before the stop never runs.
            assert_eq!(
                run(&s, in_flight),
                (Err(FailureCode::Stopped), false),
                "{what}"
            );
            // The grant from before the stop is revoked, even admitted on the new lane.
            assert_eq!(
                run_cmd(&s, &command()),
                (Err(FailureCode::GrantRevoked), false),
                "{what}"
            );
            // The consented grant runs.
            assert_eq!(run_cmd(&s, &cmd), (Ok(()), true), "{what}");
        }
    }

    #[test]
    fn a_consent_minted_before_the_stop_reopens_nothing() {
        for (what, lane) in SCOPED {
            let mut s = store();
            let consent = mint(&mut s);
            lane(&s).stop();
            let (fresh, cmd) = second_grant();
            s.insert_consented(fresh, &consent, &context()).unwrap();
            assert_eq!(lane(&s).state(), LaneState::Stopped, "{what}");
            assert_eq!(
                run_cmd(&s, &cmd),
                (Err(FailureCode::Stopped), false),
                "{what}"
            );
        }
    }

    #[test]
    fn a_consent_never_reopens_the_device_lane() {
        let mut s = store();
        s.device_lane().stop();
        let consent = mint(&mut s);
        let (fresh, cmd) = second_grant();
        s.insert_consented(fresh, &consent, &context()).unwrap();
        assert_eq!(s.device_lane().state(), LaneState::Stopped);
        assert_eq!(run_cmd(&s, &cmd), (Err(FailureCode::Stopped), false));
    }

    #[test]
    fn a_consent_opens_one_grant_for_exactly_what_was_consented() {
        let mut s = store();
        session(&s).stop();
        let (fresh, _) = second_grant();
        let invalid = |r: Result<(), GrantError>| r.unwrap_err().code();
        // Never minted here.
        assert_eq!(
            invalid(s.insert_consented(fresh.clone(), "cns-999", &context())),
            FailureCode::InvalidCommand
        );
        // Minted for another resource.
        let c = command();
        let other = s
            .mint_consent(
                c.agent_id.clone(),
                c.session_id.clone(),
                ResourceRef::new("app:com.example.other").unwrap(),
            )
            .as_str()
            .to_string();
        assert_eq!(
            invalid(s.insert_consented(fresh.clone(), &other, &context())),
            FailureCode::InvalidCommand
        );
        assert_eq!(session(&s).state(), LaneState::Stopped);
        // Used once; the same grant again is a no-op, another grant is refused.
        let consent = mint(&mut s);
        s.insert_consented(fresh.clone(), &consent, &context())
            .unwrap();
        s.insert_consented(fresh, &consent, &context()).unwrap();
        let mut third = grant();
        third.grant_id = GrantId::new("grant-3").unwrap();
        assert_eq!(
            invalid(s.insert_consented(third, &consent, &context())),
            FailureCode::InvalidCommand
        );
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
            a,
            pass_with(&command(), |r| {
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
                a,
                pass_with(&command(), |req| edit(req)),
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
            a,
            pass_with(&moved, |_| {}),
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
        s.insert(app.clone(), &context()).unwrap();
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
                s.admit(&cmd).unwrap(),
                pass_with(&cmd, |_| {}),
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
        assert!(fresh.insert(grant(), &context()).is_err());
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
