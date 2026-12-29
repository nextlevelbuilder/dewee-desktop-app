//! Native sign-in to a Dewee server and the client relay that uses it.
//!
//! Nothing in this module depends on Tauri: the host passes in a browser opener, a
//! session-change notifier and the secure store, so the whole flow runs in tests
//! against a local fake server. `auth_commands` adapts it to typed Tauri commands.

pub mod agent_changes;
pub mod api;
pub mod devbox_control;
pub mod file_tokens;
pub mod files;
pub mod issuer;
pub mod knowledge_add;
pub mod loopback;
pub mod managed;
pub mod media;
pub mod peer;
pub mod pinning;
pub mod reads;
pub mod rooms;
pub mod search;
pub mod secret;
pub mod server_trust;
pub mod session;
pub mod setup_actions;
pub mod sources;
pub mod store;
pub mod tls_pins;
pub mod tombstones;
pub mod usage_caps;

#[cfg(test)]
mod fake_server;
#[cfg(test)]
mod pinning_tests;
#[cfg(test)]
mod session_tests;
#[cfg(test)]
mod tls_server;
