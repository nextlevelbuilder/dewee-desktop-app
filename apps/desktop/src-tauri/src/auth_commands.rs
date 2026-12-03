//! Typed Tauri commands over the native session. Each command does one named thing
//! with validated input; there is no generic request or proxy command, and no command
//! returns a token.

use std::sync::Arc;

use serde_json::Value;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;

use crate::auth::api::{Api, StreamFrame};
use crate::auth::issuer::Issuer;
use crate::auth::loopback::{PageLocale, WaitHint};
use crate::auth::peer;
use crate::auth::session::{
    AbortRequest, AccountView, AuthError, AuthFailure, ClientError, HistoryRequest, Host,
    ServerView, SessionManager, SessionSnapshot, SessionsRequest, StreamRequest, CALLBACK_TIMEOUT,
};
use crate::auth::store::{Accounts, KeyringStore};
use crate::auth::tombstones::{self, Tombstones};
use crate::browser;

/// The event the WebView follows for session changes, including ones the host starts.
pub const SESSION_EVENT: &str = "dewee://session";

/// The native session, or none in a demo build.
pub struct Session(Option<Arc<SessionManager>>);

impl Session {
    fn auth(&self) -> Result<&SessionManager, AuthError> {
        self.0
            .as_deref()
            .ok_or(AuthError::from(AuthFailure::NotOffered))
    }

    fn relay(&self) -> Result<&SessionManager, ClientError> {
        self.0.as_deref().ok_or_else(ClientError::not_in_this_build)
    }
}

/// Development and beta builds show labelled sample data in the WebView, and they share
/// this app's identifier and secure-store entries with stable builds. They keep no
/// session, so they never restore, refresh or use a real stored sign-in. The condition
/// matches the WebView's: `tauri dev`, or `VITE_DEWEE_DEMO=1` in the build environment.
fn demo_build(dev: bool, demo_flag: Option<&str>) -> bool {
    dev || demo_flag == Some("1")
}

/// The session manager for this app, with its stored session already loaded so the
/// first `auth_session` answer is the real one.
pub fn create(app: &AppHandle) -> Result<Session, String> {
    if demo_build(tauri::is_dev(), option_env!("VITE_DEWEE_DEMO")) {
        return Ok(Session(None));
    }
    let (opener, emitter) = (app.clone(), app.clone());
    let manager = Arc::new(SessionManager::new(Host {
        api: Api::new()?,
        accounts: Accounts::new(Arc::new(KeyringStore::default())),
        open_browser: Box::new(move |url: &str| {
            browser::open(
                browser::SIGN_IN,
                url,
                |url| {
                    opener
                        .opener()
                        .open_url(url, None::<&str>)
                        .map_err(|e| e.to_string())
                },
                browser::open_with_system,
            )
        }),
        notify: Box::new(move |snapshot: &SessionSnapshot| {
            let _ = emitter.emit_to("main", SESSION_EVENT, snapshot);
        }),
        resolve_issuer: Box::new(Issuer::for_choice),
        callback_timeout: CALLBACK_TIMEOUT,
        // Without an app data directory every tombstone write fails, and sign-out says
        // the device may still hold the sign-in.
        tombstones: Tombstones::new(
            app.path()
                .app_data_dir()
                .ok()
                .map(|dir| dir.join(tombstones::FILE_NAME)),
        ),
        owner_lookups: peer::for_this_platform(),
        start_page: browser::START_PAGE,
    }));
    tauri::async_runtime::block_on(manager.restore());
    let confirm = manager.clone();
    tauri::async_runtime::spawn(async move { confirm.confirm().await });
    Ok(Session(Some(manager)))
}

#[tauri::command]
pub fn auth_session(session: State<'_, Session>) -> SessionSnapshot {
    match &session.0 {
        Some(manager) => manager.snapshot(),
        None => SessionSnapshot::signed_out(),
    }
}

#[tauri::command]
pub async fn auth_discover(
    session: State<'_, Session>,
    origin: String,
    kind: String,
) -> Result<ServerView, AuthError> {
    Ok(session.auth()?.discover(&origin, &kind).await?)
}

/// Sign in through the system browser; `on_waiting` receives when the browser step
/// expires, `on_hint` what the person should know while it is pending
/// (`"other-account"`, then `"cleared"` if it no longer applies), and `locale` picks the
/// language of the page the browser shows at the end.
#[tauri::command]
pub async fn auth_begin(
    session: State<'_, Session>,
    origin: String,
    kind: String,
    locale: Option<String>,
    on_waiting: Channel<u64>,
    on_hint: Channel<&'static str>,
) -> Result<AccountView, AuthError> {
    let notify = move |expires_at: u64| {
        let _ = on_waiting.send(expires_at);
    };
    let hint = move |hint: WaitHint| {
        let _ = on_hint.send(match hint {
            WaitHint::OtherAccount => "other-account",
            WaitHint::Cleared => "cleared",
        });
    };
    let locale = PageLocale::parse(locale.as_deref());
    Ok(session
        .auth()?
        .begin(&origin, &kind, locale, notify, hint)
        .await?)
}

#[tauri::command]
pub fn auth_cancel(session: State<'_, Session>) {
    if let Ok(manager) = session.auth() {
        manager.cancel();
    }
}

#[tauri::command]
pub fn auth_reopen(session: State<'_, Session>) -> Result<(), AuthError> {
    Ok(session.auth()?.reopen()?)
}

#[tauri::command]
pub async fn auth_accounts(session: State<'_, Session>) -> Result<Vec<AccountView>, AuthError> {
    Ok(session.auth()?.accounts().await?)
}

