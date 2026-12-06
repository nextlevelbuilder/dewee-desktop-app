//! The driver-independent authority core of the Dewee Device Broker (#16, ADR 0007):
//! grants, lease generations, the recheck at the side effect, local policy evaluation
//! with single-use approvals, and the independent local stop lane.
//!
//! The Dewee Gateway stays authoritative for tenant, identity, delegation, policy and
//! grants. The broker checks again, locally, at the moment of every side effect, so a
//! grant revoked, expired or fenced after dispatch stops the effect. Grants follow the
//! upstream Computer Use device contract, version 1.
//!
//! This crate performs no I/O and contains no driver or provider. It never observes or
//! controls a desktop.

mod grants;
mod in_flight;
mod lease;
mod policy;
mod stop;

pub use grants::{
    mode_covers, AuthorityContext, ConsentError, ConsentId, ConsentScope, ConsentWindow, Grant,
    GrantError, GrantStore, Resolved, TargetState, CONSENT_TTL_MS, MAX_CONSENTS,
    MAX_FOREGROUND_CONTROL_MS, MAX_GRANT_DURATION_MS, MIN_GRANT_DURATION_MS,
};
pub use in_flight::{ControlSlot, ControlTicket};
pub use lease::LeaseTable;
pub use policy::{
    decide, evaluate, validate_approval, Approval, ApprovalError, ApproverKind, GovernanceMode,
    Matcher, Policy, PolicyLayer, PolicyPass, PolicyRequest, Restriction, Risk, Rule, UnknownRisk,
    UsedApprovals, Verdict, MAX_APPROVAL_LIFETIME_MS,
};
pub use stop::{execute_guarded, Admission, LaneState, LaneTicket, ResolveTarget, StopLane};

#[cfg(test)]
pub(crate) mod fixtures;
