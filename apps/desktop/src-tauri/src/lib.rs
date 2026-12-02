//! Dewee Desktop native host.
//!
//! The host owns credentials, network and OS integration. The WebView reaches only
//! the commands registered here, each with typed and validated input.

use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

mod auth;
mod auth_commands;
mod browser;

/// Only absolute http(s) URLs with a host may leave the app for the system browser.
/// URLs with user info are rejected: `https://dewee.sh@evil.example` looks like a
/// Dewee link but opens another host.
fn validate_external_url(raw: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw).map_err(|_| "invalid url".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("links with user info are not allowed".to_string());
    }
    match parsed.scheme() {
        "https" | "http" if parsed.host_str().is_some() => Ok(parsed),
        _ => Err("only http(s) links can be opened".to_string()),
    }
}

#[tauri::command]
fn open_external(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let parsed = validate_external_url(&url)?;
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // First: a second launch hands over to the running app instead of starting
        // another process that would refresh the same stored sign-in.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let session = auth_commands::create(app.handle())?;
            app.manage(session);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_external,
            auth_commands::auth_session,
            auth_commands::auth_discover,
            auth_commands::auth_begin,
            auth_commands::auth_cancel,
            auth_commands::auth_reopen,
            auth_commands::auth_accounts,
            auth_commands::auth_switch,
            auth_commands::auth_sign_out,
            auth_commands::client_workspaces,
            auth_commands::client_agents,
            auth_commands::client_sessions,
            auth_commands::client_history,
            auth_commands::client_abort,
            auth_commands::client_stream,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Dewee Desktop");
}

#[cfg(test)]
mod tests {
    use super::validate_external_url;

    #[test]
    fn allows_only_http_links() {
        assert!(validate_external_url("https://dewee.sh/sso").is_ok());
        assert!(validate_external_url("http://localhost:8080").is_ok());
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("not a url").is_err());
    }

    #[test]
    fn rejects_user_info() {
        assert!(validate_external_url("https://dewee.sh@evil.example/").is_err());
        assert!(validate_external_url("https://user:pass@dewee.sh/").is_err());
        assert!(validate_external_url("https://:pass@dewee.sh/").is_err());
    }
}
