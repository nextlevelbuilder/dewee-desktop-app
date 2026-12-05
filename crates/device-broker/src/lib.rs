//! The driver-independent authority core of the Dewee Device Broker (#16,
//! ADR 0007): grants, lease generations and the recheck at the side effect.
//!
//! The Dewee Gateway stays authoritative for tenant, identity, delegation, policy and
//! grants. The broker checks again, locally, at the moment of every side effect, so a
//! grant revoked, expired or fenced after dispatch stops the effect. Grants follow the
//! upstream Computer Use device contract, version 1.
//!
//! This crate performs no I/O and contains no driver or provider. It never observes or
//! controls a desktop.

mod grants;
mod lease;

pub use grants::{
    mode_covers, AuthorityContext, Grant, GrantError, GrantStore, Resolved, TargetState,
    MAX_FOREGROUND_CONTROL_MS, MAX_GRANT_DURATION_MS, MIN_GRANT_DURATION_MS,
};
pub use lease::LeaseTable;

#[cfg(test)]
pub(crate) mod fixtures;
