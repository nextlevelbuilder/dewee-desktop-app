//! Typed Tauri commands over the native session. Each command does one named thing
//! with validated input; there is no generic request or proxy command, and no command
//! returns a token.

use crate::drafts::Drafts;
use std::str::FromStr;
use std::sync::Arc;

use bytes::Bytes;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::ipc::{Channel, InvokeBody, JavaScriptChannelId};
use tauri::{AppHandle, Emitter, Manager, State, Webview};
use tauri_plugin_opener::OpenerExt;

use crate::auth::agent_changes::AgentChangeRequest;
use crate::auth::api::{Api, Progress, StreamFrame};
use crate::auth::computer_policy::ComputerPolicyRequest;
use crate::auth::devbox_control::DevboxControlRequest;
use crate::auth::files;
use crate::auth::issuer::{self, Issuer};
use crate::auth::knowledge_add::KnowledgeCreateRequest;
use crate::auth::loopback::{PageLocale, WaitHint};
use crate::auth::managed;
use crate::auth::media::{parse_upload_meta, UploadMeta};
use crate::auth::peer;
use crate::auth::search::WorkspaceSearchRequest;
use crate::auth::session::{
    AbortRequest, AccountView, ActivityRequest, ApprovalDecisionRequest, ApprovalsRequest,
    AuthError, AuthFailure, ChatFileOpenRequest, ClientError, ConnectorReconnectRequest,
    ConnectorRequest, DeviceGrantRevokeRequest, DeviceRevokeRequest, HistoryRequest, Host,
    InstalledRequest, InteractionRequest, InteractionResolveRequest, InteractionsRequest,
    KnowledgeDocumentRequest, KnowledgeDocumentsRequest, KnowledgeEntitiesRequest,
    KnowledgeSearchRequest, LiveRequest, ManagedServerView, RunStatusRequest, RunTimelineRequest,
    ServerView, SessionManager, SessionSnapshot, SessionView, SessionsRequest, SignedOutNotice,
    StreamRequest, TeamTaskRequest, TeamTaskReviewRequest, TeamTasksRequest, TraceRequest,
    UsageRequest, WorkTaskRequest, WorkTaskStopRequest, CALLBACK_TIMEOUT,
};
use crate::auth::setup_actions::{SetupActionRespondRequest, SetupActionsRequest};
use crate::auth::sources::SourcesRequest;
use crate::auth::store::{Accounts, KeyringStore};
use crate::auth::tls_pins::{self, PinStore};
use crate::auth::tombstones::{self, Tombstones};
use crate::auth::usage_caps::UsageCapRequest;
use crate::browser;

/// The event the WebView follows for session changes, including ones the host starts.
pub const SESSION_EVENT: &str = "dewee://session";

/// The native session, or none in a demo build.
pub struct Session(Option<Arc<SessionManager>>);

impl Session {
    /// Who is signed in, when this build signs anyone in.
    pub(crate) fn view(&self) -> Option<SessionView> {
        self.0.as_deref().map(|manager| manager.snapshot().session)
    }

    fn auth(&self) -> Result<&SessionManager, AuthError> {
        self.0
            .as_deref()
            .ok_or(AuthError::from(AuthFailure::NotOffered))
    }

    fn relay(&self) -> Result<&SessionManager, ClientError> {
        self.0.as_deref().ok_or_else(ClientError::not_in_this_build)
    }

    /// The session manager, for host features that act as the signed-in person; none in a
    /// build without sign-in.
    pub(crate) fn manager(&self) -> Option<Arc<SessionManager>> {
        self.0.clone()
    }
}

/// Development builds, and any build with `VITE_DEWEE_DEMO=1`, show labelled sample data in
/// the WebView. They keep no session, so they never restore, refresh or use a real stored
/// sign-in. The condition matches the WebView's: `tauri dev`, or `VITE_DEWEE_DEMO=1` in the
/// build environment.
fn demo_build(dev: bool, demo_flag: Option<&str>) -> bool {
    dev || demo_flag == Some("1")
}

/// The stable app's identifier (`tauri.conf.json`).
const STABLE_IDENTIFIER: &str = "sh.dewee.desktop";
/// The beta app's identifier (`tauri.beta.conf.json`), so beta keeps its own secure-store
/// entries, data folder, WebView profile and single-instance lock.
const BETA_IDENTIFIER: &str = "sh.dewee.desktop.beta";

