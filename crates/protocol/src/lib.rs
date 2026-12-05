//! PROPOSAL: the versioned, typed command and result envelope between the Dewee Gateway
//! and the Device Broker (#16, ADR 0007).
//!
//! No upstream contract exists yet; every type, field and code name here is a proposal
//! that changes to match the upstream shape once it is written. The design reuses the
//! receipt lifecycle of the existing connected-browser relay: an ACK is distinct from a
//! result, a lost result becomes `outcome_unknown`, and an uncertain command is
//! reconciled, never replayed.
//!
//! Out of scope: the desktop action table. Which actions exist, and what their arguments
//! mean, depends on the primitives P0 proves, so [`ActionName`] and [`ResourceRef`] are
//! opaque validated names and `args` is an opaque bounded object.
//!
//! This crate performs no I/O, holds no credentials and never observes or controls a
//! desktop.

mod envelope;
mod failure;
mod ids;
mod receipts;

pub use envelope::{
    parse_command, parse_device_message, Access, Ack, CommandEnvelope, CommandResult,
    DeviceMessage, Mode, Outcome, OutcomeUnknown, Presence, ProtocolError, UnknownReason,
    MAX_CAPTURE_IMAGE_BYTES, MAX_CAPTURE_RESULT_BYTES, MAX_DEADLINE_WINDOW_MS, MAX_MESSAGE_BYTES,
    PROTOCOL_VERSION,
};
pub use failure::FailureCode;
pub use ids::{
    ActionName, AgentId, CommandId, DeviceId, GrantId, NameError, PrincipalId, ResourceRef,
    SessionId, TargetId, TenantId, TraceId, MAX_ACTION_LEN, MAX_ID_LEN, MAX_RESOURCE_LEN,
};
pub use receipts::{IssueOutcome, LedgerError, ReceiptLedger, ReceiptState, Report, Transition};
