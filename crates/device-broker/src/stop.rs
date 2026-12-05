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

/// The tickets a command was admitted with: on the store's device-wide lane, always, and
/// on any session, agent or resource lanes that also apply.
#[derive(Debug, Clone, Copy)]
pub struct Admission<'a> {
    /// Ticket from [`GrantStore::device_lane`].
    pub device: LaneTicket,
    /// Narrower lanes and their tickets.
    pub scoped: &'a [(&'a StopLane, LaneTicket)],
}

/// Runs `effect` for `cmd` only if, immediately before the call:
///
/// - `pass` is policy's decision for this exact command;
/// - the store's device-wide lane and every scoped lane are still running at the epoch
///   their tickets were admitted under (checked before the grant check and again inside
///   it, so a stop that lands at any point before the effect prevents it);
/// - the grant check passes with `ctx`, including the target resolving inside the granted
///   resource as resolved when `ctx` was built;
/// - and the target, resolved again through `desktop`, still lies inside that resource.
///
/// The device lane belongs to the store, so a caller cannot substitute a fresh lane for a
/// stopped one. A refusal never calls `effect`.
pub fn execute_guarded<T>(
    store: &GrantStore,
    admission: Admission<'_>,
    pass: PolicyPass,
    desktop: &dyn ResolveTarget,
    cmd: &CommandEnvelope,
    ctx: &AuthorityContext,
    effect: impl FnOnce(&Grant) -> T,
) -> Result<T, FailureCode> {
    guarded(store, admission, pass, desktop, cmd, ctx, || {}, effect)
}

