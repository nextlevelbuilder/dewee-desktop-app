//! The receipt ledger: tracks each command from issue to a definite or unknown outcome
//! and refuses to replay uncertain input.

use crate::envelope::{Access, CommandEnvelope, DeviceMessage, Outcome, UnknownReason};
use crate::failure::FailureCode;
use crate::ids::{CommandId, ResourceRef};
use std::collections::{HashMap, HashSet, VecDeque};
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
    /// The command is one this ledger has already forgotten, or was issued no later than
    /// the receipts it forgot, so it cannot be shown to be new. Refused rather than risk
    /// running it twice. It may have run before, so it is reported as an unknown outcome,
    /// never as a failure (which would mean it had no effect). This ledger holds no entry
    /// for it, so the issuer, not this ledger, tracks and reconciles that unknown outcome.
    TooOld,
    /// The command breaks an envelope rule (version or deadline window). Only a command
    /// built in code rather than parsed can reach the ledger like this.
    Invalid,
}

/// How to report a refused ledger operation to the issuer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Report {
    /// Refused before any effect, with this code.
    Failed(FailureCode),
    /// It may already have run; report `outcome_unknown` with this reason and reconcile.
    Unknown(UnknownReason),
    /// The id belongs to another command whose receipt stands. Send nothing keyed by this
    /// id: a failure or unknown outcome for it would be applied to that other command.
    NotThisCommand,
}

