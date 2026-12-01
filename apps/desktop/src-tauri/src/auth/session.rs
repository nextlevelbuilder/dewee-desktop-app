//! The signed-in session, owned by the native host. The WebView sees only display
//! identity (`SessionView`, `AccountView`) and relay answers; tokens never leave here.
//!
//! - Sign-in: RFC 8252 loopback with PKCE S256 and `state`, through the system browser.
//! - One refresh at a time: every use of the tokens goes through one async lock, because
//!   the server ends the whole sign-in when a refresh token is used twice.
//! - Rotated refresh tokens are written to the secure store before they are used; when
//!   that fails the session ends instead of continuing on a token no restart could use.
//! - Only a definitive refusal (400/401 from refresh) ends a session. Network errors,
//!   5xx and 429 keep it.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex as SyncMutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{oneshot, Mutex};

use super::api::{Api, ApiError, Probe, StreamFrame, CLIENT_ID};
use super::issuer::{valid_agent_key, valid_segment, Issuer};
use super::loopback::{CallbackError, Loopback, PageLocale};
use super::secret::{random_token, Pkce, Secret};
use super::store::{AccountRecord, Accounts, StoreError, WorkspaceRef};

/// Refresh this long before the access token's stated expiry.
const EXPIRY_SKEW: Duration = Duration::from_secs(60);
/// How long a sign-in waits for the browser.
pub const CALLBACK_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const REVOKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Refresh refusals that mean the sign-in is over. Anything else, including a bare 400
/// or 401 without the server's error envelope, keeps the session.
const ENDED_SIGN_IN: [&str; 5] = [
    "invalid_grant",
    "invalid_client",
    "unauthenticated",
    "token_expired",
    "token_revoked",
];

/// The session as the WebView sees it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum SessionView {
    SignedOut,
    SignedIn { account: AccountView },
}

/// The session with a number that grows on every change, so the WebView can drop an
/// older notification that arrives after a newer answer.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct SessionSnapshot {
    pub generation: u64,
    pub session: SessionView,
}

/// Display identity of an account. Never a token.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct AccountView {
    pub id: String,
    pub user: UserView,
    pub workspace: Option<WorkspaceView>,
    pub server: &'static str,
    #[serde(rename = "where")]
    pub location: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct UserView {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct WorkspaceView {
    pub id: String,
    pub name: String,
}

/// What discovery reports about a server.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerView {
    pub origin: String,
    pub host: String,
    pub kind: &'static str,
    /// The client API does not report a version; the app shows availability instead.
    pub version: String,
    pub required_version: String,
    pub compatible: bool,
    pub sign_in_method: &'static str,
    pub private_ca: bool,
}

/// Why a sign-in step failed, as the start screens explain it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum AuthFailure {
    Unreachable,
    /// The server does not offer this app's sign-in (switched off or not supported).
    NotOffered,
    Expired,
    Denied,
    Cancelled,
    /// The OS secure store is unavailable, so the app will not keep a session.
    SecureStore,
    Failed,
}

#[derive(Serialize)]
pub struct AuthError {
    pub reason: AuthFailure,
}

impl From<AuthFailure> for AuthError {
    fn from(reason: AuthFailure) -> Self {
        Self { reason }
    }
}

/// A relay failure in the client's error shape (`@dewee/core` `ErrorShape`), so the
/// WebView classifies it with `classifyError` like any Gateway error.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientError {
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl ClientError {
    fn new(code: &'static str, message: &str) -> Self {
        Self {
            code,
            message: message.to_string(),
            retryable: None,
            retry_after_ms: None,
            details: None,
        }
    }

    pub fn signed_out() -> Self {
        Self::new("UNAUTHENTICATED", "Sign in to Dewee to continue.")
    }

    fn invalid(message: &str) -> Self {
        Self::new("INVALID_REQUEST", message)
    }

    fn secure_store() -> Self {
        let mut error = Self::new(
            "UNAUTHENTICATED",
            "The secure store is unavailable, so the sign-in was not kept.",
        );
        error.details = Some(json!({ "relay_code": "secure_store_unavailable" }));
        error
    }
}

