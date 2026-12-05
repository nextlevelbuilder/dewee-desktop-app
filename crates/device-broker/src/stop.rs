//! The independent local stop lane.

use crate::grants::{AuthorityContext, Grant, GrantStore};
use dewee_device_protocol::{CommandEnvelope, FailureCode};
use std::sync::atomic::{AtomicU64, Ordering};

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

/// Proof that a command was admitted while its lane was running, at a given lane epoch.
/// Any pause, resume or stop since then invalidates it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LaneTicket(u64);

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
#[derive(Debug, Default)]
pub struct StopLane {
    word: AtomicU64,
}

impl StopLane {
    /// A running lane.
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
        Ok(LaneTicket(word))
    }

    /// Checks that the lane is still running at the epoch `ticket` was admitted under.
    pub fn check(&self, ticket: LaneTicket) -> Result<(), FailureCode> {
        let word = self.word.load(Ordering::SeqCst);
        Self::gate(word)?;
        if word != ticket.0 {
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

/// Runs `effect` only if every lane is still running at the epoch its ticket was admitted
/// under and the grant check passes, both immediately before the call. Lanes are checked
/// first and again inside the grant check, so a stop that lands at any point before the
/// effect prevents it. A refusal never calls `effect`.
///
/// The device-wide lane is a required argument, so no effect can run outside the device
/// stop; `scoped` adds the session, agent or resource lanes that also apply.
pub fn execute_guarded<T>(
    device: (&StopLane, LaneTicket),
    scoped: &[(&StopLane, LaneTicket)],
    store: &GrantStore,
    cmd: &CommandEnvelope,
    ctx: &AuthorityContext,
    effect: impl FnOnce(&Grant) -> T,
) -> Result<T, FailureCode> {
    let all_running = || {
        device.0.check(device.1)?;
        scoped
            .iter()
            .try_for_each(|(lane, ticket)| lane.check(*ticket))
    };
    all_running()?;
    store.execute(cmd, ctx, |grant| all_running().map(|()| effect(grant)))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fixtures::{command, context, grant};
    use std::cell::Cell;
    use std::sync::Arc;

    fn store() -> GrantStore {
        let mut s = GrantStore::new();
        s.insert(grant(), &context()).unwrap();
        s
    }

    /// Runs the command with `lanes[0]` as the device lane and the rest as scoped lanes.
    fn run(lanes: &[(&StopLane, LaneTicket)], s: &GrantStore) -> (Result<(), FailureCode>, bool) {
        let called = Cell::new(false);
        let r = execute_guarded(lanes[0], &lanes[1..], s, &command(), &context(), |_| {
            called.set(true)
        });
        (r, called.get())
    }

    #[test]
    fn happy_path_runs_while_running() {
        let lane = StopLane::new();
        let t = lane.admit().unwrap();
        assert_eq!(run(&[(&lane, t)], &store()), (Ok(()), true));
    }

    #[test]
    fn stop_after_admission_prevents_the_effect() {
        let lane = StopLane::new();
        let t = lane.admit().unwrap();
        lane.stop();
        assert_eq!(
            run(&[(&lane, t)], &store()),
            (Err(FailureCode::Stopped), false)
        );
        assert_eq!(lane.admit(), Err(FailureCode::Stopped));
    }

    #[test]
    fn stop_inside_the_window_between_check_and_effect_is_honoured() {
        // The grant check runs the effect closure, which rechecks the lane: a stop
        // landing after the first lane check but before the effect still prevents it.
        let lane = StopLane::new();
        let t = lane.admit().unwrap();
        let s = store();
        let called = Cell::new(false);
        let r = s.execute(&command(), &context(), |_| {
            lane.stop();
            lane.check(t).map(|()| called.set(true))
        });
        assert_eq!(r, Ok(Err(FailureCode::Stopped)));
        assert!(!called.get());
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
        let lane = StopLane::new();
        let before = lane.admit().unwrap();
        assert!(lane.pause());
        assert!(!lane.pause());
        assert_eq!(lane.admit(), Err(FailureCode::Paused));
        assert_eq!(
            run(&[(&lane, before)], &store()),
            (Err(FailureCode::Paused), false)
        );
        assert!(lane.resume());
        // Admitted before the pause: never runs after it.
        assert_eq!(
            run(&[(&lane, before)], &store()),
            (Err(FailureCode::Paused), false)
        );
        let after = lane.admit().unwrap();
        assert_eq!(run(&[(&lane, after)], &store()), (Ok(()), true));
        // Stop wins over pause.
        assert!(lane.pause());
        lane.stop();
        assert_eq!(lane.state(), LaneState::Stopped);
    }

    #[test]
    fn device_wide_stop_overrides_a_running_session_lane() {
        let device = StopLane::new();
        let session = StopLane::new();
        let (td, ts) = (device.admit().unwrap(), session.admit().unwrap());
        device.stop();
        assert_eq!(
            run(&[(&device, td), (&session, ts)], &store()),
            (Err(FailureCode::Stopped), false)
        );
        assert_eq!(session.state(), LaneState::Running);
    }

    #[test]
    fn offline_stop_needs_no_network_and_wins_over_a_valid_grant() {
        // The lane holds no connection: stopping it from another thread with the relay
        // unreachable still blocks dispatch, and the grant (valid throughout) does not help.
        let lane = Arc::new(StopLane::new());
        let t = lane.admit().unwrap();
        let remote = Arc::clone(&lane);
        std::thread::spawn(move || remote.stop()).join().unwrap();
        let s = store();
        assert!(s.check(&command(), &context()).is_ok(), "grant still valid");
        assert_eq!(run(&[(&lane, t)], &s), (Err(FailureCode::Stopped), false));
    }

    #[test]
    fn a_stopped_scoped_lane_blocks_while_the_device_lane_runs() {
        let device = StopLane::new();
        let session = StopLane::new();
        let (td, ts) = (device.admit().unwrap(), session.admit().unwrap());
        session.stop();
        assert_eq!(
            run(&[(&device, td), (&session, ts)], &store()),
            (Err(FailureCode::Stopped), false)
        );
        assert_eq!(device.state(), LaneState::Running);
    }

    #[test]
    fn grant_refusals_still_apply_on_a_running_lane() {
        let lane = StopLane::new();
        let t = lane.admit().unwrap();
        let mut s = store();
        s.revoke(&grant().grant_id);
        assert_eq!(
            run(&[(&lane, t)], &s),
            (Err(FailureCode::GrantRevoked), false)
        );
    }
}