/// Whether an app identity may sign in to this build's Dewee Cloud: the stable app only to
/// production and the beta app only to its staging target. A release that applied one half
/// of the beta build (the target or the identity) and not the other is refused.
fn identity_fits_target(identifier: &str, staging: bool) -> bool {
    match identifier {
        STABLE_IDENTIFIER => !staging,
        BETA_IDENTIFIER => staging,
        _ => true,
    }
}

/// The session a build keeps, decided before anything touches the secure store: none in a
/// demo build, else one whose secure-store entries are named by the app identifier (its
/// own for beta), and an error when the identity does not fit the build's Dewee Cloud.
fn session_service(
    demo: bool,
    identifier: &str,
    cloud_issuer: &str,
) -> Result<Option<String>, StartError> {
    if demo {
        return Ok(None);
    }
    // Any Dewee Cloud other than production is staging, which only beta may sign in to.
    let staging = cloud_issuer != issuer::PRODUCTION_ISSUER;
    if !identity_fits_target(identifier, staging) {
        return Err(StartError::WrongCloud(format!(
            "{identifier} was built for another Dewee Cloud; this build is not usable"
        )));
    }
    Ok(Some(identifier.to_string()))
}

/// Why the app cannot start.
#[derive(Debug, PartialEq, Eq)]
pub enum StartError {
    /// This build's identity and its Dewee Cloud target do not belong together.
    WrongCloud(String),
    /// Something else the start needs failed, such as setting up the HTTP client.
    Setup(String),
}

impl StartError {
    /// The technical reason, for the log.
    pub fn detail(&self) -> &str {
        match self {
            StartError::WrongCloud(detail) | StartError::Setup(detail) => detail,
        }
    }

    /// What the person is told, naming the app (`app` is its product name).
    pub fn message(&self, app: &str) -> String {
        match self {
            StartError::WrongCloud(_) => format!(
                "This copy of {app} was built for a different Dewee Cloud, so it cannot \
                 start. Download {app} again from the Dewee releases page."
            ),
            StartError::Setup(_) => format!(
                "{app} could not start. Open it again; if this keeps happening, download \
                 {app} again from the Dewee releases page."
            ),
        }
    }
}

/// The session the app starts with. A build that cannot start gets none, and the reason
/// to tell the person before it closes.
pub fn start(created: Result<Session, StartError>) -> (Session, Option<StartError>) {
    match created {
        Ok(session) => (session, None),
        Err(reason) => (Session(None), Some(reason)),
    }
}

