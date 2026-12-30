//! Native sign-in to a Dewee server and the client relay that uses it.
//!
//! Nothing in this module depends on Tauri: the host passes in a browser opener, a
//! session-change notifier and the secure store, so the whole flow runs in tests
//! against a local fake server. `auth_commands` adapts it to typed Tauri commands.

pub mod agent_changes;
pub mod api;
pub mod computer_policy;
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

/// A scratch path with nothing at it. Process ids come back, so an earlier test run may
/// have left a file or a directory there, or beside it under the temporary name.
#[cfg(test)]
fn unused(path: std::path::PathBuf) -> std::path::PathBuf {
    for path in [path.with_extension("json.tmp"), path.clone()] {
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir_all(&path);
    }
    path
}

#[cfg(test)]
mod scratch_tests {
    #[test]
    fn leftovers_of_an_earlier_run_are_cleared() {
        let dir = std::env::temp_dir()
            .join("dewee-desktop-tests")
            .join(format!("{}-leftovers", std::process::id()));
        let path = dir.join("old.json");
        std::fs::create_dir_all(path.with_extension("json.tmp")).unwrap();
        std::fs::write(&path, "stale").unwrap();
        let path = super::unused(path);
        assert!(!path.exists() && !path.with_extension("json.tmp").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod fake_server;
#[cfg(test)]
mod pinning_tests;
#[cfg(test)]
mod session_tests;
#[cfg(test)]
mod tls_server;
