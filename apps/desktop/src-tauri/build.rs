/// Every app command. Each is denied to a webview unless a file in `capabilities/` grants it.
const COMMANDS: [&str; 23] = [
    "open_external",
    "app_view_origin",
    "auth_session",
    "auth_managed_server",
    "auth_discover",
    "auth_begin",
    "auth_cancel",
    "auth_reopen",
    "auth_accounts",
    "auth_switch",
    "auth_sign_out",
    "client_workspaces",
    "client_agents",
    "client_capabilities",
    "client_sessions",
    "client_history",
    "client_run_status",
    "client_cancel",
    "client_abort",
    "client_stream",
    "client_upload",
    "open_page",
    "report_unsent",
];

fn main() {
    // Declaring the app commands makes them permission-gated: a webview can call
    // a command only when a file in `capabilities/` grants `allow-<command>`.
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&COMMANDS)),
    )
    .expect("failed to run tauri build script");
}