/// [`execute_guarded`] with `between`, called after the first lane check and before the
/// grant check, so tests can land a stop in that window.
#[allow(clippy::too_many_arguments)]
fn guarded<T>(
    store: &GrantStore,
    admission: Admission<'_>,
    pass: PolicyPass,
    desktop: &dyn ResolveTarget,
    cmd: &CommandEnvelope,
    ctx: &AuthorityContext,
    between: impl FnOnce(),
    effect: impl FnOnce(&Grant) -> T,
) -> Result<T, FailureCode> {
    if pass.command_id() != &cmd.command_id {
        return Err(FailureCode::PolicyDenied);
    }
    let all_running = || {
        store.device_lane().check(admission.device)?;
        admission
            .scoped
            .iter()
            .try_for_each(|(lane, ticket)| lane.check(*ticket))
    };
    all_running()?;
    between();
    store.execute(cmd, ctx, |grant| {
        all_running()?;
        let now = desktop.resolve(&cmd.target_id);
        if !now.inside(&cmd.target_id, &grant.resource, &ctx.device_id) {
            return Err(FailureCode::WrongResource);
        }
        Ok(effect(grant))
    })?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fixtures::{command, context, grant, target};
    use crate::grants::Resolved;
    use crate::policy::{
        decide, GovernanceMode, Policy, PolicyLayer, PolicyRequest, Risk, UsedApprovals,
    };
    use dewee_device_protocol::CommandId;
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

    /// A real policy decision allowing `command_id`.
    fn pass_for(command_id: &CommandId) -> PolicyPass {
        let policy = Policy {
            epoch: 7,
            layers: vec![PolicyLayer {
                mode: Some(GovernanceMode::Adaptive),
                ..Default::default()
            }],
        };
        let cmd = command();
        let req = PolicyRequest {
            command_id: command_id.clone(),
            workspace: cmd.tenant_id,
            agent: cmd.agent_id,
            device: cmd.device_id,
            resource: cmd.resource,
            action: cmd.action,
            risk: Risk::Low,
            params_digest: "d".into(),
            within_session_grant: false,
        };
        decide(&policy, &req, None, &mut UsedApprovals::new(), 0).unwrap()
    }

    fn pass() -> PolicyPass {
        pass_for(&command().command_id)
    }

    /// Runs the fixture command on the store's device lane plus `scoped`, and reports
    /// whether the effect was called.
    fn run(
        s: &GrantStore,
        device: LaneTicket,
        scoped: &[(&StopLane, LaneTicket)],
    ) -> (Result<(), FailureCode>, bool) {
        let called = Cell::new(false);
        let r = execute_guarded(
            s,
            Admission { device, scoped },
            pass(),
            &Desktop::steady(),
            &command(),
            &context(),
            |_| called.set(true),
        );
        (r, called.get())
    }

    #[test]
    fn happy_path_runs_while_running() {
        let s = store();
        let t = s.device_lane().admit().unwrap();
        assert_eq!(run(&s, t, &[]), (Ok(()), true));
    }

    #[test]
    fn stop_after_admission_prevents_the_effect() {
        let s = store();
        let t = s.device_lane().admit().unwrap();
        s.device_lane().stop();
        assert_eq!(run(&s, t, &[]), (Err(FailureCode::Stopped), false));
        assert_eq!(s.device_lane().admit(), Err(FailureCode::Stopped));
    }

    #[test]
    fn a_stop_between_the_lane_check_and_the_grant_check_is_honoured() {
        // Only the recheck inside the grant check can see this stop.
        let s = store();
        let t = s.device_lane().admit().unwrap();
        let called = Cell::new(false);
        let r = guarded(
            &s,
            Admission {
                device: t,
                scoped: &[],
            },
            pass(),
            &Desktop::steady(),
            &command(),
            &context(),
            || s.device_lane().stop(),
            |_| called.set(true),
        );
        assert_eq!(r, Err(FailureCode::Stopped));
        assert!(!called.get());
    }

    #[test]
    fn a_scoped_stop_between_the_lane_check_and_the_grant_check_is_honoured() {
        let s = store();
        let session = StopLane::new();
        let (td, ts) = (s.device_lane().admit().unwrap(), session.admit().unwrap());
        let called = Cell::new(false);
        let r = guarded(
            &s,
            Admission {
                device: td,
                scoped: &[(&session, ts)],
            },
            pass(),
            &Desktop::steady(),
            &command(),
            &context(),
            || session.stop(),
            |_| called.set(true),
        );
        assert_eq!(r, Err(FailureCode::Stopped));
        assert!(!called.get());
    }

    #[test]
    fn a_fresh_lane_cannot_stand_in_for_the_stopped_device_lane() {
        let s = store();
        s.device_lane().stop();
        let fresh = StopLane::new();
        let t = fresh.admit().unwrap();
        // The ticket names the fresh lane, and the store checks its own lane.
        assert_eq!(run(&s, t, &[]), (Err(FailureCode::Stopped), false));
    }

    #[test]
    fn a_ticket_is_valid_only_on_the_lane_that_issued_it() {
        let a = StopLane::new();
        let b = StopLane::new();
        let ta = a.admit().unwrap();
        assert_eq!(b.check(ta), Err(FailureCode::Stopped));
        assert_eq!(a.check(ta), Ok(()));
        // On the effect path: a running session lane's ticket does not open another lane.
        let s = store();
        let td = s.device_lane().admit().unwrap();
        let stopped = StopLane::new();
        stopped.stop();
        assert_eq!(
            run(&s, td, &[(&stopped, ta)]),
            (Err(FailureCode::Stopped), false)
        );
    }

    #[test]
    fn a_policy_pass_for_another_command_is_refused() {
        let s = store();
        let t = s.device_lane().admit().unwrap();
        let called = Cell::new(false);
        let r = execute_guarded(
            &s,
            Admission {
                device: t,
                scoped: &[],
            },
            pass_for(&CommandId::new("cmd-other").unwrap()),
            &Desktop::steady(),
            &command(),
            &context(),
            |_| called.set(true),
        );
        assert_eq!(r, Err(FailureCode::PolicyDenied));
        assert!(!called.get());
    }

    #[test]
    fn the_target_is_resolved_again_just_before_the_effect() {
        let mut s = GrantStore::new();
        let mut app = grant();
        app.resource = dewee_device_protocol::ResourceRef::new("app:com.example.editor").unwrap();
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
        let t = s.device_lane().admit().unwrap();
        let ok = Desktop(RefCell::new(editor));
        let run_with = |desktop: &Desktop| {
            let called = Cell::new(false);
            let r = execute_guarded(
                &s,
                Admission {
                    device: t,
                    scoped: &[],
                },
                pass(),
                desktop,
                &cmd,
                &ctx,
                |_| called.set(true),
            );
            (r, called.get())
        };
        assert_eq!(run_with(&ok), (Ok(()), true));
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
        let before = lane.admit().unwrap();
        assert!(lane.pause());
        assert!(!lane.pause());
        assert_eq!(lane.admit(), Err(FailureCode::Paused));
        assert_eq!(run(&s, before, &[]), (Err(FailureCode::Paused), false));
        assert!(lane.resume());
        // Admitted before the pause: never runs after it.
        assert_eq!(run(&s, before, &[]), (Err(FailureCode::Paused), false));
        let after = lane.admit().unwrap();
        assert_eq!(run(&s, after, &[]), (Ok(()), true));
        // Stop wins over pause.
        assert!(lane.pause());
        lane.stop();
        assert_eq!(lane.state(), LaneState::Stopped);
    }

    #[test]
    fn device_wide_stop_overrides_a_running_session_lane() {
        let s = store();
        let session = StopLane::new();
        let (td, ts) = (s.device_lane().admit().unwrap(), session.admit().unwrap());
        s.device_lane().stop();
        assert_eq!(
            run(&s, td, &[(&session, ts)]),
            (Err(FailureCode::Stopped), false)
        );
        assert_eq!(session.state(), LaneState::Running);
    }

    #[test]
    fn offline_stop_needs_no_network_and_wins_over_a_valid_grant() {
        // The lane holds no connection: stopping it from another thread with the relay
        // unreachable still blocks dispatch, and the grant (valid throughout) does not help.
        let s = Arc::new(store());
        let t = s.device_lane().admit().unwrap();
        let remote = Arc::clone(&s);
        std::thread::spawn(move || remote.device_lane().stop())
            .join()
            .unwrap();
        assert!(s.check(&command(), &context()).is_ok(), "grant still valid");
        assert_eq!(run(&s, t, &[]), (Err(FailureCode::Stopped), false));
    }

    #[test]
    fn a_stopped_scoped_lane_blocks_while_the_device_lane_runs() {
        let s = store();
        let session = StopLane::new();
        let (td, ts) = (s.device_lane().admit().unwrap(), session.admit().unwrap());
        session.stop();
        assert_eq!(
            run(&s, td, &[(&session, ts)]),
            (Err(FailureCode::Stopped), false)
        );
        assert_eq!(s.device_lane().state(), LaneState::Running);
    }

    #[test]
    fn grant_refusals_still_apply_on_a_running_lane() {
        let mut s = store();
        s.revoke(&grant().grant_id);
        let t = s.device_lane().admit().unwrap();
        assert_eq!(run(&s, t, &[]), (Err(FailureCode::GrantRevoked), false));
    }
}
