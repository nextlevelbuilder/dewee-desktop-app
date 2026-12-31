//! The driver-independent authority core of the Dewee Device Broker (#16, ADR 0007):
//! grants, lease generations, the recheck at the side effect, local policy evaluation
//! with single-use approvals, and the independent local stop lane.
//!
//! The Dewee Gateway stays authoritative for tenant, identity, delegation, policy and
//! grants. The broker checks again, locally, at the moment of every side effect, so a
//! grant revoked, expired or fenced after dispatch stops the effect. Grants follow the
//! upstream Computer Use device contract, version 1.
//!
//! The store keeps its durable state in a journal the host provides ([`StoreJournal`]).
//! This crate performs no I/O itself, except the file journal behind the `file-journal`
//! feature, and contains no driver or provider. It never observes or controls a desktop.

#[cfg(feature = "file-journal")]
mod file_journal;
mod folders;
mod grants;
mod in_flight;
mod journal;
mod lease;
mod locks;
mod policy;
mod stop;

#[cfg(feature = "file-journal")]
pub use file_journal::FileJournal;
pub use folders::{
    FolderId, FolderIdentity, FolderOwner, PickedFolder, MAX_FOLDERS, MAX_FOLDER_LABEL_CHARS,
    MAX_FOLDER_PATH_BYTES,
};
pub use grants::{
    mode_covers, AuthorityContext, ConsentError, ConsentId, ConsentScope, ConsentWindow, Grant,
    GrantError, GrantStore, Resolved, TargetState, CONSENT_TTL_MS, MAX_CONSENTS,
    MAX_FOREGROUND_CONTROL_MS, MAX_GRANT_DURATION_MS, MIN_GRANT_DURATION_MS,
};
pub use in_flight::{ControlSlot, ControlTicket};
pub use journal::{
    JournalError, JournalRecord, LaneScope, LoadError, LoadOutcome, MemoryJournal, PersistedLane,
    StoreJournal, JOURNAL_FORMAT_VERSION, OLDEST_JOURNAL_FORMAT_VERSION,
};
pub use lease::{GenerationWentBack, LeaseTable};
pub use locks::{
    CommandQueue, Lock, LockMode, QueueTicket, MAX_QUEUED_COMMANDS, MAX_QUEUED_PER_SESSION,
};
pub use policy::{
    evaluate, validate_approval, Approval, ApprovalError, ApproverKind, GovernanceMode, Matcher,
    Policy, PolicyLayer, PolicyPass, PolicyRequest, Restriction, Risk, Rule, UnknownRisk, Verdict,
    MAX_APPROVAL_LIFETIME_MS,
};
pub use stop::{
    execute_guarded, Admission, AdmittedLanes, LaneState, LaneTicket, ResolveTarget, StopLane,
};

#[cfg(test)]
pub(crate) mod fixtures;
#[cfg(test)]
mod folder_tests;
#[cfg(test)]
mod persist_tests;
