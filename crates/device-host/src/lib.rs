//! The Dewee Device Broker as a supervised process (ADR 0007): the desktop host starts the
//! `dewee-device-broker` binary and talks to it over its stdin and stdout, one JSON
//! message per line ([`ipc`]). The broker, not the host, holds the install key
//! ([`install_key`]), the grant store and the OS provider ([`broker`]).
//!
//! - [`ipc`]: the host contract, read strictly and bounded; the relay key is never shown.
//! - [`install_key`]: the Ed25519 install key in the OS secure store, and the attach
//!   signature.
//! - [`broker`]: the control session over one provider, the grant store with its journal,
//!   the consent window and the stop lanes, and the typed API the relay uses: run a
//!   command, turn a grant request into a consent prompt, and the person's answer into a
//!   consent and a `computer.grant.create`.
//! - [`host`]: the loop that ties the host's messages to the broker.
//! - [`lanes`]: the threads that run background element commands on different applications
//!   at the same time, where the provider offers it.
//! - [`relay`]: the Gateway relay.
//! - `virtual_session` (Linux): a second desktop on an X server and D-Bus bus of its own.
//!
//! Nothing runs a command unless the build is a beta against a non-production issuer (the
//! `staging-build` feature), the server switch is on, the person opted in on this device,
//! and the person consented to a grant in the native prompt; the stop control ends
//! dispatch at once, offline.

pub mod broker;
mod expiry;
pub mod host;
pub mod install_key;
pub mod ipc;
pub mod lanes;
pub mod output;
pub mod relay;
#[cfg(target_os = "linux")]
pub mod virtual_session;

/// True when this is a beta build compiled against a non-production issuer.
pub const STAGING_BUILD: bool = cfg!(feature = "staging-build");
