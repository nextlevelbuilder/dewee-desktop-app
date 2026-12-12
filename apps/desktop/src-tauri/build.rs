/// Every app command. Each is denied to a webview unless a file in `capabilities/` grants it.
const COMMANDS: [&str; 49] = [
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
    "client_usage",
    "client_usage_quota",
    "client_usage_caps",
    "client_knowledge_documents",
    "client_knowledge_document",
    "client_knowledge_entities",
    "client_knowledge_search",
    "client_activity",
    "client_connectors",
    "client_connector",
    "client_connector_reconnect",
    "client_installed",
    "client_trace",
    "client_cancel",
    "client_abort",
    "client_stream",
    "client_upload",
    "open_page",
    "report_unsent",
    "computer_use_view",
    "computer_use_sync",
    "computer_use_set_opt_in",
    "computer_use_stop",
    "computer_use_resume",
    "computer_use_retry",
    "computer_use_dismiss_grant_failed",
    "computer_use_permissions",
    "computer_use_request_permission",
    "computer_use_restart_app",
    "update_view",
    "update_check",
    "update_install",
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
