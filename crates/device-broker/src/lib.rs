//! PROPOSAL: the driver-independent authority core of the Dewee Device Broker (#16,
//! ADR 0007): grants, lease generations and the recheck at the side effect.
//!
//! The Dewee Gateway stays authoritative for tenant, identity, delegation, policy and
//! grants. The broker checks again, locally, at the moment of every side effect, so a
//! grant revoked, expired or fenced after dispatch stops the effect. Every name here is
//! a proposal: the upstream grant and lease contracts do not exist yet.
//!
//! This crate performs no I/O and contains no driver or provider. It never observes or
//! controls a desktop.

mod grants;
mod lease;

pub use grants::{AuthorityContext, Grant, GrantError, GrantStore, MAX_GRANT_DURATION_MS};
pub use lease::LeaseTable;

#[cfg(test)]
pub(crate) mod fixtures;
