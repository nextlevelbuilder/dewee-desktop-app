//! The receipt ledger: tracks each command from issue to a definite or unknown outcome
//! and refuses to replay uncertain input.

use crate::envelope::{Access, CommandEnvelope, DeviceMessage, Outcome, UnknownReason};
use crate::failure::FailureCode;
use crate::ids::{CommandId, ResourceRef};
use std::collections::{HashMap, VecDeque};
use std::fmt;

/// PROPOSAL: where a command stands.
#[derive(Debug, Clone, PartialEq)]
pub enum ReceiptState {
    /// Issued; no ACK yet.
    Issued,
    /// Received by the device; no result yet.
    Acked,
    /// A definite result arrived.
    Settled(Outcome),
    /// Nobody can say whether it took effect. Blocks the resource until reconciled.
    Unknown(UnknownReason),
    /// Was unknown; the outcome was later established from the target or a late result.
    Reconciled(Outcome),
    /// Was unknown; the outcome is still not known, but a later capture of the same
    /// resource completed, so work continues from what is on screen now. Never replayed.
    Reobserved,
}

impl ReceiptState {
    /// True once the command will not change state again.
    pub fn is_final(&self) -> bool {
        matches!(
            self,
            Self::Settled(_) | Self::Reconciled(_) | Self::Reobserved
        )
    }
}

/// What [`ReceiptLedger::issue`] decided.
#[derive(Debug, Clone, PartialEq)]
pub enum IssueOutcome {
    /// New command; the caller may dispatch it once.
    Fresh,
    /// The same command was issued before. Do not dispatch again; report the recorded
    /// state instead.
    Duplicate(ReceiptState),
}

/// What a device message did to the ledger.
#[derive(Debug, Clone, PartialEq)]
pub enum Transition {
    /// The state changed to the one given.
    Changed(ReceiptState),
    /// The message repeated what the ledger already knows; nothing changed.
    Duplicate,
}

/// A refused ledger operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LedgerError {
    /// No command with this id was issued (or it was evicted after settling).
    UnknownCommand,
    /// The id was issued before for a different command.
    IdReused,
    /// A second result disagrees with the first; the first is kept.
    ConflictingResult,
    /// Reconciliation applies only to an unknown outcome.
    NotUnknown,
    /// An earlier command on the same resource is unknown and not yet reconciled.
    ReconcileFirst,
    /// The ledger is full of unsettled commands.
    Full,
    /// The command was issued no later than a receipt this ledger has already evicted,
    /// so it cannot be shown to be new. Refused rather than risk running it twice.
    TooOld,
}

impl LedgerError {
    /// The stable failure code to report to the issuer, where one applies.
    pub const fn failure_code(self) -> FailureCode {
        match self {
            Self::ReconcileFirst => FailureCode::ReconcileFirst,
            Self::TooOld => FailureCode::DeadlineExceeded,
            _ => FailureCode::InvalidCommand,
        }
    }
}

impl fmt::Display for LedgerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::UnknownCommand => "unknown command",
            Self::IdReused => "command id reused",
            Self::ConflictingResult => "conflicting result",
            Self::NotUnknown => "outcome is not unknown",
            Self::ReconcileFirst => "reconcile the earlier unknown outcome first",
            Self::Full => "ledger full",
            Self::TooOld => "command older than the forgotten receipts",
        })
    }
}

impl std::error::Error for LedgerError {}

struct Entry {
    command: CommandEnvelope,
    /// Local deadline: receive time plus the command's window.
    deadline_ms: u64,
    state: ReceiptState,
}

/// PROPOSAL: a bounded ledger of command receipts, used by whichever side issues
/// commands. There is deliberately no retry or replay operation: an uncertain command is
/// resolved only by [`ReceiptLedger::reconcile`], a late result, or a later successful
/// `screen.capture` of the same resource, and until then no new control command on that
/// resource is accepted. Observe commands still run, so the screen can be read again.
///
/// Evicting a receipt raises a watermark of Gateway issue times: a command issued no later
/// than an evicted one is refused as [`LedgerError::TooOld`], so a forgotten command can
/// never come back as new. The watermark compares Gateway time with Gateway time only.
pub struct ReceiptLedger {
    entries: HashMap<CommandId, Entry>,
    order: VecDeque<CommandId>,
    capacity: usize,
    evicted_issued_at_ms: Option<u64>,
}