impl LedgerError {
    /// How to report a refusal from [`ReceiptLedger::issue`]. Only
    /// [`LedgerError::TooOld`] is uncertain, and a reused id is never reported against the
    /// command that owns it.
    pub const fn report(self) -> Report {
        match self {
            Self::ReconcileFirst => Report::Failed(FailureCode::ReconcileFirst),
            Self::TooOld => Report::Unknown(UnknownReason::ResultLost),
            Self::IdReused => Report::NotThisCommand,
            _ => Report::Failed(FailureCode::InvalidCommand),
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
            Self::Invalid => "command breaks an envelope rule",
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
/// `screen.capture` of the same resource (`files.list` or `files.read` of the same
/// folder), and until then no new control command on that
/// resource is accepted. Observe commands still run, so the screen can be read again.
///
/// Evicted receipts are remembered in two steps, so a forgotten command can never come
/// back as new. The ids of the last `capacity` evicted commands are kept and refused as
/// [`LedgerError::TooOld`]; that tolerates commands delivered out of order. When an id
/// falls out of that list, its Gateway issue time raises a watermark, and any command
/// issued no later than it is refused too. The watermark compares Gateway time with
/// Gateway time only.
pub struct ReceiptLedger {
    entries: HashMap<CommandId, Entry>,
    order: VecDeque<CommandId>,
    capacity: usize,
    evicted: VecDeque<(CommandId, u64)>,
    evicted_ids: HashSet<CommandId>,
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
            evicted: VecDeque::new(),
            evicted_ids: HashSet::new(),
            evicted_issued_at_ms: None,
        }
    }

    /// The recorded state of a command.
    pub fn state(&self, id: &CommandId) -> Option<&ReceiptState> {
        self.entries.get(id).map(|e| &e.state)
    }

    /// Records a command received (or sent) at `received_at_ms` on the local clock, before
    /// it is dispatched. Its local deadline is that time plus its window.
    ///
    /// The ledger trusts the command's `mode.access`: an observe command skips
    /// `reconcile_first` and, past its deadline, fails as having had no effect. So a command
    /// must pass the action table's check that its action matches its access before it is
    /// issued here; nothing may dispatch commands without that check.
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
        // A forgotten id is reported as unknown before anything else, so even a malformed
        // command reusing it never reads as "no effect" for the command that had it.
        if self.evicted_ids.contains(&command.command_id)
            || self
                .evicted_issued_at_ms
                .is_some_and(|w| command.issued_at_ms <= w)
        {
            return Err(LedgerError::TooOld);
        }
        if command.check().is_err() {
            return Err(LedgerError::Invalid);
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
        // A capture re-reads the screen; a folder is re-read by listing or reading it.
        let reobserves = matches!(next, ReceiptState::Settled(Outcome::Succeeded { .. }))
            && matches!(
                entry.command.action.as_str(),
                "screen.capture" | "files.list" | "files.read"
            );
        let resource = entry.command.resource.clone();
        let captured_after = entry.command.issued_at_ms;
        if reobserves {
            // Only unknowns issued before the capture: a capture issued earlier may show
            // the screen from before a later uncertain command.
            for e in self.entries.values_mut() {
                if matches!(e.state, ReceiptState::Unknown(_))
                    && e.command.resource == resource
                    && e.command.issued_at_ms < captured_after
                {
                    e.state = ReceiptState::Reobserved;
                }
            }
        }
        Ok(Transition::Changed(next))
    }

    /// Settles every command whose local deadline has passed without a result. `now_ms`
    /// is the local clock. An observe command has no effect to be unsure about, so it
    /// fails with `deadline_exceeded`; a control command becomes unknown. Returns the ids
    /// that changed.
    pub fn expire(&mut self, now_ms: u64) -> Vec<CommandId> {
        let mut changed = Vec::new();
        for id in &self.order {
            let Some(entry) = self.entries.get_mut(id) else {
                continue;
            };
            let in_flight = matches!(entry.state, ReceiptState::Issued | ReceiptState::Acked);
            if in_flight && now_ms > entry.deadline_ms {
                entry.state = if entry.command.mode.access == Access::Observe {
                    ReceiptState::Settled(Outcome::Failed {
                        code: FailureCode::DeadlineExceeded,
                    })
                } else {
                    ReceiptState::Unknown(UnknownReason::DeadlinePassed)
                };
                changed.push(id.clone());
            }
        }
        changed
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
                self.evicted_ids.insert(id.clone());
                self.evicted.push_back((id, e.command.issued_at_ms));
            }
        }
        while self.evicted.len() > self.capacity {
            if let Some((id, issued)) = self.evicted.pop_front() {
                self.evicted_ids.remove(&id);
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
    use crate::ids::ActionName;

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
            LedgerError::ReconcileFirst.report(),
            Report::Failed(FailureCode::ReconcileFirst)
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
        // A second unknown with another reason changes nothing; the first reason stays.
        let lost = DeviceMessage::OutcomeUnknown(OutcomeUnknown {
            v: PROTOCOL_VERSION,
            command_id: cmd.command_id.clone(),
            reason: UnknownReason::ConnectionLost,
        });
        assert_eq!(ledger.apply(&lost), Ok(Transition::Duplicate));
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
        // Re-delivery of the evicted command is refused, not dispatched again, and is
        // reported as unknown: it may have run, so it must never read as "no effect".
        assert_eq!(ledger.issue(&a, 9_000), Err(LedgerError::TooOld));
        assert_eq!(
            LedgerError::TooOld.report(),
            Report::Unknown(UnknownReason::ResultLost)
        );
        // Once its id is pushed out of the remembered list, the watermark still refuses
        // it and anything issued at or before it.
        ledger.apply(&result(&b.command_id, ok())).unwrap();
        let c = later(other("c", "r:c"), 10);
        ledger.issue(&c, 9_000).unwrap();
        assert_eq!(ledger.issue(&a, 9_000), Err(LedgerError::TooOld));
        let older = other("z", "r:z");
        assert_eq!(ledger.issue(&older, 9_000), Err(LedgerError::TooOld));
    }

    #[test]
    fn a_command_delivered_out_of_order_after_an_eviction_still_runs() {
        let mut ledger = ReceiptLedger::new(2);
        let late = other("late", "r:l"); // issued first, delivered last
        let a = later(other("a", "r:a"), 5);
        ledger.issue(&a, 1_000).unwrap();
        ledger.apply(&result(&a.command_id, ok())).unwrap();
        let b = later(other("b", "r:b"), 6);
        ledger.issue(&b, 1_001).unwrap();
        ledger.apply(&result(&b.command_id, ok())).unwrap();
        let c = later(other("c", "r:c"), 7);
        ledger.issue(&c, 1_002).unwrap(); // evicts a
        assert_eq!(ledger.state(&a.command_id), None);
        assert_eq!(ledger.issue(&late, 1_003), Ok(IssueOutcome::Fresh));
    }

    #[test]
    fn a_command_built_in_code_must_still_obey_the_envelope_rules() {
        let mut ledger = ReceiptLedger::new(4);
        let mut backwards = command();
        backwards.deadline_ms = backwards.issued_at_ms - 1;
        assert_eq!(ledger.issue(&backwards, 1_000), Err(LedgerError::Invalid));
        let mut too_long = command();
        too_long.deadline_ms = too_long.issued_at_ms + 120_001;
        assert_eq!(ledger.issue(&too_long, 1_000), Err(LedgerError::Invalid));
        let mut v2 = command();
        v2.v = 2;
        assert_eq!(ledger.issue(&v2, 1_000), Err(LedgerError::Invalid));
    }

    #[test]
    fn an_observe_command_past_its_deadline_fails_and_blocks_nothing() {
        let mut ledger = ReceiptLedger::new(4);
        let mut look = command();
        look.mode.access = Access::Observe;
        ledger.issue(&look, 1_000).unwrap();
        ledger.apply(&ack(&look.command_id)).unwrap();
        assert_eq!(ledger.expire(31_001), vec![look.command_id.clone()]);
        assert_eq!(
            ledger.state(&look.command_id),
            Some(&ReceiptState::Settled(Outcome::Failed {
                code: FailureCode::DeadlineExceeded
            }))
        );
        let act = other("act", "folder:reports");
        assert_eq!(ledger.issue(&act, 31_002), Ok(IssueOutcome::Fresh));
    }

    #[test]
    fn a_capture_issued_before_an_unknown_does_not_clear_it() {
        let mut ledger = ReceiptLedger::new(8);
        let mut capture = other("cap", "desktop:d1");
        capture.mode.access = Access::Observe;
        capture.action = crate::ActionName::new("screen.capture").unwrap();
        ledger.issue(&capture, 1_000).unwrap();
        let click = later(other("click", "desktop:d1"), 1);
        ledger.issue(&click, 1_001).unwrap();
        ledger
            .apply(&DeviceMessage::OutcomeUnknown(OutcomeUnknown {
                v: PROTOCOL_VERSION,
                command_id: click.command_id.clone(),
                reason: UnknownReason::ResultLost,
            }))
            .unwrap();
        ledger.apply(&result(&capture.command_id, ok())).unwrap();
        assert!(matches!(
            ledger.state(&click.command_id),
            Some(ReceiptState::Unknown(_))
        ));
    }

    #[test]
    fn listing_or_reading_the_folder_reconciles_an_unknown_write() {
        const FOLDER: &str = "folder:fld-7c4qamxr5h3kd6vbnw2pzt4ye7";
        for look in ["files.list", "files.read"] {
            let mut ledger = ReceiptLedger::new(8);
            let mut write = other("write", FOLDER);
            write.action = ActionName::new("files.write").unwrap();
            ledger.issue(&write, 1_000).unwrap();
            ledger.connection_lost();
            let mut next = later(other("write-2", FOLDER), 1);
            next.action = ActionName::new("files.write").unwrap();
            assert_eq!(ledger.issue(&next, 1_001), Err(LedgerError::ReconcileFirst));
            // Another folder's read clears nothing here.
            let mut elsewhere = later(
                other("look-elsewhere", "folder:fld-aaaaaaaaaaaaaaaaaaaaaaaaaa"),
                2,
            );
            elsewhere.mode.access = Access::Observe;
            elsewhere.action = ActionName::new(look).unwrap();
            ledger.issue(&elsewhere, 1_002).unwrap();
            ledger.apply(&result(&elsewhere.command_id, ok())).unwrap();
            assert!(matches!(
                ledger.state(&write.command_id),
                Some(ReceiptState::Unknown(_))
            ));
            let mut read = later(other("look", FOLDER), 3);
            read.mode.access = Access::Observe;
            read.action = ActionName::new(look).unwrap();
            ledger.issue(&read, 1_003).unwrap();
            ledger.apply(&result(&read.command_id, ok())).unwrap();
            assert_eq!(
                ledger.state(&write.command_id),
                Some(&ReceiptState::Reobserved),
                "{look}"
            );
            assert_eq!(
                ledger.issue(&next, 1_004),
                Ok(IssueOutcome::Fresh),
                "{look}"
            );
        }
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

    #[test]
    fn the_watermark_keeps_the_latest_issue_time_when_evictions_come_out_of_order() {
        // Capacity 1, so each new command evicts the last and the remembered id list holds
        // one id. `a` is issued after `b` but evicted first.
        let mut ledger = ReceiptLedger::new(1);
        let a = later(other("a", "r:a"), 50);
        ledger.issue(&a, 1_000).unwrap();
        ledger.apply(&result(&a.command_id, ok())).unwrap();
        let b = later(other("b", "r:b"), 10);
        ledger.issue(&b, 1_000).unwrap();
        ledger.apply(&result(&b.command_id, ok())).unwrap();
        let c = later(other("c", "r:c"), 60);
        ledger.issue(&c, 1_000).unwrap();
        ledger.apply(&result(&c.command_id, ok())).unwrap();
        let d = later(other("d", "r:d"), 70);
        ledger.issue(&d, 1_000).unwrap();
        // Both `a` and `b` have left the id list; the watermark must still cover `a`.
        assert_eq!(ledger.issue(&a, 1_000), Err(LedgerError::TooOld));
    }

    #[test]
    fn a_reused_id_is_never_reported_against_the_command_that_owns_it() {
        let mut ledger = ReceiptLedger::new(4);
        let a = command();
        ledger.issue(&a, 1_000).unwrap();
        let mut changed = a.clone();
        changed.action = ActionName::new("screen.capture").unwrap();
        let err = ledger.issue(&changed, 1_000).unwrap_err();
        assert_eq!(err, LedgerError::IdReused);
        assert_eq!(err.report(), Report::NotThisCommand);
        assert_eq!(ledger.state(&a.command_id), Some(&ReceiptState::Issued));
    }

    #[test]
    fn a_malformed_command_reusing_a_forgotten_id_is_reported_as_unknown() {
        let mut ledger = ReceiptLedger::new(1);
        let a = other("a", "r:a");
        ledger.issue(&a, 1_000).unwrap();
        ledger.apply(&result(&a.command_id, ok())).unwrap();
        ledger.issue(&later(other("b", "r:b"), 5), 1_000).unwrap();
        let mut bad = a.clone();
        bad.deadline_ms = bad.issued_at_ms;
        assert!(bad.check().is_err());
        let err = ledger.issue(&bad, 1_000).unwrap_err();
        assert_eq!(err.report(), Report::Unknown(UnknownReason::ResultLost));
    }
}
