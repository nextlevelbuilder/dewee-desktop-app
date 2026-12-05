//! The independent local stop lane.

use crate::grants::{AuthorityContext, Grant, GrantStore, TargetState};
use crate::policy::PolicyPass;
use dewee_device_protocol::{CommandEnvelope, FailureCode, TargetId};
use std::sync::atomic::{AtomicU64, Ordering};

/// Source of lane ids, unique within the process.
static NEXT_LANE_ID: AtomicU64 = AtomicU64::new(1);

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
/// remote message can restart a stopped lane. Work resumes only on a new lane, under new
/// grants. Pause is separate: [`StopLane::resume`] clears it, and it must be called only
/// from the trusted local UI, never from the relay or an agent. Resuming advances the lane
/// epoch, so commands admitted before the pause never run after it; they must be issued
/// again and pass every check with fresh authority.
#[derive(Debug)]
pub struct StopLane {
    id: u64,
    word: AtomicU64,
}

impl Default for StopLane {
    fn default() -> Self {
        Self {
            id: NEXT_LANE_ID.fetch_add(1, Ordering::Relaxed),
            word: AtomicU64::new(pack(RUNNING, 0)),
        }
    }
}

impl StopLane {
    /// A running lane with its own id.
    pub fn new() -> Self {
        Self::default()
    }

    /// The id that tickets from this lane carry.
    pub(crate) fn id(&self) -> u64 {
        self.id
    }

    /// The current state.
    pub fn state(&self) -> LaneState {
        unpack(self.word.load(Ordering::SeqCst)).0
    }

    /// Stops the lane. Idempotent; works in every state.
    pub fn stop(&self) {
        self.transition(|state| (state != LaneState::Stopped).then_some(STOPPED));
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
///   agent, device, resource and action, under the command's policy epoch;
/// - the device, session, agent and resource lanes are still running at the epochs `admission` was
///   made under;
/// - the grant check passes with `ctx`, including the target resolving inside the granted
///   resource as resolved when `ctx` was built;
/// - the target, resolved again through `desktop`, still lies inside that resource;
/// - and, last of all, after that resolution, the lanes are checked again, so a stop that
///   lands at any point before the effect prevents it.
///
/// The lanes belong to the store, so a caller can neither leave one out nor substitute a
/// fresh lane for a stopped one. A refusal never calls `effect`.
///
/// The pass also names the parameters digest the caller gave policy, but it is not
/// compared here: contract v1 does not define how a digest is computed from `args`, so
/// the broker cannot recompute it from the command. Until it does, the caller that asks
/// policy is trusted to digest this command's `args`.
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
    if !pass_matches(&pass, cmd) {
        return Err(FailureCode::PolicyDenied);
    }
    store.lanes_running(cmd, &admission)?;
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
            params_digest: "d".into(),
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

    /// The fixture grant under a new id, on the current generation of its resource.
    fn new_grant(s: &GrantStore, id: &str) -> Grant {
        let mut g = grant();
        g.grant_id = GrantId::new(id).unwrap();
        g.lease_generation = s.generation(&g.resource);
        g
    }

    #[test]
    fn after_a_stop_only_a_grant_issued_since_opens_a_new_lane() {
        type Lane = fn(&GrantStore) -> Arc<StopLane>;
        let lanes: [(&str, Lane); 2] = [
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
            let old = lane(&s);
            old.stop();

            // A grant issued before the stop, at the old generation, is refused, and the
            // lane stays stopped.
            let early = new_grant(&s, "grant-early");
            assert_eq!(
                s.insert(early, &context()),
                Err(GrantError::Refused(FailureCode::StaleGeneration)),
                "{what}"
            );
            assert_eq!(s.admit(&command()), Err(FailureCode::Stopped), "{what}");

            // A grant issued after the stop, at the advanced generation, opens a new lane.
            let fresh = new_grant(&s, "grant-2");
            assert_eq!(fresh.lease_generation, 1, "{what}");
            s.insert(fresh.clone(), &context()).unwrap();
            assert_eq!(lane(&s).state(), LaneState::Running, "{what}");
            assert!(!Arc::ptr_eq(&lane(&s), &old), "{what}");
            assert_eq!(old.state(), LaneState::Stopped, "{what}");

            // The command admitted before the stop never runs.
            assert_eq!(
                run(&s, in_flight),
                (Err(FailureCode::Stopped), false),
                "{what}"
            );
            // The old grant is revoked, so a new command under it is refused, and it
            // cannot be inserted again.
            let a = s.admit(&command()).unwrap();
            assert_eq!(
                run(&s, a),
                (Err(FailureCode::GrantRevoked), false),
                "{what}"
            );
            assert_eq!(
                s.insert(grant(), &context()),
                Err(GrantError::Refused(FailureCode::GrantRevoked)),
                "{what}"
            );

            // A command under the new grant runs on the new lane.
            let mut cmd = command();
            cmd.grant_id = fresh.grant_id.clone();
            cmd.lease_generation = fresh.lease_generation;
            let called = Cell::new(false);
            let r = execute_guarded(
                &s,
                s.admit(&cmd).unwrap(),
                pass_with(&cmd, |_| {}),
                &Desktop::steady(),
                &cmd,
                &context(),
                |_| called.set(true),
            );
            assert_eq!((r, called.get()), (Ok(()), true), "{what}");
        }
    }

    #[test]
    fn a_grant_for_a_stopped_agent_issued_before_the_stop_stays_refused_after_it_reopens() {
        let mut s = store();
        s.agent_lane(&command().agent_id).unwrap().stop();
        s.insert(new_grant(&s, "grant-early"), &context())
            .unwrap_err();
        s.insert(new_grant(&s, "grant-2"), &context()).unwrap();
        assert_eq!(
            s.agent_lane(&command().agent_id).unwrap().state(),
            LaneState::Running
        );
        // Issued for another resource before the stop, delivered after the agent's lane
        // opened again: refused, because that resource is fenced on first sight too.
        let mut late = new_grant(&s, "grant-late");
        late.resource = ResourceRef::new("app:com.example.notes").unwrap();
        late.lease_generation = s.generation(&late.resource);
        assert_eq!(
            s.insert(late.clone(), &context()),
            Err(GrantError::Refused(FailureCode::StaleGeneration))
        );
        // One issued after, at the advanced generation, is accepted.
        late.grant_id = GrantId::new("grant-3").unwrap();
        late.lease_generation = s.generation(&late.resource);
        s.insert(late, &context()).unwrap();
        // A second stop starts over: grants at the current generations are stale again.
        s.agent_lane(&command().agent_id).unwrap().stop();
        assert_eq!(
            s.insert(new_grant(&s, "grant-4"), &context()),
            Err(GrantError::Refused(FailureCode::StaleGeneration))
        );
    }

    #[test]
    fn a_device_stop_never_opens_again() {
        let mut s = store();
        s.stop_device();
        s.insert(new_grant(&s, "grant-2"), &context()).unwrap();
        assert_eq!(s.device_lane().state(), LaneState::Stopped);
        assert_eq!(s.admit(&command()), Err(FailureCode::Stopped));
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