/// Map a relay answer to the client's error codes. `side_effect` marks calls whose
/// outcome is unknown when no answer arrives (a chat turn, a stop).
pub fn map_api_error(error: &ApiError, side_effect: bool) -> ClientError {
    let ApiError::Status {
        status,
        code,
        message,
        retry_after_seconds,
    } = error
    else {
        return if side_effect {
            ClientError::new(
                "INTERNAL",
                "No answer from the server; the outcome is unknown.",
            )
        } else {
            ClientError::new("UNAVAILABLE", "The server could not be reached.")
        };
    };
    let mapped = match (*status, code.as_str()) {
        (401, _) => "UNAUTHENTICATED",
        (_, "membership_suspended") => "TENANT_ACCESS_REVOKED",
        (_, "forbidden" | "scope_required" | "origin_not_allowed" | "admin_required") => {
            "PERMISSION_DENIED"
        }
        (_, "client_unavailable") => "NOT_IMPLEMENTED",
        (403, _) => "PERMISSION_DENIED",
        (404, _) => "NOT_FOUND",
        (409, "run_in_progress") => "SESSION_CONFLICT",
        (429, _) => "RATE_LIMITED",
        (400, _) => "INVALID_REQUEST",
        (s, _) if s >= 500 && side_effect => "INTERNAL",
        (s, _) if s >= 500 => "UNAVAILABLE",
        _ => "INVALID_REQUEST",
    };
    let mut out = ClientError::new(mapped, message);
    if *status == 429 {
        // The server refused before doing anything and said when to come back, so
        // sending the same request again later is safe, even for a chat turn.
        out.retryable = Some(true);
        out.retry_after_ms = retry_after_seconds.map(|s| s.saturating_mul(1000));
    }
    out.details = Some(json!({ "relay_code": code, "status": status }));
    out
}

type Opener = Box<dyn Fn(&str) -> Result<(), String> + Send + Sync>;
type Notifier = Box<dyn Fn(&SessionSnapshot) + Send + Sync>;
type Resolver = Box<dyn Fn(&str, &str) -> Result<Issuer, String> + Send + Sync>;

/// What the session manager needs from its host: a browser, a way to announce
/// session changes, the secure store and the issuer rules.
pub struct Host {
    pub api: Api,
    pub accounts: Accounts,
    pub open_browser: Opener,
    pub notify: Notifier,
    pub resolve_issuer: Resolver,
    pub callback_timeout: Duration,
}

struct Active {
    record: AccountRecord,
    issuer: Issuer,
    refresh: Secret,
    access: Option<(Secret, Instant)>,
}

struct Pending {
    attempt: u64,
    cancel: oneshot::Sender<()>,
    url: String,
}

enum RefreshError {
    /// The server refused the refresh token: this sign-in is over.
    Definitive,
    /// The rotated token could not be stored; it was revoked.
    StoreFailed,
    Other(ApiError),
}

pub struct SessionManager {
    host: Host,
    active: Mutex<Option<Active>>,
    view: SyncMutex<SessionSnapshot>,
    /// Changes whenever the session changes; a running stream stops forwarding then.
    generation: AtomicU64,
    pending: SyncMutex<Option<Pending>>,
    attempts: AtomicU64,
}

impl SessionManager {
    pub fn new(host: Host) -> Self {
        Self {
            host,
            active: Mutex::new(None),
            view: SyncMutex::new(SessionSnapshot {
                generation: 0,
                session: SessionView::SignedOut,
            }),
            generation: AtomicU64::new(0),
            pending: SyncMutex::new(None),
            attempts: AtomicU64::new(0),
        }
    }

    /// Load the active account stored on this device, without contacting the server.
    pub async fn restore(&self) {
        let mut active = self.active.lock().await;
        let Ok(index) = self.host.accounts.index() else {
            return;
        };
        let Some(record) = index
            .active
            .as_deref()
            .and_then(|id| index.accounts.iter().find(|a| a.id == id))
            .cloned()
        else {
            return;
        };
        let (Ok(Some(refresh)), Ok(issuer)) = (
            self.host.accounts.refresh_token(&record.id),
            (self.host.resolve_issuer)("self-hosted", &record.issuer),
        ) else {
            return;
        };
        *active = Some(Active {
            record,
            issuer,
            refresh,
            access: None,
        });
        self.publish(&active);
    }

