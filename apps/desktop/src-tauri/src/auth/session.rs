//! The signed-in session, owned by the native host. The WebView sees only display
//! identity (`SessionView`, `AccountView`) and relay answers; tokens never leave here.
//!
//! - Sign-in: RFC 8252 loopback with PKCE S256 and `state`, through the system browser.
//! - One refresh at a time: every use of the tokens goes through one async lock, because
//!   the server ends the whole sign-in when a refresh token is used twice.
//! - Rotated refresh tokens are written to the secure store before they are used; when
//!   that fails the session ends instead of continuing on a token no restart could use.
//! - Only a definitive refusal (400/401 from refresh) ends a session; 5xx and 429 keep
//!   it. A refresh whose answer never arrived is sent once more with the same token: if
//!   the first one did reach the server, the server reads the second as reuse and ends
//!   the sign-in, so the session ends here too, with a notice saying why.
//! - A request and its retry run as one account: when the active account changed in
//!   between, the retry is not sent and the answer is not handed back.
//! - Secure-store calls run on blocking threads; listing reads a cached copy.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as SyncMutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{oneshot, Mutex};

use super::agent_changes::server_knows_agents_scope;
use super::api::{
    Api, ApiError, Download, Probe, Progress, StreamEnd, StreamFrame, CLIENT_ID, CONSOLE_REQUIRED,
    SOURCE_NOT_CONNECTED, TEAM_REVIEW_CLOSED,
};
use super::computer_policy::server_knows_computer_policy_scope;
use super::devbox_control::server_knows_devbox_control_scope;
use super::files;
use super::issuer::{valid_agent_key, valid_segment, Issuer};
use super::knowledge_add::server_knows_knowledge_write_scope;
use super::loopback::{CallbackError, Loopback, PageLocale, WaitHint};
use super::managed::{CertificatePin, ManagedConfig, PolicyView};
use super::media::{check_file, check_media, MediaRef, UploadMeta};
use super::peer::{self, Lookup};
use super::reads::{Reads, Running};
use super::search::{
    server_knows_devbox_scope, server_knows_search_scope, workspace_search_body,
    WorkspaceSearchRequest,
};
use super::secret::{random_token, Pkce, Secret};
use super::server_trust::ServerTrust;
use super::setup_actions::server_knows_actions_scope;
use super::store::{AccountIndex, AccountRecord, Accounts, StoreError, WorkspaceRef};
use super::tls_pins::{self, PinStore};
use super::tombstones::{LoadError, Mark, Tombstones};
use super::usage_caps::server_knows_usage_write_scope;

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

/// Where this platform's secure store keeps the sign-in, so the app can name it.
pub const SECURE_STORE: &str = if cfg!(target_os = "macos") {
    "keychain"
} else if cfg!(windows) {
    "credential-manager"
} else {
    "secret-service"
};

/// Something the person should know about a session that ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SignedOutNotice {
    /// Signed out, but the secure store refused to delete the saved sign-in. A marker
    /// keeps it from being restored; it is revoked and deleted the next time the app
    /// can use the store, at the latest at the next start.
    LocalCopyPending,
    /// Signed out, but neither the deletion nor the marker could be written: this
    /// device may still hold the sign-in and restore it at the next start.
    LocalCopyKept,
    /// The record of signed-out accounts is damaged, so every sign-in stored on this
    /// device was treated as signed out to be safe.
    RecordUnreadable,
    /// The record of signed-out accounts could not be opened just now (another program
    /// holds it), so no account was signed back in. Nothing was signed out.
    RecordUnavailable,
    /// A refresh answer was lost and the server then read the retry as token reuse,
    /// which ends the sign-in to protect the account.
    EndedForSafety,
}

/// The session as the WebView sees it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum SessionView {
    SignedOut {
        #[serde(skip_serializing_if = "Option::is_none")]
        notice: Option<SignedOutNotice>,
    },
    SignedIn {
        account: AccountView,
    },
}

impl SessionView {
    pub const SIGNED_OUT: Self = Self::SignedOut { notice: None };
}

/// The session with a number that grows on every change, so the WebView can drop an
/// older notification that arrives after a newer answer.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    pub generation: u64,
    pub session: SessionView,
    /// Which secure store this platform uses, for messages that name it.
    pub secure_store: &'static str,
    /// The name of this app's entries in that store (its identifier), when it keeps any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secure_store_entry: Option<&'static str>,
}

impl SessionSnapshot {
    /// The answer when this build keeps no session at all.
    pub fn signed_out() -> Self {
        Self {
            generation: 0,
            session: SessionView::SIGNED_OUT,
            secure_store: SECURE_STORE,
            secure_store_entry: None,
        }
    }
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
    /// The exact origin of the server the account signed in to (scheme, host and port, no
    /// trailing slash), from the stored sign-in. The app trusts only this origin to receive the
    /// file token the server signs into an agent's file link. None when it cannot be read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    /// The origin of that server's console, when its server check named one at this sign-in. For
    /// links the person opens only: no token ever goes to it. A `Box<str>` keeps `SessionView` small.
    #[serde(rename = "consoleOrigin", skip_serializing_if = "Option::is_none")]
    pub console_origin: Option<Box<str>>,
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

/// The organization's policy as the sign-in screen shows it (`auth_managed_server`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedServerView {
    #[serde(flatten)]
    pub policy: PolicyView,
    /// The server of the account the start did not restore because the policy does not
    /// allow it, as accounts store it.
    pub restore_skipped: Option<String>,
    /// Stored accounts on servers the policy does not allow: listed, never switched to.
    pub excluded_accounts: Vec<String>,
    /// The local log file that holds the start-up line, when the app has a log folder.
    pub log: Option<String>,
    /// The organization set certificate pins that this build does not enforce.
    pub pin_not_enforced: bool,
}

impl ManagedServerView {
    /// No managed policy: a demo build, or a build that could not start a session.
    pub fn absent() -> Self {
        Self {
            policy: PolicyView::Absent,
            restore_skipped: None,
            excluded_accounts: Vec::new(),
            log: None,
            pin_not_enforced: false,
        }
    }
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
    /// The device already keeps the most accounts it can.
    AccountLimit,
    /// The system does not let the app check which account a connection to its sign-in
    /// listener comes from, so the sign-in does not start.
    LocalCheck,
    /// The organization's managed policy allows only its own server on this device.
    ManagedServer,
    /// The server's chain does not run through the CA pinned for it, so nothing was sent.
    CertificateChanged,
    /// The operating system does not trust the server's certificate, so nothing was sent.
    CertificateUntrusted,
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

    pub(crate) fn with_relay_code(mut self, relay_code: &str) -> Self {
        self.details = Some(json!({ "relay_code": relay_code }));
        self
    }

    pub fn signed_out() -> Self {
        Self::new("UNAUTHENTICATED", "Sign in to Dewee to continue.")
    }

    pub(crate) fn invalid(message: &str) -> Self {
        Self::new("INVALID_REQUEST", message)
    }

    fn secure_store() -> Self {
        Self::new(
            "UNAUTHENTICATED",
            "The secure store is unavailable, so the sign-in was not kept.",
        )
        .with_relay_code("secure_store_unavailable")
    }

    fn ended_for_safety() -> Self {
        Self::new(
            "UNAUTHENTICATED",
            "Dewee signed you out to keep your account safe. Sign in again to continue.",
        )
        .with_relay_code("signed_out_for_safety")
    }

    /// The active account changed while the request ran, so nothing more was sent and
    /// the answer, if any, was dropped. The screen that sent it decides what to do.
    pub fn account_changed() -> Self {
        Self::new(
            "ACCOUNT_CHANGED",
            "You switched accounts while this was running, so Dewee stopped it. Check the result before you try again.",
        )
        .with_relay_code("account_changed")
    }

    /// This failure as the reason a side effect certainly had no effect: `relay_code` says so.
    /// An ended sign-in, a rate limit and a refused certificate say it themselves and stay.
    fn without_effect(self, relay_code: &str) -> Self {
        let certificate = self.details.as_ref().is_some_and(|d| {
            d["certificate_changed"] == json!(true) || d["certificate_untrusted"] == json!(true)
        });
        if certificate || matches!(self.code, "UNAUTHENTICATED" | "RATE_LIMITED") {
            return self;
        }
        self.with_relay_code(relay_code)
    }

    /// The server does not list this workspace as open for this person.
    fn workspace_not_open() -> Self {
        Self::new("NOT_FOUND", "This workspace is not open.").with_relay_code("workspace_not_open")
    }

    /// The account works in another workspace than the one the caller meant to leave.
    fn workspace_in_use() -> Self {
        Self::new("FAILED_PRECONDITION", "Another workspace is open.")
            .with_relay_code("workspace_in_use")
    }

    /// A file opened from chat could not be saved or shown on this device.
    pub(crate) fn file_not_saved() -> Self {
        Self::new("UNAVAILABLE", "The file could not be saved on this device.")
            .with_relay_code("file_not_saved")
    }

    /// The app stopped waiting for this read and cancelled it. The WebView has already
    /// moved on, so nobody sees this answer.
    fn cancelled() -> Self {
        Self::new("CANCELLED", "The app stopped waiting for this.").with_relay_code("cancelled")
    }

    /// This build keeps no session (demo and beta builds use sample data).
    pub fn not_in_this_build() -> Self {
        Self::new("NOT_IMPLEMENTED", "Sign-in is off in this build.")
    }
}

/// Map a relay answer to the client's error codes. `side_effect` marks calls whose
/// outcome is unknown when no usable answer arrives (a chat turn, a stop). A call that
/// got no answer at all carries the `no_answer` relay code, so the app can say the
/// server did not answer instead of explaining it as the server's own failure. An
/// answer that came but could not be read carries `unexpected_answer`, as the web
/// client names it.
pub fn map_api_error(error: &ApiError, side_effect: bool) -> ClientError {
    let ApiError::Status {
        status,
        code,
        message,
        retry_after_seconds,
        reason,
        conflict_case,
        owner_can_reconnect,
    } = error
    else {
        if matches!(error, ApiError::CertificateChanged) {
            // Refused before any request was sent, so the outcome is known: nothing happened.
            // Its own relay code keeps it apart from a server that did not answer, and
            // `certificate_changed` lets a screen say why. No certificate or key goes with it.
            let mut refused = ClientError::new(
                "UNAVAILABLE",
                "Nothing was sent: the server's certificate does not match the CA pinned for it.",
            );
            refused.details =
                Some(json!({ "relay_code": CERTIFICATE_CHANGED, "certificate_changed": true }));
            return refused;
        }
        if matches!(error, ApiError::CertificateUntrusted) {
            let mut refused = ClientError::new(
                "UNAVAILABLE",
                "Nothing was sent: this computer does not trust the server's certificate.",
            );
            refused.details =
                Some(json!({ "relay_code": CERTIFICATE_UNTRUSTED, "certificate_untrusted": true }));
            return refused;
        }
        if matches!(error, ApiError::NotSent) {
            return ClientError::new("UNAVAILABLE", "The server could not be reached.")
                .with_relay_code(NOT_SENT);
        }
        let (read, effect, relay_code) = if matches!(error, ApiError::Unreadable) {
            (
                "The server gave an unexpected answer.",
                "The server's answer could not be read; the outcome is unknown.",
                UNEXPECTED_ANSWER,
            )
        } else {
            (
                "The server could not be reached.",
                "No answer from the server; the outcome is unknown.",
                NO_ANSWER,
            )
        };
        let failed = if side_effect {
            ClientError::new("INTERNAL", effect)
        } else {
            ClientError::new("UNAVAILABLE", read)
        };
        return failed.with_relay_code(relay_code);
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
        // An approval no longer takes the decision as asked; `reason` says why.
        (409, "approval_conflict" | "approval_expired") => "FAILED_PRECONDITION",
        // An interaction case no longer takes the decision as asked; `reason` says why and
        // `case` is the case as it stands.
        (409, "interaction_conflict") => "FAILED_PRECONDITION",
        // A team task left review first; `reason` says why and `task` is the task as it stands.
        (409, "action_closed") => "FAILED_PRECONDITION",
        // A setup card that is answered in the console, was answered otherwise, or is being
        // answered now.
        (409, CONSOLE_REQUIRED | "response_conflict" | "action_in_progress") => {
            "FAILED_PRECONDITION"
        }
        // A DevBox that is not in the state the person saw, is busy, has running tasks or has no
        // room to wake in.
        (409, "devbox_changed" | "devbox_busy" | "devbox_tasks_running" | "devbox_capacity") => {
            "FAILED_PRECONDITION"
        }
        (429, _) => "RATE_LIMITED",
        (413, _) => "REQUEST_TOO_LARGE",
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
    if code == MEDIA_TYPE_REFUSED {
        // The server will not take this kind of file: sending it again cannot help.
        out.retryable = Some(false);
    }
    let mut details = json!({ "relay_code": code, "status": status });
    if let Some(reason) = reason {
        details["reason"] = json!(reason);
    }
    if let Some(case) = conflict_case {
        let field = match code.as_str() {
            TEAM_REVIEW_CLOSED => "task",
            CONSOLE_REQUIRED => "console_url",
            _ => "case",
        };
        details[field] = (**case).clone();
    }
    if code == SOURCE_NOT_CONNECTED {
        // Whether this person may reconnect the source, so the screen offers the right step.
        details["owner_can_reconnect"] = json!(owner_can_reconnect);
    }
    out.details = Some(details);
    out
}

/// Relay code of an upload whose file type the server does not take.
pub const MEDIA_TYPE_REFUSED: &str = "media_type_refused";

/// Relay code of a reconnect answer whose link is not on the signed-in server or its advertised
/// console origin (see `reconnect_handoff`); the web Worker answers the same code.
pub const HANDOFF_REFUSED: &str = "handoff_refused";

/// Relay code of a call that got no answer at all (see `map_api_error`).
pub const NO_ANSWER: &str = "no_answer";

/// Relay code of a call refused by the server's certificate pin (see `map_api_error`).
pub const CERTIFICATE_CHANGED: &str = "certificate_changed";

/// Relay code of a call to a pinned server whose certificate the operating system refused.
pub const CERTIFICATE_UNTRUSTED: &str = "certificate_untrusted";

/// Relay code of a call whose answer came but could not be read (see `map_api_error`).
pub const UNEXPECTED_ANSWER: &str = "unexpected_answer";

/// Relay code of a side effect that never left this host (its params were not ones the server
/// takes, or the way to the server failed first), so the app never presents it as the server's
/// refusal or as an unknown outcome.
pub const NOT_SENT: &str = "not_sent";

/// What a relay call is. Only a read can be cancelled; a side effect that was sent
/// cannot be withdrawn, so it has no way to take a cancel.
enum Call<'a> {
    Read(Option<&'a Running<'a>>),
    SideEffect,
    /// A side effect made only with this account's token: refused unsent when another is
    /// signed in by the time the token is read.
    SideEffectAs(&'a str),
}

/// Wait for `work` unless `read` is cancelled first; then `work` is dropped, unsent or
/// mid-flight, which ends its request. A read cancelled before it starts is never polled,
/// so nothing of it is sent.
pub(crate) async fn unless_cancelled<T>(
    read: Option<&Running<'_>>,
    work: impl std::future::Future<Output = T>,
) -> Result<T, ClientError> {
    let Some(read) = read else {
        return Ok(work.await);
    };
    tokio::select! {
        biased;
        () = read.cancelled() => Err(ClientError::cancelled()),
        out = work => Ok(out),
    }
}

type Opener = Box<dyn Fn(&str) -> Result<(), String> + Send + Sync>;
type Notifier = Box<dyn Fn(&SessionSnapshot) + Send + Sync>;
type Resolver = Box<dyn Fn(&str, &str) -> Result<Issuer, String> + Send + Sync>;
/// Writes one line to the app's local log.
pub type Logger = Box<dyn Fn(&str) + Send + Sync>;

/// What the session manager needs from its host: a browser, a way to announce
/// session changes, the secure store and the issuer rules.
pub struct Host {
    pub api: Api,
    pub accounts: Accounts,
    pub open_browser: Opener,
    pub notify: Notifier,
    pub resolve_issuer: Resolver,
    pub callback_timeout: Duration,
    /// Accounts signed out whose stored copy is not deleted yet, kept across restarts.
    pub tombstones: Tombstones,
    /// Ways to look up whether a connection to the sign-in listener is owned by this
    /// app's OS account, preferred first; each sign-in uses the first that works.
    pub owner_lookups: Vec<Lookup>,
    /// Open the browser at the listener's `/start`, which redirects to the authorization
    /// URL, instead of at that URL itself.
    pub start_page: bool,
    /// The secure-store service the accounts are kept under, for messages that name it.
    pub secure_store_entry: &'static str,
    /// The organization's managed policy (`auth::managed`), read once at start. It decides
    /// which servers this device may use: sign in, switch to or restore an account there.
    pub managed: ManagedConfig,
    /// The person's certificate pins (`auth::tls_pins`).
    pub pins: PinStore,
    /// Whether this build applies certificate pins (`tls_pins::BUILD_ALLOWS`).
    pub pinning: bool,
    /// The app's local log, for each pin decision.
    pub log: Logger,
}

/// What happened to an account's stored copy at sign-out.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Removal {
    Deleted,
    /// The store refused; the tombstone keeps the account from being restored.
    Marked,
    /// The store refused and the tombstone could not be written either.
    Kept,
}

/// Whether the tombstone file has been read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RecordState {
    /// Read: `doomed` holds every mark.
    Known,
    /// Could not be opened; it is read again at the next store access.
    Unavailable,
    /// Read but not valid: what it held is lost, so every stored sign-in is marked once
    /// the store can list them.
    Damaged,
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
    /// The first answer was lost and the server refused the same token again: the
    /// first refresh did reach it, and it ended the sign-in as reuse.
    LostThenRefused,
    /// The rotated token could not be stored; it was revoked.
    StoreFailed,
    Other(ApiError),
}

/// The stored account list as last read. `version` grows on every store write, so a
/// read that raced a write is not cached.
#[derive(Default)]
struct Listed {
    version: u64,
    index: Option<AccountIndex>,
}

pub struct SessionManager {
    host: Host,
    active: Mutex<Option<Active>>,
    view: SyncMutex<SessionSnapshot>,
    /// Changes whenever the session changes; a running stream stops forwarding then,
    /// and a request's retry or answer is dropped.
    generation: AtomicU64,
    pending: SyncMutex<Option<Pending>>,
    attempts: AtomicU64,
    listed: SyncMutex<Listed>,
    /// Sign-ins ended while the secure store refused to delete them, by account. Such a
    /// sign-in is hidden, never restored, and revoked and deleted at the next store
    /// access that succeeds. Mirrored in `Host::tombstones`.
    doomed: SyncMutex<HashMap<String, Mark>>,
    /// Whether the tombstone file has been read. Until it has, a sign-in stored before
    /// this run may have been signed out, so it is neither restored nor offered.
    record: SyncMutex<RecordState>,
    /// Sign-in ids stored in this run. No tombstone from an earlier run can name them.
    stored_this_run: SyncMutex<HashSet<String>>,
    /// The tombstone file does not hold `doomed` (a rewrite failed); the next store
    /// access retries it.
    tombstones_stale: AtomicBool,
    /// Reads the app may cancel, by request id.
    reads: Reads,
    /// The organization set certificate pins that this build does not enforce.
    organization_pin_not_enforced: bool,
    /// The server of the stored active account the start did not restore because the
    /// managed policy does not allow it.
    restore_skipped: SyncMutex<Option<String>>,
    /// The host's record of its Computer Use installations, once Computer Use is set up.
    installations: OnceLock<Arc<dyn ComputerInstallations>>,
}