/// The session manager for this app, with its stored session already loaded so the
/// first `auth_session` answer is the real one.
pub fn create(app: &AppHandle) -> Result<Session, StartError> {
    let demo = demo_build(tauri::is_dev(), option_env!("VITE_DEWEE_DEMO"));
    let identifier = &app.config().identifier;
    let Some(service) = session_service(demo, identifier, issuer::CLOUD_ISSUER)? else {
        return Ok(Session(None));
    };
    // Leaked once, at start, to give the store the `'static` name it keeps for the life of
    // the process.
    let service: &'static str = Box::leak(service.into_boxed_str());
    // Each line also goes to the app's log file, which a release build keeps; a failed
    // write never stops the app.
    let log_file = app
        .path()
        .app_log_dir()
        .ok()
        .map(|dir| dir.join(managed::LOG_FILE));
    let log = move |line: &str| {
        eprintln!("{line}");
        if let Some(file) = &log_file {
            if let Err(error) = managed::append_to_log(file, line) {
                eprintln!("Sign-in: the log file could not be written: {error}");
            }
        }
    };
    // Read by the host alone, once, from where only an administrator can write.
    let managed = managed::read(identifier);
    log(&format!("Sign-in: {}", managed.describe()));
    let data_dir = app.path().app_data_dir().ok();
    let (opener, emitter) = (app.clone(), app.clone());
    let opened_files_root = app.path().app_cache_dir().ok();
    let opened_files_account = std::sync::Mutex::new(files::AccountFiles::default());
    let manager = Arc::new(SessionManager::new(Host {
        api: Api::new().map_err(StartError::Setup)?,
        accounts: Accounts::new(Arc::new(KeyringStore::new(service))),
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
            // Files opened from chat belong to the account that opened them: cleared on
            // sign-out and when another account takes its place, before the app hears of it.
            if let Some(root) = &opened_files_root {
                let now = match &snapshot.session {
                    SessionView::SignedIn { account } => Some(account.id.as_str()),
                    SessionView::SignedOut { .. } => None,
                };
                files::clear_on_account_change(&opened_files_account, now, root);
            }
            let _ = emitter.emit_to("main", SESSION_EVENT, snapshot);
        }),
        resolve_issuer: Box::new(Issuer::for_choice),
        callback_timeout: CALLBACK_TIMEOUT,
        // Without an app data directory every tombstone write fails, and sign-out says
        // the device may still hold the sign-in.
        tombstones: Tombstones::new(data_dir.as_ref().map(|dir| dir.join(tombstones::FILE_NAME))),
        owner_lookups: peer::for_this_platform(),
        start_page: browser::START_PAGE,
        secure_store_entry: service,
        managed,
        pins: PinStore::new(data_dir.map(|dir| dir.join(tls_pins::FILE_NAME))),
        pinning: tls_pins::BUILD_ALLOWS,
        log: Box::new(log),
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

/// The organization's server policy, read once at start, for the sign-in screen: the
/// preset and lock, or why it cannot be used and where the log is. Read-only; it never
/// returns a pin.
#[tauri::command]
pub async fn auth_managed_server(
    app: AppHandle,
    session: State<'_, Session>,
) -> Result<ManagedServerView, ()> {
    let Some(manager) = &session.0 else {
        return Ok(ManagedServerView::absent());
    };
    let mut view = manager.managed_server().await;
    view.log = app
        .path()
        .app_log_dir()
        .ok()
        .map(|dir| dir.join(managed::LOG_FILE).display().to_string());
    Ok(view)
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
/// language of the page the browser shows at the end. `workspace_controls` asks for that scope
/// too, for a server whose signed-in capability read proved it takes it.
#[tauri::command]
pub async fn auth_begin(
    session: State<'_, Session>,
    origin: String,
    kind: String,
    locale: Option<String>,
    workspace_controls: Option<bool>,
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
        .begin(
            &origin,
            &kind,
            locale,
            workspace_controls == Some(true),
            notify,
            hint,
        )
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
    drafts: State<'_, Arc<Drafts>>,
    account_id: String,
) -> Result<Option<SignedOutNotice>, AuthError> {
    let notice = session.auth()?.sign_out(&account_id).await?;
    // The host deletes the account's saved drafts itself, whatever the page does next.
    let drafts = Arc::clone(&drafts);
    match tauri::async_runtime::spawn_blocking(move || drafts.purge(&account_id)).await {
        Ok(Ok(())) => {}
        Ok(Err(error)) => eprintln!("Sign-out: the saved drafts were not deleted: {error:?}"),
        Err(error) => eprintln!("Sign-out: the saved drafts were not deleted: {error}"),
    }
    Ok(notice)
}

/// Opens a workspace for the signed-in account when the server lists it as open and the account
/// still works in `from` (none, when it opens a first one). The session that names it is announced
/// as usual.
#[tauri::command]
pub async fn auth_open_workspace(
    session: State<'_, Session>,
    workspace_id: String,
    from: Option<String>,
) -> Result<(), ClientError> {
    session
        .relay()?
        .open_workspace(&workspace_id, from.as_deref())
        .await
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
pub async fn client_capabilities(
    session: State<'_, Session>,
    workspace_id: String,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .capabilities(&workspace_id, request_id.as_deref())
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

#[tauri::command]
pub async fn client_run_status(
    session: State<'_, Session>,
    request: RunStatusRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .run_status(&request, request_id.as_deref())
        .await
}

/// A connected-source read (bindings, events, rows, Google status, pick status), cancellable
/// under `request_id`. A step sent here is refused: it goes through `client_sources_step`.
#[tauri::command]
pub async fn client_sources_read(
    session: State<'_, Session>,
    request: SourcesRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    if !request.op.is_read() {
        return Err(ClientError::invalid("not a read"));
    }
    session
        .relay()?
        .sources(&request, request_id.as_deref())
        .await
}

/// A connected-source step (Google connect, confirm, cancel, sheet pick). Never cancelled:
/// one that was sent cannot be withdrawn.
#[tauri::command]
pub async fn client_sources_step(
    session: State<'_, Session>,
    request: SourcesRequest,
) -> Result<Value, ClientError> {
    if request.op.is_read() {
        return Err(ClientError::invalid("not a step"));
    }
    session.relay()?.sources(&request, None).await
}

#[tauri::command]
pub async fn client_usage(
    session: State<'_, Session>,
    request: UsageRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .usage(&request, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn client_usage_quota(
    session: State<'_, Session>,
    workspace_id: String,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .usage_quota(&workspace_id, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn client_usage_caps(
    session: State<'_, Session>,
    workspace_id: String,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .usage_caps(&workspace_id, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn client_computer_policy(
    session: State<'_, Session>,
    workspace_id: String,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .computer_policy(&workspace_id, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn client_computer_policy_write(
    session: State<'_, Session>,
    request: ComputerPolicyRequest,
) -> Result<Value, ClientError> {
    session.relay()?.computer_policy_write(&request).await
}

#[tauri::command]
pub async fn client_knowledge_documents(
    session: State<'_, Session>,
    request: KnowledgeDocumentsRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .knowledge_documents(&request, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn client_knowledge_document(
    session: State<'_, Session>,
    request: KnowledgeDocumentRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .knowledge_document(&request, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn client_knowledge_entities(
    session: State<'_, Session>,
    request: KnowledgeEntitiesRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .knowledge_entities(&request, request_id.as_deref())
        .await
}

/// The workspace search across knowledge, tasks, team tasks and agents, a read the server takes
/// as a POST; cancellable under `request_id` like the other reads.
#[tauri::command]
pub async fn client_workspace_search(
    session: State<'_, Session>,
    request: WorkspaceSearchRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .workspace_search(&request, request_id.as_deref())
        .await
}

/// The Knowledge Base search, a read the server takes as a POST; cancellable under
/// `request_id` like the other reads.
#[tauri::command]
pub async fn client_knowledge_search(
    session: State<'_, Session>,
    request: KnowledgeSearchRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .knowledge_search(&request, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn client_activity(
    session: State<'_, Session>,
    request: ActivityRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .activity(&request, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn client_connectors(
    session: State<'_, Session>,
    workspace_id: String,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .connectors(&workspace_id, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn client_connector(
    session: State<'_, Session>,
    request: ConnectorRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .connector(&request, request_id.as_deref())
        .await
}

/// Reconnect one connector: a side effect, so it takes no `request_id` and cannot be cancelled
/// once sent. The answer's link is checked against the signed-in server before it is returned.
#[tauri::command]
pub async fn client_connector_reconnect(
    session: State<'_, Session>,
    request: ConnectorReconnectRequest,
) -> Result<Value, ClientError> {
    session.relay()?.connector_reconnect(&request).await
}

/// What opening an agent's file did: opened it with the system's viewer, or showed it in its
/// folder. Never the file's bytes, its full path or the token.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileOpened {
    filename: String,
    outcome: &'static str,
    /// Shown in its folder without the mark of a download (`SavedFile::unmarked`): the person is
    /// told the system may not check it before it opens. Sent only when true.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    unmarked: bool,
}

impl FileOpened {
    /// What a file open tells the page. A file left unmarked is said so only when it is shown in
    /// its folder, the way a file that is not passive is given.
    fn new(filename: String, outcome: &'static str, unmarked: bool) -> Self {
        Self {
            filename,
            outcome,
            unmarked: unmarked && outcome == "revealed",
        }
    }
}

/// An image an agent delivered in the person's own conversation, to show there
/// (`chat.file.image`): its bytes, at most `files::MAX_IMAGE_BYTES`, sent as raw bytes rather than
/// JSON. Nothing is saved or opened on the device, and `request_id` cancels the read.
#[tauri::command]
pub async fn client_chat_file_image(
    session: State<'_, Session>,
    request: ChatFileOpenRequest,
    request_id: Option<String>,
) -> Result<tauri::ipc::Response, ClientError> {
    let bytes = session
        .relay()?
        .chat_file_image(&request, request_id.as_deref())
        .await?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Open a file an agent linked in the person's own conversation (`chat.file.open`). The native
/// session downloads it with the stored bearer and saves it in the app's cache, in the account's
/// own folder (`auth::files`). A passive type is opened with the system's viewer; anything else
/// is only shown in its folder, never opened or run.
#[tauri::command]
pub async fn client_chat_file_open(
    app: AppHandle,
    session: State<'_, Session>,
    request: ChatFileOpenRequest,
) -> Result<FileOpened, ClientError> {
    let manager = session.relay()?;
    let root = app
        .path()
        .app_cache_dir()
        .map_err(|_| ClientError::file_not_saved())?;
    let saved = manager.chat_file_open(&request, &root).await?;
    let opener = app.opener();
    let outcome = match files::disposition(&saved.path, saved.passive_type) {
        files::Disposition::Open => {
            let shown = saved.path.to_string_lossy().into_owned();
            match opener.open_path(shown, None::<&str>) {
                Ok(()) => "opened",
                // No viewer for it: show it where it was saved instead.
                Err(_) => {
                    opener
                        .reveal_item_in_dir(&saved.path)
                        .map_err(|_| ClientError::file_not_saved())?;
                    "revealed"
                }
            }
        }
        files::Disposition::Reveal => {
            opener
                .reveal_item_in_dir(&saved.path)
                .map_err(|_| ClientError::file_not_saved())?;
            "revealed"
        }
    };
    Ok(FileOpened::new(saved.file_name, outcome, saved.unmarked))
}

#[tauri::command]
pub async fn client_installed(
    session: State<'_, Session>,
    request: InstalledRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .installed(&request, request_id.as_deref())
        .await
}

/// The approvals this person may see, read as `scope` says (`workspace` or `mine`).
#[tauri::command]
pub async fn client_approvals(
    session: State<'_, Session>,
    request: ApprovalsRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .approvals(&request, request_id.as_deref())
        .await
}

/// Approve or deny one approval: a side effect, so it takes no `request_id` and cannot be
/// cancelled once sent.
#[tauri::command]
pub async fn client_approval_decide(
    session: State<'_, Session>,
    request: ApprovalDecisionRequest,
) -> Result<Value, ClientError> {
    session.relay()?.approval_decide(&request).await
}

#[tauri::command]
pub async fn client_work_tasks(
    session: State<'_, Session>,
    workspace_id: String,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .work_tasks(&workspace_id, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn client_work_task(
    session: State<'_, Session>,
    request: WorkTaskRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .work_task(&request, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn client_teams(
    session: State<'_, Session>,
    workspace_id: String,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .teams(&workspace_id, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn client_team_tasks(
    session: State<'_, Session>,
    request: TeamTasksRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .team_tasks(&request, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn client_team_task(
    session: State<'_, Session>,
    request: TeamTaskRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .team_task(&request, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn client_run_timeline(
    session: State<'_, Session>,
    request: RunTimelineRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .run_timeline(&request, request_id.as_deref())
        .await
}

/// One page of pending interaction cases of one kind (`approval` or `consultation`).
#[tauri::command]
pub async fn client_interactions(
    session: State<'_, Session>,
    request: InteractionsRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .interactions(&request, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn client_interaction(
    session: State<'_, Session>,
    request: InteractionRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .interaction(&request, request_id.as_deref())
        .await
}

/// Decide one interaction case: a side effect, so it takes no `request_id` and cannot be
/// cancelled once sent.
#[tauri::command]
pub async fn client_interaction_resolve(
    session: State<'_, Session>,
    request: InteractionResolveRequest,
) -> Result<Value, ClientError> {
    session.relay()?.interaction_resolve(&request).await
}

/// Stop this person's own running task: a side effect, so it takes no `request_id` and cannot be
/// cancelled once sent.
#[tauri::command]
pub async fn client_work_task_stop(
    session: State<'_, Session>,
    request: WorkTaskStopRequest,
) -> Result<Value, ClientError> {
    session.relay()?.work_task_stop(&request).await
}

/// Approve or reject a team task in review: a side effect, like the stop above.
#[tauri::command]
pub async fn client_team_task_review(
    session: State<'_, Session>,
    request: TeamTaskReviewRequest,
) -> Result<Value, ClientError> {
    session.relay()?.team_task_review(&request).await
}

/// The DevBoxes this person may read. Reading never wakes one.
#[tauri::command]
pub async fn client_devboxes(
    session: State<'_, Session>,
    workspace_id: String,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .devboxes(&workspace_id, request_id.as_deref())
        .await
}

/// The recent tasks of one DevBox.
#[tauri::command]
pub async fn client_devbox_tasks(
    session: State<'_, Session>,
    workspace_id: String,
    devbox_id: String,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .devbox_tasks(&workspace_id, &devbox_id, request_id.as_deref())
        .await
}

/// Wake, put to sleep or stop one DevBox: a side effect, so it takes no `request_id` and cannot be
/// cancelled once sent.
#[tauri::command]
pub async fn client_devbox_control(
    session: State<'_, Session>,
    request: DevboxControlRequest,
) -> Result<Value, ClientError> {
    session.relay()?.devbox_control(&request).await
}

/// The setup cards of one conversation.
#[tauri::command]
pub async fn client_setup_actions(
    session: State<'_, Session>,
    request: SetupActionsRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .setup_actions(&request, request_id.as_deref())
        .await
}

/// Add one knowledge document: a side effect, so it takes no `request_id` and cannot be cancelled
/// once sent.
#[tauri::command]
pub async fn client_knowledge_create(
    session: State<'_, Session>,
    request: KnowledgeCreateRequest,
) -> Result<Value, ClientError> {
    session.relay()?.knowledge_create(&request).await
}

/// Create, change or delete one spend cap: a side effect, so it takes no `request_id` and cannot be
/// cancelled once sent.
#[tauri::command]
pub async fn client_usage_cap_write(
    session: State<'_, Session>,
    request: UsageCapRequest,
) -> Result<Value, ClientError> {
    session.relay()?.usage_cap_write(&request).await
}

/// Create an agent or change one's tool rules: a side effect (or a preview), so it takes no
/// `request_id` and cannot be cancelled once sent.
#[tauri::command]
pub async fn client_agent_change(
    session: State<'_, Session>,
    request: AgentChangeRequest,
) -> Result<Value, ClientError> {
    session.relay()?.agent_change(&request).await
}

/// Answer one setup card: a side effect, so it takes no `request_id` and cannot be cancelled once
/// sent.
#[tauri::command]
pub async fn client_setup_action_respond(
    session: State<'_, Session>,
    request: SetupActionRespondRequest,
) -> Result<Value, ClientError> {
    session.relay()?.setup_action_respond(&request).await
}

/// The signed-in person's own devices.
#[tauri::command]
pub async fn client_devices(
    session: State<'_, Session>,
    workspace_id: String,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .devices(&workspace_id, request_id.as_deref())
        .await
}

/// Revoke one device: a side effect, so it takes no `request_id` and cannot be cancelled once sent.
#[tauri::command]
pub async fn client_device_revoke(
    session: State<'_, Session>,
    request: DeviceRevokeRequest,
) -> Result<Value, ClientError> {
    session.relay()?.device_revoke(&request).await
}

/// The active grants on the signed-in person's own devices.
#[tauri::command]
pub async fn client_device_grants(
    session: State<'_, Session>,
    workspace_id: String,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .device_grants(&workspace_id, request_id.as_deref())
        .await
}

/// Revoke one device grant: a side effect, so it takes no `request_id` and cannot be cancelled
/// once sent.
#[tauri::command]
pub async fn client_device_grant_revoke(
    session: State<'_, Session>,
    request: DeviceGrantRevokeRequest,
) -> Result<Value, ClientError> {
    session.relay()?.device_grant_revoke(&request).await
}

#[tauri::command]
pub async fn client_trace(
    session: State<'_, Session>,
    request: TraceRequest,
    request_id: Option<String>,
) -> Result<Value, ClientError> {
    session
        .relay()?
        .trace(&request, request_id.as_deref())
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
pub async fn client_live(
    session: State<'_, Session>,
    request: LiveRequest,
) -> Result<Value, ClientError> {
    session.relay()?.live(&request).await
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

/// The header an upload's metadata travels in, form-encoded: a raw body leaves no JSON
/// arguments for it.
const UPLOAD_HEADER: &str = "x-dewee-upload";

/// How much of a file has left, sent on the upload's progress channel.
#[derive(Clone, Serialize)]
struct UploadProgress {
    sent: u64,
    total: u64,
}

/// The upload header's value that asks only whether invoke bodies reach the host raw.
const RAW_PROBE: &str = "probe";

/// What an upload request carries, checked: its metadata and its raw bytes, or the probe
/// (`None`). A body the WebView serialized (its postMessage fallback) is refused: the file
/// must arrive as bytes, never as JSON.
fn upload_parts<'a>(
    header: Option<&str>,
    body: &'a InvokeBody,
) -> Result<Option<(UploadMeta, &'a [u8])>, ClientError> {
    let InvokeBody::Raw(bytes) = body else {
        return Err(ClientError::invalid("an upload needs a raw body"));
    };
    let header = header.ok_or_else(|| ClientError::invalid("invalid upload"))?;
    if header == RAW_PROBE && bytes.is_empty() {
        return Ok(None);
    }
    let meta = parse_upload_meta(header).map_err(ClientError::invalid)?;
    Ok(Some((meta, bytes.as_slice())))
}

/// Upload one chat file and answer the server's reference to it. The WebView sends the
/// file's bytes as the raw body, never a path, and its metadata (workspace, file name, type,
/// request id, progress channel) in one header. Progress goes to that channel as
/// `{sent, total}`; `client_cancel` with the request id stops the upload.
///
/// An empty body with the header `probe` sends nothing and answers `{raw: true}`: the
/// WebView asks once, so a file is never serialized into JSON where raw bodies fail.
#[tauri::command]
pub async fn client_upload(
    session: State<'_, Session>,
    webview: Webview,
    request: tauri::ipc::Request<'_>,
) -> Result<Value, ClientError> {
    let header = request
        .headers()
        .get(UPLOAD_HEADER)
        .and_then(|v| v.to_str().ok());
    let Some((meta, raw)) = upload_parts(header, request.body())? else {
        return Ok(json!({ "raw": true }));
    };
    let channel: Channel<UploadProgress> = JavaScriptChannelId::from_str(&meta.progress)
        .map_err(ClientError::invalid)?
        .channel_on(webview);
    let progress: Progress = Arc::new(move |sent, total| {
        let _ = channel.send(UploadProgress { sent, total });
    });
    // The one copy the host keeps: the IPC body is borrowed from the invoke message for the
    // whole command and cannot be taken, and the request needs an owned buffer. Every chunk
    // sent is a slice of this one.
    let bytes = Bytes::copy_from_slice(raw);
    session.relay()?.upload(&meta, bytes, progress).await
}

#[tauri::command]
pub async fn client_room(
    session: State<'_, Session>,
    request: crate::auth::rooms::RoomRequest,
) -> Result<Value, ClientError> {
    session.relay()?.room(&request).await
}

#[cfg(test)]
mod tests {
    use super::{
        demo_build, forward, from_server, identity_fits_target, relay_turn, session_service, start,
        stream_end, upload_parts, ClientError, FileOpened, Session, StartError, StreamFrame,
        StreamRequest, BETA_IDENTIFIER, STABLE_IDENTIFIER, STREAM_END,
    };
    use std::str::FromStr;
    use tauri::ipc::{InvokeBody, JavaScriptChannelId};

    const META: &str = "workspace=ws_acme&name=a.txt&request=r1&progress=__CHANNEL__%3A7";

    #[test]
    fn a_file_shown_in_its_folder_without_its_download_mark_says_so() {
        let json = |opened: FileOpened| serde_json::to_value(opened).unwrap();
        assert_eq!(
            json(FileOpened::new("a.exe".into(), "revealed", true)),
            serde_json::json!({ "filename": "a.exe", "outcome": "revealed", "unmarked": true })
        );
        assert_eq!(
            json(FileOpened::new("a.exe".into(), "revealed", false)),
            serde_json::json!({ "filename": "a.exe", "outcome": "revealed" })
        );
        // A passive file opened in its viewer runs nothing: no warning.
        assert_eq!(
            json(FileOpened::new("a.pdf".into(), "opened", true)),
            serde_json::json!({ "filename": "a.pdf", "outcome": "opened" })
        );
    }

    #[test]
    fn an_upload_takes_its_bytes_raw_and_its_metadata_from_the_header() {
        let body = InvokeBody::Raw(b"hello".to_vec());
        let (meta, bytes) = upload_parts(Some(META), &body).unwrap().unwrap();
        assert_eq!(bytes, b"hello");
        assert_eq!(meta.workspace_id, "ws_acme");
        assert_eq!(meta.file_name, "a.txt");
        assert_eq!(meta.request_id, "r1");
        assert_eq!(meta.mime_type, "text/plain");
        // The progress channel named in the header is one the WebView can have made.
        assert!(JavaScriptChannelId::from_str(&meta.progress).is_ok());
        assert!(JavaScriptChannelId::from_str("not a channel").is_err());
    }

    #[test]
    fn an_upload_the_webview_serialized_is_refused_and_the_probe_sends_nothing() {
        // The postMessage fallback hands the host JSON: refused, so the WebView never uploads that way.
        let json = InvokeBody::Json(serde_json::json!([104, 105]));
        let refused = upload_parts(Some(META), &json).unwrap_err();
        assert_eq!(refused.code, "INVALID_REQUEST");
        assert!(upload_parts(Some("probe"), &json).is_err());
        // An empty raw body under `probe`: only the question whether raw bodies arrive.
        assert!(upload_parts(Some("probe"), &InvokeBody::Raw(Vec::new()))
            .unwrap()
            .is_none());
        // `probe` with bytes, no header, or bad metadata: refused.
        assert!(upload_parts(Some("probe"), &InvokeBody::Raw(b"x".to_vec())).is_err());
        assert!(upload_parts(None, &InvokeBody::Raw(b"x".to_vec())).is_err());
        assert!(upload_parts(Some("workspace=w"), &InvokeBody::Raw(b"x".to_vec())).is_err());
    }
    use crate::auth::issuer::PRODUCTION_ISSUER;
    use serde_json::{json, Value};
    use std::sync::Mutex;

    /// A Dewee Cloud other than production, as a beta build is compiled with.
    const STAGING: &str = "https://staging.example";

    fn config(text: &str) -> Value {
        serde_json::from_str(text).unwrap()
    }

    /// The identifiers the host checks are the ones the configs give each app.
    #[test]
    fn stable_and_beta_identities_match_their_configs() {
        let stable = config(include_str!("../tauri.conf.json"));
        let beta = config(include_str!("../tauri.beta.conf.json"));
        assert_eq!(stable["identifier"], STABLE_IDENTIFIER);
        assert_eq!(beta["identifier"], BETA_IDENTIFIER);
    }

    #[test]
    fn signs_in_only_where_the_app_identity_belongs() {
        assert!(identity_fits_target(STABLE_IDENTIFIER, false));
        assert!(
            !identity_fits_target(STABLE_IDENTIFIER, true),
            "stable on staging"
        );
        assert!(identity_fits_target(BETA_IDENTIFIER, true));
        assert!(
            !identity_fits_target(BETA_IDENTIFIER, false),
            "beta on production"
        );
        assert!(identity_fits_target("example.fork.desktop", false));
    }

    #[test]
    fn names_the_secure_store_after_the_app_and_keeps_none_in_a_demo_build() {
        let stable = session_service(false, STABLE_IDENTIFIER, PRODUCTION_ISSUER);
        assert_eq!(stable, Ok(Some("sh.dewee.desktop".to_string())));
        let beta = session_service(false, BETA_IDENTIFIER, STAGING);
        assert_eq!(beta, Ok(Some("sh.dewee.desktop.beta".to_string())));
        // Stable compiled with a staging target, and beta with production, refuse to start.
        assert!(session_service(false, STABLE_IDENTIFIER, STAGING).is_err());
        assert!(session_service(false, BETA_IDENTIFIER, PRODUCTION_ISSUER).is_err());
        // A demo build touches no stored sign-in, whatever it was built as.
        assert_eq!(session_service(true, STABLE_IDENTIFIER, STAGING), Ok(None));
        assert_eq!(
            session_service(true, BETA_IDENTIFIER, PRODUCTION_ISSUER),
            Ok(None)
        );
    }

    #[test]
    fn a_build_that_may_not_sign_in_starts_with_no_session_and_says_why() {
        let refusal = StartError::WrongCloud("built for another Dewee Cloud".to_string());
        let (session, refused) = start(Err(refusal));
        assert_eq!(
            refused.as_ref().map(StartError::detail),
            Some("built for another Dewee Cloud")
        );
        assert!(session.auth().is_err(), "nothing can sign in");
        assert!(session.relay().is_err(), "nothing can reach a workspace");
        let (_, refused) = start(Ok(Session(None)));
        assert_eq!(refused, None);
    }

    #[test]
    fn says_a_different_cloud_only_when_that_is_why_the_app_cannot_start() {
        let wrong = session_service(false, STABLE_IDENTIFIER, STAGING).unwrap_err();
        assert!(matches!(wrong, StartError::WrongCloud(_)));
        assert_eq!(
            wrong.message("Dewee"),
            "This copy of Dewee was built for a different Dewee Cloud, so it cannot start. \
             Download Dewee again from the Dewee releases page."
        );
        let setup = StartError::Setup("TLS backend unavailable".to_string());
        assert_eq!(
            setup.message("Dewee Beta"),
            "Dewee Beta could not start. Open it again; if this keeps happening, download \
             Dewee Beta again from the Dewee releases page."
        );
        for message in [wrong.message("Dewee"), setup.message("Dewee Beta")] {
            assert!(!message.contains("  "), "{message}");
        }
    }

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
        assert!(demo_build(false, Some("1")), "a build with the demo flag");
        assert!(!demo_build(false, None), "stable build");
        assert!(
            !demo_build(false, Some("")),
            "stable build with the flag cleared"
        );
        assert!(!demo_build(false, Some("0")));
    }
}