    pub fn snapshot(&self) -> SessionSnapshot {
        match self.view.lock() {
            Ok(snapshot) => snapshot.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }

    #[cfg(test)]
    pub fn session(&self) -> SessionView {
        self.snapshot().session
    }

    fn publish(&self, active: &Option<Active>) {
        let view = match active {
            Some(a) => SessionView::SignedIn {
                account: account_view(&a.record),
            },
            None => SessionView::SignedOut,
        };
        // Callers hold the session lock, so publications never interleave.
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let snapshot = SessionSnapshot {
            generation,
            session: view,
        };
        match self.view.lock() {
            Ok(mut current) => *current = snapshot.clone(),
            Err(poisoned) => *poisoned.into_inner() = snapshot.clone(),
        }
        (self.host.notify)(&snapshot);
    }

    pub async fn discover(&self, origin: &str, kind: &str) -> Result<ServerView, AuthFailure> {
        let issuer = (self.host.resolve_issuer)(kind, origin).map_err(|_| AuthFailure::Failed)?;
        match self.host.api.probe(&issuer).await {
            Probe::Available => Ok(ServerView {
                origin: issuer.as_str().to_string(),
                host: issuer.host(),
                kind: if issuer.is_cloud() {
                    "cloud"
                } else {
                    "self-hosted"
                },
                version: String::new(),
                required_version: String::new(),
                compatible: true,
                // The app explains the browser step in the person's language.
                sign_in_method: "",
                private_ca: false,
            }),
            Probe::NotOffered => Err(AuthFailure::NotOffered),
            Probe::Unreachable => Err(AuthFailure::Unreachable),
        }
    }

    /// Sign in through the system browser. `on_waiting` gets the time (ms since the
    /// epoch) when the pending browser step expires; `locale` is the language of the
    /// page the browser shows when it returns.
    pub async fn begin(
        &self,
        origin: &str,
        kind: &str,
        locale: PageLocale,
        on_waiting: impl FnOnce(u64),
    ) -> Result<AccountView, AuthFailure> {
        let issuer = (self.host.resolve_issuer)(kind, origin).map_err(|_| AuthFailure::Failed)?;
        // Refuse before the browser opens: a session we could not keep is no session.
        self.host
            .accounts
            .check_available()
            .map_err(|_| AuthFailure::SecureStore)?;
        let pkce = Pkce::generate().map_err(|_| AuthFailure::Failed)?;
        let state = random_token(32).map_err(|_| AuthFailure::Failed)?;
        let loopback = Loopback::bind().await.map_err(|_| AuthFailure::Failed)?;
        let redirect_uri = loopback.redirect_uri();
        let mut url = issuer.url("/oauth/client/authorize");
        url.query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", CLIENT_ID)
            .append_pair("redirect_uri", &redirect_uri)
            .append_pair("code_challenge", &pkce.challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", &state)
            .append_pair("scope", "workspaces chat");

        let (cancel, cancelled) = oneshot::channel();
        let attempt = self.attempts.fetch_add(1, Ordering::SeqCst) + 1;
        if let Ok(mut pending) = self.pending.lock() {
            // A newer sign-in replaces an older one; dropping its sender cancels it.
            *pending = Some(Pending {
                attempt,
                cancel,
                url: url.to_string(),
            });
        }
        let outcome = async {
            (self.host.open_browser)(url.as_str()).map_err(|_| AuthFailure::Failed)?;
            on_waiting(now_ms().saturating_add(duration_ms(self.host.callback_timeout)));
            let code = loopback
                .wait(&state, self.host.callback_timeout, cancelled, locale)
                .await
                .map_err(|e| match e {
                    CallbackError::Denied => AuthFailure::Denied,
                    CallbackError::Expired => AuthFailure::Expired,
                    CallbackError::Cancelled => AuthFailure::Cancelled,
                    CallbackError::Refused(_) | CallbackError::Io => AuthFailure::Failed,
                })?;
            self.complete(&issuer, &code, &pkce.verifier, &redirect_uri)
                .await
        }
        .await;
        if let Ok(mut pending) = self.pending.lock() {
            if pending.as_ref().is_some_and(|p| p.attempt == attempt) {
                *pending = None;
            }
        }
        outcome
    }

    async fn complete(
        &self,
        issuer: &Issuer,
        code: &Secret,
        verifier: &Secret,
        redirect_uri: &str,
    ) -> Result<AccountView, AuthFailure> {
        let tokens = self
            .host
            .api
            .exchange(issuer, code, verifier, redirect_uri)
            .await
            .map_err(|e| match e {
                ApiError::Network => AuthFailure::Unreachable,
                ApiError::Status { status: 404, .. } => AuthFailure::NotOffered,
                ApiError::Status { .. } => AuthFailure::Failed,
            })?;
        let record = match self.identify(issuer, &tokens.access).await {
            Ok(record) => record,
            Err(failure) => {
                let _ = tokio::time::timeout(
                    REVOKE_TIMEOUT,
                    self.host.api.revoke(issuer, &tokens.refresh),
                )
                .await;
                return Err(failure);
            }
        };
        let mut active = self.active.lock().await;
        if let Err(error) = self.host.accounts.save_active(&record, &tokens.refresh) {
            let _ = tokio::time::timeout(
                REVOKE_TIMEOUT,
                self.host.api.revoke(issuer, &tokens.refresh),
            )
            .await;
            return Err(match error {
                StoreError::Unavailable => AuthFailure::SecureStore,
                StoreError::Full => AuthFailure::Failed,
            });
        }
        *active = Some(Active {
            record: record.clone(),
            issuer: issuer.clone(),
            refresh: tokens.refresh,
            access: Some((tokens.access, expiry(tokens.expires_in))),
        });
        self.publish(&active);
        Ok(account_view(&record))
    }

    /// The signed-in person and the workspace to open: the first ready one, else the first.
    async fn identify(
        &self,
        issuer: &Issuer,
        access: &Secret,
    ) -> Result<AccountRecord, AuthFailure> {
        let api = &self.host.api;
        let me = api
            .get_json(issuer, "/api/client/v1/me", &[], access)
            .await
            .map_err(|_| AuthFailure::Failed)?;
        let user = &me["user"];
        let user_id = user["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or(AuthFailure::Failed)?;
        let name = user["display_name"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| user["email"].as_str())
            .unwrap_or(user_id);
        let workspaces = api
            .get_json(issuer, "/api/client/v1/workspaces", &[], access)
            .await
            .map_err(|_| AuthFailure::Failed)?;
        let list = workspaces["workspaces"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let pick = list
            .iter()
            .find(|w| w["status"] == "ready")
            .or_else(|| list.first())
            .and_then(|w| {
                let id = w["id"].as_str()?;
                valid_segment(id).then(|| WorkspaceRef {
                    id: id.to_string(),
                    name: w["name"].as_str().unwrap_or(id).to_string(),
                })
            });
        Ok(AccountRecord::new(issuer.as_str(), user_id, name, pick))
    }

    /// Stop the pending sign-in; its listener closes and nothing is stored.
    pub fn cancel(&self) {
        if let Ok(mut pending) = self.pending.lock() {
            if let Some(p) = pending.take() {
                let _ = p.cancel.send(());
            }
        }
    }

    /// Open the pending sign-in page again.
    pub fn reopen(&self) -> Result<(), AuthFailure> {
        let url = self
            .pending
            .lock()
            .ok()
            .and_then(|p| p.as_ref().map(|p| p.url.clone()))
            .ok_or(AuthFailure::Failed)?;
        (self.host.open_browser)(&url).map_err(|_| AuthFailure::Failed)
    }

    pub fn accounts(&self) -> Result<Vec<AccountView>, AuthFailure> {
        let index = self
            .host
            .accounts
            .index()
            .map_err(|_| AuthFailure::SecureStore)?;
        Ok(index.accounts.iter().map(account_view).collect())
    }

    /// Make a stored account active, after the server confirms its sign-in still holds.
    pub async fn switch_to(&self, id: &str) -> Result<AccountView, AuthFailure> {
        let mut active = self.active.lock().await;
        let index = self
            .host
            .accounts
            .index()
            .map_err(|_| AuthFailure::SecureStore)?;
        let record = index
            .accounts
            .iter()
            .find(|a| a.id == id)
            .cloned()
            .ok_or(AuthFailure::Failed)?;
        let refresh = self
            .host
            .accounts
            .refresh_token(id)
            .map_err(|_| AuthFailure::SecureStore)?
            .ok_or(AuthFailure::Failed)?;
        let issuer = (self.host.resolve_issuer)("self-hosted", &record.issuer)
            .map_err(|_| AuthFailure::Failed)?;
        let mut candidate = Active {
            record: record.clone(),
            issuer,
            refresh,
            access: None,
        };
        match self.refresh(&mut candidate).await {
            Ok(_) => {
                self.host
                    .accounts
                    .set_active(Some(id))
                    .map_err(|_| AuthFailure::SecureStore)?;
                *active = Some(candidate);
                self.publish(&active);
                Ok(account_view(&record))
            }
            Err(RefreshError::Definitive) => {
                let _ = self.host.accounts.remove(id);
                Err(AuthFailure::Expired)
            }
            Err(RefreshError::StoreFailed) => {
                let _ = self.host.accounts.remove(id);
                Err(AuthFailure::SecureStore)
            }
            Err(RefreshError::Other(ApiError::Network)) => Err(AuthFailure::Unreachable),
            Err(RefreshError::Other(_)) => Err(AuthFailure::Failed),
        }
    }

    /// Sign an account out of this device: revoke its sign-in on the server (best
    /// effort, bounded), then delete its token and list entry. The local deletion always
    /// happens; a revoke that could not reach the server leaves a token nobody holds.
    pub async fn sign_out(&self, id: &str) -> Result<(), AuthFailure> {
        let mut active = self.active.lock().await;
        let index = self
            .host
            .accounts
            .index()
            .map_err(|_| AuthFailure::SecureStore)?;
        let is_active = active.as_ref().is_some_and(|a| a.record.id == id);
        if !is_active && !index.accounts.iter().any(|a| a.id == id) {
            return Err(AuthFailure::Failed);
        }
        let held = match active.as_ref() {
            Some(a) if is_active => Some((a.issuer.clone(), a.refresh.clone())),
            _ => {
                let issuer = index
                    .accounts
                    .iter()
                    .find(|a| a.id == id)
                    .and_then(|a| (self.host.resolve_issuer)("self-hosted", &a.issuer).ok());
                let refresh = self
                    .host
                    .accounts
                    .refresh_token(id)
                    .map_err(|_| AuthFailure::SecureStore)?;
                issuer.zip(refresh)
            }
        };
        if let Some((issuer, refresh)) = held {
            let _ =
                tokio::time::timeout(REVOKE_TIMEOUT, self.host.api.revoke(&issuer, &refresh)).await;
        }
        let removed = self.host.accounts.remove(id);
        // The server side has ended; the app stops using the session even when the
        // secure store refused the deletion, and reports that deletion failure.
        if is_active {
            *active = None;
            self.publish(&active);
        }
        removed.map_err(|_| AuthFailure::SecureStore)
    }

    /// Rotate `account`'s tokens. Callers hold the session lock, so refreshes never overlap.
    async fn refresh(&self, account: &mut Active) -> Result<Secret, RefreshError> {
        match self
            .host
            .api
            .refresh(&account.issuer, &account.refresh)
            .await
        {
            Ok(tokens) => {
                if self
                    .host
                    .accounts
                    .set_refresh_token(&account.record.id, &tokens.refresh)
                    .is_err()
                {
                    let _ = tokio::time::timeout(
                        REVOKE_TIMEOUT,
                        self.host.api.revoke(&account.issuer, &tokens.refresh),
                    )
                    .await;
                    return Err(RefreshError::StoreFailed);
                }
                account.refresh = tokens.refresh;
                account.access = Some((tokens.access.clone(), expiry(tokens.expires_in)));
                Ok(tokens.access)
            }
            Err(ApiError::Status {
                status: 400 | 401,
                code,
                ..
            }) if ENDED_SIGN_IN.contains(&code.as_str()) => Err(RefreshError::Definitive),
            Err(other) => Err(RefreshError::Other(other)),
        }
    }

    /// Confirm a restored session with the server, so a sign-in that ended while the
    /// app was closed (signed out elsewhere, expired, revoked) ends here too. Only a
    /// definitive refusal ends it; an unreachable server keeps it.
    pub async fn confirm(&self) {
        let _ = self.bearer(None).await;
    }

    /// A valid access token for the active session, refreshing it when needed.
    /// `failed` is a token the server just refused; it is not handed out again.
    async fn bearer(&self, failed: Option<&Secret>) -> Result<(Issuer, Secret, u64), ClientError> {
        let mut guard = self.active.lock().await;
        let generation = self.generation.load(Ordering::SeqCst);
        let account = guard.as_mut().ok_or_else(ClientError::signed_out)?;
        if let Some((token, expires)) = &account.access {
            let refused = failed.is_some_and(|f| f.same_as(token));
            if !refused && Instant::now() + EXPIRY_SKEW < *expires {
                return Ok((account.issuer.clone(), token.clone(), generation));
            }
        }
        account.access = None;
        match self.refresh(account).await {
            Ok(token) => Ok((account.issuer.clone(), token, generation)),
            Err(RefreshError::Other(e)) => Err(map_api_error(&e, false)),
            Err(ended) => {
                if let Some(account) = guard.take() {
                    let _ = self.host.accounts.remove(&account.record.id);
                }
                self.publish(&guard);
                Err(match ended {
                    RefreshError::StoreFailed => ClientError::secure_store(),
                    _ => ClientError::signed_out(),
                })
            }
        }
    }

    /// Run a relay call with the current token; after a 401 retry once with a fresh one.
    async fn call<F, Fut>(&self, side_effect: bool, request: F) -> Result<Value, ClientError>
    where
        F: Fn(Issuer, Secret) -> Fut,
        Fut: std::future::Future<Output = Result<Value, ApiError>>,
    {
        let (issuer, token, _) = self.bearer(None).await?;
        match request(issuer, token.clone()).await {
            Err(e) if e.status() == Some(401) => {
                let (issuer, token, _) = self.bearer(Some(&token)).await?;
                request(issuer, token)
                    .await
                    .map_err(|e| map_api_error(&e, side_effect))
            }
            other => other.map_err(|e| map_api_error(&e, side_effect)),
        }
    }

    pub async fn workspaces(&self) -> Result<Value, ClientError> {
        let api = &self.host.api;
        self.call(false, |issuer, token| async move {
            api.get_json(&issuer, "/api/client/v1/workspaces", &[], &token)
                .await
        })
        .await
    }

    pub async fn agents(&self, workspace_id: &str) -> Result<Value, ClientError> {
        let path = workspace_path(workspace_id, "agents")?;
        let api = &self.host.api;
        self.call(false, |issuer, token| {
            let path = path.clone();
            async move { api.get_json(&issuer, &path, &[], &token).await }
        })
        .await
    }

    pub async fn sessions(&self, request: &SessionsRequest) -> Result<Value, ClientError> {
        let path = workspace_path(&request.workspace_id, "sessions")?;
        let mut query = vec![
            (
                "limit",
                request.limit.unwrap_or(20).clamp(1, 50).to_string(),
            ),
            (
                "offset",
                request.offset.unwrap_or(0).min(100_000).to_string(),
            ),
        ];
        if let Some(agent_key) = &request.agent_key {
            if !valid_agent_key(agent_key) {
                return Err(ClientError::invalid("invalid agent key"));
            }
            query.push(("agent_key", agent_key.clone()));
        }
        let api = &self.host.api;
        self.call(false, |issuer, token| {
            let (path, query) = (path.clone(), query.clone());
            async move { api.get_json(&issuer, &path, &query, &token).await }
        })
        .await
    }

    pub async fn history(&self, request: &HistoryRequest) -> Result<Value, ClientError> {
        let path = workspace_path(&request.workspace_id, "chat/history")?;
        check_text(&request.session_key, 256, "session key")?;
        let mut body = json!({ "session_key": request.session_key });
        if let Some(cursor) = &request.cursor {
            check_text(cursor, 512, "cursor")?;
            body["cursor"] = json!(cursor);
        }
        if let Some(limit) = request.limit {
            body["limit"] = json!(limit.clamp(1, 200));
        }
        self.post(path, body, false).await
    }

    pub async fn abort(&self, request: &AbortRequest) -> Result<Value, ClientError> {
        let path = workspace_path(&request.workspace_id, "chat/abort")?;
        check_text(&request.session_key, 256, "session key")?;
        let mut body = json!({ "session_key": request.session_key });
        if let Some(run_id) = &request.run_id {
            check_text(run_id, 256, "run id")?;
            body["run_id"] = json!(run_id);
        }
        if let Some(agent_key) = &request.agent_key {
            if !valid_agent_key(agent_key) {
                return Err(ClientError::invalid("invalid agent key"));
            }
            body["agent_key"] = json!(agent_key);
        }
        self.post(path, body, true).await
    }

    async fn post(
        &self,
        path: String,
        body: Value,
        side_effect: bool,
    ) -> Result<Value, ClientError> {
        let api = &self.host.api;
        self.call(side_effect, |issuer, token| {
            let (path, body) = (path.clone(), body.clone());
            async move { api.post_json(&issuer, &path, &body, &token).await }
        })
        .await
    }

    /// Send a chat turn and forward its events. Forwarding stops when the session
    /// changes. Only a 401 before any event is retried: any other failure leaves the
    /// turn's outcome unknown, so it is reported, never resent.
    pub async fn stream(
        &self,
        request: &StreamRequest,
        on_frame: &mut (dyn FnMut(StreamFrame) + Send),
    ) -> Result<(), ClientError> {
        let path = workspace_path(&request.workspace_id, "chat/stream")?;
        check_text(&request.message, 32 * 1024, "message")?;
        let mut body = json!({ "message": request.message });
        if let Some(agent_key) = &request.agent_key {
            if !valid_agent_key(agent_key) {
                return Err(ClientError::invalid("invalid agent key"));
            }
            body["agent_key"] = json!(agent_key);
        }
        if let Some(session_key) = &request.session_key {
            check_text(session_key, 256, "session key")?;
            body["session_key"] = json!(session_key);
        }
        let api = &self.host.api;
        let (issuer, token, generation) = self.bearer(None).await?;
        let same_session = |g: u64| move || self.generation.load(Ordering::SeqCst) == g;
        match api
            .stream(
                &issuer,
                &path,
                &body,
                &token,
                &same_session(generation),
                on_frame,
            )
            .await
        {
            Err(e) if e.status() == Some(401) => {
                let (issuer, token, generation) = self.bearer(Some(&token)).await?;
                api.stream(
                    &issuer,
                    &path,
                    &body,
                    &token,
                    &same_session(generation),
                    on_frame,
                )
                .await
                .map_err(|e| map_api_error(&e, true))
            }
            other => other.map_err(|e| map_api_error(&e, true)),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionsRequest {
    pub workspace_id: String,
    pub agent_key: Option<String>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HistoryRequest {
    pub workspace_id: String,
    pub session_key: String,
    pub cursor: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AbortRequest {
    pub workspace_id: String,
    pub session_key: String,
    pub run_id: Option<String>,
    pub agent_key: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StreamRequest {
    pub workspace_id: String,
    pub message: String,
    pub agent_key: Option<String>,
    pub session_key: Option<String>,
}

fn workspace_path(workspace_id: &str, tail: &str) -> Result<String, ClientError> {
    if !valid_segment(workspace_id) {
        return Err(ClientError::invalid("invalid workspace id"));
    }
    Ok(format!("/api/client/v1/workspaces/{workspace_id}/{tail}"))
}

fn check_text(value: &str, max: usize, what: &str) -> Result<(), ClientError> {
    if value.is_empty()
        || value.len() > max
        || value
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        return Err(ClientError::invalid(&format!("invalid {what}")));
    }
    Ok(())
}

fn account_view(record: &AccountRecord) -> AccountView {
    let cloud = Issuer::parse(&record.issuer).is_ok_and(|i| i.is_cloud());
    AccountView {
        id: record.id.clone(),
        user: UserView {
            id: record.user_id.clone(),
            name: record.name.clone(),
        },
        workspace: record.workspace.as_ref().map(|w| WorkspaceView {
            id: w.id.clone(),
            name: w.name.clone(),
        }),
        server: if cloud { "cloud" } else { "self-hosted" },
        location: url::Url::parse(&record.issuer)
            .ok()
            .and_then(|u| u.host_str().map(str::to_string))
            .unwrap_or_default(),
    }
}

fn expiry(expires_in: u64) -> Instant {
    Instant::now() + Duration::from_secs(expires_in.min(24 * 60 * 60))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(duration_ms)
        .unwrap_or(0)
}

fn duration_ms(d: Duration) -> u64 {
    u64::try_from(d.as_millis()).unwrap_or(u64::MAX)
}