impl ReceiptLedger {
    /// A ledger holding at most `capacity` receipts (at least one). Final receipts are
    /// evicted oldest first to make room; unsettled ones never are.
    pub fn new(capacity: usize) -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
            capacity: capacity.max(1),
            evicted_issued_at_ms: None,
        }
    }

    /// The recorded state of a command.
    pub fn state(&self, id: &CommandId) -> Option<&ReceiptState> {
        self.entries.get(id).map(|e| &e.state)
    }

    /// Records a command received (or sent) at `received_at_ms` on the local clock, before
    /// it is dispatched. Its local deadline is that time plus its window.
    pub fn issue(
        &mut self,
        command: &CommandEnvelope,
        received_at_ms: u64,
    ) -> Result<IssueOutcome, LedgerError> {
        if let Some(existing) = self.entries.get(&command.command_id) {
            if existing.command != *command {
                return Err(LedgerError::IdReused);
            }
            return Ok(IssueOutcome::Duplicate(existing.state.clone()));
        }
        if self
            .evicted_issued_at_ms
            .is_some_and(|w| command.issued_at_ms <= w)
        {
            return Err(LedgerError::TooOld);
        }
        if command.mode.access == Access::Control && self.unresolved_on(&command.resource) {
            return Err(LedgerError::ReconcileFirst);
        }
        if self.entries.len() >= self.capacity && !self.evict_one() {
            return Err(LedgerError::Full);
        }
        self.order.push_back(command.command_id.clone());
        self.entries.insert(
            command.command_id.clone(),
            Entry {
                command: command.clone(),
                deadline_ms: command.local_deadline_ms(received_at_ms),
                state: ReceiptState::Issued,
            },
        );
        Ok(IssueOutcome::Fresh)
    }

    /// Applies a device message.
    pub fn apply(&mut self, msg: &DeviceMessage) -> Result<Transition, LedgerError> {
        let entry = self
            .entries
            .get_mut(msg.command_id())
            .ok_or(LedgerError::UnknownCommand)?;
        let next = match (msg, &entry.state) {
            (DeviceMessage::Ack(_), ReceiptState::Issued) => ReceiptState::Acked,
            // An ACK after anything else adds nothing; it never resolves an unknown.
            (DeviceMessage::Ack(_), _) => return Ok(Transition::Duplicate),
            (DeviceMessage::Result(r), ReceiptState::Issued | ReceiptState::Acked) => {
                ReceiptState::Settled(r.outcome.clone())
            }
            // Reobserved stays as it is; a late result adds nothing safe to act on.
            (DeviceMessage::Result(_), ReceiptState::Reobserved) => {
                return Ok(Transition::Duplicate)
            }
            // A late result is the device's own account of what happened: it reconciles.
            (DeviceMessage::Result(r), ReceiptState::Unknown(_)) => {
                ReceiptState::Reconciled(r.outcome.clone())
            }
            (DeviceMessage::Result(r), ReceiptState::Settled(o) | ReceiptState::Reconciled(o)) => {
                return if *o == r.outcome {
                    Ok(Transition::Duplicate)
                } else {
                    Err(LedgerError::ConflictingResult)
                };
            }
            (DeviceMessage::OutcomeUnknown(u), ReceiptState::Issued | ReceiptState::Acked) => {
                ReceiptState::Unknown(u.reason)
            }
            (DeviceMessage::OutcomeUnknown(_), _) => return Ok(Transition::Duplicate),
        };
        entry.state = next.clone();
        let reobserves = matches!(next, ReceiptState::Settled(Outcome::Succeeded { .. }))
            && entry.command.action.as_str() == "screen.capture";
        let resource = entry.command.resource.clone();
        if reobserves {
            for e in self.entries.values_mut() {
                if matches!(e.state, ReceiptState::Unknown(_)) && e.command.resource == resource {
                    e.state = ReceiptState::Reobserved;
                }
            }
        }
        Ok(Transition::Changed(next))
    }

    /// Marks every command whose local deadline has passed without a result as unknown.
    /// `now_ms` is the local clock. Returns the ids that changed.
    pub fn expire(&mut self, now_ms: u64) -> Vec<CommandId> {
        self.mark_unknown(UnknownReason::DeadlinePassed, |e| now_ms > e.deadline_ms)
    }

    /// Marks every in-flight command as unknown after the connection dropped. Returns
    /// the ids that changed.
    pub fn connection_lost(&mut self) -> Vec<CommandId> {
        self.mark_unknown(UnknownReason::ConnectionLost, |_| true)
    }

    /// Records the outcome established for an unknown command, for example by reading the
    /// target's current state. This is the only way out of [`ReceiptState::Unknown`]
    /// besides a late result; it never re-dispatches anything.
    pub fn reconcile(&mut self, id: &CommandId, outcome: Outcome) -> Result<(), LedgerError> {
        let entry = self
            .entries
            .get_mut(id)
            .ok_or(LedgerError::UnknownCommand)?;
        if !matches!(entry.state, ReceiptState::Unknown(_)) {
            return Err(LedgerError::NotUnknown);
        }
        entry.state = ReceiptState::Reconciled(outcome);
        Ok(())
    }

    fn mark_unknown(
        &mut self,
        reason: UnknownReason,
        pick: impl Fn(&Entry) -> bool,
    ) -> Vec<CommandId> {
        let mut changed = Vec::new();
        for id in &self.order {
            let Some(entry) = self.entries.get_mut(id) else {
                continue;
            };
            if matches!(entry.state, ReceiptState::Issued | ReceiptState::Acked) && pick(entry) {
                entry.state = ReceiptState::Unknown(reason);
                changed.push(id.clone());
            }
        }
        changed
    }

    fn unresolved_on(&self, resource: &ResourceRef) -> bool {
        self.entries
            .values()
            .any(|e| matches!(e.state, ReceiptState::Unknown(_)) && e.command.resource == *resource)
    }

    fn evict_one(&mut self) -> bool {
        let Some(pos) = self
            .order
            .iter()
            .position(|id| self.entries.get(id).is_some_and(|e| e.state.is_final()))
        else {
            return false;
        };
        if let Some(id) = self.order.remove(pos) {
            if let Some(e) = self.entries.remove(&id) {
                let issued = e.command.issued_at_ms;
                self.evicted_issued_at_ms =
                    Some(self.evicted_issued_at_ms.map_or(issued, |w| w.max(issued)));
            }
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::envelope::tests::command;
    use crate::envelope::{Ack, CommandResult, OutcomeUnknown, PROTOCOL_VERSION};

    fn ack(id: &CommandId) -> DeviceMessage {
        DeviceMessage::Ack(Ack {
            v: PROTOCOL_VERSION,
            command_id: id.clone(),
            received_at_ms: 2_000,
        })
    }

    fn result(id: &CommandId, outcome: Outcome) -> DeviceMessage {
        DeviceMessage::Result(CommandResult {
            v: PROTOCOL_VERSION,
            command_id: id.clone(),
            outcome,
        })
    }

    fn ok() -> Outcome {
        Outcome::Succeeded {
            output: Default::default(),
        }
    }

    fn other(id: &str, resource: &str) -> CommandEnvelope {
        let mut c = command();
        c.command_id = CommandId::new(id).unwrap();
        c.resource = ResourceRef::new(resource).unwrap();
        c
    }

    #[test]
    fn happy_path_issue_ack_result() {
        let mut ledger = ReceiptLedger::new(8);
        let cmd = command();
        assert_eq!(ledger.issue(&cmd, 1_000), Ok(IssueOutcome::Fresh));
        assert_eq!(
            ledger.apply(&ack(&cmd.command_id)),
            Ok(Transition::Changed(ReceiptState::Acked))
        );
        assert_eq!(
            ledger.apply(&result(&cmd.command_id, ok())),
            Ok(Transition::Changed(ReceiptState::Settled(ok())))
        );
        assert_eq!(
            ledger.apply(&ack(&cmd.command_id)),
            Ok(Transition::Duplicate)
        );
        assert_eq!(
            ledger.apply(&result(&cmd.command_id, ok())),
            Ok(Transition::Duplicate)
        );
    }

    #[test]
    fn ack_is_not_a_result() {
        let mut ledger = ReceiptLedger::new(8);
        let cmd = command();
        ledger.issue(&cmd, 1_000).unwrap();
        ledger.apply(&ack(&cmd.command_id)).unwrap();
        assert!(!ledger.state(&cmd.command_id).unwrap().is_final());
        // A deadline passing after the ACK leaves the outcome unknown, not failed.
        assert_eq!(
            ledger.expire(cmd.deadline_ms + 1),
            vec![cmd.command_id.clone()]
        );
        assert_eq!(
            ledger.state(&cmd.command_id),
            Some(&ReceiptState::Unknown(UnknownReason::DeadlinePassed))
        );
    }

    #[test]
    fn duplicate_issue_returns_the_recorded_receipt_without_redispatch() {
        let mut ledger = ReceiptLedger::new(8);
        let cmd = command();
        ledger.issue(&cmd, 1_000).unwrap();
        ledger.apply(&result(&cmd.command_id, ok())).unwrap();
        assert_eq!(
            ledger.issue(&cmd, 1_000),
            Ok(IssueOutcome::Duplicate(ReceiptState::Settled(ok())))
        );
    }

    #[test]
    fn a_reused_id_for_a_different_command_is_refused() {
        let mut ledger = ReceiptLedger::new(8);
        ledger.issue(&command(), 1_000).unwrap();
        let mut changed = command();
        changed.lease_generation += 1;
        assert_eq!(ledger.issue(&changed, 1_000), Err(LedgerError::IdReused));
    }

    #[test]
    fn a_conflicting_second_result_is_refused_and_the_first_kept() {
        let mut ledger = ReceiptLedger::new(8);
        let cmd = command();
        ledger.issue(&cmd, 1_000).unwrap();
        ledger.apply(&result(&cmd.command_id, ok())).unwrap();
        let failed = Outcome::Failed {
            code: FailureCode::ProviderFailed,
        };
        assert_eq!(
            ledger.apply(&result(&cmd.command_id, failed)),
            Err(LedgerError::ConflictingResult)
        );
        assert_eq!(
            ledger.state(&cmd.command_id),
            Some(&ReceiptState::Settled(ok()))
        );
    }

    #[test]
    fn unknown_outcome_blocks_the_resource_until_reconciled() {
        let mut ledger = ReceiptLedger::new(8);
        let cmd = command();
        ledger.issue(&cmd, 1_000).unwrap();
        ledger.apply(&ack(&cmd.command_id)).unwrap();
        assert_eq!(ledger.connection_lost(), vec![cmd.command_id.clone()]);

        // No replay: the same id returns the unknown receipt, a new id on the same
        // resource is refused, and an ACK does not resolve it.
        assert_eq!(
            ledger.issue(&cmd, 1_000),
            Ok(IssueOutcome::Duplicate(ReceiptState::Unknown(
                UnknownReason::ConnectionLost
            )))
        );
        let retry = other("cmd-2", cmd.resource.as_str());
        assert_eq!(
            ledger.issue(&retry, 1_000),
            Err(LedgerError::ReconcileFirst)
        );
        assert_eq!(
            LedgerError::ReconcileFirst.failure_code(),
            FailureCode::ReconcileFirst
        );
        assert_eq!(
            ledger.apply(&ack(&cmd.command_id)),
            Ok(Transition::Duplicate)
        );

        // Other resources are not blocked.
        assert_eq!(
            ledger.issue(&other("cmd-3", "folder:other"), 1_000),
            Ok(IssueOutcome::Fresh)
        );

        ledger.reconcile(&cmd.command_id, ok()).unwrap();
        assert_eq!(
            ledger.state(&cmd.command_id),
            Some(&ReceiptState::Reconciled(ok()))
        );
        assert_eq!(ledger.issue(&retry, 1_000), Ok(IssueOutcome::Fresh));
    }

    #[test]
    fn a_late_result_reconciles_an_unknown_outcome() {
        let mut ledger = ReceiptLedger::new(8);
        let cmd = command();
        ledger.issue(&cmd, 1_000).unwrap();
        ledger.expire(cmd.deadline_ms + 1);
        let late = result(
            &cmd.command_id,
            Outcome::Failed {
                code: FailureCode::TargetUnavailable,
            },
        );
        assert_eq!(
            ledger.apply(&late),
            Ok(Transition::Changed(ReceiptState::Reconciled(
                Outcome::Failed {
                    code: FailureCode::TargetUnavailable
                }
            )))
        );
    }

    #[test]
    fn device_reported_unknown_is_kept_and_reconcile_needs_unknown() {
        let mut ledger = ReceiptLedger::new(8);
        let cmd = command();
        ledger.issue(&cmd, 1_000).unwrap();
        assert_eq!(
            ledger.reconcile(&cmd.command_id, ok()),
            Err(LedgerError::NotUnknown)
        );
        let restarted = DeviceMessage::OutcomeUnknown(OutcomeUnknown {
            v: PROTOCOL_VERSION,
            command_id: cmd.command_id.clone(),
            reason: UnknownReason::BrokerRestarted,
        });
        assert_eq!(
            ledger.apply(&restarted),
            Ok(Transition::Changed(ReceiptState::Unknown(
                UnknownReason::BrokerRestarted
            )))
        );
        assert_eq!(ledger.expire(u64::MAX), Vec::<CommandId>::new());
        assert_eq!(
            ledger.state(&cmd.command_id),
            Some(&ReceiptState::Unknown(UnknownReason::BrokerRestarted))
        );
    }

    #[test]
    fn messages_for_unissued_commands_are_refused() {
        let mut ledger = ReceiptLedger::new(8);
        assert_eq!(
            ledger.apply(&ack(&CommandId::new("nope").unwrap())),
            Err(LedgerError::UnknownCommand)
        );
    }

    #[test]
    fn expire_leaves_commands_before_their_deadline() {
        let mut ledger = ReceiptLedger::new(8);
        let cmd = command();
        ledger.issue(&cmd, 1_000).unwrap();
        assert!(ledger.expire(cmd.deadline_ms).is_empty());
        assert_eq!(ledger.state(&cmd.command_id), Some(&ReceiptState::Issued));
    }

    #[test]
    fn capacity_evicts_only_final_receipts() {
        let mut ledger = ReceiptLedger::new(2);
        let a = other("a", "r:a");
        let b = other("b", "r:b");
        ledger.issue(&a, 1_000).unwrap();
        ledger.issue(&b, 1_000).unwrap();
        let c = later(other("c", "r:c"), 1);
        assert_eq!(ledger.issue(&c, 1_000), Err(LedgerError::Full));
        ledger.apply(&result(&a.command_id, ok())).unwrap();
        assert_eq!(ledger.issue(&c, 1_000), Ok(IssueOutcome::Fresh));
        assert_eq!(ledger.state(&a.command_id), None);
        assert_eq!(ledger.state(&b.command_id), Some(&ReceiptState::Issued));
    }

    /// Shifts a command's Gateway issue time (and its deadline) by `ms`.
    fn later(mut c: CommandEnvelope, ms: u64) -> CommandEnvelope {
        c.issued_at_ms += ms;
        c.deadline_ms += ms;
        c
    }

    #[test]
    fn an_evicted_command_can_never_come_back_as_new() {
        let mut ledger = ReceiptLedger::new(1);
        let a = other("a", "r:a");
        ledger.issue(&a, 1_000).unwrap();
        ledger.apply(&result(&a.command_id, ok())).unwrap();
        let b = later(other("b", "r:b"), 5);
        assert_eq!(ledger.issue(&b, 1_005), Ok(IssueOutcome::Fresh));
        assert_eq!(ledger.state(&a.command_id), None, "a was evicted");
        // Re-delivery of the evicted command is refused, not dispatched again.
        assert_eq!(ledger.issue(&a, 9_000), Err(LedgerError::TooOld));
        assert_eq!(
            LedgerError::TooOld.failure_code(),
            FailureCode::DeadlineExceeded
        );
        // So is anything issued at or before it.
        let older = other("z", "r:z");
        assert_eq!(ledger.issue(&older, 9_000), Err(LedgerError::TooOld));
    }

    #[test]
    fn the_local_deadline_is_receive_time_plus_the_window() {
        let mut ledger = ReceiptLedger::new(4);
        let cmd = command(); // window 30 000 ms by the Gateway clock
                             // The device clock is far from the Gateway's; only the window counts.
        ledger.issue(&cmd, 50_000_000).unwrap();
        assert!(ledger.expire(50_030_000).is_empty());
        assert_eq!(ledger.expire(50_030_001), vec![cmd.command_id.clone()]);
    }

    #[test]
    fn observe_commands_run_while_unknown_and_a_capture_reobserves() {
        let mut ledger = ReceiptLedger::new(8);
        let click = other("click", "desktop:d1");
        ledger.issue(&click, 1_000).unwrap();
        ledger.connection_lost();
        let mut next = later(other("click-2", "desktop:d1"), 1);
        assert_eq!(ledger.issue(&next, 1_001), Err(LedgerError::ReconcileFirst));
        let mut capture = later(other("cap", "desktop:d1"), 2);
        capture.mode.access = Access::Observe;
        capture.action = crate::ActionName::new("screen.capture").unwrap();
        assert_eq!(ledger.issue(&capture, 1_002), Ok(IssueOutcome::Fresh));
        // A failed capture does not reobserve.
        let failed = Outcome::Failed {
            code: FailureCode::ScreenLocked,
        };
        let mut failing = capture.clone();
        failing.command_id = CommandId::new("cap-failed").unwrap();
        ledger.issue(&failing, 1_002).unwrap();
        ledger.apply(&result(&failing.command_id, failed)).unwrap();
        assert!(matches!(
            ledger.state(&click.command_id),
            Some(ReceiptState::Unknown(_))
        ));
        ledger.apply(&result(&capture.command_id, ok())).unwrap();
        assert_eq!(
            ledger.state(&click.command_id),
            Some(&ReceiptState::Reobserved)
        );
        // Control may continue; the unknown command itself is never replayed.
        next.command_id = CommandId::new("click-3").unwrap();
        assert_eq!(ledger.issue(&next, 1_003), Ok(IssueOutcome::Fresh));
        assert_eq!(
            ledger.apply(&result(&click.command_id, ok())),
            Ok(Transition::Duplicate)
        );
    }
}