#[tauri::command]
pub async fn auth_switch(
    session: State<'_, Session>,
    account_id: String,
) -> Result<AccountView, AuthError> {
    Ok(session.auth()?.switch_to(&account_id).await?)
}

#[tauri::command]
pub async fn auth_sign_out(
    session: State<'_, Session>,
    account_id: String,
) -> Result<(), AuthError> {
    Ok(session.auth()?.sign_out(&account_id).await?)
}

// Reads take an optional `request_id`; `client_cancel` with that id stops the read and
// closes its request. Side effects (`client_abort`, `client_stream`) take none.

#[tauri::command]
pub async fn client_workspaces(
    session: State<'_, Session>,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session.relay()?.workspaces(request_id.as_deref()).await
}

#[tauri::command]
pub async fn client_agents(
    session: State<'_, Session>,
    workspace_id: String,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .agents(&workspace_id, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn client_sessions(
    session: State<'_, Session>,
    request: SessionsRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .sessions(&request, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn client_history(
    session: State<'_, Session>,
    request: HistoryRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .history(&request, request_id.as_deref())
        .await
}

/// Stop waiting for the read started with `request_id`, or the one that starts with it
/// next; its request is ended. A cancel for an id with no running read is kept for the
/// next read under it, up to the last 64 such cancels.
#[tauri::command]
pub fn client_cancel(session: State<'_, Session>, request_id: String) {
    if let Ok(manager) = session.relay() {
        manager.cancel_read(&request_id);
    }
}

#[tauri::command]
pub async fn client_abort(
    session: State<'_, Session>,
    request: AbortRequest,
) -> Result<Value, ClientError> {
    session.relay()?.abort(&request).await
}

/// The last message on a chat turn's channel, sent however the turn ended. Channel
/// messages keep their order, but the command's answer may reach the WebView before them,
/// so the WebView settles a turn only once this marker arrived.
pub const STREAM_END: &str = "dewee-host.stream-end";

/// A server frame to forward, or none when it claims to be the host's end marker.
fn from_server(frame: StreamFrame) -> Option<StreamFrame> {
    (frame.event != STREAM_END).then_some(frame)
}

fn stream_end() -> StreamFrame {
    StreamFrame {
        event: STREAM_END.to_string(),
        data: Value::Null,
    }
}

/// Hand server frames to `send`, without one that poses as the end marker.
fn forward(send: &(dyn Fn(StreamFrame) + Sync)) -> impl FnMut(StreamFrame) + Send + '_ {
    move |frame| {
        if let Some(frame) = from_server(frame) {
            send(frame);
        }
    }
}

/// Run a chat turn: the server's frames go to `send`, then the end marker, however the
/// turn ended (including a build without sign-in).
async fn relay_turn(
    relay: Result<&SessionManager, ClientError>,
    request: &StreamRequest,
    send: &(dyn Fn(StreamFrame) + Sync),
) -> Result<(), ClientError> {
    let outcome = match relay {
        Ok(manager) => manager.stream(request, &mut forward(send)).await,
        Err(error) => Err(error),
    };
    send(stream_end());
    outcome
}

/// Send a chat turn; its events arrive on `on_event`, then the end marker, and the command
/// resolves when it ends.
#[tauri::command]
pub async fn client_stream(
    session: State<'_, Session>,
    request: StreamRequest,
    on_event: Channel<StreamFrame>,
) -> Result<(), ClientError> {
    let send = |frame: StreamFrame| {
        let _ = on_event.send(frame);
    };
    relay_turn(session.relay(), &request, &send).await
}

#[cfg(test)]
mod tests {
    use super::{
        demo_build, forward, from_server, relay_turn, stream_end, ClientError, StreamFrame,
        StreamRequest, STREAM_END,
    };
    use serde_json::json;
    use std::sync::Mutex;

    fn frame(event: &str) -> StreamFrame {
        StreamFrame {
            event: event.to_string(),
            data: json!({}),
        }
    }

    #[test]
    fn a_server_frame_cannot_pose_as_the_end_of_the_turn() {
        assert_eq!(
            from_server(frame("chat.started")),
            Some(frame("chat.started"))
        );
        assert_eq!(from_server(frame(STREAM_END)), None);
        assert_eq!(stream_end().event, STREAM_END);

        let sent = Mutex::new(Vec::new());
        let send = |f: StreamFrame| sent.lock().unwrap().push(f.event);
        let mut to_webview = forward(&send);
        to_webview(frame("chat.started"));
        to_webview(frame(STREAM_END));
        to_webview(frame("chat.done"));
        assert_eq!(*sent.lock().unwrap(), ["chat.started", "chat.done"]);
    }

    #[tokio::test]
    async fn a_turn_that_fails_still_ends_with_the_marker() {
        let value = json!({ "workspaceId": "ws_acme", "message": "hi" });
        let request: StreamRequest = serde_json::from_value(value).unwrap();
        let sent = Mutex::new(Vec::new());
        let send = |f: StreamFrame| sent.lock().unwrap().push(f.event);
        let outcome = relay_turn(Err(ClientError::not_in_this_build()), &request, &send).await;
        assert_eq!(outcome.unwrap_err().code, "NOT_IMPLEMENTED");
        assert_eq!(*sent.lock().unwrap(), [STREAM_END]);
    }

    #[test]
    fn keeps_no_session_in_demo_builds() {
        assert!(demo_build(true, None), "tauri dev");
        assert!(demo_build(false, Some("1")), "beta build");
        assert!(!demo_build(false, None), "stable build");
        assert!(
            !demo_build(false, Some("")),
            "stable build with the flag cleared"
        );
        assert!(!demo_build(false, Some("0")));
    }
}
