//! PROPOSAL: the versioned, typed command and result envelope between the Dewee Gateway
//! and the Device Broker (#16, ADR 0007).
//!
//! The shapes follow version 1 of the upstream Computer Use device contract, checked
//! against its vendored fixtures (`fixtures/v1`). The design reuses the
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

mod attach;
mod digest;
mod elements;
mod envelope;
mod failure;
mod files;
mod ids;
mod outgoing;
mod output;
mod receipts;
pub mod strict;

pub use attach::{attach_message, is_valid_nonce, ATTACH_DOMAIN, CHALLENGE_TTL_MS, KEY_PREFIX};
pub use digest::{canonical_params, lower_hex, params_digest};
pub use elements::{
    is_element_action, ELEMENT_ACTIONS, ELEMENT_CAPTURE_ACTION, ELEMENT_ROLES, MAX_ELEMENTS,
    MAX_ELEMENT_NAME_CHARS, MAX_ELEMENT_NAME_FILTER_CHARS, MAX_ELEMENT_VALUE_CHARS,
};
pub use envelope::{
    parse_command, parse_device_message, Access, Ack, CommandApproval, CommandEnvelope,
    CommandResult, DeviceMessage, Mode, Outcome, OutcomeUnknown, ParsedCommand, Presence,
    ProtocolError, UnknownReason, MAX_CAPTURE_IMAGE_BYTES, MAX_CAPTURE_RESULT_BYTES,
    MAX_DEADLINE_WINDOW_MS, MAX_MESSAGE_BYTES, PROTOCOL_VERSION,
};
pub use failure::FailureCode;
pub use files::{
    is_disguising_char, is_file_action, is_file_entry_name, is_folder_id, is_folder_resource,
    validate_file_path, DEFAULT_FILE_READ_BYTES, FILE_ACTIONS, FOLDER_ID_CHARS, FOLDER_ID_PREFIX,
    FOLDER_PICK, FOLDER_RESOURCE_PREFIX, MAX_FILE_BYTES, MAX_FILE_LIST_ENTRIES,
    MAX_FILE_MESSAGE_BYTES, MAX_FILE_PATH_BYTES, MAX_FILE_PATH_COMPONENT_BYTES,
};
pub use ids::{
    ActionName, AgentId, ApprovalId, CommandId, DeviceId, GrantId, NameError, PrincipalId,
    RequestId, ResourceRef, SessionId, TargetId, TenantId, TraceId, MAX_ACTION_LEN, MAX_ID_LEN,
    MAX_RESOURCE_LEN,
};
pub use outgoing::{FitError, OutgoingMessage};
pub use output::{validate_output, MAX_CLIPBOARD_CHARS, TRUNCATABLE_ACTIONS};
pub use receipts::{IssueOutcome, LedgerError, ReceiptLedger, ReceiptState, Report, Transition};
