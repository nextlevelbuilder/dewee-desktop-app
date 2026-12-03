/// Every app command. Each is denied to a webview unless a file in `capabilities/` grants it.
const COMMANDS: [&str; 17] = [
    "open_external",
    "app_view_origin",
    "auth_session",
    "auth_discover",
    "auth_begin",
    "auth_cancel",
    "auth_reopen",
    "auth_accounts",
    "auth_switch",
    "auth_sign_out",
    "client_workspaces",
    "client_agents",
    "client_sessions",
    "client_history",
    "client_cancel",
    "client_abort",
    "client_stream",
];

/// The build's Dewee Cloud target, which `auth::issuer` reads at compile time. Unset or empty
/// means production. Otherwise it must be an https origin exactly as the issuer compares it:
/// lowercase, with no port, path or trailing slash. Anything else fails the build.
const CLOUD_TARGET: &str = "VITE_DEWEE_CLOUD_ISSUER";

// `is_plain_origin`, shared with `tests/build_target.rs`.
include!("build_origin.rs");

fn main() {
    println!("cargo:rerun-if-env-changed={CLOUD_TARGET}");
    if let Ok(target) = std::env::var(CLOUD_TARGET) {
        assert!(
            target.is_empty() || is_plain_origin(&target),
            "{CLOUD_TARGET} must be a lowercase https origin with no port, path or trailing slash"
        );
    }
    // Declaring the app commands makes them permission-gated: a webview can call
    // a command only when a file in `capabilities/` grants `allow-<command>`.
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&COMMANDS)),
    )
    .expect("failed to run tauri build script");
}