/// Lock a std mutex held only for short, non-async work, ignoring poisoning: every
/// value behind these locks stays valid if a holder panicked.
fn lock<T>(mutex: &SyncMutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl SessionManager {
    pub fn new(host: Host) -> Self {
        let view = SessionSnapshot {
            secure_store_entry: Some(host.secure_store_entry),
            ..SessionSnapshot::signed_out()
        };
        // Pins apply before any request: every client to a pinned origin is built with them.
        let plan = tls_pins::plan(host.pinning, &host.managed, host.pins.load());
        for line in &plan.log {
            (host.log)(line);
        }
        for applied in &plan.applied {
            host.api.set_pins(&applied.origin, &applied.pins);
        }
        Self {
            organization_pin_not_enforced: plan.organization_pin_not_enforced,
            host,
            active: Mutex::new(None),
            view: SyncMutex::new(view),
            generation: AtomicU64::new(0),
            pending: SyncMutex::new(None),
            attempts: AtomicU64::new(0),
            listed: SyncMutex::new(Listed::default()),
            doomed: SyncMutex::new(HashMap::new()),
            record: SyncMutex::new(RecordState::Known),
            stored_this_run: SyncMutex::new(HashSet::new()),
            tombstones_stale: AtomicBool::new(false),
            reads: Reads::default(),
            restore_skipped: SyncMutex::new(None),
            installations: OnceLock::new(),
        }
    }

    /// The managed policy for the sign-in screen, with the account the start did not
    /// restore and the stored accounts the policy excludes. The secure store is read only
    /// when the policy can exclude a server; if it cannot be read, no account is named and
    /// switching to one is still refused.
    pub async fn managed_server(&self) -> ManagedServerView {
        let excluded_accounts = if self.host.managed.restricts() {
            match self.store(|a| a.index()).await {
                Ok(index) => index
                    .accounts
                    .iter()
                    .filter(|record| !self.is_withheld(record))
                    .filter(|record| {
                        (self.host.resolve_issuer)("self-hosted", &record.issuer)
                            .map_or(true, |issuer| self.check_server(&issuer).is_err())
                    })
                    .map(|record| record.id.clone())
                    .collect(),
                Err(_) => Vec::new(),
            }
        } else {
            Vec::new()
        };
        ManagedServerView {
            policy: self.host.managed.view(),
            restore_skipped: lock(&self.restore_skipped).clone(),
            excluded_accounts,
            log: None,
            pin_not_enforced: self.organization_pin_not_enforced,
        }
    }

    /// The certificate pins the device broker holds a relay socket to, as it takes them
    /// (`sha256/<base64>`). `server` is the one whose ticket names `ws_url`: its pins
    /// apply to the socket wherever it is, a plain one included, as they do to every
    /// connection made for that server. A server that is not pinned leaves the socket the
    /// pins of its own origin, if any. When both are pinned, only a pin of both applies,
    /// and with none in common the socket is refused.
    pub fn relay_pins(&self, server: &Issuer, ws_url: &str) -> Vec<String> {
        let server = self.host.api.pins_of(server);
        let socket =
            https_origin(ws_url).map_or_else(Vec::new, |origin| self.host.api.pins_of(&origin));
        let pins = if server.is_empty() {
            socket
        } else if socket.is_empty() {
            server
        } else {
            let both: Vec<_> = server.into_iter().filter(|p| socket.contains(p)).collect();
            if both.is_empty() {
                vec![NO_KEY_PIN]
            } else {
                both
            }
        };
        pins.iter().map(ToString::to_string).collect()
    }

    /// Changes whenever any server is pinned or unpinned.
    pub fn pin_changes(&self) -> tokio::sync::watch::Receiver<()> {
        self.host.api.pin_changes()
    }

    /// The server turned `tls_server_trust` off for `issuer`: the person's pins for it are
    /// removed, here and on disk, so its connections are checked by the operating system
    /// alone. An organization's pins stay until its policy changes.
    fn server_trust_off(&self, issuer: &Issuer) {
        self.remember_server_trust(issuer, true);
        if tls_pins::organization_pins_origin(&self.host.managed, issuer) {
            return;
        }
        let stored = match self.host.pins.remove(issuer) {
            Ok(removed) => removed,
            Err(problem) => {
                (self.host.log)(&format!("TLS pins: {problem}"));
                false
            }
        };
        if stored || self.host.api.is_pinned(issuer) {
            self.host.api.set_pins(issuer, &[]);
            (self.host.log)(&format!(
                "TLS pins: the person's pins for {} removed: the server turned tls_server_trust off",
                issuer.as_str()
            ));
        }
    }

    /// Remember whether `issuer` offers certificate pinning, so none is offered when not.
    fn remember_server_trust(&self, issuer: &Issuer, off: bool) {
        if let Err(problem) = self.host.pins.set_server_off(issuer, off) {
            (self.host.log)(&format!("TLS pins: {problem}"));
        }
    }

    /// Before the browser opens for a pinned origin, check that the host still reaches it
    /// through its pins. The browser's own connection cannot be pinned; this shows only that
    /// the host saw a pinned CA a moment earlier, and stops sign-in when it did not.
    async fn pin_preflight(&self, issuer: &Issuer) -> Result<(), AuthFailure> {
        if !self.host.api.is_pinned(issuer) {
            return Ok(());
        }
        match self.host.api.probe(issuer).await {
            Probe::Available => Ok(()),
            Probe::NotOffered => Err(AuthFailure::NotOffered),
            Probe::Unreachable if self.certificate_untrusted(issuer).await => {
                Err(AuthFailure::CertificateUntrusted)
            }
            Probe::Unreachable => Err(AuthFailure::Unreachable),
            Probe::CertificateChanged => {
                (self.host.log)(&format!(
                    "TLS pins: sign-in to {} stopped: its certificate does not match its pins",
                    issuer.as_str()
                ));
                Err(AuthFailure::CertificateChanged)
            }
        }
    }

    /// What the certificate review and the pin list work with (`auth::server_trust`).
    pub fn server_trust(&self) -> ServerTrust<'_> {
        ServerTrust {
            api: &self.host.api,
            managed: &self.host.managed,
            pins: &self.host.pins,
            pinning: self.host.pinning,
            log: &self.host.log,
        }
    }

    /// The issuer of a self-hosted `origin` this device may use. Dewee Cloud is never
    /// pinned or reviewed.
    pub fn trust_issuer(&self, origin: &str) -> Result<Issuer, AuthFailure> {
        let issuer =
            (self.host.resolve_issuer)("self-hosted", origin).map_err(|_| AuthFailure::Failed)?;
        if issuer.is_cloud() {
            return Err(AuthFailure::Failed);
        }
        self.check_server(&issuer)?;
        Ok(issuer)
    }

    /// Whether the operating system refuses the certificate `issuer` presents. Sends nothing.
    async fn certificate_untrusted(&self, issuer: &Issuer) -> bool {
        self.host
            .api
            .observe(issuer)
            .await
            .is_some_and(|seen| seen.is_for(issuer) && !seen.trusted)
    }

    /// Why sign-in stops after the server check got no usable answer, if it must. The browser
    /// cannot be pinned, and the app never asks the person to click past a browser warning,
    /// so it opens only once the operating system was seen to accept the certificate.
    async fn check_browser_trust(
        &self,
        issuer: &Issuer,
        error: &ApiError,
    ) -> Result<(), AuthFailure> {
        if *error == ApiError::CertificateChanged {
            return Err(AuthFailure::CertificateChanged);
        }
        // Only a test's loopback server has no certificate to check.
        if issuer.url("/").scheme() != "https" {
            return Ok(());
        }
        match self.host.api.observe(issuer).await {
            Some(seen) if seen.is_for(issuer) && seen.trusted => Ok(()),
            Some(seen) if seen.is_for(issuer) => Err(AuthFailure::CertificateUntrusted),
            // No certificate of the server's was seen (no answer, or only a proxy's).
            _ => Err(AuthFailure::Unreachable),
        }
    }

    #[cfg(test)]
    pub fn api(&self) -> &Api {
        &self.host.api
    }

    /// Refuses a server the managed policy does not allow. Accounts there stay listed and
    /// can still be signed out.
    fn check_server(&self, issuer: &Issuer) -> Result<(), AuthFailure> {
        if self.host.managed.allows(issuer) {
            Ok(())
        } else {
            Err(AuthFailure::ManagedServer)
        }
    }

    /// Run a secure-store call on a blocking thread, so an OS prompt or a slow store
    /// never stalls the async runtime or the main thread.
    async fn store<T, F>(&self, call: F) -> Result<T, StoreError>
    where
        T: Send + 'static,
        F: FnOnce(&Accounts) -> Result<T, StoreError> + Send + 'static,
    {
        let accounts = self.host.accounts.clone();
        tokio::task::spawn_blocking(move || call(&accounts))
            .await
            .unwrap_or(Err(StoreError::Unavailable))
    }

    /// Drop the cached list after a store write.
    fn forget_list(&self) {
        let mut listed = lock(&self.listed);
        listed.version += 1;
        listed.index = None;
    }

    fn record_known(&self) -> bool {
        *lock(&self.record) == RecordState::Known
    }

    /// Whether this exact sign-in was signed out.
    fn is_marked(&self, record: &AccountRecord) -> bool {
        lock(&self.doomed)
            .get(&record.id)
            .is_some_and(|mark| mark.sign_in == record.sign_in)
    }

    /// Whether a stored sign-in must not be used: it was signed out, or it was stored
    /// before a tombstone file this run could not read.
    fn is_withheld(&self, record: &AccountRecord) -> bool {
        self.is_marked(record)
            || (!self.record_known() && !lock(&self.stored_this_run).contains(&record.sign_in))
    }

    /// Whether a store access has sign-out work to finish first.
    fn needs_flush(&self) -> bool {
        !lock(&self.doomed).is_empty()
            || !self.record_known()
            || self.tombstones_stale.load(Ordering::SeqCst)
    }

    /// Write the marked sign-ins to the tombstone file. Nothing is written until the file
    /// has been read (or found damaged and every stored sign-in marked), so a rewrite
    /// never drops marks it has not seen.
    fn save_tombstones(&self) -> bool {
        if !self.record_known() {
            return false;
        }
        let marked = lock(&self.doomed).clone();
        let saved = self.host.tombstones.save(&marked).is_ok();
        self.tombstones_stale.store(!saved, Ordering::SeqCst);
        saved
    }

    /// After a damaged tombstone file: once the store can list the accounts, mark the
    /// exact sign-in of every account stored before this run, then rewrite the file. No
    /// sign-in that may have been signed out comes back, and a sign-in stored in this
    /// run is never marked. Runs once; returns how many sign-ins it marked, or `None`
    /// while the store cannot list them. The caller holds the session lock.
    async fn recover_damaged(&self) -> Option<usize> {
        let index = self.store(|a| a.index()).await.ok()?;
        let fresh = lock(&self.stored_this_run).clone();
        let now = now_ms();
        let mut marked = 0;
        {
            let mut doomed = lock(&self.doomed);
            for account in index
                .accounts
                .iter()
                .filter(|a| !fresh.contains(&a.sign_in))
            {
                doomed.entry(account.id.clone()).or_insert_with(|| Mark {
                    sign_in: account.sign_in.clone(),
                    since: now,
                });
                marked += 1;
            }
        }
        *lock(&self.record) = RecordState::Known;
        self.save_tombstones();
        Some(marked)
    }

    /// Bring the marks up to date with the tombstone file: read a file that could not
    /// be opened before (keeping the marks made since), or recover from a damaged one.
    /// The caller holds the session lock.
    async fn sync_record(&self) {
        if *lock(&self.record) == RecordState::Unavailable {
            match self.host.tombstones.load() {
                Ok(file) => {
                    {
                        let mut doomed = lock(&self.doomed);
                        for (id, mark) in file {
                            doomed.entry(id).or_insert(mark);
                        }
                    }
                    *lock(&self.record) = RecordState::Known;
                    self.save_tombstones();
                    // The notice stays: it still explains why nobody was signed back in.
                    return;
                }
                Err(LoadError::Damaged) => *lock(&self.record) = RecordState::Damaged,
                Err(LoadError::Unavailable) => return,
            }
        }
        if *lock(&self.record) == RecordState::Damaged {
            self.recover_damaged().await;
        }
    }

    /// Finish the sign-out of accounts whose stored copy the store refused to delete:
    /// revoke with the stored token when the store can read it (best effort, bounded),
    /// then delete the entries. A mark that names another sign-in than the stored one is
    /// stale (the account signed in again since) and is dropped without touching that
    /// sign-in. A mark is cleared only once its deletion succeeded. The caller holds the
    /// session lock, so this never races another store write.
    async fn flush_removals(&self, active: &Option<Active>) {
        self.sync_record().await;
        let marked: Vec<(String, Mark)> = lock(&self.doomed)
            .iter()
            .map(|(id, mark)| (id.clone(), mark.clone()))
            .collect();
        let mut changed = false;
        for (id, mark) in marked {
            let target = id.clone();
            match self.store(move |a| a.account(&target)).await {
                Ok(Some((record, _))) if record.sign_in != mark.sign_in => {
                    lock(&self.doomed).remove(&id);
                    changed = true;
                    continue;
                }
                Ok(Some((record, token))) => {
                    if let Ok(issuer) = (self.host.resolve_issuer)("self-hosted", &record.issuer) {
                        self.revoke(&issuer, &token).await;
                    }
                }
                Ok(None) => {}
                // Whether the mark is stale is unknown: keep it for the next access.
                Err(_) => continue,
            }
            let target = id.clone();
            if self.store(move |a| a.remove(&target)).await.is_ok() {
                lock(&self.doomed).remove(&id);
                changed = true;
            }
        }
        // When this rewrite fails, the file keeps marks that no longer apply. They stay
        // harmless: an account deleted already has nothing left to delete, and one that
        // signed in again carries a sign-in id no old mark names.
        if changed || self.tombstones_stale.load(Ordering::SeqCst) {
            self.save_tombstones();
        }
        if !changed {
            return;
        }
        self.forget_list();
        let notice_shown = matches!(
            self.snapshot().session,
            SessionView::SignedOut {
                notice: Some(SignedOutNotice::LocalCopyPending | SignedOutNotice::LocalCopyKept)
            }
        );
        if active.is_none() && notice_shown && lock(&self.doomed).is_empty() {
            self.publish(active, None);
        }
    }

    /// Load the active account stored on this device, without contacting the server.
    /// Reads the tombstones, then only the list, the active record and its token. A
    /// sign-in that was signed out is never restored. When the tombstones cannot be
    /// read, nothing is restored and the person is told why: a damaged file marks every
    /// stored sign-in signed out; a file that cannot be opened just now marks nothing
    /// and is read again at the next store access.
    pub async fn restore(&self) {
        let mut active = self.active.lock().await;
        match self.host.tombstones.load() {
            Ok(marked) => *lock(&self.doomed) = marked,
            Err(error) => {
                // Worth explaining only when a sign-in may have been kept from the person.
                let notice = match error {
                    LoadError::Damaged => {
                        *lock(&self.record) = RecordState::Damaged;
                        (self.recover_damaged().await != Some(0))
                            .then_some(SignedOutNotice::RecordUnreadable)
                    }
                    LoadError::Unavailable => {
                        *lock(&self.record) = RecordState::Unavailable;
                        let none_stored = self
                            .store(|a| a.index())
                            .await
                            .is_ok_and(|index| index.accounts.is_empty());
                        (!none_stored).then_some(SignedOutNotice::RecordUnavailable)
                    }
                };
                if notice.is_some() {
                    self.publish(&active, notice);
                }
                return;
            }
        }
        let Ok(Some((record, refresh))) = self.store(|a| a.active()).await else {
            return;
        };
        let mark = lock(&self.doomed)
            .get(&record.id)
            .map(|mark| mark.sign_in == record.sign_in);
        match mark {
            Some(true) => return,
            Some(false) => {
                // Signed in again after that sign-out: the mark names an older sign-in.
                lock(&self.doomed).remove(&record.id);
                self.save_tombstones();
            }
            None => {}
        }
        let Ok(issuer) = (self.host.resolve_issuer)("self-hosted", &record.issuer) else {
            return;
        };
        // The lock covers every session, the one restored at start included: an account on
        // a server the policy does not allow is kept on this device, listed and never used
        // or refreshed, and the person starts at sign-in.
        if self.check_server(&issuer).is_err() {
            *lock(&self.restore_skipped) = Some(issuer.as_str().to_string());
            return;
        }
        *active = Some(Active {
            record,
            issuer,
            refresh,
            access: None,
        });
        self.publish(&active, None);
    }

    pub fn snapshot(&self) -> SessionSnapshot {
        lock(&self.view).clone()
    }

    #[cfg(test)]
    pub fn session(&self) -> SessionView {
        self.snapshot().session
    }

    /// Announce the session. Callers hold the session lock, so publications never
    /// interleave. `notice` applies only when nobody is signed in.
    fn publish(&self, active: &Option<Active>, notice: Option<SignedOutNotice>) {
        let view = match active {
            Some(a) => SessionView::SignedIn {
                account: account_view(&a.record),
            },
            None => SessionView::SignedOut { notice },
        };
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let snapshot = SessionSnapshot {
            generation,
            session: view,
            secure_store: SECURE_STORE,
            secure_store_entry: Some(self.host.secure_store_entry),
        };
        *lock(&self.view) = snapshot.clone();
        (self.host.notify)(&snapshot);
    }

    pub async fn discover(&self, origin: &str, kind: &str) -> Result<ServerView, AuthFailure> {
        let issuer = (self.host.resolve_issuer)(kind, origin).map_err(|_| AuthFailure::Failed)?;
        self.check_server(&issuer)?;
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
            Probe::Unreachable if self.certificate_untrusted(&issuer).await => {
                Err(AuthFailure::CertificateUntrusted)
            }
            Probe::Unreachable => Err(AuthFailure::Unreachable),
            Probe::CertificateChanged => Err(AuthFailure::CertificateChanged),
        }
    }

    /// Sign in through the system browser. `on_waiting` gets the time (ms since the
    /// epoch) when the pending browser step expires; `on_hint` gets what the person
    /// should know while it is pending; `locale` is the language of the page the
    /// browser shows when it returns. `workspace_controls` asks for that scope too: the page sets
    /// it only when the signed-in capability read of this same server proved it takes it.
    pub async fn begin(
        &self,
        origin: &str,
        kind: &str,
        locale: PageLocale,
        workspace_controls: bool,
        on_waiting: impl FnOnce(u64),
        on_hint: impl Fn(WaitHint) + Send + Sync + 'static,
    ) -> Result<AccountView, AuthFailure> {
        let issuer = (self.host.resolve_issuer)(kind, origin).map_err(|_| AuthFailure::Failed)?;
        self.check_server(&issuer)?;
        self.pin_preflight(&issuer).await?;
        // Refuse before the browser opens: a session we could not keep is no session,
        // and a full device is explained before the person consents.
        self.store(|a| a.check_can_add())
            .await
            .map_err(|e| match e {
                StoreError::Full => AuthFailure::AccountLimit,
                StoreError::Unavailable => AuthFailure::SecureStore,
            })?;
        // The store answers: finish any deletion it refused earlier.
        if self.needs_flush() {
            let active = self.active.lock().await;
            self.flush_removals(&active).await;
        }
        // The listener must be able to turn away other accounts' connections, and still
        // know the person's own browser; otherwise the browser does not open.
        let lookups = self.host.owner_lookups.clone();
        let same_user = tokio::task::spawn_blocking(move || peer::choose(&lookups))
            .await
            .map_err(|_| AuthFailure::LocalCheck)?
            .map_err(|_| AuthFailure::LocalCheck)?;
        // `devices` and `search` are asked for only when the server's check says it knows
        // workspace search: a server refuses a sign-in naming a scope it does not know. A check
        // without a usable answer leaves both out, so the sign-in works as before and Devices and
        // search read "sign in again" until a later sign-in on a server that knows them.
        let meta = match self.host.api.meta(&issuer).await {
            Ok(meta) => meta,
            Err(error) => {
                self.check_browser_trust(&issuer, &error).await?;
                None
            }
        };
        let knows_search = meta.as_ref().is_some_and(server_knows_search_scope);
        let mut scope = match (knows_search, workspace_controls) {
            (true, true) => SIGN_IN_SCOPE_WITH_WORKSPACE_CONTROLS,
            (true, false) => SIGN_IN_SCOPE_WITH_DEVICES_AND_SEARCH,
            (false, _) => SIGN_IN_SCOPE,
        }
        .to_string();
        // `computer_policy` (changing the Computer Use policy) goes with `workspace_controls`
        // and has its own word in the check.
        if scope == SIGN_IN_SCOPE_WITH_WORKSPACE_CONTROLS
            && meta
                .as_ref()
                .is_some_and(server_knows_computer_policy_scope)
        {
            scope.push_str(" computer_policy");
        }
        // `devbox` has its own word in the check. An earlier sign-in without it reads "sign in
        // again".
        if meta.as_ref().is_some_and(server_knows_devbox_scope) {
            scope.push_str(" devbox");
        }
        // `devbox_control` (wake, sleep and stop) has a word of its own beside it.
        if meta.as_ref().is_some_and(server_knows_devbox_control_scope) {
            scope.push_str(" devbox_control");
        }
        // `actions` (setup cards) is asked for only when the check says the server has them.
        if meta.as_ref().is_some_and(server_knows_actions_scope) {
            scope.push_str(" actions");
        }
        // `agents` (creating and changing agents): the server drops it while its switch is off.
        if meta.as_ref().is_some_and(server_knows_agents_scope) {
            scope.push_str(" agents");
        }
        // `knowledge_write` (adding a document) has its own word in the check.
        if meta
            .as_ref()
            .is_some_and(server_knows_knowledge_write_scope)
        {
            scope.push_str(" knowledge_write");
        }
        // `usage_write` (changing spend caps) has its own word in the check.
        if meta.as_ref().is_some_and(server_knows_usage_write_scope) {
            scope.push_str(" usage_write");
        }
        if meta
            .as_ref()
            .and_then(|data| data.pointer("/supports/collab"))
            == Some(&Value::Bool(true))
        {
            scope.push_str(" collab");
        }
        // The same check says where the console is, kept with the account for links to it.
        let console = meta.as_ref().and_then(console_origin_of);
        let pkce = Pkce::generate().map_err(|_| AuthFailure::Failed)?;
        let state = random_token(32).map_err(|_| AuthFailure::Failed)?;
        let mut loopback = Loopback::bind(same_user)
            .await
            .map_err(|_| AuthFailure::Failed)?;
        loopback.on_hint(Arc::new(on_hint));
        let redirect_uri = loopback.redirect_uri();
        let mut url = issuer.url("/oauth/client/authorize");
        url.query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", CLIENT_ID)
            .append_pair("redirect_uri", &redirect_uri)
            .append_pair("code_challenge", &pkce.challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", &state)
            // `computer` is granted only while the workspace has Computer Use on, and `work`, `usage`,
            // `knowledge`, `activity`, `connectors`, `devices` and `search` only while the server's
            // group of that name is on; otherwise the server drops them without an error and every other
            // feature works as before.
            .append_pair("scope", &scope);
        // With a start page, the browser opens a loopback address without the secrets and
        // is redirected from there, so they never travel as a process argument.
        let open_at = if self.host.start_page {
            loopback.serve_start(url.as_str())
        } else {
            url.to_string()
        };

        let (cancel, cancelled) = oneshot::channel();
        let attempt = self.attempts.fetch_add(1, Ordering::SeqCst) + 1;
        // A newer sign-in replaces an older one; dropping its sender cancels it.
        *lock(&self.pending) = Some(Pending {
            attempt,
            cancel,
            url: open_at.clone(),
        });
        let outcome = async {
            (self.host.open_browser)(&open_at).map_err(|_| AuthFailure::Failed)?;
            on_waiting(now_ms().saturating_add(duration_ms(self.host.callback_timeout)));
            let code = loopback
                .wait(&state, self.host.callback_timeout, cancelled, locale)
                .await
                .map_err(|e| match e {
                    CallbackError::Denied => AuthFailure::Denied,
                    CallbackError::Expired => AuthFailure::Expired,
                    CallbackError::Cancelled => AuthFailure::Cancelled,
                    CallbackError::Unchecked => AuthFailure::LocalCheck,
                    CallbackError::Refused(_) => AuthFailure::Failed,
                })?;
            self.complete(
                &issuer,
                &code,
                &pkce.verifier,
                &redirect_uri,
                attempt,
                console,
            )
            .await
        }
        .await;
        let mut pending = lock(&self.pending);
        if pending.as_ref().is_some_and(|p| p.attempt == attempt) {
            *pending = None;
        }
        outcome
    }

    fn is_pending(&self, attempt: u64) -> bool {
        lock(&self.pending)
            .as_ref()
            .is_some_and(|p| p.attempt == attempt)
    }

    async fn revoke(&self, issuer: &Issuer, token: &Secret) {
        let _ = tokio::time::timeout(REVOKE_TIMEOUT, self.host.api.revoke(issuer, token)).await;
    }

    async fn complete(
        &self,
        issuer: &Issuer,
        code: &Secret,
        verifier: &Secret,
        redirect_uri: &str,
        attempt: u64,
        console_origin: Option<String>,
    ) -> Result<AccountView, AuthFailure> {
        let sign_in = new_sign_in_id().ok_or(AuthFailure::Failed)?;
        let tokens = self
            .host
            .api
            .exchange(issuer, code, verifier, redirect_uri)
            .await
            .map_err(|e| match e {
                ApiError::Network | ApiError::NotSent | ApiError::Unreadable => {
                    AuthFailure::Unreachable
                }
                ApiError::CertificateChanged => AuthFailure::CertificateChanged,
                ApiError::CertificateUntrusted => AuthFailure::CertificateUntrusted,
                ApiError::Status { status: 404, .. } => AuthFailure::NotOffered,
                ApiError::Status { .. } => AuthFailure::Failed,
            })?;
        let record = match self.identify(issuer, &tokens.access).await {
            Ok(record) => record,
            Err(failure) => {
                self.revoke(issuer, &tokens.refresh).await;
                return Err(failure);
            }
        };
        let mut active = self.active.lock().await;
        // A cancel that arrived while the code was exchanged wins: nothing is kept.
        if !self.is_pending(attempt) {
            drop(active);
            self.revoke(issuer, &tokens.refresh).await;
            return Err(AuthFailure::Cancelled);
        }
        self.flush_removals(&active).await;
        // A new sign-in id: no mark from an earlier sign-out can name this sign-in.
        let mut record = record;
        record.sign_in = sign_in;
        record.set_console_origin(console_origin);
        lock(&self.stored_this_run).insert(record.sign_in.clone());
        let (id, saved, token) = (record.id.clone(), record.clone(), tokens.refresh.clone());
        let saved = self
            .store(move |a| {
                let replaced = a.refresh_token(&id)?;
                a.save_active(&saved, &token)?;
                Ok(replaced)
            })
            .await;
        self.forget_list();
        let replaced = match saved {
            Ok(replaced) => replaced,
            Err(error) => {
                drop(active);
                self.revoke(issuer, &tokens.refresh).await;
                return Err(match error {
                    StoreError::Unavailable => AuthFailure::SecureStore,
                    StoreError::Full => AuthFailure::AccountLimit,
                });
            }
        };
        // An earlier mark for this account names the sign-in just replaced; drop it so
        // the file stays short. If the rewrite fails, the old mark still never matches.
        if lock(&self.doomed).remove(&record.id).is_some() {
            self.save_tombstones();
        }
        *active = Some(Active {
            record: record.clone(),
            issuer: issuer.clone(),
            refresh: tokens.refresh,
            access: Some((tokens.access, expiry(tokens.expires_in))),
        });
        self.publish(&active, None);
        drop(active);
        // One sign-in per account on this device: end the one this sign-in replaced.
        if let Some(old) = replaced {
            self.revoke(issuer, &old).await;
        }
        Ok(account_view(&record))
    }

    /// The signed-in person and the workspace to open: the first one open now, if any.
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
        // An unreadable list does not say that no workspace is open, so the sign-in is not taken.
        let list = listed_workspaces(&workspaces).ok_or(AuthFailure::Failed)?;
        Ok(AccountRecord::new(
            issuer.as_str(),
            user_id,
            name,
            first_open(list),
        ))
    }

    /// Stop the pending sign-in; its listener closes and nothing is stored.
    pub fn cancel(&self) {
        if let Some(p) = lock(&self.pending).take() {
            let _ = p.cancel.send(());
        }
    }

    /// Open the pending sign-in page again.
    pub fn reopen(&self) -> Result<(), AuthFailure> {
        let url = lock(&self.pending)
            .as_ref()
            .map(|p| p.url.clone())
            .ok_or(AuthFailure::Failed)?;
        (self.host.open_browser)(&url).map_err(|_| AuthFailure::Failed)
    }

    /// The accounts stored on this device, from the cached list when it is current.
    pub async fn accounts(&self) -> Result<Vec<AccountView>, AuthFailure> {
        if self.needs_flush() {
            let active = self.active.lock().await;
            self.flush_removals(&active).await;
        }
        let (version, cached) = {
            let listed = lock(&self.listed);
            (listed.version, listed.index.clone())
        };
        let index = match cached {
            Some(index) => index,
            None => {
                let index = self
                    .store(|a| a.index())
                    .await
                    .map_err(|_| AuthFailure::SecureStore)?;
                let mut listed = lock(&self.listed);
                if listed.version == version {
                    listed.index = Some(index.clone());
                }
                index
            }
        };
        Ok(index
            .accounts
            .iter()
            .filter(|a| !self.is_withheld(a))
            .map(account_view)
            .collect())
    }

    /// Make a stored account active, after the server confirms its sign-in still holds.
    pub async fn switch_to(&self, id: &str) -> Result<AccountView, AuthFailure> {
        let mut active = self.active.lock().await;
        self.flush_removals(&active).await;
        let target = id.to_string();
        let (record, refresh) = self
            .store(move |a| a.account(&target))
            .await
            .map_err(|_| AuthFailure::SecureStore)?
            .ok_or(AuthFailure::Failed)?;
        if self.is_withheld(&record) {
            return Err(AuthFailure::Failed);
        }
        let issuer = (self.host.resolve_issuer)("self-hosted", &record.issuer)
            .map_err(|_| AuthFailure::Failed)?;
        self.check_server(&issuer)?;
        let mut candidate = Active {
            record: record.clone(),
            issuer,
            refresh,
            access: None,
        };
        let refreshed = self.refresh(&mut candidate).await;
        let target = id.to_string();
        match refreshed {
            Ok(_) => {
                self.store(move |a| a.set_active(Some(&target)))
                    .await
                    .map_err(|_| AuthFailure::SecureStore)?;
                self.forget_list();
                // No usable answer keeps the console origin this account had.
                if let Ok(meta) = self.host.api.meta(&candidate.issuer).await {
                    self.keep_console(&mut candidate.record, meta.as_ref())
                        .await;
                }
                let view = account_view(&candidate.record);
                *active = Some(candidate);
                self.publish(&active, None);
                Ok(view)
            }
            Err(RefreshError::Definitive | RefreshError::LostThenRefused) => {
                self.remove_stored(&record).await;
                Err(AuthFailure::Expired)
            }
            Err(RefreshError::StoreFailed) => {
                self.remove_stored(&record).await;
                Err(AuthFailure::SecureStore)
            }
            Err(RefreshError::Other(ApiError::Network | ApiError::Unreadable)) => {
                Err(AuthFailure::Unreachable)
            }
            Err(RefreshError::Other(ApiError::CertificateChanged)) => {
                Err(AuthFailure::CertificateChanged)
            }
            Err(RefreshError::Other(ApiError::CertificateUntrusted)) => {
                Err(AuthFailure::CertificateUntrusted)
            }
            Err(RefreshError::Other(_)) => Err(AuthFailure::Failed),
        }
    }

    /// Delete an account's stored entries. When the store refuses, hide this sign-in,
    /// write a tombstone naming it so no restart restores it, and finish the deletion at
    /// the next store access that succeeds. Callers hold the session lock.
    async fn remove_stored(&self, record: &AccountRecord) -> Removal {
        let target = record.id.clone();
        let removed = self.store(move |a| a.remove(&target)).await.is_ok();
        self.forget_list();
        if removed {
            return Removal::Deleted;
        }
        let mark = Mark {
            sign_in: record.sign_in.clone(),
            since: now_ms(),
        };
        lock(&self.doomed).insert(record.id.clone(), mark);
        if self.save_tombstones() {
            Removal::Marked
        } else {
            Removal::Kept
        }
    }

    /// Sign an account out of this device. For the active account the session ends
    /// here first, whatever the secure store does: the app stops using it, tells the
    /// WebView, deletes the stored copy (or marks it for deletion when the store
    /// refuses), then revokes the sign-in on the server with the token it held, within
    /// a bounded wait. A stored account not in use needs the store to read its token;
    /// when it cannot, nothing is signed out and this fails with `SecureStore`.
    ///
    /// Resolves with what is left on the device when the store refused the deletion:
    /// `LocalCopyPending` (marked, never restored) or `LocalCopyKept` (not even marked,
    /// so a restart may bring it back). The active account's session carries the same
    /// notice. None when the copy was deleted.
    ///
    /// Computer Use installations this host enrolled for the account are unenrolled with
    /// the same sign-in before it is revoked (ADR-039). One that cannot be reached is
    /// kept by the host, which tries again at the account's next sign-in.
    pub async fn sign_out(&self, id: &str) -> Result<Option<SignedOutNotice>, AuthFailure> {
        let mut active = self.active.lock().await;
        let notice;
        let held = if let Some(ended) = active.take_if(|a| a.record.id == id) {
            // Tell the WebView at once; the store call below can block.
            self.publish(&active, None);
            notice = notice_for(self.remove_stored(&ended.record).await);
            if notice.is_some() {
                self.publish(&active, notice);
            }
            Some((ended.issuer, ended.refresh))
        } else {
            let target = id.to_string();
            let (record, refresh) = self
                .store(move |a| a.account(&target))
                .await
                .map_err(|_| AuthFailure::SecureStore)?
                .ok_or(AuthFailure::Failed)?;
            if self.is_marked(&record) {
                // Already signed out; only the local deletion is waiting for the store.
                // The mark may exist only in memory (its tombstone write failed): write it
                // again and say whether a restart could still bring the account back.
                let removal = if self.save_tombstones() {
                    Removal::Marked
                } else {
                    Removal::Kept
                };
                return Ok(notice_for(removal));
            }
            notice = notice_for(self.remove_stored(&record).await);
            (self.host.resolve_issuer)("self-hosted", &record.issuer)
                .ok()
                .map(|issuer| (issuer, refresh))
        };
        drop(active);
        // Asked after the session lock is gone: the calls below can wait on the network.
        let removals = self
            .installations
            .get()
            .map(|i| i.signing_out(id))
            .unwrap_or_default();
        if let Some((issuer, mut refresh)) = held {
            if !removals.is_empty() {
                refresh = self
                    .unenrol_signed_out(&issuer, refresh, id, &removals)
                    .await;
            }
            self.revoke(&issuer, &refresh).await;
        }
        Ok(notice)
    }

    /// Unenrols a signed-out account's installations before its sign-in is revoked, with a
    /// new access token from that sign-in: the one held may have run out. Each wait is
    /// bounded, and what fails stays in the host's record. Answers the newest refresh
    /// token, which is the one to revoke.
    async fn unenrol_signed_out(
        &self,
        issuer: &Issuer,
        refresh: Secret,
        account_id: &str,
        removals: &[Installation],
    ) -> Secret {
        let api = &self.host.api;
        let answer = tokio::time::timeout(REVOKE_TIMEOUT, api.refresh(issuer, &refresh)).await;
        let Ok(Ok(tokens)) = answer else {
            return refresh;
        };
        let _ = tokio::time::timeout(REVOKE_TIMEOUT, async {
            for installation in removals {
                let Some(path) = unenrol_path(installation) else {
                    continue;
                };
                let answer = api.delete_no_content(issuer, &path, &tokens.access).await;
                let gone =
                    answer.map_or_else(|e| already_unenrolled(&map_api_error(&e, true)), |()| true);
                if let (true, Some(record)) = (gone, self.installations.get()) {
                    record.unenrolled(account_id, &installation.device_id);
                }
            }
        })
        .await;
        tokens.refresh
    }

    /// Keeps the host's record of its Computer Use installations, so a sign-out and a
    /// removal in the app reach it. Set once.
    pub fn keep_installations(&self, record: Arc<dyn ComputerInstallations>) {
        let _ = self.installations.set(record);
    }

    /// Rotate `account`'s tokens. Callers hold the session lock, so refreshes never overlap.
    async fn refresh(&self, account: &mut Active) -> Result<Secret, RefreshError> {
        let api = &self.host.api;
        let mut answer = api.refresh(&account.issuer, &account.refresh).await;
        // An answer that could not be read is as good as lost: the token may have rotated.
        let lost = matches!(answer, Err(ApiError::Network | ApiError::Unreadable));
        if lost {
            // The server may have rotated the token and the answer been lost on the way.
            // Asking again with the same token settles it now: either the first request
            // never arrived and this one works, or the server reads it as reuse and ends
            // the sign-in, which nothing on this side can prevent.
            answer = api.refresh(&account.issuer, &account.refresh).await;
        }
        match answer {
            Ok(tokens) => {
                let (id, token) = (account.record.id.clone(), tokens.refresh.clone());
                if self
                    .store(move |a| a.set_refresh_token(&id, &token))
                    .await
                    .is_err()
                {
                    self.revoke(&account.issuer, &tokens.refresh).await;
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
            }) if ENDED_SIGN_IN.contains(&code.as_str()) => Err(if lost {
                RefreshError::LostThenRefused
            } else {
                RefreshError::Definitive
            }),
            Err(other) => Err(RefreshError::Other(other)),
        }
    }

    /// Confirm a restored session with the server, so a sign-in that ended while the
    /// app was closed (signed out elsewhere, expired, revoked) ends here too. Only a
    /// definitive refusal ends it; an unreachable server keeps it. First it finishes
    /// sign-outs whose stored copy is still waiting for deletion.
    pub async fn confirm(&self) {
        {
            let active = self.active.lock().await;
            self.flush_removals(&active).await;
        }
        if let Ok((issuer, _, generation)) = self.bearer(None).await {
            self.reread_console(&issuer, generation).await;
        }
    }

    /// Read the active account's console origin from the server check again, without holding the
    /// session lock, so no request waits for it. The session's number does not grow and nobody is
    /// notified: only a link's address changed, and a new number would end the running requests.
    /// The WebView reads it with the session, at its next load.
    async fn reread_console(&self, issuer: &Issuer, generation: u64) {
        let Ok(meta) = self.host.api.meta(issuer).await else {
            return;
        };
        let mut active = self.active.lock().await;
        if self.generation.load(Ordering::SeqCst) != generation {
            return;
        }
        let Some(account) = active.as_mut() else {
            return;
        };
        if self.keep_console(&mut account.record, meta.as_ref()).await {
            lock(&self.view).session = SessionView::SignedIn {
                account: account_view(&account.record),
            };
        }
    }

    /// Keep the console origin `meta` names with a stored account; true when it changed. A store
    /// that refuses it leaves the earlier one for the next start. Callers hold the session lock.
    async fn keep_console(&self, record: &mut AccountRecord, meta: Option<&Value>) -> bool {
        let before = record.console_origin.clone();
        record.set_console_origin(meta.and_then(console_origin_of));
        if record.console_origin == before {
            return false;
        }
        let saved = record.clone();
        let _ = self.store(move |a| a.save_record(&saved)).await;
        self.forget_list();
        true
    }

    /// A valid access token for the active session, refreshing it when needed.
    /// `retry` is set when the server just refused a token: the generation the request
    /// was first sent under, and the refused token, which is not handed out again. A
    /// retry for a session that changed since is refused before anything is refreshed.
    async fn bearer(
        &self,
        retry: Option<(u64, &Secret)>,
    ) -> Result<(Issuer, Secret, u64), ClientError> {
        let mut guard = self.active.lock().await;
        let generation = self.generation.load(Ordering::SeqCst);
        let account = guard.as_mut().ok_or_else(ClientError::signed_out)?;
        let failed = match retry {
            Some((sent_under, _)) if sent_under != generation => {
                return Err(ClientError::account_changed())
            }
            Some((_, token)) => Some(token),
            None => None,
        };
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
                let mut notice = None;
                if let Some(account) = guard.take() {
                    notice = notice_for(self.remove_stored(&account.record).await);
                }
                if matches!(ended, RefreshError::LostThenRefused) {
                    notice = Some(SignedOutNotice::EndedForSafety);
                }
                self.publish(&guard, notice);
                Err(match ended {
                    RefreshError::StoreFailed => ClientError::secure_store(),
                    RefreshError::LostThenRefused => ClientError::ended_for_safety(),
                    _ => ClientError::signed_out(),
                })
            }
        }
    }

    /// Fails when the session changed since `generation`: an answer for an account
    /// that is no longer active is never handed back.
    fn check_unchanged(&self, generation: u64) -> Result<(), ClientError> {
        if self.generation.load(Ordering::SeqCst) == generation {
            return Ok(());
        }
        Err(match self.snapshot().session {
            SessionView::SignedIn { .. } => ClientError::account_changed(),
            SessionView::SignedOut { .. } => ClientError::signed_out(),
        })
    }

    /// Start a read the app may cancel under `id`; a read without an id runs to the end.
    fn start_read(&self, id: Option<&str>) -> Result<Option<Running<'_>>, ClientError> {
        id.map(|id| self.reads.start(id))
            .transpose()
            .map_err(ClientError::invalid)
    }

    /// Cancel the read started under `id`, or the one that starts under it next: its
    /// request is dropped, which ends it. Side effects never have an id.
    pub fn cancel_read(&self, id: &str) {
        self.reads.cancel(id);
    }

    /// Run a relay call with the current token; after a 401 retry once with a fresh
    /// one, as the same account only. A cancelled read drops only its request to the
    /// client API, never a token refresh: a refresh dropped after the server rotated the
    /// token would lose the sign-in.
    async fn call<T, F, Fut>(&self, kind: Call<'_>, request: F) -> Result<T, ClientError>
    where
        F: Fn(Issuer, Secret) -> Fut,
        Fut: std::future::Future<Output = Result<T, ApiError>>,
    {
        let (side_effect, read, account) = match kind {
            Call::Read(read) => (false, read, None),
            Call::SideEffect => (true, None, None),
            Call::SideEffectAs(account) => (true, None, Some(account)),
        };
        let (issuer, token, generation) = self.bearer(None).await?;
        if let Some(account) = account {
            // No session change since the token was read: the token is the shown account's.
            let shown = self.snapshot();
            let same =
                matches!(&shown.session, SessionView::SignedIn { account: a } if a.id == account);
            if !same || shown.generation != generation {
                return Err(ClientError::account_changed());
            }
        }
        let answer = match unless_cancelled(read, request(issuer, token.clone())).await? {
            Err(e) if e.status() == Some(401) => {
                let (issuer, token, _) = self.bearer(Some((generation, &token))).await?;
                unless_cancelled(read, request(issuer, token)).await?
            }
            other => other,
        };
        self.check_unchanged(generation)?;
        answer.map_err(|e| map_api_error(&e, side_effect))
    }

    /// Send a side effect that must never go out twice, not even after a 401: the refused token is
    /// exchanged for a new one, as the same account only, and the call ends with `not_repeated` as
    /// its relay code. `timeout` replaces the usual one for this request alone.
    ///
    /// The outcome is unknown only once the request may have left and no refusal came back. A
    /// failure before that carries `not_sent`; a 401 whose token cannot be exchanged, `not_done`.
    pub(crate) async fn relay_once(
        &self,
        path: &str,
        body: &Value,
        timeout: Duration,
        not_repeated: &str,
        not_done: &str,
    ) -> Result<Value, ClientError> {
        let (issuer, token, generation) = self
            .bearer(None)
            .await
            .map_err(|e| e.without_effect(NOT_SENT))?;
        let api = &self.host.api;
        let answer = api
            .post_json_within(&issuer, path, body, &token, timeout)
            .await;
        if answer.as_ref().is_err_and(|e| e.status() == Some(401)) {
            self.bearer(Some((generation, &token)))
                .await
                .map_err(|e| e.without_effect(not_done))?;
            self.check_unchanged(generation)
                .map_err(|e| e.without_effect(not_done))?;
            return Err(ClientError::new(
                "FAILED_PRECONDITION",
                "Your sign-in was renewed. The request was not sent again.",
            )
            .with_relay_code(not_repeated));
        }
        if matches!(
            answer,
            Err(ApiError::NotSent | ApiError::CertificateChanged | ApiError::CertificateUntrusted)
        ) {
            return answer.map_err(|e| map_api_error(&e, true));
        }
        // The answer is dropped, so what came of the action stays unknown. "Sign in to continue"
        // would say that nothing happened.
        self.check_unchanged(generation)
            .map_err(|_| ClientError::account_changed())?;
        // A redirect is not followed and refuses nothing: the request was sent, and what came of
        // it is not known.
        let answer = answer.map_err(|e| match e.status() {
            Some(status) if !(400..600).contains(&status) => ApiError::Unreadable,
            _ => e,
        });
        answer.map_err(|e| map_api_error(&e, true))
    }

    pub async fn workspaces(&self, id: Option<&str>) -> Result<Value, ClientError> {
        let read = self.start_read(id)?;
        let api = &self.host.api;
        self.call(Call::Read(read.as_ref()), |issuer, token| async move {
            api.get_json(&issuer, "/api/client/v1/workspaces", &[], &token)
                .await
        })
        .await
    }

    /// Make a workspace the one the active account opens, now and at every later start. The
    /// server's list is read again with this session, and only a workspace it names as open is
    /// taken. `from` is the workspace being left, or `None` to open a first one: when the account
    /// works in any other one by then, nothing changes, so only a person who saw the workspace in
    /// use can replace it. An answer that comes after the session changed writes nothing.
    ///
    /// As with the console origin, a secure store that refuses the record keeps the workspace for
    /// this run; the next start has the one stored before, or none.
    pub async fn open_workspace(
        &self,
        workspace_id: &str,
        from: Option<&str>,
    ) -> Result<(), ClientError> {
        if !valid_segment(workspace_id) {
            return Err(ClientError::invalid("invalid workspace id"));
        }
        // Read before the request: a session that starts later, even of the same account, differs.
        let generation = self.generation.load(Ordering::SeqCst);
        let answer = self.workspaces(None).await?;
        // An unreadable list refuses nothing.
        let list = listed_workspaces(&answer)
            .ok_or_else(|| map_api_error(&ApiError::Unreadable, false))?;
        let target = list
            .iter()
            .filter_map(open_ref)
            .find(|w| w.id == workspace_id)
            .ok_or_else(ClientError::workspace_not_open)?;
        let mut active = self.active.lock().await;
        self.check_unchanged(generation)?;
        let account = active.as_mut().ok_or_else(ClientError::signed_out)?;
        let current = account.record.workspace.as_ref().map(|w| w.id.as_str());
        if current == Some(target.id.as_str()) {
            return Ok(());
        }
        if current != from {
            return Err(ClientError::workspace_in_use());
        }
        account.record.set_workspace(Some(target));
        let saved = account.record.clone();
        let _ = self.store(move |a| a.save_record(&saved)).await;
        self.forget_list();
        self.publish(&active, None);
        Ok(())
    }

    pub async fn agents(&self, workspace_id: &str, id: Option<&str>) -> Result<Value, ClientError> {
        let path = workspace_path(workspace_id, "agents")?;
        let read = self.start_read(id)?;
        let api = &self.host.api;
        self.call(Call::Read(read.as_ref()), |issuer, token| {
            let path = path.clone();
            async move { api.get_json(&issuer, &path, &[], &token).await }
        })
        .await
    }

    /// The workspace's capability read. Advisory: the app shows or explains features from
    /// it, and every route still re-checks its scope, permission and flags. A success answer
    /// whose whole body is not JSON (an older server without the route answering with a page)
    /// fails with the relay code `not_json`, which the app reads as "no such route".
    pub async fn capabilities(
        &self,
        workspace_id: &str,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let path = workspace_path(workspace_id, "capabilities")?;
        let read = self.start_read(id)?;
        let api = &self.host.api;
        let answer = self
            .call(Call::Read(read.as_ref()), |issuer, token| {
                let path = path.clone();
                async move {
                    let answer = api.get_json_if_json(&issuer, &path, &token).await;
                    // Only for the server this read went to.
                    if let Ok(Some(read)) = &answer {
                        if tls_pins::capability_off(read) {
                            self.server_trust_off(&issuer);
                        } else {
                            self.remember_server_trust(&issuer, false);
                        }
                    }
                    answer
                }
            })
            .await?;
        answer.ok_or_else(|| {
            ClientError::new("UNAVAILABLE", "The server gave an unexpected answer.")
                .with_relay_code("not_json")
        })
    }

    pub async fn sessions(
        &self,
        request: &SessionsRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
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
        let read = self.start_read(id)?;
        let api = &self.host.api;
        self.call(Call::Read(read.as_ref()), |issuer, token| {
            let (path, query) = (path.clone(), query.clone());
            async move { api.get_json(&issuer, &path, &query, &token).await }
        })
        .await
    }

    pub async fn history(
        &self,
        request: &HistoryRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let path = workspace_path(&request.workspace_id, "chat/history")?;
        check_session_key(&request.session_key)?;
        let mut body = json!({ "session_key": request.session_key });
        if let Some(cursor) = &request.cursor {
            check_text(cursor, 512, "cursor")?;
            body["cursor"] = json!(cursor);
        }
        if let Some(limit) = request.limit {
            body["limit"] = json!(limit.clamp(1, 200));
        }
        let read = self.start_read(id)?;
        let mut history = self.post(path, body, Call::Read(read.as_ref())).await?;
        // The WebView opens files by path through the authorized route: no signed file token reaches it.
        super::file_tokens::strip(&mut history);
        Ok(history)
    }

    /// Whether a run is in flight in one conversation: `{running, run_id}`. The session key
    /// is the one path segment the app supplies, so it is checked and encoded here.
    pub async fn run_status(
        &self,
        request: &RunStatusRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let segment = session_key_segment(&request.session_key)?;
        let path = workspace_path(&request.workspace_id, &format!("sessions/{segment}/status"))?;
        let read = self.start_read(id)?;
        let api = &self.host.api;
        self.call(Call::Read(read.as_ref()), |issuer, token| {
            let path = path.clone();
            async move { api.get_json(&issuer, &path, &[], &token).await }
        })
        .await
    }

    /// The workspace's usage for a period, read as `GET …/usage`. Only the four keys the
    /// server takes are sent, each in its shape (see `usage_query`); the range itself is the
    /// Gateway's to judge.
    pub async fn usage(
        &self,
        request: &UsageRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let path = workspace_path(&request.workspace_id, "usage")?;
        let query = usage_query(request)?;
        self.get_read(path, query, id).await
    }

    /// Today's quota of the workspace (`GET …/usage/quota`). No query.
    pub async fn usage_quota(
        &self,
        workspace_id: &str,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let path = workspace_path(workspace_id, "usage/quota")?;
        self.get_read(path, Vec::new(), id).await
    }

    /// The workspace's spend caps (`GET …/usage/caps`): an owner or admin read, which the
    /// server refuses for anyone else. No query.
    pub async fn usage_caps(
        &self,
        workspace_id: &str,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let path = workspace_path(workspace_id, "usage/caps")?;
        self.get_read(path, Vec::new(), id).await
    }

    /// The workspace's Computer Use policy (`GET …/computer/policy`), for its owner or an admin.
    pub async fn computer_policy(
        &self,
        workspace_id: &str,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let path = workspace_path(workspace_id, "computer/policy")?;
        self.get_read(path, Vec::new(), id).await
    }

    /// One page of the workspace's Knowledge Base documents (`GET …/knowledge/documents`).
    /// Only the three keys the server takes are sent, each in its shape
    /// (`knowledge_documents_query`); the server applies the document read rule.
    pub async fn knowledge_documents(
        &self,
        request: &KnowledgeDocumentsRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let path = workspace_path(&request.workspace_id, "knowledge/documents")?;
        let query = knowledge_documents_query(request)?;
        self.get_read(path, query, id).await
    }

    /// One Knowledge Base document with its masked text (`GET …/knowledge/documents/{id}`).
    /// The id is the one path segment the app supplies, so it must be a UUID. No query.
    pub async fn knowledge_document(
        &self,
        request: &KnowledgeDocumentRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        if !valid_document_id(&request.document_id) {
            return Err(ClientError::invalid("invalid document id"));
        }
        let tail = format!("knowledge/documents/{}", request.document_id);
        let path = workspace_path(&request.workspace_id, &tail)?;
        self.get_read(path, Vec::new(), id).await
    }

    /// The workspace's knowledge graph entities (`GET …/knowledge/entities`), with only the
    /// two keys the server takes (`knowledge_entities_query`).
    pub async fn knowledge_entities(
        &self,
        request: &KnowledgeEntitiesRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let path = workspace_path(&request.workspace_id, "knowledge/entities")?;
        let query = knowledge_entities_query(request)?;
        self.get_read(path, query, id).await
    }

    /// The Knowledge Base search (`POST …/knowledge/search`): a read the server takes as a POST,
    /// so the query stays out of URLs and logs. The body is built here under the rule every host
    /// applies (`knowledge_search_body`) and sent once; like every call, it is sent again only
    /// after a 401, with a fresh token, as the same account. Cancellable under `id` like a read.
    pub async fn knowledge_search(
        &self,
        request: &KnowledgeSearchRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let path = workspace_path(&request.workspace_id, "knowledge/search")?;
        let body = knowledge_search_body(request)?;
        let read = self.start_read(id)?;
        self.post(path, body, Call::Read(read.as_ref())).await
    }

    /// The workspace search (`POST …/search`) across knowledge, the person's own tasks, team tasks
    /// and agents: a read the server takes as a POST, so the query stays out of URLs and logs. The
    /// body is built here under the rule every host applies (`workspace_search_body`) and sent
    /// once; like every call, it is sent again only after a 401, with a fresh token, as the same
    /// account. Cancellable under `id` like a read.
    pub async fn workspace_search(
        &self,
        request: &WorkspaceSearchRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let path = workspace_path(&request.workspace_id, "search")?;
        let body = workspace_search_body(request)?;
        let read = self.start_read(id)?;
        self.post(path, body, Call::Read(read.as_ref())).await
    }

    /// One page of the workspace activity feed (`GET …/activity`). Only the seven keys the
    /// server takes are sent, each in its shape (`activity_query`); the server applies the
    /// Activity surface rule and its per-viewer visibility.
    pub async fn activity(
        &self,
        request: &ActivityRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let path = workspace_path(&request.workspace_id, "activity")?;
        let query = activity_query(request)?;
        self.get_read(path, query, id).await
    }

    /// The trace behind an activity row (`GET …/traces/{id}`), a redacted span summary. The id
    /// is the one path segment the app supplies, so it must be a UUID, taken as given (never
    /// trimmed). No query. The server applies the Traces surface rule and, for a member who is
    /// not an admin, answers a trace that is not theirs as `not_found`.
    pub async fn trace(
        &self,
        request: &TraceRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        if !valid_document_id(&request.trace_id) {
            return Err(ClientError::invalid("invalid trace id"));
        }
        let tail = format!("traces/{}", request.trace_id);
        let path = workspace_path(&request.workspace_id, &tail)?;
        self.get_read(path, Vec::new(), id).await
    }

    /// The workspace's MCP servers and channels (`GET …/connectors`). No query.
    pub async fn connectors(
        &self,
        workspace_id: &str,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let path = workspace_path(workspace_id, "connectors")?;
        self.get_read(path, Vec::new(), id).await
    }

    /// Opens a file an agent linked in the person's own conversation: checks the conversation
    /// and the path, posts them with the stored bearer (a refused token is refreshed once, as the
    /// same account), reads at most `files::MAX_FILE_BYTES` and saves the file under
    /// `cache_root`, in the signed-in account's own folder, never over another file. Nothing is
    /// kept between opens: each asks the server again. The bytes and the token stay here; only
    /// the saved file's place and name go back.
    pub async fn chat_file_open(
        &self,
        request: &ChatFileOpenRequest,
        cache_root: &std::path::Path,
    ) -> Result<SavedFile, ClientError> {
        let (download, account_id) = self
            .chat_file_download(request, files::MAX_FILE_BYTES, None)
            .await?;
        let fallback = files::path_base_name(&request.path);
        let name = files::disposition_file_name(download.disposition.as_deref(), &fallback);
        let dir = files::account_folder(cache_root, &account_id);
        let saved =
            files::save(&dir, &name, &download.bytes).map_err(|_| ClientError::file_not_saved())?;
        if let Some(error) = &saved.unmarked {
            // Still given to the person, who is told (`SavedFile::unmarked`): the mark is the
            // system's extra check, not the only one.
            (self.host.log)(&format!(
                "Opened files: a saved file could not be marked as downloaded: {:?}",
                error.kind()
            ));
        }
        let unmarked = saved.unmarked.is_some();
        let saved = saved.path;
        let file_name = saved
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or(name);
        Ok(SavedFile {
            path: saved,
            file_name,
            passive_type: files::is_passive_type(download.content_type.as_deref()),
            unmarked,
        })
    }

    /// An image an agent delivered in the person's own conversation, to show there: the same
    /// request as `chat_file_open`, but at most `files::MAX_IMAGE_BYTES` are read, nothing is
    /// saved, and the bytes go back only when they are the raster type the server served them as
    /// (`files::is_shown_image`). `id` lets the app cancel it.
    pub async fn chat_file_image(
        &self,
        request: &ChatFileOpenRequest,
        id: Option<&str>,
    ) -> Result<Vec<u8>, ClientError> {
        let (download, _) = self
            .chat_file_download(request, files::MAX_IMAGE_BYTES, id)
            .await?;
        if !files::is_shown_image(download.content_type.as_deref(), &download.bytes) {
            return Err(
                ClientError::new("UNAVAILABLE", "This file is not an image Dewee shows.")
                    .with_relay_code(UNEXPECTED_ANSWER),
            );
        }
        Ok(download.bytes)
    }

    /// Reads at most `max` bytes of a file an agent delivered, after checking the conversation and
    /// the path, and names the account it was read as: an answer that arrives once another
    /// account is signed in is dropped.
    async fn chat_file_download(
        &self,
        request: &ChatFileOpenRequest,
        max: usize,
        id: Option<&str>,
    ) -> Result<(Download, String), ClientError> {
        check_session_key(&request.session_key)?;
        if !files::is_agent_file_path(&request.path) {
            return Err(ClientError::invalid(
                "This link doesn't name a file Dewee can open.",
            ));
        }
        let path = workspace_path(&request.workspace_id, "chat/files/open")?;
        let read = self.start_read(id)?;
        let before = self.snapshot();
        let SessionView::SignedIn { account } = &before.session else {
            return Err(ClientError::signed_out());
        };
        let body = json!({ "session_key": request.session_key, "path": request.path });
        let api = &self.host.api;
        let download = self
            .call(Call::Read(read.as_ref()), |issuer, token| {
                let (path, body) = (path.clone(), &body);
                async move { api.download(&issuer, &path, body, &token, max).await }
            })
            .await?;
        let same = matches!(&self.snapshot().session, SessionView::SignedIn { account: now } if now.id == account.id);
        if !same {
            return Err(ClientError::account_changed());
        }
        Ok((download, account.id.clone()))
    }

    /// Reconnect one connector (`POST …/connectors/{id}/reconnect`): a side effect (the server
    /// writes an audit row) that answers a link to the Dewee console page where a workspace
    /// owner or admin authorizes the MCP server again. The server starts no OAuth flow and
    /// returns no token. The id must be `mcp_<uuid>` or `channel_<uuid>` and the key a UUID, both
    /// never trimmed, and the body is `{}`. It is sent once: only a 401 sends it again, with a
    /// fresh token, as the same account and under the same key. The answer is passed on only as
    /// `{handoff_url, expires_at}`, and only when its link is https on the server this account
    /// signed in to or on the console origin that server advertises (`reconnect_handoff`; the
    /// server check is read only for a well-formed link off the sign-in origin). A link anywhere
    /// else is `UNAVAILABLE` with relay code `handoff_refused` and is never opened. A server check
    /// without a usable answer opens nothing either and is `INTERNAL` (the outcome is unknown).
    pub async fn connector_reconnect(
        &self,
        request: &ConnectorReconnectRequest,
    ) -> Result<Value, ClientError> {
        if !valid_connector_id(&request.connector_id) {
            return Err(ClientError::invalid("invalid connector id"));
        }
        if !valid_document_id(&request.idempotency_key) {
            return Err(ClientError::invalid("invalid idempotency key"));
        }
        let tail = format!("connectors/{}/reconnect", request.connector_id);
        let path = workspace_path(&request.workspace_id, &tail)?;
        let api = &self.host.api;
        let key = request.idempotency_key.as_str();
        let (issuer, answer, check) = self
            .call(Call::SideEffect, |issuer, token| {
                let path = path.clone();
                async move {
                    let answer = api
                        .post_json_keyed(&issuer, &path, &json!({}), &token, key)
                        .await?;
                    // A well-formed link off the sign-in origin: read the server check for its
                    // console origin, only once the write was answered. Its outcome is kept in
                    // the answer, never returned as this call's error, so it can never send the
                    // write again; and the call's account check runs after it.
                    let check = if needs_console_origin(&issuer, &answer) {
                        Some(api.meta(&issuer).await)
                    } else {
                        None
                    };
                    Ok((issuer, answer, check))
                }
            })
            .await?;
        let meta = match check {
            None => None,
            Some(Ok(meta)) => meta,
            // The write was answered but the check got no usable answer: nothing is opened, and
            // the outcome is unknown, so the person may try again under the same key.
            Some(Err(_)) => return Err(map_api_error(&ApiError::Unreadable, true)),
        };
        reconnect_handoff(&issuer, &answer, meta.as_ref()).ok_or_else(|| {
            ClientError::new(
                "UNAVAILABLE",
                "The server's reconnect link is not on this server or its console, so it was not opened.",
            )
            .with_relay_code(HANDOFF_REFUSED)
        })
    }

    /// One MCP server or channel (`GET …/connectors/{id}`). The id is the one path segment the
    /// app supplies, so it must be `mcp_<uuid>` or `channel_<uuid>`. No query.
    pub async fn connector(
        &self,
        request: &ConnectorRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        if !valid_connector_id(&request.connector_id) {
            return Err(ClientError::invalid("invalid connector id"));
        }
        let tail = format!("connectors/{}", request.connector_id);
        let path = workspace_path(&request.workspace_id, &tail)?;
        self.get_read(path, Vec::new(), id).await
    }

    /// The workspace's skills or its runtime's packages (`GET …/installed?kind=`). `kind` is
    /// `skill` or `package`; the server also checks that kind's own permission.
    pub async fn installed(
        &self,
        request: &InstalledRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        if !matches!(request.kind.as_str(), "skill" | "package") {
            return Err(ClientError::invalid("invalid kind"));
        }
        let path = workspace_path(&request.workspace_id, "installed")?;
        self.get_read(path, vec![("kind", request.kind.clone())], id)
            .await
    }

    /// The workspace's approvals as this person may see them (`GET …/approvals`): `scope` is
    /// `workspace` (a decider's read: a workspace owner or admin who manages tasks) or `mine`
    /// (the ones this person asked for), the pending ones unless `status` names another, at most
    /// 100. A decided status (`approved`, `denied` or `expired`) is read only as `mine`, whatever
    /// scope was asked, and at most 20, so the outcome of another person's request and its
    /// reason are never read for a requester's view. The server checks the scope's permission;
    /// the app falls back to `mine` when `workspace` is refused.
    pub async fn approvals(
        &self,
        request: &ApprovalsRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let scope = approval_scope(&request.scope)?;
        let status = approval_status(request.status.as_deref())?;
        let path = workspace_path(&request.workspace_id, "approvals")?;
        let decided = status != "pending";
        let query = vec![
            ("scope", if decided { "mine".to_owned() } else { scope }),
            ("status", status.to_owned()),
            (
                "limit",
                if decided {
                    DECIDED_APPROVALS_LIMIT
                } else {
                    "100"
                }
                .to_owned(),
            ),
        ];
        self.get_read(path, query, id).await
    }

    /// Approve or deny one approval (`POST …/approvals/{id}/approve|deny`): a side effect the
    /// server takes only from a workspace owner or admin who manages tasks. The body is
    /// `{command_hash, reason?}`, or `{reason?}` for a workflow approval served without a hash
    /// (proposed: the upstream route does not take it yet), under `approval_decision_body` (a
    /// deny needs a reason), never `confirm_unknown_outcome`, and
    /// the key is the person's one confirmed decision's UUID. Params this host refuses carry the
    /// `not_sent` relay code: nothing reached the server. It is
    /// sent once: only a 401 sends it again, with a fresh token, as the same account and under
    /// the same key. A conflict (409 `approval_conflict` or `approval_expired`) keeps its reason
    /// code (`details.reason`).
    pub async fn approval_decide(
        &self,
        request: &ApprovalDecisionRequest,
    ) -> Result<Value, ClientError> {
        let not_sent = |message: &str| ClientError::invalid(message).with_relay_code(NOT_SENT);
        if !valid_approval_id(&request.approval_id) {
            return Err(not_sent("invalid approval id"));
        }
        if !valid_document_id(&request.idempotency_key) {
            return Err(not_sent("invalid idempotency key"));
        }
        let decision = match request.decision.as_str() {
            "approve" | "deny" => request.decision.as_str(),
            _ => return Err(not_sent("invalid decision")),
        };
        let body = approval_decision_body(
            decision,
            request.command_hash.as_deref(),
            request.approval_type.as_deref(),
            request.reason.as_deref(),
        )
        .ok_or_else(|| not_sent("invalid decision body"))?;
        let tail = format!("approvals/{}/{decision}", request.approval_id);
        let path = workspace_path(&request.workspace_id, &tail)
            .map_err(|error| error.with_relay_code(NOT_SENT))?;
        let api = &self.host.api;
        let key = request.idempotency_key.as_str();
        self.call(Call::SideEffect, |issuer, token| {
            let (path, body) = (path.clone(), body.clone());
            async move {
                api.post_json_keyed(&issuer, &path, &body, &token, key)
                    .await
            }
        })
        .await
    }

    /// This person's own tasks (`GET …/tasks?mine=true`), at most 100. The server serves only
    /// a person's own tasks to this app.
    pub async fn work_tasks(
        &self,
        workspace_id: &str,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let path = workspace_path(workspace_id, "tasks")?;
        let query = vec![("mine", "true".to_owned()), ("limit", "100".to_owned())];
        self.get_read(path, query, id).await
    }

    /// One of this person's tasks (`GET …/tasks/{uuid}`). No query.
    pub async fn work_task(
        &self,
        request: &WorkTaskRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        if !valid_document_id(&request.task_id) {
            return Err(ClientError::invalid("invalid task id"));
        }
        let tail = format!("tasks/{}", request.task_id);
        let path = workspace_path(&request.workspace_id, &tail)?;
        self.get_read(path, Vec::new(), id).await
    }

    /// Stop this person's own running task (`POST …/tasks/{uuid}/stop`): a side effect with the
    /// fixed body `{}`, so no reason is ever sent, under the key of the person's one confirmation.
    /// A 503 may mean the task has not stopped yet; the app reads the task again and may then send
    /// the same key.
    pub async fn work_task_stop(
        &self,
        request: &WorkTaskStopRequest,
    ) -> Result<Value, ClientError> {
        if !valid_document_id(&request.task_id) {
            return Err(ClientError::invalid("invalid task id").with_relay_code(NOT_SENT));
        }
        let tail = format!("tasks/{}/stop", request.task_id);
        self.work_action(
            &request.workspace_id,
            &tail,
            json!({}),
            &request.idempotency_key,
        )
        .await
    }

    /// Approve or reject a team task in review (`POST …/teams/{uuid}/tasks/{uuid}/approve` or
    /// `/reject`), with the optional comment or reason under `team_review_body`. A task that left
    /// review first is a 409 `action_closed`, which keeps its reason code and the task as it
    /// stands (`details.task`).
    pub async fn team_task_review(
        &self,
        request: &TeamTaskReviewRequest,
    ) -> Result<Value, ClientError> {
        let not_sent = |message: &str| ClientError::invalid(message).with_relay_code(NOT_SENT);
        if !valid_document_id(&request.team_id) {
            return Err(not_sent("invalid team id"));
        }
        if !valid_document_id(&request.task_id) {
            return Err(not_sent("invalid task id"));
        }
        let body = team_review_body(&request.decision, request.text.as_deref())
            .ok_or_else(|| not_sent("invalid review body"))?;
        let tail = format!(
            "teams/{}/tasks/{}/{}",
            request.team_id, request.task_id, request.decision
        );
        self.work_action(&request.workspace_id, &tail, body, &request.idempotency_key)
            .await
    }

    /// One side effect of the work group whose ids and body are already checked. Params this host
    /// refuses carry the `not_sent` relay code: nothing reached the server. It is sent once: only a
    /// 401 sends it again, with a fresh token, as the same account and under the same key. No
    /// answer is an unknown outcome, which the app reconciles by reading the task.
    async fn work_action(
        &self,
        workspace_id: &str,
        tail: &str,
        body: Value,
        key: &str,
    ) -> Result<Value, ClientError> {
        if !valid_document_id(key) {
            return Err(ClientError::invalid("invalid idempotency key").with_relay_code(NOT_SENT));
        }
        let path =
            workspace_path(workspace_id, tail).map_err(|error| error.with_relay_code(NOT_SENT))?;
        let api = &self.host.api;
        self.call(Call::SideEffect, |issuer, token| {
            let (path, body) = (path.clone(), body.clone());
            async move {
                api.post_json_keyed(&issuer, &path, &body, &token, key)
                    .await
            }
        })
        .await
    }

    /// The workspace's teams (`GET …/teams`); the server needs team management.
    pub async fn teams(&self, workspace_id: &str, id: Option<&str>) -> Result<Value, ClientError> {
        let path = workspace_path(workspace_id, "teams")?;
        self.get_read(path, Vec::new(), id).await
    }

    /// One team's tasks (`GET …/teams/{uuid}/tasks?filter=all`), at most 100.
    pub async fn team_tasks(
        &self,
        request: &TeamTasksRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        if !valid_document_id(&request.team_id) {
            return Err(ClientError::invalid("invalid team id"));
        }
        let tail = format!("teams/{}/tasks", request.team_id);
        let path = workspace_path(&request.workspace_id, &tail)?;
        let query = vec![("filter", "all".to_owned()), ("limit", "100".to_owned())];
        self.get_read(path, query, id).await
    }

    /// One team task (`GET …/teams/{uuid}/tasks/{uuid}`). No query.
    pub async fn team_task(
        &self,
        request: &TeamTaskRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        if !valid_document_id(&request.team_id) || !valid_document_id(&request.task_id) {
            return Err(ClientError::invalid("invalid team task id"));
        }
        let tail = format!("teams/{}/tasks/{}", request.team_id, request.task_id);
        let path = workspace_path(&request.workspace_id, &tail)?;
        self.get_read(path, Vec::new(), id).await
    }

    /// One run's archived steps (`GET …/runs/{run_id}/timeline?limit=`), `limit` 1 to 499.
    pub async fn run_timeline(
        &self,
        request: &RunTimelineRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        if !valid_run_id(&request.run_id) {
            return Err(ClientError::invalid("invalid run id"));
        }
        let mut query = Vec::new();
        if let Some(limit) = request.limit {
            if !(1..=499).contains(&limit) {
                return Err(ClientError::invalid("invalid limit"));
            }
            query.push(("limit", limit.to_string()));
        }
        let tail = format!("runs/{}/timeline", request.run_id);
        let path = workspace_path(&request.workspace_id, &tail)?;
        self.get_read(path, query, id).await
    }

    /// One page of pending interaction cases of one kind
    /// (`GET …/interactions?kind=&state=pending&limit=100`): `kind` is `approval` or
    /// `consultation`, nothing else. A live chat takeover is never read here: answering one needs
    /// `live.handle` and the live transcript, which only the console offers. The server decides
    /// which cases this person sees.
    pub async fn interactions(
        &self,
        request: &InteractionsRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        if !INTERACTION_KINDS.contains(&request.kind.as_str()) {
            return Err(ClientError::invalid("invalid case kind"));
        }
        let path = workspace_path(&request.workspace_id, "interactions")?;
        let query = vec![
            ("kind", request.kind.clone()),
            ("state", "pending".to_owned()),
            ("limit", INTERACTIONS_LIMIT.to_owned()),
        ];
        self.get_read(path, query, id).await
    }

    /// One interaction case (`GET …/interactions/{uuid}`). No query; a case this person may not
    /// see is the same `not_found` as a missing one.
    pub async fn interaction(
        &self,
        request: &InteractionRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        if !valid_document_id(&request.case_id) {
            return Err(ClientError::invalid("invalid case id"));
        }
        let tail = format!("interactions/{}", request.case_id);
        let path = workspace_path(&request.workspace_id, &tail)?;
        self.get_read(path, Vec::new(), id).await
    }

    /// Decide one interaction case (`POST …/interactions/{uuid}/resolve`): a side effect the
    /// server takes only from a person the case asked. The body is `{decision,
    /// expected_action_hash, response?}` under `interaction_resolve_body` (`approve`, `deny` or
    /// `respond` with its answer; never `ask_more`), and the key is the person's one confirmed
    /// decision's UUID. Params this host refuses carry the `not_sent` relay code: nothing reached
    /// the server. It is sent once: only a 401 sends it again, with a fresh token, as the same
    /// account and under the same key. A conflict (409 `interaction_conflict`) keeps its reason
    /// code and the case as it stands (`details.case`); no answer is an unknown outcome, which
    /// the app reconciles by reading the case.
    pub async fn interaction_resolve(
        &self,
        request: &InteractionResolveRequest,
    ) -> Result<Value, ClientError> {
        let not_sent = |message: &str| ClientError::invalid(message).with_relay_code(NOT_SENT);
        if !valid_document_id(&request.case_id) {
            return Err(not_sent("invalid case id"));
        }
        if !valid_document_id(&request.idempotency_key) {
            return Err(not_sent("invalid idempotency key"));
        }
        let body = interaction_resolve_body(
            &request.decision,
            &request.expected_action_hash,
            request.response.as_deref(),
        )
        .ok_or_else(|| not_sent("invalid decision body"))?;
        let tail = format!("interactions/{}/resolve", request.case_id);
        let path = workspace_path(&request.workspace_id, &tail)
            .map_err(|error| error.with_relay_code(NOT_SENT))?;
        let api = &self.host.api;
        let key = request.idempotency_key.as_str();
        self.call(Call::SideEffect, |issuer, token| {
            let (path, body) = (path.clone(), body.clone());
            async move {
                api.post_json_keyed(&issuer, &path, &body, &token, key)
                    .await
            }
        })
        .await
    }

    /// The DevBoxes this person may read (`GET …/devboxes`). No query.
    pub async fn devboxes(
        &self,
        workspace_id: &str,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let path = workspace_path(workspace_id, "devboxes")?;
        self.get_read(path, Vec::new(), id).await
    }

    /// The recent tasks of one DevBox (`GET …/devboxes/{uuid}/tasks`). No query; an id that is not
    /// a UUID is refused before a request.
    pub async fn devbox_tasks(
        &self,
        workspace_id: &str,
        devbox_id: &str,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        if !valid_document_id(devbox_id) {
            return Err(ClientError::invalid("invalid DevBox id"));
        }
        let path = workspace_path(workspace_id, &format!("devboxes/{devbox_id}/tasks"))?;
        self.get_read(path, Vec::new(), id).await
    }

    /// The signed-in person's own devices (`GET …/devices`). No query.
    pub async fn devices(
        &self,
        workspace_id: &str,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let path = workspace_path(workspace_id, "devices")?;
        self.get_read(path, Vec::new(), id).await
    }

    /// The active grants on those devices (`GET …/devices/grants`). No query.
    pub async fn device_grants(
        &self,
        workspace_id: &str,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let path = workspace_path(workspace_id, "devices/grants")?;
        self.get_read(path, Vec::new(), id).await
    }

    /// Revoke one device (`POST …/devices/{uuid}/revoke`): ends its enrolment, its grants and
    /// its session.
    pub async fn device_revoke(&self, request: &DeviceRevokeRequest) -> Result<Value, ClientError> {
        // The host is told before the request leaves: the Gateway closes this computer's
        // socket before it answers, and the host must not enrol it again meanwhile.
        let record = self.installations.get();
        if let Some(record) = record {
            record.removing(&request.device_id);
        }
        let answer = self
            .revoke_at(
                &request.workspace_id,
                "devices",
                &request.device_id,
                &request.idempotency_key,
            )
            .await;
        if let Some(record) = record {
            let removed = answer.as_ref().map_or_else(already_unenrolled, |_| true);
            record.removal_answered(&request.device_id, removed);
        }
        answer
    }

    /// Revoke one device grant (`POST …/devices/grants/{uuid}/revoke`); the device stays
    /// enrolled.
    pub async fn device_grant_revoke(
        &self,
        request: &DeviceGrantRevokeRequest,
    ) -> Result<Value, ClientError> {
        self.revoke_at(
            &request.workspace_id,
            "devices/grants",
            &request.grant_id,
            &request.idempotency_key,
        )
        .await
    }

    /// One revoke of the devices group, by the rule of packages/core/src/device-routes.ts: a
    /// side effect with the fixed body `{}`, the id and the key each a UUID. Params this host
    /// refuses carry the `not_sent` relay code: nothing reached the server. It is sent once: only
    /// a 401 sends it again, with a fresh token, as the same account and under the same key. No
    /// answer is an unknown outcome, which the app reconciles by reading the list again.
    async fn revoke_at(
        &self,
        workspace_id: &str,
        group: &str,
        id: &str,
        key: &str,
    ) -> Result<Value, ClientError> {
        let not_sent = |message: &str| ClientError::invalid(message).with_relay_code(NOT_SENT);
        if !valid_document_id(id) {
            return Err(not_sent("invalid device or grant id"));
        }
        if !valid_document_id(key) {
            return Err(not_sent("invalid idempotency key"));
        }
        let path = workspace_path(workspace_id, &format!("{group}/{id}/revoke"))
            .map_err(|error| error.with_relay_code(NOT_SENT))?;
        let api = &self.host.api;
        self.call(Call::SideEffect, |issuer, token| {
            let path = path.clone();
            async move {
                api.post_json_keyed(&issuer, &path, &json!({}), &token, key)
                    .await
            }
        })
        .await
    }

    /// One `GET` read of an already checked path and query.
    async fn get_read(
        &self,
        path: String,
        query: Vec<(&'static str, String)>,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let read = self.start_read(id)?;
        let api = &self.host.api;
        self.call(Call::Read(read.as_ref()), |issuer, token| {
            let (path, query) = (path.clone(), query.clone());
            async move { api.get_json(&issuer, &path, &query, &token).await }
        })
        .await
    }

    /// A read of `path` (already built from validated parts) with `query`, cancellable by `id`.
    pub(crate) async fn relay_get(
        &self,
        path: String,
        query: Vec<(&'static str, String)>,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        self.get_read(path, query, id).await
    }

    /// A step (a side effect) at `path` (already built from validated parts) with `body`.
    pub(crate) async fn relay_step(&self, path: String, body: Value) -> Result<Value, ClientError> {
        self.post(path, body, Call::SideEffect).await
    }

    /// One side effect under the person's `Idempotency-Key`, at `path` (already built from
    /// validated parts). Only a 401 sends it again, as the same account and under the same key.
    pub(crate) async fn relay_keyed(
        &self,
        path: String,
        body: Value,
        key: &str,
    ) -> Result<Value, ClientError> {
        let api = &self.host.api;
        self.call(Call::SideEffect, |issuer, token| {
            let (path, body) = (path.clone(), body.clone());
            async move {
                api.post_json_keyed(&issuer, &path, &body, &token, key)
                    .await
            }
        })
        .await
    }

    /// One side effect sent as a `PATCH` to `path` (already built from validated parts).
    pub(crate) async fn relay_patch(
        &self,
        path: String,
        body: Value,
    ) -> Result<Value, ClientError> {
        let api = &self.host.api;
        self.call(Call::SideEffect, |issuer, token| {
            let (path, body) = (path.clone(), body.clone());
            async move { api.patch_json(&issuer, &path, &body, &token).await }
        })
        .await
    }

    /// One replacing side effect at `path` (already built from validated parts). Only a 401
    /// sends it again, as the same account.
    pub(crate) async fn relay_put(&self, path: String, body: Value) -> Result<Value, ClientError> {
        let api = &self.host.api;
        self.call(Call::SideEffect, |issuer, token| {
            let (path, body) = (path.clone(), body.clone());
            async move { api.put_json(&issuer, &path, &body, &token).await }
        })
        .await
    }

    /// The person's own Google disconnect at `path` (already built from validated parts): a
    /// side effect with no body.
    pub(crate) async fn relay_delete(&self, path: String) -> Result<Value, ClientError> {
        let api = &self.host.api;
        self.call(Call::SideEffect, |issuer, token| {
            let path = path.clone();
            async move { api.delete_json(&issuer, &path, &token).await }
        })
        .await
    }

    pub async fn live(&self, request: &LiveRequest) -> Result<Value, ClientError> {
        let tail = request.checked_route()?;
        let path = workspace_path(&request.workspace_id, tail)?;
        self.post(path, request.body.clone(), Call::SideEffect)
            .await
    }

    pub async fn abort(&self, request: &AbortRequest) -> Result<Value, ClientError> {
        let path = workspace_path(&request.workspace_id, "chat/abort")?;
        check_session_key(&request.session_key)?;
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
        self.post(path, body, Call::SideEffect).await
    }

    async fn post(&self, path: String, body: Value, kind: Call<'_>) -> Result<Value, ClientError> {
        let api = &self.host.api;
        self.call(kind, |issuer, token| {
            let (path, body) = (path.clone(), body.clone());
            async move { api.post_json(&issuer, &path, &body, &token).await }
        })
        .await
    }

    /// Upload one chat file and answer the server's reference to it. Cancellable under
    /// `meta.request_id` like a read: its only effect is a stored file that nothing names
    /// until a turn does, so a stopped upload leaves nothing a person sees. A 401 sends it
    /// once more with a fresh token, as the same account only; the refused request stored
    /// nothing.
    pub async fn upload(
        &self,
        meta: &UploadMeta,
        bytes: Bytes,
        progress: Progress,
    ) -> Result<Value, ClientError> {
        let path = workspace_path(&meta.workspace_id, "chat/media")?;
        check_file(&bytes).map_err(ClientError::invalid)?;
        let read = self.start_read(Some(&meta.request_id))?;
        let api = &self.host.api;
        self.call(Call::Read(read.as_ref()), |issuer, token| {
            let (path, bytes, progress) = (path.clone(), bytes.clone(), progress.clone());
            async move {
                api.upload(&issuer, &path, meta, bytes, &token, progress)
                    .await
            }
        })
        .await
    }

    /// Send a chat turn and forward its events. Forwarding stops when the session
    /// changes. Only a 401 before any event is retried, and only while the same account
    /// is active: any other failure leaves the turn's outcome unknown, so it is
    /// reported, never resent.
    pub async fn stream(
        &self,
        request: &StreamRequest,
        on_frame: &mut (dyn FnMut(StreamFrame) + Send),
    ) -> Result<(), ClientError> {
        let path = workspace_path(&request.workspace_id, "chat/stream")?;
        let mut body = json!({ "message": request.message });
        if let Some(action_id) = &request.setup_action_id {
            // Handing over an answered setup card: it names the card and its conversation and says
            // nothing itself.
            if !valid_document_id(action_id)
                || !request.message.is_empty()
                || request.session_key.is_none()
                || request.media.is_some()
            {
                return Err(ClientError::invalid("invalid setup card turn"));
            }
            body["setup_action_id"] = json!(action_id);
        } else {
            check_text(&request.message, 32 * 1024, "message")?;
        }
        if let Some(agent_key) = &request.agent_key {
            if !valid_agent_key(agent_key) {
                return Err(ClientError::invalid("invalid agent key"));
            }
            body["agent_key"] = json!(agent_key);
        }
        if let Some(session_key) = &request.session_key {
            check_session_key(session_key)?;
            body["session_key"] = json!(session_key);
        }
        // An empty list is no media: a plain turn never names `media`.
        if let Some(media) = request.media.as_deref().filter(|m| !m.is_empty()) {
            check_media(media).map_err(ClientError::invalid)?;
            body["media"] = json!(media);
        }
        let api = &self.host.api;
        let (issuer, token, generation) = self.bearer(None).await?;
        let same_session = || self.generation.load(Ordering::SeqCst) == generation;
        let ended = match api
            .stream(&issuer, &path, &body, &token, &same_session, on_frame)
            .await
        {
            Err(e) if e.status() == Some(401) => {
                // Refused before the turn was accepted: send it again, as the same account only.
                let (issuer, token, _) = self.bearer(Some((generation, &token))).await?;
                api.stream(&issuer, &path, &body, &token, &same_session, on_frame)
                    .await
            }
            other => other,
        };
        match ended.map_err(|e| map_api_error(&e, true))? {
            StreamEnd::Finished => Ok(()),
            // Cut off by a session change: never reported as a turn that ended.
            StreamEnd::Stopped => Err(self
                .check_unchanged(generation)
                .err()
                .unwrap_or_else(ClientError::account_changed)),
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
pub struct RunStatusRequest {
    pub workspace_id: String,
    pub session_key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UsageRequest {
    pub workspace_id: String,
    pub from: Option<String>,
    pub to: Option<String>,
    pub group_by: Option<String>,
    pub agent_id: Option<String>,
}

/// A UTC date or an RFC 3339 time in the server's shape (`^[0-9][0-9T:.+\-Z]{0,39}$`); whether
/// it is a valid one is the Gateway's rule.
fn valid_usage_time(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 40
        && bytes[0].is_ascii_digit()
        && bytes
            .iter()
            .all(|b| b.is_ascii_digit() || matches!(b, b'T' | b':' | b'.' | b'+' | b'-' | b'Z'))
}

/// An agent id for the usage filter, in the server's shape (`^[A-Za-z0-9-]{1,64}$`).
fn valid_usage_agent_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// The usage query: each key the app gave, checked in its shape, or the request is refused
/// before it leaves the host.
fn usage_query(request: &UsageRequest) -> Result<Vec<(&'static str, String)>, ClientError> {
    let mut query = Vec::new();
    for (key, value) in [("from", &request.from), ("to", &request.to)] {
        if let Some(value) = value {
            if !valid_usage_time(value) {
                return Err(ClientError::invalid(&format!("invalid {key}")));
            }
            query.push((key, value.clone()));
        }
    }
    if let Some(group_by) = &request.group_by {
        if !matches!(
            group_by.as_str(),
            "agent" | "provider" | "model" | "channel"
        ) {
            return Err(ClientError::invalid("invalid group_by"));
        }
        query.push(("group_by", group_by.clone()));
    }
    if let Some(agent_id) = &request.agent_id {
        if !valid_usage_agent_id(agent_id) {
            return Err(ClientError::invalid("invalid agent id"));
        }
        query.push(("agent_id", agent_id.clone()));
    }
    Ok(query)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeDocumentsRequest {
    pub workspace_id: String,
    pub filter: Option<String>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeDocumentRequest {
    pub workspace_id: String,
    pub document_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeEntitiesRequest {
    pub workspace_id: String,
    pub query: Option<String>,
    pub limit: Option<u32>,
}

/// A Knowledge Base document or trace id in the server's shape: a UUID (any case), and nothing
/// else, so it can only ever name one document or trace as one path segment. Nothing is trimmed:
/// a value with any whitespace or byte-order mark around it is refused, as the web relay does.
pub(crate) fn valid_document_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => *b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

/// The server's opaque document list cursor, in its shape (`^[A-Za-z0-9_-]{1,128}$`); it is
/// never decoded here.
fn valid_knowledge_cursor(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// A page size within the server's bounds, or the request is refused (never clamped).
fn bounded_limit(limit: Option<u32>, max: u32) -> Result<Option<String>, ClientError> {
    match limit {
        None => Ok(None),
        Some(n) if (1..=max).contains(&n) => Ok(Some(n.to_string())),
        Some(_) => Err(ClientError::invalid("invalid limit")),
    }
}

/// The document list query, as the server accepts it: `filter` empty (every document),
/// `shared`, `team` or `personal`; `limit` 1 to 100; and the server's `cursor`.
fn knowledge_documents_query(
    request: &KnowledgeDocumentsRequest,
) -> Result<Vec<(&'static str, String)>, ClientError> {
    let mut query = Vec::new();
    if let Some(filter) = &request.filter {
        if !matches!(filter.as_str(), "" | "shared" | "team" | "personal") {
            return Err(ClientError::invalid("invalid filter"));
        }
        query.push(("filter", filter.clone()));
    }
    if let Some(limit) = bounded_limit(request.limit, 100)? {
        query.push(("limit", limit));
    }
    if let Some(cursor) = &request.cursor {
        if !valid_knowledge_cursor(cursor) {
            return Err(ClientError::invalid("invalid cursor"));
        }
        query.push(("cursor", cursor.clone()));
    }
    Ok(query)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeSearchRequest {
    pub workspace_id: String,
    pub query: String,
    /// Absent (`None`) is the server's default; an explicit `null` (`Some(None)`) is refused,
    /// as the server refuses it.
    #[serde(default, deserialize_with = "present")]
    pub limit: Option<Option<u64>>,
}

/// The scopes a sign-in asks for.
pub(crate) const SIGN_IN_SCOPE: &str =
    "workspaces chat computer work usage knowledge activity connectors";
/// `SIGN_IN_SCOPE` with `devices` and `search`, asked for only of a server whose check knows
/// workspace search. The check does not name `devices`; the server learned that scope before it
/// learned `search`, so one that knows `search` knows both.
pub(crate) const SIGN_IN_SCOPE_WITH_DEVICES_AND_SEARCH: &str =
    "workspaces chat computer work usage knowledge activity connectors devices search";
/// `SIGN_IN_SCOPE_WITH_DEVICES_AND_SEARCH` with `workspace_controls`, which stopping a task also
/// needs. No public answer of a server says it knows this scope, so it is asked only when the page
/// says so (see `begin`).
pub(crate) const SIGN_IN_SCOPE_WITH_WORKSPACE_CONTROLS: &str =
    "workspaces chat computer work usage knowledge activity connectors devices search workspace_controls";

/// A field that was sent, `null` included: `Some(None)` for `null`, so it is told apart from
/// a field that is absent (`None`, through `#[serde(default)]`).
pub(crate) fn present<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// The server's longest search query, in characters once trimmed.
const KNOWLEDGE_SEARCH_QUERY_MAX: usize = 500;
/// The server's most search results per request.
const KNOWLEDGE_SEARCH_LIMIT_MAX: u64 = 50;
/// The server's largest search request body, in bytes.
const KNOWLEDGE_SEARCH_BODY_MAX: usize = 8 * 1024;

/// ECMAScript's whitespace and line terminators, which its `String.prototype.trim` strips (the
/// web Worker and the server trim with it). Rust's `char::is_whitespace` differs both ways: it
/// leaves U+FEFF and strips U+0085, so it is not used here.
pub(crate) fn ecma_space(c: char) -> bool {
    matches!(
        c,
        '\u{9}'..='\u{D}'
            | ' '
            | '\u{A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

/// The search body, as the server takes it and the web Worker forwards it: `query` trimmed as
/// ECMAScript trims, not empty and at most 500 characters after trimming; `limit` 1 to 50 when
/// sent. The body as a client sends it (`{query, limit?}`, untrimmed) must fit the server's
/// 8 KiB, as the Worker requires. Nothing else is sent.
fn knowledge_search_body(request: &KnowledgeSearchRequest) -> Result<Value, ClientError> {
    let limit = match request.limit {
        None => None,
        Some(Some(n)) if (1..=KNOWLEDGE_SEARCH_LIMIT_MAX).contains(&n) => Some(n),
        Some(_) => return Err(ClientError::invalid("invalid limit")),
    };
    let sent = match limit {
        Some(n) => json!({ "query": request.query, "limit": n }),
        None => json!({ "query": request.query }),
    };
    let size = serde_json::to_vec(&sent).map_or(usize::MAX, |bytes| bytes.len());
    let query = request.query.trim_matches(ecma_space);
    if query.is_empty()
        || query.chars().count() > KNOWLEDGE_SEARCH_QUERY_MAX
        || size > KNOWLEDGE_SEARCH_BODY_MAX
    {
        return Err(ClientError::invalid("invalid query"));
    }
    Ok(match limit {
        Some(n) => json!({ "query": query, "limit": n }),
        None => json!({ "query": query }),
    })
}

/// The knowledge graph entities query, as the server accepts it: `query` at most 200
/// characters once trimmed, and `limit` 1 to 500.
fn knowledge_entities_query(
    request: &KnowledgeEntitiesRequest,
) -> Result<Vec<(&'static str, String)>, ClientError> {
    let mut query = Vec::new();
    if let Some(text) = &request.query {
        if text.trim().chars().count() > 200 {
            return Err(ClientError::invalid("invalid query"));
        }
        query.push(("query", text.clone()));
    }
    if let Some(limit) = bounded_limit(request.limit, 500)? {
        query.push(("limit", limit));
    }
    Ok(query)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActivityRequest {
    pub workspace_id: String,
    pub from: Option<String>,
    pub to: Option<String>,
    pub outcome: Option<String>,
    pub actor: Option<String>,
    pub action: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TraceRequest {
    pub workspace_id: String,
    pub trace_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectorRequest {
    pub workspace_id: String,
    pub connector_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstalledRequest {
    pub workspace_id: String,
    pub kind: String,
}

/// Opening a file an agent linked in the person's own conversation (`chat.file.open`), or
/// reading one to show there (`chat.file.image`). The server route is served upstream behind a
/// flag; the contract is in `contracts/chat-file/README.md`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatFileOpenRequest {
    pub workspace_id: String,
    pub session_key: String,
    /// The path exactly as the agent wrote it (`files::is_agent_file_path`), never rewritten.
    pub path: String,
}

/// A file opened from chat and saved on this device, in the account's own folder.
#[derive(Debug)]
pub struct SavedFile {
    pub path: std::path::PathBuf,
    /// The name it was saved under, to tell the person.
    pub file_name: String,
    /// The server served it as a passive type (`files::is_passive_type`).
    pub passive_type: bool,
    /// It could not be marked as downloaded from the internet (`files::mark_downloaded`), so the
    /// system may not check it before it opens: said to the person when it is shown in its folder.
    pub unmarked: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectorReconnectRequest {
    pub workspace_id: String,
    pub connector_id: String,
    /// The key of the person's one reconnect action, a UUID made in the app when they confirm,
    /// and sent again only on that action's Try again.
    pub idempotency_key: String,
}

/// The longest `expires_at` of a reconnect answer passed on, in UTF-16 code units as the web
/// Worker counts it (`RECONNECT_EXPIRY_MAX`); the server sends an ISO 8601 time of 24.
const RECONNECT_EXPIRY_MAX: usize = 64;

/// The reconnect answer as it is passed on, built again, under the rule the web Worker applies
/// (`reconnectHandoff` in `packages/core/src/connector-reconnect.ts`): `handoff_url` an absolute
/// https URL with no user info on the host and port of `issuer`, the server the account signed in
/// to (an https origin outside tests, so this is its exact origin), or exactly on the console
/// origin `meta` advertises (`console_origin_of`; `meta` is the server check's answer, None when it
/// was not read or could not be); `expires_at` a string of 1 to 64 characters with no control
/// character. Any other field is dropped. None: not a link to open. The server builds the link
/// from its configured public app URL (`DEWEE_APP_PUBLIC_URL`), never from the request's host,
/// and advertises that URL's origin as `console_origin`. A server that advertises none (an older
/// one, or `null`) leaves the issuer's origin as the only one accepted.
pub(crate) fn reconnect_handoff(
    issuer: &Issuer,
    answer: &Value,
    meta: Option<&Value>,
) -> Option<Value> {
    let link = answer.get("handoff_url")?.as_str()?;
    let expires = answer.get("expires_at")?.as_str()?;
    let length = expires.encode_utf16().count();
    if length == 0 || length > RECONNECT_EXPIRY_MAX || expires.chars().any(char::is_control) {
        return None;
    }
    let link = url::Url::parse(link).ok()?;
    let server = issuer.url("/");
    if link.scheme() != "https" || !link.username().is_empty() || link.password().is_some() {
        return None;
    }
    let on_server = link.host_str() == server.host_str()
        && link.port_or_known_default() == server.port_or_known_default();
    let on_console = || {
        meta.and_then(console_origin_of)
            .is_some_and(|console| link.origin().ascii_serialization() == console)
    };
    if !on_server && !on_console() {
        return None;
    }
    Some(json!({ "handoff_url": link.as_str(), "expires_at": expires }))
}

/// The console origin a server check (`GET /api/client/v1/meta`) advertises, under the rule the
/// web Worker applies (`consoleOriginOf`): `console_origin` a string that is exactly an https
/// origin as the URL standard writes it, with no user info, path, query or fragment (so a trailing
/// slash, a default port written out or an upper-case host is refused too). None otherwise,
/// including an answer without the field (an older server) or with `null`.
pub(crate) fn console_origin_of(meta: &Value) -> Option<String> {
    let raw = meta.get("console_origin")?.as_str()?;
    let url = url::Url::parse(raw).ok()?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let origin = url.origin().ascii_serialization();
    (origin == raw).then_some(origin)
}

/// Whether the server check decides this reconnect answer, as the web Worker decides it
/// (`needsConsoleOrigin`): it is refused on `issuer` alone, and would be passed on if the server
/// advertised its link's origin as the console origin. So the check is read only for a
/// well-formed answer whose link is off the sign-in origin, never for one any console origin
/// would still refuse (http, user info, a malformed expiry).
pub(crate) fn needs_console_origin(issuer: &Issuer, answer: &Value) -> bool {
    if reconnect_handoff(issuer, answer, None).is_some() {
        return false;
    }
    let Some(link) = answer.get("handoff_url").and_then(Value::as_str) else {
        return false;
    };
    let Ok(link) = url::Url::parse(link) else {
        return false;
    };
    let meta = json!({ "console_origin": link.origin().ascii_serialization() });
    reconnect_handoff(issuer, answer, Some(&meta)).is_some()
}

/// A connector id in the server's shape: `mcp_` or `channel_` (any case) and a UUID, so it can
/// only ever name one connector as one path segment.
fn valid_connector_id(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    let uuid = lower
        .strip_prefix("mcp_")
        .or_else(|| lower.strip_prefix("channel_"));
    uuid.is_some_and(valid_document_id)
}

/// The days from 1970-01-01 to a civil date (proleptic Gregorian). A day past its month's end
/// rolls into the next month, as the server's date parser reads it.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// The number written by `bytes`, all ASCII digits, or None.
fn digits(bytes: &[u8]) -> Option<i64> {
    if bytes.is_empty() || !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(bytes).ok()?.parse().ok()
}

/// The whole second (since 1970) an activity time bound stands for, as the server reads it: a
/// UTC date (`YYYY-MM-DD`, covering its whole day: its start for `from`, its last second for
/// `to`) or an RFC 3339 time with seconds, an optional fraction of 1 to 9 digits and `Z` or an
/// offset; at most 40 characters. None: not a bound the server takes.
fn activity_bound(value: &str, end: bool) -> Option<i64> {
    let b = value.as_bytes();
    if b.len() < 10 || b.len() > 40 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let (year, month, day) = (digits(&b[0..4])?, digits(&b[5..7])?, digits(&b[8..10])?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let days = days_from_civil(year, month, day);
    if b.len() == 10 {
        return Some(days * 86_400 + if end { 86_399 } else { 0 });
    }
    if b.len() < 20 || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let (hour, minute, second) = (
        digits(&b[11..13])?,
        digits(&b[14..16])?,
        digits(&b[17..19])?,
    );
    if hour > 24 || minute > 59 || second > 59 {
        return None;
    }
    let mut rest = &b[19..];
    let mut whole = true;
    if rest.first() == Some(&b'.') {
        let fraction = rest[1..].iter().take_while(|c| c.is_ascii_digit()).count();
        if !(1..=9).contains(&fraction) {
            return None;
        }
        whole = rest[1..=fraction].iter().all(|&c| c == b'0');
        rest = &rest[1 + fraction..];
    }
    // `24:00:00` is the end of the day, as the server's date parser reads it; nothing later.
    if hour == 24 && (minute != 0 || second != 0 || !whole) {
        return None;
    }
    let offset = match rest {
        [b'Z'] => 0,
        [sign @ (b'+' | b'-'), h1, h2, b':', m1, m2] => {
            let (oh, om) = (digits(&[*h1, *h2])?, digits(&[*m1, *m2])?);
            if oh > 23 || om > 59 {
                return None;
            }
            let span = oh * 3_600 + om * 60;
            if *sign == b'+' {
                span
            } else {
                -span
            }
        }
        _ => return None,
    };
    Some(days * 86_400 + hour * 3_600 + minute * 60 + second - offset)
}

/// The server's opaque activity cursor, in its shape (`^[A-Za-z0-9_-]{1,200}$`); it is never
/// decoded here.
fn valid_activity_cursor(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 200
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// The activity query, as the server accepts it: `from`/`to` (`activity_bound`, `from` not
/// after `to`), `outcome` one of `succeeded`, `failed`, `denied`, `unknown`, `actor` 1 to 128
/// characters without a control character, `action` `^[A-Za-z0-9_.:-]{1,128}$`, the server's
/// `cursor` and `limit` 1 to 100. Each is non-empty: the server reads an empty value as absent.
fn activity_query(request: &ActivityRequest) -> Result<Vec<(&'static str, String)>, ClientError> {
    let mut query = Vec::new();
    let mut bounds = [None, None];
    for (i, (key, value)) in [("from", &request.from), ("to", &request.to)]
        .into_iter()
        .enumerate()
    {
        if let Some(value) = value {
            let bound = activity_bound(value, key == "to")
                .ok_or_else(|| ClientError::invalid(&format!("invalid {key}")))?;
            bounds[i] = Some(bound);
            query.push((key, value.clone()));
        }
    }
    if let [Some(from), Some(to)] = bounds {
        if from > to {
            return Err(ClientError::invalid("from is after to"));
        }
    }
    if let Some(outcome) = &request.outcome {
        if !matches!(
            outcome.as_str(),
            "succeeded" | "failed" | "denied" | "unknown"
        ) {
            return Err(ClientError::invalid("invalid outcome"));
        }
        query.push(("outcome", outcome.clone()));
    }
    if let Some(actor) = &request.actor {
        let count = actor.chars().count();
        // The server reads a value that is only whitespace as absent: refused here instead.
        // ECMAScript's trim also strips U+FEFF, which Rust's `char::is_whitespace` does not.
        if !(1..=128).contains(&count)
            || actor.chars().all(|c| c.is_whitespace() || c == '\u{FEFF}')
            || actor.chars().any(char::is_control)
        {
            return Err(ClientError::invalid("invalid actor"));
        }
        query.push(("actor", actor.clone()));
    }
    if let Some(action) = &request.action {
        let shaped = action
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'));
        if action.is_empty() || action.len() > 128 || !shaped {
            return Err(ClientError::invalid("invalid action"));
        }
        query.push(("action", action.clone()));
    }
    if let Some(cursor) = &request.cursor {
        if !valid_activity_cursor(cursor) {
            return Err(ClientError::invalid("invalid cursor"));
        }
        query.push(("cursor", cursor.clone()));
    }
    if let Some(limit) = bounded_limit(request.limit, 100)? {
        query.push(("limit", limit));
    }
    Ok(query)
}

/// Only the trusted app window can invoke this. The server binds the caller and
/// conversation, never the renderer. A grant is passed through in memory only.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LiveRequest {
    workspace_id: String,
    operation: String,
    body: Value,
}

impl LiveRequest {
    fn checked_route(&self) -> Result<&'static str, ClientError> {
        let invalid = || ClientError::invalid("invalid live request");
        let fields = self.body.as_object().ok_or_else(invalid)?;
        let text = |key: &str| fields.get(key).and_then(Value::as_str);
        match self.operation.as_str() {
            "status" if fields.is_empty() => Ok("live/status"),
            "start"
                if fields.len() == 4
                    && fields.get("consent").and_then(Value::as_bool) == Some(true)
                    && text("processor") == Some("gemini-live")
                    && text("agent_id").is_some_and(valid_agent_key) =>
            {
                check_session_key(text("session_key").ok_or_else(invalid)?)?;
                Ok("live/start")
            }
            "stop"
                if fields.len() == 1
                    && text("session_id").is_some_and(|id| {
                        valid_document_id(id)
                            && id.as_bytes()[14] == b'4'
                            && matches!(id.as_bytes()[19], b'8' | b'9' | b'a' | b'b')
                            && !id.bytes().any(|b| b.is_ascii_uppercase())
                    }) =>
            {
                Ok("live/stop")
            }
            _ => Err(invalid()),
        }
    }
}

#[test]
fn live_routes_require_explicit_consent_and_fixed_targets() {
    let mut request = LiveRequest {
        workspace_id: "ws".into(),
        operation: "start".into(),
        body: json!({"consent":true,"processor":"gemini-live","agent_id":"assistant","session_key":"agent:assistant:app:direct:u-1"}),
    };
    assert_eq!(request.checked_route().unwrap(), "live/start");
    request.body["consent"] = json!(false);
    assert!(request.checked_route().is_err());
    request.body = json!({});
    request.operation = "status".into();
    assert_eq!(request.checked_route().unwrap(), "live/status");
    request.operation = "../start".into();
    assert!(request.checked_route().is_err());
    request.operation = "stop".into();
    request.body = json!({"session_id":"7c9e6679-7425-40de-944b-e07fc1f90ae7"});
    assert_eq!(request.checked_route().unwrap(), "live/stop");
    request.body["room"] = json!("other");
    assert!(request.checked_route().is_err());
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
    /// Files uploaded for this turn, by the references the server answered.
    #[serde(default)]
    pub media: Option<Vec<MediaRef>>,
    /// The answered setup card this turn hands over; the message is then empty.
    #[serde(default)]
    pub setup_action_id: Option<String>,
}

/// The entries of a workspace answer, or `None` when it cannot be read: it has no list, or an entry
/// lacks the `id` or `status` the server names for every workspace. The page reads it the same way
/// (`packages/core/src/workspace-list.ts`). A missing name blocks nothing.
fn listed_workspaces(answer: &Value) -> Option<&[Value]> {
    let list = answer["workspaces"].as_array()?;
    list.iter()
        .all(|w| w["id"].as_str().is_some_and(|id| !id.is_empty()) && w["status"].is_string())
        .then_some(list)
}

/// The first workspace this member can open now (active or ready), as the web app picks.
/// One still being set up is skipped: the app lists workspaces again until one opens.
pub(crate) fn first_open(list: &[Value]) -> Option<WorkspaceRef> {
    list.iter().find_map(open_ref)
}

/// A listed workspace, when it can be opened now and its id is one path segment.
fn open_ref(entry: &Value) -> Option<WorkspaceRef> {
    if entry["status"] != "active" && entry["status"] != "ready" {
        return None;
    }
    let id = entry["id"].as_str().filter(|id| valid_segment(id))?;
    Some(WorkspaceRef {
        id: id.to_string(),
        name: entry["name"].as_str().unwrap_or(id).to_string(),
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApprovalsRequest {
    pub workspace_id: String,
    /// `mine` or `workspace`.
    pub scope: String,
    /// `pending` (the default), `approved`, `denied` or `expired`.
    #[serde(default)]
    pub status: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApprovalDecisionRequest {
    pub workspace_id: String,
    pub approval_id: String,
    /// `approve` or `deny`.
    pub decision: String,
    /// The reviewed command's hash, so the server refuses the decision when the command changed.
    /// Absent only for a workflow approval the server serves without one (`approval_type`).
    pub command_hash: Option<String>,
    /// `workflow_node` or `workflow_publish`, named in place of a hash the server never served.
    /// Checked here and never forwarded.
    pub approval_type: Option<String>,
    pub reason: Option<String>,
    /// The key of the person's one confirmed decision, a UUID made in the app.
    pub idempotency_key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkTaskRequest {
    pub workspace_id: String,
    pub task_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamTasksRequest {
    pub workspace_id: String,
    pub team_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamTaskRequest {
    pub workspace_id: String,
    pub team_id: String,
    pub task_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunTimelineRequest {
    pub workspace_id: String,
    pub run_id: String,
    pub limit: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceRevokeRequest {
    pub workspace_id: String,
    pub device_id: String,
    /// The key of the person's one confirmed revoke, a UUID made in the app.
    pub idempotency_key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceGrantRevokeRequest {
    pub workspace_id: String,
    pub grant_id: String,
    /// The key of the person's one confirmed revoke, a UUID made in the app.
    pub idempotency_key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InteractionsRequest {
    pub workspace_id: String,
    /// `approval` or `consultation`.
    pub kind: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InteractionRequest {
    pub workspace_id: String,
    pub case_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InteractionResolveRequest {
    pub workspace_id: String,
    pub case_id: String,
    /// `approve`, `deny` or `respond`.
    pub decision: String,
    /// The reviewed case's action hash, so the server refuses the decision when the action changed.
    pub expected_action_hash: String,
    /// The answer to a question; only with `respond`, where it is required.
    pub response: Option<String>,
    /// The key of the person's one confirmed decision, a UUID made in the app.
    pub idempotency_key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkTaskStopRequest {
    pub workspace_id: String,
    pub task_id: String,
    /// The key of the person's one confirmed stop, a UUID made in the app.
    pub idempotency_key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamTaskReviewRequest {
    pub workspace_id: String,
    pub team_id: String,
    pub task_id: String,
    /// `approve` or `reject`.
    pub decision: String,
    /// The comment of an approval or the reason of a rejection.
    pub text: Option<String>,
    /// The key of the person's one confirmed review, a UUID made in the app.
    pub idempotency_key: String,
}

/// The upstream's longest review comment or reason, in code points once trimmed
/// (`TEAM_REVIEW_TEXT_MAX` in packages/core/src/work-routes.ts).
const TEAM_REVIEW_TEXT_MAX: usize = 2000;

/// The review body to forward, or None when it is not one the server takes; the rule of
/// `teamReviewBody` in packages/core/src/work-routes.ts: `{comment?}` to approve, `{reason?}` to
/// reject, the text trimmed, left out when empty, at most `TEAM_REVIEW_TEXT_MAX` code points and
/// with no control character other than a line break or tab.
fn team_review_body(decision: &str, text: Option<&str>) -> Option<Value> {
    let field = match decision {
        "approve" => "comment",
        "reject" => "reason",
        _ => return None,
    };
    let text = text
        .unwrap_or_default()
        .trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    let control = |c: char| matches!(c, '\u{0}'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{7f}');
    if text.chars().any(control) || text.chars().count() > TEAM_REVIEW_TEXT_MAX {
        return None;
    }
    let mut body = serde_json::Map::new();
    if !text.is_empty() {
        body.insert(field.to_owned(), json!(text));
    }
    Some(Value::Object(body))
}

/// The interaction case kinds this app reads (`INTERACTION_KINDS` in
/// packages/core/src/work-routes.ts).
const INTERACTION_KINDS: [&str; 2] = ["approval", "consultation"];

/// The most cases one read asks for (`INTERACTIONS_LIMIT` in packages/core/src/work-routes.ts).
const INTERACTIONS_LIMIT: &str = "100";

/// The upstream's longest `expected_action_hash` (`ACTION_HASH_MAX`).
const ACTION_HASH_MAX: usize = 128;

/// The upstream's longest answer, in code points once trimmed (`INTERACTION_RESPONSE_MAX`).
const INTERACTION_RESPONSE_MAX: usize = 4000;

/// The resolve body to forward, or None when it is not one the server takes; the rule of
/// `interactionResolveBody` in packages/core/src/work-routes.ts. `decision` is `approve`, `deny`
/// or `respond`; the hash is printable ASCII of at most `ACTION_HASH_MAX`; `response` is required
/// to respond and refused otherwise, trimmed, non-empty, at most `INTERACTION_RESPONSE_MAX` code
/// points and with no control character other than a line break or tab.
fn interaction_resolve_body(
    decision: &str,
    expected_action_hash: &str,
    response: Option<&str>,
) -> Option<Value> {
    if !matches!(decision, "approve" | "deny" | "respond") {
        return None;
    }
    let hash = expected_action_hash;
    if hash.is_empty()
        || hash.len() > ACTION_HASH_MAX
        || !hash.bytes().all(|b| (0x21..=0x7e).contains(&b))
    {
        return None;
    }
    if decision != "respond" {
        return response
            .is_none()
            .then(|| json!({ "decision": decision, "expected_action_hash": hash }));
    }
    let answer =
        response?.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    let control = |c: char| matches!(c, '\u{0}'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{7f}');
    if answer.is_empty()
        || answer.chars().any(control)
        || answer.chars().count() > INTERACTION_RESPONSE_MAX
    {
        return None;
    }
    Some(json!({ "decision": "respond", "expected_action_hash": hash, "response": answer }))
}

/// The most decided approvals one read asks for (`DECIDED_APPROVALS_LIMIT` in
/// packages/core/src/work-routes.ts).
const DECIDED_APPROVALS_LIMIT: &str = "20";

/// An approvals read's `status`: one of the four the server filters by, `pending` when none is
/// given, nothing else.
fn approval_status(status: Option<&str>) -> Result<&'static str, ClientError> {
    match status {
        None | Some("pending") => Ok("pending"),
        Some("approved") => Ok("approved"),
        Some("denied") => Ok("denied"),
        Some("expired") => Ok("expired"),
        Some(_) => Err(ClientError::invalid("invalid approval status")),
    }
}

/// An approvals read's `scope`: `mine` or `workspace`, nothing else.
fn approval_scope(scope: &str) -> Result<String, ClientError> {
    match scope {
        "mine" | "workspace" => Ok(scope.to_owned()),
        _ => Err(ClientError::invalid("invalid approval scope")),
    }
}

/// One path segment of letters, digits, `.`, `_`, `:` and `-`, at most `max` long and never dots
/// only, so it names one resource. The rule of `isApprovalId` and `isRunId` in
/// packages/core/src/work-routes.ts.
fn valid_work_segment(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
        && !value.bytes().all(|b| b == b'.')
}

/// An approval id as the server takes it: a row UUID or a chat card's external id.
fn valid_approval_id(value: &str) -> bool {
    valid_work_segment(value, 100)
}

/// A run id as this app sends it (the ids the Gateway mints).
fn valid_run_id(value: &str) -> bool {
    valid_work_segment(value, 200)
}

/// The upstream's longest `command_hash` and decision reason (code points, once trimmed).
const COMMAND_HASH_MAX: usize = 256;
const DECISION_REASON_MAX: usize = 1000;

/// The approval types the server serves without a command or `command_hash`
/// (`WORKFLOW_APPROVAL_TYPES` in packages/core/src/work-routes.ts).
const WORKFLOW_APPROVAL_TYPES: [&str; 2] = ["workflow_node", "workflow_publish"];

/// The decision body to forward, under the rule of `approvalDecisionBody` in
/// packages/core/src/work-routes.ts: a printable ASCII `command_hash` of at most 256, taken as
/// given, required unless `approval_type` names a workflow approval (then none is forwarded, nor
/// the type); a type, when given, is one of those; a reason trimmed (as ECMAScript `trim` does),
/// at most 1000 code points, with no control character but a line break or tab, and required to
/// deny. `None` when it is not one.
fn approval_decision_body(
    decision: &str,
    command_hash: Option<&str>,
    approval_type: Option<&str>,
    reason: Option<&str>,
) -> Option<Value> {
    if approval_type.is_some_and(|t| !WORKFLOW_APPROVAL_TYPES.contains(&t)) {
        return None;
    }
    match command_hash {
        None if approval_type.is_none() => return None,
        Some(hash)
            if hash.is_empty()
                || hash.len() > COMMAND_HASH_MAX
                || !hash.bytes().all(|b| (0x21..=0x7e).contains(&b)) =>
        {
            return None;
        }
        _ => {}
    }
    let reason = reason
        .unwrap_or("")
        .trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    let control = |c: char| matches!(c, '\u{0}'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{7f}');
    if reason.chars().any(control) || reason.chars().count() > DECISION_REASON_MAX {
        return None;
    }
    if decision == "deny" && reason.is_empty() {
        return None;
    }
    let mut body = serde_json::Map::new();
    if let Some(hash) = command_hash {
        body.insert("command_hash".to_owned(), json!(hash));
    }
    if !reason.is_empty() {
        body.insert("reason".to_owned(), json!(reason));
    }
    Some(Value::Object(body))
}

pub(crate) fn workspace_path(workspace_id: &str, tail: &str) -> Result<String, ClientError> {
    if !valid_segment(workspace_id) {
        return Err(ClientError::invalid("invalid workspace id"));
    }
    Ok(format!("/api/client/v1/workspaces/{workspace_id}/{tail}"))
}

/// The longest session key taken, in a body or a path, as the web relay takes it.
const SESSION_KEY_MAX: usize = 512;

/// The one session-key rule, as the web clients and the Worker apply it
/// (`packages/core/src/session-key.ts`): at most 512 characters; no slash, backslash,
/// control character or dot segment; and no `%` that does not begin an escape of two hex
/// digits. Sending, history, stop and the status read all take a key under it.
pub(crate) fn check_session_key(key: &str) -> Result<(), ClientError> {
    let bytes = key.as_bytes();
    let bare_percent = bytes.iter().enumerate().any(|(i, &b)| {
        b == b'%'
            && !(bytes.get(i + 1).is_some_and(u8::is_ascii_hexdigit)
                && bytes.get(i + 2).is_some_and(u8::is_ascii_hexdigit))
    });
    if key.is_empty()
        || key.chars().count() > SESSION_KEY_MAX
        || key == "."
        || key == ".."
        || bare_percent
        || key.chars().any(|c| c == '/' || c == '\\' || c.is_control())
    {
        return Err(ClientError::invalid("invalid session key"));
    }
    Ok(())
}

/// A session key as one path segment. Keys hold colons, so every byte outside the
/// unreserved set is percent-encoded; a key outside the rule (`check_session_key`) is refused
/// rather than escaped, because it could only ever name another path.
pub(crate) fn session_key_segment(key: &str) -> Result<String, ClientError> {
    check_session_key(key)?;
    let mut segment = String::with_capacity(key.len() * 3);
    for byte in key.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            segment.push(char::from(byte));
        } else {
            segment.push_str(&format!("%{byte:02X}"));
        }
    }
    Ok(segment)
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

fn notice_for(removal: Removal) -> Option<SignedOutNotice> {
    match removal {
        Removal::Deleted => None,
        Removal::Marked => Some(SignedOutNotice::LocalCopyPending),
        Removal::Kept => Some(SignedOutNotice::LocalCopyKept),
    }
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
        origin: url::Url::parse(&record.issuer)
            .ok()
            .map(|u| u.origin())
            .filter(url::Origin::is_tuple)
            .map(|o| o.ascii_serialization()),
        console_origin: record.console_origin.as_deref().map(Into::into),
    }
}

fn expiry(expires_in: u64) -> Instant {
    Instant::now() + Duration::from_secs(expires_in.min(24 * 60 * 60))
}

/// A random id for one sign-in: 24 hex characters, like an account id.
fn new_sign_in_id() -> Option<String> {
    let mut bytes = [0u8; 12];
    getrandom::fill(&mut bytes).ok()?;
    let mut id = String::with_capacity(24);
    for b in bytes {
        // Writing to a String cannot fail.
        let _ = write!(id, "{b:02x}");
    }
    Some(id)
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

/// What enrolling this installation for Computer Use sends: the install key's public half
/// (`ed25519:` and standard base64) and what the installation is.
pub struct ComputerEnrollment<'a> {
    pub public_key: &'a str,
    pub platform: &'a str,
    pub broker_version: &'a str,
    /// The name the person sees among their devices; none leaves the server's own.
    pub name: Option<&'a str>,
}

/// A relay key for one enrolled installation. The key is a credential: it has no `Display`
/// or `Serialize`, its `Debug` shows nothing of it, and it goes only to the broker.
pub struct ComputerTicket {
    pub device_id: String,
    pub relay_key: Secret,
    /// The Gateway's socket, when the server names one.
    pub ws_url: Option<String>,
    /// The server that issued the ticket, whose certificate pins its socket takes.
    pub server: Issuer,
}

impl std::fmt::Debug for ComputerTicket {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ComputerTicket")
            .field("device_id", &self.device_id)
            .field("relay_key", &"..")
            .field("ws_url", &self.ws_url)
            .finish()
    }
}

/// The longest relay key taken, as the broker bounds it.
const MAX_RELAY_KEY_BYTES: usize = 4096;
/// The longest socket URL taken, as the broker bounds it.
const MAX_WS_URL_BYTES: usize = 2048;

impl SessionManager {
    /// Enrol this installation's install key in a workspace for the signed-in person and
    /// answer its device id. Enrolling the same key again answers the same device.
    pub async fn computer_enroll(
        &self,
        account_id: &str,
        workspace_id: &str,
        enrollment: &ComputerEnrollment<'_>,
    ) -> Result<String, ClientError> {
        let path = workspace_path(workspace_id, "computer/enroll")?;
        let mut body = json!({
            "public_key": enrollment.public_key,
            "platform": enrollment.platform,
            "broker_version": enrollment.broker_version,
        });
        if let Some(name) = enrollment.name {
            body["name"] = json!(name);
        }
        let answer = self
            .post(path, body, Call::SideEffectAs(account_id))
            .await
            .map_err(computer_error)?;
        enrolled_device(&answer).ok_or_else(computer_unreadable)
    }

    /// A short-lived relay key for an enrolled installation. The key it replaces is revoked
    /// by the server.
    pub async fn computer_ticket(
        &self,
        workspace_id: &str,
        device_id: &str,
    ) -> Result<ComputerTicket, ClientError> {
        let path = workspace_path(workspace_id, "computer/ticket")?;
        if !valid_device_id(device_id) {
            return Err(ClientError::invalid("invalid device id"));
        }
        let body = json!({ "device_id": device_id });
        let api = &self.host.api;
        let (answer, server) = self
            .call(Call::SideEffect, |issuer, token| {
                let (path, body) = (path.clone(), body.clone());
                async move {
                    let answer = api.post_json(&issuer, &path, &body, &token).await?;
                    Ok((answer, issuer))
                }
            })
            .await
            .map_err(computer_error)?;
        computer_ticket_from(&answer, device_id, server).ok_or_else(computer_unreadable)
    }
}

/// One Computer Use installation this host enrolled.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Installation {
    pub workspace_id: String,
    pub device_id: String,
}

/// The host's record of what it enrolled for Computer Use, so a sign-out and a removal in
/// the app unenrol it.
pub trait ComputerInstallations: Send + Sync {
    /// The installations of `account_id`, which is signing out, each now marked for
    /// removal.
    fn signing_out(&self, account_id: &str) -> Vec<Installation>;
    /// The server no longer has this installation of `account_id`.
    fn unenrolled(&self, account_id: &str, device_id: &str);
    /// The person asked, in the app, to remove this device (which may not be this
    /// computer).
    fn removing(&self, device_id: &str);
    /// That request ended; `removed` when the server no longer has the device.
    fn removal_answered(&self, device_id: &str, removed: bool);
}

/// A pin no CA's key has, so every chain is refused. An empty list would pin nothing.
const NO_KEY_PIN: CertificatePin = CertificatePin([0; 32]);

/// The https origin a `wss://` socket belongs to, which is what pins are held by.
fn https_origin(ws_url: &str) -> Option<Issuer> {
    let url = reqwest::Url::parse(ws_url).ok()?;
    if url.scheme() != "wss" {
        return None;
    }
    let host = url.host_str()?;
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    Issuer::parse(&format!("https://{host}{port}")).ok()
}

/// The path that unenrols `installation`, or none for ids the server never gives out.
fn unenrol_path(installation: &Installation) -> Option<String> {
    if !valid_document_id(&installation.device_id) {
        return None;
    }
    let tail = format!("computer/devices/{}", installation.device_id);
    workspace_path(&installation.workspace_id, &tail).ok()
}

/// The server's own answer that it has no such installation, so there is nothing left to
/// remove. A generic 404 page is not that answer.
fn already_unenrolled(error: &ClientError) -> bool {
    error.code == "NOT_FOUND"
        && error
            .details
            .as_ref()
            .and_then(|d| d.get("relay_code"))
            .and_then(Value::as_str)
            == Some("not_found")
}

impl SessionManager {
    /// Unenrols an installation for good (`DELETE …/computer/devices/{id}`), as the account
    /// that enrolled it: refused without a request while another is signed in. An
    /// installation the server no longer has counts as removed. Works while Computer Use
    /// is off.
    pub async fn computer_unenroll(
        &self,
        account_id: &str,
        installation: &Installation,
    ) -> Result<(), ClientError> {
        let path =
            unenrol_path(installation).ok_or_else(|| ClientError::invalid("invalid device id"))?;
        let api = &self.host.api;
        let answer = self
            .call(Call::SideEffectAs(account_id), |issuer, token| {
                let path = path.clone();
                async move { api.delete_no_content(&issuer, &path, &token).await }
            })
            .await;
        match answer {
            Err(error) if !already_unenrolled(&error) => Err(computer_error(error)),
            _ => Ok(()),
        }
    }
}

/// A Computer Use refusal in fixed words: the code and the relay code stay, so the host can
/// tell an off switch from a failure, and nothing of the server's text is kept.
fn computer_error(error: ClientError) -> ClientError {
    let relay = error
        .details
        .as_ref()
        .and_then(|d| d.get("relay_code"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let status = error
        .details
        .as_ref()
        .and_then(|d| d.get("status"))
        .cloned();
    let mut out = ClientError::new(error.code, "The server refused the Computer Use request.");
    out.retryable = error.retryable;
    out.retry_after_ms = error.retry_after_ms;
    out.details = Some(match status {
        Some(status) => json!({ "relay_code": relay, "status": status }),
        None => json!({ "relay_code": relay }),
    });
    out
}

fn computer_unreadable() -> ClientError {
    ClientError::new("UNAVAILABLE", "The server gave an unexpected answer.")
        .with_relay_code(UNEXPECTED_ANSWER)
}

/// An id the broker takes as a device id: ASCII letters, digits and `.` `_` `:` `-`, at
/// most 128 bytes.
fn valid_device_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

/// `{device: {id, ...}, created}`: the enrolled device id.
fn enrolled_device(answer: &Value) -> Option<String> {
    let id = answer.get("device")?.get("id")?.as_str()?;
    valid_device_id(id).then(|| id.to_string())
}

/// `{device_id, api_key: {id, key, expires_at}, ws_url?}`, for the device asked about. The
/// key must be printable ASCII within the broker's bound; `ws_url` is kept as given, within
/// its bound, for the host to check.
fn computer_ticket_from(answer: &Value, device_id: &str, server: Issuer) -> Option<ComputerTicket> {
    if answer.get("device_id")?.as_str()? != device_id {
        return None;
    }
    let key = answer.get("api_key")?.get("key")?.as_str()?;
    if !(1..=MAX_RELAY_KEY_BYTES).contains(&key.len()) || !key.bytes().all(|b| b.is_ascii_graphic())
    {
        return None;
    }
    let ws_url = match answer.get("ws_url") {
        None | Some(Value::Null) => None,
        Some(Value::String(url)) if url.len() <= MAX_WS_URL_BYTES => Some(url.clone()),
        Some(_) => return None,
    };
    Some(ComputerTicket {
        device_id: device_id.to_string(),
        relay_key: Secret::new(key.to_string()),
        ws_url,
        server,
    })
}

#[cfg(test)]
mod computer_tests {
    use super::*;

    const DEVICE: &str = "0b6f3c1e-8d2a-4c55-9b1e-2f4a6c8d0e12";

    #[test]
    fn reads_the_enrolled_device_id() {
        let answer = json!({ "device": { "id": DEVICE, "name": "Mac", "platform": "macos" }, "created": true });
        assert_eq!(enrolled_device(&answer).as_deref(), Some(DEVICE));
        assert_eq!(enrolled_device(&json!({ "device": { "id": "a b" } })), None);
        assert_eq!(enrolled_device(&json!({ "id": DEVICE })), None);
    }

    #[test]
    fn reads_a_ticket_and_never_shows_its_key() {
        let answer = json!({ "device_id": DEVICE, "api_key": { "id": "k1", "key": "rk_secret_value", "expires_at": "x" }, "ws_url": "wss://gw.example/ws" });
        let server = Issuer::parse("https://gw.example").unwrap();
        let read = |answer: &Value, device| computer_ticket_from(answer, device, server.clone());
        let ticket = read(&answer, DEVICE).unwrap();
        assert_eq!(ticket.relay_key.expose(), "rk_secret_value");
        assert_eq!(ticket.ws_url.as_deref(), Some("wss://gw.example/ws"));
        let shown = format!("{ticket:?}");
        assert!(!shown.contains("rk_secret_value"), "{shown}");

        let no_url = json!({ "device_id": DEVICE, "api_key": { "key": "rk" } });
        assert_eq!(read(&no_url, DEVICE).unwrap().ws_url, None);
        // Another device, a key with a space or none, or a ws_url that is not text: refused.
        assert!(read(&answer, "other").is_none());
        for bad in [
            json!({ "device_id": DEVICE, "api_key": { "key": "has space" } }),
            json!({ "device_id": DEVICE, "api_key": { "key": "" } }),
            json!({ "device_id": DEVICE, "api_key": {} }),
            json!({ "device_id": DEVICE, "api_key": { "key": "rk" }, "ws_url": 7 }),
            json!({ "device_id": DEVICE, "api_key": { "key": "k".repeat(MAX_RELAY_KEY_BYTES + 1) } }),
        ] {
            assert!(read(&bad, DEVICE).is_none(), "{bad}");
        }
    }

    #[test]
    fn a_refusal_keeps_its_codes_and_none_of_the_server_text() {
        let server = ApiError::Status {
            status: 404,
            code: "client_unavailable".into(),
            message: "server text rk_secret_value".into(),
            retry_after_seconds: None,
            reason: Some("computer_use_disabled".into()),
            conflict_case: None,
            owner_can_reconnect: false,
        };
        let refused = computer_error(map_api_error(&server, true));
        assert_eq!(refused.code, "NOT_IMPLEMENTED");
        assert_eq!(
            refused.message,
            "The server refused the Computer Use request."
        );
        assert_eq!(
            refused.details,
            Some(json!({ "relay_code": "client_unavailable", "status": 404 }))
        );
    }
}
