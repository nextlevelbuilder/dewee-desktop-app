//! The receipt ledger: tracks each command from issue to a definite or unknown outcome
//! and refuses to replay uncertain input.

use crate::envelope::{CommandEnvelope, DeviceMessage, Outcome, UnknownReason};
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
}

impl ReceiptState {
    /// True once the command will not change state again.
    pub fn is_final(&self) -> bool {
        matches!(self, Self::Settled(_) | Self::Reconciled(_))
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
}

impl LedgerError {
    /// The stable failure code to report to the issuer, where one applies.
    pub const fn failure_code(self) -> FailureCode {
        match self {
            Self::ReconcileFirst => FailureCode::ReconcileFirst,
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
        })
    }
}

impl std::error::Error for LedgerError {}

struct Entry {
    command: CommandEnvelope,
    state: ReceiptState,
}

/// PROPOSAL: a bounded ledger of command receipts, used by whichever side issues
/// commands. There is deliberately no retry or replay operation: an uncertain command is
/// resolved only by [`ReceiptLedger::reconcile`] or a late result, and until then no new
/// command on the same resource is accepted.
pub struct ReceiptLedger {
    entries: HashMap<CommandId, Entry>,
    order: VecDeque<CommandId>,
    capacity: usize,
}

impl ReceiptLedger {
    /// A ledger holding at most `capacity` receipts (at least one). Final receipts are
    /// evicted oldest first to make room; unsettled ones never are.
    pub fn new(capacity: usize) -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
            capacity: capacity.max(1),
        }
    }

    /// The recorded state of a command.
    pub fn state(&self, id: &CommandId) -> Option<&ReceiptState> {
        self.entries.get(id).map(|e| &e.state)
    }

    /// Records a command before it is dispatched.
    pub fn issue(&mut self, command: &CommandEnvelope) -> Result<IssueOutcome, LedgerError> {
        if let Some(existing) = self.entries.get(&command.command_id) {
            if existing.command != *command {
                return Err(LedgerError::IdReused);
            }
            return Ok(IssueOutcome::Duplicate(existing.state.clone()));
        }
        if self.unresolved_on(&command.resource) {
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
        Ok(Transition::Changed(next))
    }

    /// Marks every command whose deadline has passed without a result as unknown.
    /// Returns the ids that changed.
    pub fn expire(&mut self, now_ms: u64) -> Vec<CommandId> {
        self.mark_unknown(UnknownReason::DeadlinePassed, |e| {
            now_ms > e.command.deadline_ms
        })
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
            self.entries.remove(&id);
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
        assert_eq!(ledger.issue(&cmd), Ok(IssueOutcome::Fresh));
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
        ledger.issue(&cmd).unwrap();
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
        ledger.issue(&cmd).unwrap();
        ledger.apply(&result(&cmd.command_id, ok())).unwrap();
        assert_eq!(
            ledger.issue(&cmd),
            Ok(IssueOutcome::Duplicate(ReceiptState::Settled(ok())))
        );
    }

    #[test]
    fn a_reused_id_for_a_different_command_is_refused() {
        let mut ledger = ReceiptLedger::new(8);
        ledger.issue(&command()).unwrap();
        let mut changed = command();
        changed.lease_generation += 1;
        assert_eq!(ledger.issue(&changed), Err(LedgerError::IdReused));
    }

    #[test]
    fn a_conflicting_second_result_is_refused_and_the_first_kept() {
        let mut ledger = ReceiptLedger::new(8);
        let cmd = command();
        ledger.issue(&cmd).unwrap();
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
        ledger.issue(&cmd).unwrap();
        ledger.apply(&ack(&cmd.command_id)).unwrap();
        assert_eq!(ledger.connection_lost(), vec![cmd.command_id.clone()]);

        // No replay: the same id returns the unknown receipt, a new id on the same
        // resource is refused, and an ACK does not resolve it.
        assert_eq!(
            ledger.issue(&cmd),
            Ok(IssueOutcome::Duplicate(ReceiptState::Unknown(
                UnknownReason::ConnectionLost
            )))
        );
        let retry = other("cmd-2", cmd.resource.as_str());
        assert_eq!(ledger.issue(&retry), Err(LedgerError::ReconcileFirst));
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
            ledger.issue(&other("cmd-3", "folder:other")),
            Ok(IssueOutcome::Fresh)
        );

        ledger.reconcile(&cmd.command_id, ok()).unwrap();
        assert_eq!(
            ledger.state(&cmd.command_id),
            Some(&ReceiptState::Reconciled(ok()))
        );
        assert_eq!(ledger.issue(&retry), Ok(IssueOutcome::Fresh));
    }

    #[test]
    fn a_late_result_reconciles_an_unknown_outcome() {
        let mut ledger = ReceiptLedger::new(8);
        let cmd = command();
        ledger.issue(&cmd).unwrap();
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
        ledger.issue(&cmd).unwrap();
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
        ledger.issue(&cmd).unwrap();
        assert!(ledger.expire(cmd.deadline_ms).is_empty());
        assert_eq!(ledger.state(&cmd.command_id), Some(&ReceiptState::Issued));
    }

    #[test]
    fn capacity_evicts_only_final_receipts() {
        let mut ledger = ReceiptLedger::new(2);
        let a = other("a", "r:a");
        let b = other("b", "r:b");
        ledger.issue(&a).unwrap();
        ledger.issue(&b).unwrap();
        assert_eq!(ledger.issue(&other("c", "r:c")), Err(LedgerError::Full));
        ledger.apply(&result(&a.command_id, ok())).unwrap();
        assert_eq!(ledger.issue(&other("c", "r:c")), Ok(IssueOutcome::Fresh));
        assert_eq!(ledger.state(&a.command_id), None);
        assert_eq!(ledger.state(&b.command_id), Some(&ReceiptState::Issued));
    }
}
