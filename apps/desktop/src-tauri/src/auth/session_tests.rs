//! The session manager against the fake issuer: sign-in through the loopback, refresh
//! rotation, sign-out, store failures, relay errors and the chat stream.

use std::collections::HashSet;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Notify;

use super::agent_changes::AgentChangeRequest;
use super::api::{Api, ApiError, Progress, StreamFrame};
use super::devbox_control::{DevboxAction, DevboxControlRequest};
use super::fake_server::{
    FakeServer, FAKE_CASE, FAKE_CONNECTOR, FAKE_DEVBOX, FAKE_DEVICE, FAKE_DOCUMENT, FAKE_TRACE,
};
use super::issuer::Issuer;
use super::loopback::PageLocale;
use super::managed::{CertificatePin, ManagedConfig, ManagedPolicy, PolicyView};
use super::media::{parse_upload_meta, MediaRef, UploadMeta, MAX_MEDIA_BYTES};
use super::peer::{self, SameUser, Unchecked};
use super::pinning_tests::World;
use super::reads::Reads;
use super::secret::Secret;
use super::session::{
    console_origin_of, first_open, map_api_error, needs_console_origin, reconnect_handoff,
    unless_cancelled, AbortRequest, AccountView, ActivityRequest, ApprovalDecisionRequest,
    ApprovalsRequest, AuthError, AuthFailure, ClientError, ConnectorReconnectRequest,
    ConnectorRequest, DeviceGrantRevokeRequest, DeviceRevokeRequest, HistoryRequest, Host,
    InstalledRequest, InteractionRequest, InteractionResolveRequest, InteractionsRequest,
    KnowledgeDocumentRequest, KnowledgeDocumentsRequest, KnowledgeEntitiesRequest,
    KnowledgeSearchRequest, ManagedServerView, RunStatusRequest, RunTimelineRequest,
    SessionManager, SessionSnapshot, SessionView, SessionsRequest, SignedOutNotice, StreamRequest,
    TeamTaskRequest, TeamTaskReviewRequest, TeamTasksRequest, TraceRequest, UsageRequest,
    WorkTaskRequest, WorkTaskStopRequest, CERTIFICATE_CHANGED, CERTIFICATE_UNTRUSTED, NO_ANSWER,
    SECURE_STORE, UNEXPECTED_ANSWER,
};
use super::setup_actions::{SetupActionRespondRequest, SetupActionsRequest};
use super::store::memory::MemoryStore;
use super::store::{AccountRecord, Accounts, MAX_ACCOUNTS};
use super::tls_pins::PinStore;
use super::tombstones::{test_path, Tombstones};
use bytes::Bytes;

#[derive(Clone, Copy)]
enum Browser {
    Approve,
    Deny,
    /// A request with a guessed `state` reaches the loopback before the real callback.
    ForgedThenApprove,
    /// Another account on the computer approves with the exact sign-in address and its
    /// browser follows the redirect to the loopback.
    OtherAccount,
    Ignore,
}

struct Harness {
    server: FakeServer,
    store: MemoryStore,
    tombstones: PathBuf,
    manager: Arc<SessionManager>,
    events: Arc<Mutex<Vec<SessionView>>>,
    opened: Arc<Mutex<Vec<String>>>,
    /// The system does not let the app look up a connection's account.
    table_unreadable: Arc<AtomicBool>,
    /// The browser opens the listener's `/start` instead of the authorization URL.
    start_page: bool,
    /// Lines the host wrote to its local log.
    logs: Arc<Mutex<Vec<String>>>,
}

/// A server other than the fake one, and the clients that reach it.
struct Elsewhere {
    api: Api,
    issuer: Issuer,
    /// Whether the build applies pins.
    pinning: bool,
}

impl Harness {
    async fn new(browser: Browser) -> Self {
        Self::build(
            FakeServer::start().await,
            MemoryStore::default(),
            browser,
            Duration::from_secs(10),
        )
    }

    fn build(
        server: FakeServer,
        store: MemoryStore,
        browser: Browser,
        callback_timeout: Duration,
    ) -> Self {
        Self::build_with(server, store, browser, callback_timeout, test_path(), false)
    }

    /// The browser opens the listener's `/start`, as on Linux.
    async fn with_start_page(browser: Browser) -> Self {
        Self::build_with(
            FakeServer::start().await,
            MemoryStore::default(),
            browser,
            Duration::from_secs(10),
            test_path(),
            true,
        )
    }

    fn build_with(
        server: FakeServer,
        store: MemoryStore,
        browser: Browser,
        callback_timeout: Duration,
        tombstones: PathBuf,
        start_page: bool,
    ) -> Self {
        Self::build_managed(
            server,
            store,
            browser,
            callback_timeout,
            tombstones,
            start_page,
            ManagedConfig::Absent,
            None,
        )
    }

    // Every app start in these tests comes through here; each argument is one thing a start reads.
    #[allow(clippy::too_many_arguments)]
    fn build_managed(
        server: FakeServer,
        store: MemoryStore,
        browser: Browser,
        callback_timeout: Duration,
        tombstones: PathBuf,
        start_page: bool,
        managed: ManagedConfig,
        elsewhere: Option<Elsewhere>,
    ) -> Self {
        let events = Arc::new(Mutex::new(Vec::new()));
        let logs = Arc::new(Mutex::new(Vec::new()));
        let opened = Arc::new(Mutex::new(Vec::new()));
        let table_unreadable = Arc::new(AtomicBool::new(false));
        // Listener ports whose connections come from another account.
        let others = Arc::new(Mutex::new(HashSet::new()));
        let port = server.port;
        let (seen, browsed, fake) = (events.clone(), opened.clone(), server.clone());
        let (unreadable, other_listeners) = (table_unreadable.clone(), others.clone());
        let same_user: SameUser = Arc::new(move |_peer, local: SocketAddr| {
            if unreadable.load(Ordering::SeqCst) {
                return Err(Unchecked);
            }
            Ok(!others.lock().unwrap().contains(&local.port()))
        });
        let (api, resolved, pinning) = match elsewhere {
            Some(Elsewhere {
                api,
                issuer,
                pinning,
            }) => (api, issuer, pinning),
            None => (Api::new().unwrap(), Issuer::local_for_tests(port), true),
        };
        let logged = logs.clone();
        let host = Host {
            api,
            accounts: Accounts::new(Arc::new(store.clone())),
            open_browser: Box::new(move |url: &str| {
                browsed.lock().unwrap().push(url.to_string());
                if matches!(browser, Browser::OtherAccount) {
                    other_listeners.lock().unwrap().insert(listener_port(url));
                }
                let (fake, url) = (fake.clone(), url.to_string());
                tokio::spawn(async move { visit(&fake, &url, browser).await });
                Ok(())
            }),
            notify: Box::new(move |snapshot: &SessionSnapshot| {
                seen.lock().unwrap().push(snapshot.session.clone())
            }),
            resolve_issuer: Box::new(move |_, _| Ok(resolved.clone())),
            callback_timeout,
            tombstones: Tombstones::new(Some(tombstones.clone())),
            owner_lookups: vec![peer::fixed(same_user)],
            start_page,
            secure_store_entry: "sh.dewee.desktop.test",
            managed,
            pins: PinStore::new(None),
            pinning,
            log: Box::new(move |line: &str| logged.lock().unwrap().push(line.to_string())),
        };
        Self {
            server,
            store,
            tombstones,
            manager: Arc::new(SessionManager::new(host)),
            events,
            opened,
            table_unreadable,
            start_page,
            logs,
        }
    }

    /// Another app start on the same device: same store, server and app data, fresh
    /// process state.
    fn restart(&self) -> Self {
        self.restart_with(Browser::Ignore)
    }

    fn restart_with(&self, browser: Browser) -> Self {
        Self::build_with(
            self.server.clone(),
            self.store.clone(),
            browser,
            Duration::from_secs(10),
            self.tombstones.clone(),
            self.start_page,
        )
    }

    /// Another app start that reads `managed` as the organization's policy.
    fn restart_managed(&self, browser: Browser, managed: ManagedConfig) -> Self {
        Self::build_managed(
            self.server.clone(),
            self.store.clone(),
            browser,
            Duration::from_secs(10),
            self.tombstones.clone(),
            self.start_page,
            managed,
            None,
        )
    }

    /// Sign-in against `elsewhere` instead of the fake server.
    async fn elsewhere(browser: Browser, managed: ManagedConfig, elsewhere: Elsewhere) -> Self {
        Self::build_managed(
            FakeServer::start().await,
            MemoryStore::default(),
            browser,
            Duration::from_secs(10),
            test_path(),
            false,
            managed,
            Some(elsewhere),
        )
    }

    /// A policy that locks this device to `server`, as `auth::managed` reads one.
    fn locked_to(server: &str) -> ManagedConfig {
        ManagedConfig::Set {
            source: "test",
            policy: ManagedPolicy {
                server: Some(server.to_string()),
                certificate_pins: Vec::new(),
                allow_user_certificate_trust: true,
                lock_server: true,
            },
        }
    }

    /// The fake server's origin, as accounts store it.
    fn origin(&self) -> String {
        Issuer::local_for_tests(self.server.port)
            .as_str()
            .to_string()
    }

    async fn sign_in(&self) -> AccountView {
        self.manager
            .begin("", "self-hosted", PageLocale::En, false, |_| {}, |_| {})
            .await
            .unwrap_or_else(|e| panic!("sign-in failed: {e:?}"))
    }

    fn last_event(&self) -> Option<SessionView> {
        self.events.lock().unwrap().last().cloned()
    }

    fn stored_tokens(&self) -> usize {
        self.store
            .values
            .lock()
            .unwrap()
            .keys()
            .filter(|k| k.starts_with("refresh:"))
            .count()
    }
}

/// The person's browser: shows consent, then follows the redirect to the loopback.
async fn visit(server: &FakeServer, url: &str, browser: Browser) {
    let approve = match browser {
        Browser::Ignore => return,
        Browser::Deny => false,
        Browser::Approve | Browser::ForgedThenApprove | Browser::OtherAccount => true,
    };
    // A start page answers with a redirect to the authorization URL, or not at all.
    let authorize = if is_start_page(url) {
        let answer = get(listener_port(url), "/start").await;
        let Some(location) = answer
            .lines()
            .find_map(|line| line.strip_prefix("Location: "))
        else {
            return;
        };
        location.to_string()
    } else {
        url.to_string()
    };
    let url = authorize.as_str();
    let Some(target) = server.authorize(url, approve) else {
        return;
    };
    let port = redirect_port(url);
    if matches!(browser, Browser::ForgedThenApprove) {
        let forged = target.replace("state=", "state=forged");
        assert!(get(port, &forged).await.starts_with("HTTP/1.1 400"));
    }
    get(port, &target).await;
}

/// Whether `url` is the listener's start page. The fake issuer is on `127.0.0.1` too.
fn is_start_page(url: &str) -> bool {
    url::Url::parse(url).unwrap().path() == "/start"
}

/// The listener's port: the start page's own, or the one in the `redirect_uri`.
fn listener_port(url: &str) -> u16 {
    if is_start_page(url) {
        url::Url::parse(url).unwrap().port().unwrap()
    } else {
        redirect_port(url)
    }
}

/// The loopback port in a sign-in address's `redirect_uri`.
fn redirect_port(url: &str) -> u16 {
    url::Url::parse(url)
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == "redirect_uri")
        .and_then(|(_, v)| url::Url::parse(&v).unwrap().port())
        .unwrap()
}

async fn get(port: u16, target: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let request = format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut page = String::new();
    let _ = stream.read_to_string(&mut page).await;
    page
}

/// A loopback port nothing answers on for as long as the returned socket is kept. The
/// socket is bound but never listens, so a connection is refused, and a `bind` to port 0
/// (a `FakeServer` here or in a test running alongside) is never given the port meanwhile.
/// On Windows a bind to this exact port with `SO_REUSEADDR` could still share it; nothing in
/// this crate binds that way.
fn refusing_port() -> (tokio::net::TcpSocket, u16) {
    let socket = tokio::net::TcpSocket::new_v4().unwrap();
    socket.bind(([127, 0, 0, 1], 0).into()).unwrap();
    let port = socket.local_addr().unwrap().port();
    (socket, port)
}

fn code(result: Result<Value, ClientError>) -> &'static str {
    result.expect_err("expected an error").code
}

#[tokio::test(flavor = "multi_thread")]
async fn signs_in_through_the_loopback_and_restores_on_the_next_start() {
    let h = Harness::new(Browser::Approve).await;
    // Messages name the app's own secure-store entries, before and after a sign-in.
    let entry = Some("sh.dewee.desktop.test");
    assert_eq!(h.manager.snapshot().secure_store_entry, entry);
    let account = h.sign_in().await;
    assert_eq!(h.manager.snapshot().secure_store_entry, entry);
    assert_eq!(account.user.name, "lan");
    // The server's exact origin, as the app compares a link's origin with it: no trailing slash.
    assert_eq!(account.origin.as_deref(), Some(h.origin().as_str()));
    assert_eq!(
        serde_json::to_value(&account).unwrap()["origin"],
        format!("http://127.0.0.1:{}", h.server.port)
    );
    // The first workspace open now, not one still being set up.
    assert_eq!(
        account.workspace.as_ref().map(|w| w.id.as_str()),
        Some("ws_acme")
    );
    assert_eq!(
        h.manager.session(),
        SessionView::SignedIn {
            account: account.clone()
        }
    );
    assert_eq!(
        h.last_event(),
        Some(SessionView::SignedIn {
            account: account.clone()
        })
    );
    let authorize = h.opened.lock().unwrap()[0].clone();
    assert!(
        authorize.contains("code_challenge_method=S256")
            && authorize.contains("client_id=dewee-desktop")
    );

    let next = h.restart();
    next.manager.restore().await;
    assert_eq!(next.manager.session(), SessionView::SignedIn { account });
    // The restored session has only its refresh token, so the first call rotates it.
    assert!(next.manager.workspaces(None).await.is_ok());
    assert_eq!(h.server.with(|s| s.refresh_calls), 1);
    // The rotated token was stored: a third start still works without a replay.
    let third = h.restart();
    third.manager.restore().await;
    assert!(third.manager.workspaces(None).await.is_ok());
    assert_eq!(h.server.with(|s| s.live_families()), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_declined_callback_stores_nothing() {
    let h = Harness::new(Browser::Deny).await;
    let outcome = h
        .manager
        .begin("", "self-hosted", PageLocale::En, false, |_| {}, |_| {})
        .await;
    assert_eq!(outcome.unwrap_err(), AuthFailure::Denied);
    assert_eq!(h.stored_tokens(), 0);
    assert_eq!(h.manager.session(), SessionView::SIGNED_OUT);
    assert!(h.events.lock().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_forged_callback_does_not_end_the_sign_in() {
    // The forged request is answered and ignored; the real callback that follows completes.
    let h = Harness::new(Browser::ForgedThenApprove).await;
    let account = h.sign_in().await;
    assert_eq!(h.manager.session(), SessionView::SignedIn { account });
    assert_eq!(h.stored_tokens(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pending_sign_in_expires_or_is_cancelled() {
    let server = FakeServer::start().await;
    let h = Harness::build(
        server,
        MemoryStore::default(),
        Browser::Ignore,
        Duration::from_millis(100),
    );
    assert_eq!(
        h.manager
            .begin("", "self-hosted", PageLocale::En, false, |_| {}, |_| {})
            .await
            .unwrap_err(),
        AuthFailure::Expired
    );

    let h = Harness::new(Browser::Ignore).await;
    let waiting = Arc::new(Notify::new());
    let (manager, signal) = (h.manager.clone(), waiting.clone());
    let task = tokio::spawn(async move {
        manager
            .begin(
                "",
                "self-hosted",
                PageLocale::En,
                false,
                move |_| signal.notify_one(),
                |_| {},
            )
            .await
    });
    waiting.notified().await;
    h.manager.reopen().unwrap();
    assert_eq!(h.opened.lock().unwrap().len(), 2);
    h.manager.cancel();
    assert_eq!(task.await.unwrap().unwrap_err(), AuthFailure::Cancelled);
    assert_eq!(h.manager.reopen().unwrap_err(), AuthFailure::Failed);
    assert_eq!(h.stored_tokens(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn discovery_tells_apart_available_switched_off_and_unreachable() {
    let h = Harness::new(Browser::Ignore).await;
    assert!(h.manager.discover("", "self-hosted").await.is_ok());
    h.server.with(|s| s.enabled = false);
    assert_eq!(
        h.manager.discover("", "self-hosted").await.unwrap_err(),
        AuthFailure::NotOffered
    );

    let (_refusing, port) = refusing_port();
    let mut server = FakeServer::start().await;
    server.port = port;
    let gone = Harness::build(
        server,
        MemoryStore::default(),
        Browser::Ignore,
        Duration::from_secs(1),
    );
    assert_eq!(
        gone.manager.discover("", "self-hosted").await.unwrap_err(),
        AuthFailure::Unreachable
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn refuses_to_start_without_the_secure_store() {
    let h = Harness::new(Browser::Approve).await;
    h.store.broken.store(true, Ordering::SeqCst);
    assert_eq!(
        h.manager
            .begin("", "self-hosted", PageLocale::En, false, |_| {}, |_| {})
            .await
            .unwrap_err(),
        AuthFailure::SecureStore
    );
    assert!(
        h.opened.lock().unwrap().is_empty(),
        "the browser must not open"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn refuses_to_start_when_the_system_blocks_the_account_check() {
    let h = Harness::new(Browser::Approve).await;
    h.table_unreadable.store(true, Ordering::SeqCst);
    let failure = h
        .manager
        .begin("", "self-hosted", PageLocale::En, false, |_| {}, |_| {})
        .await
        .unwrap_err();
    assert_eq!(failure, AuthFailure::LocalCheck);
    assert_eq!(
        serde_json::to_value(AuthError::from(failure)).unwrap(),
        json!({ "reason": "local-check" })
    );
    assert!(
        h.opened.lock().unwrap().is_empty(),
        "the browser must not open"
    );
    assert_eq!(h.stored_tokens(), 0);

    // Once the system allows the check again, sign-in works.
    h.table_unreadable.store(false, Ordering::SeqCst);
    assert_eq!(h.sign_in().await.user.name, "lan");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_callback_from_another_account_does_not_sign_in() {
    let server = FakeServer::start().await;
    let h = Harness::build(
        server,
        MemoryStore::default(),
        Browser::OtherAccount,
        Duration::from_secs(1),
    );
    assert_eq!(
        h.manager
            .begin("", "self-hosted", PageLocale::En, false, |_| {}, |_| {})
            .await
            .unwrap_err(),
        AuthFailure::Expired
    );
    assert_eq!(h.opened.lock().unwrap().len(), 1);
    assert!(!matches!(h.manager.session(), SessionView::SignedIn { .. }));
    assert_eq!(h.stored_tokens(), 0);
    assert_eq!(h.server.with(|s| s.live_families()), 0);
}

/// The address is the listener's own `/start`, with nothing secret in it.
fn assert_start_page(opened: &str) {
    let parsed = url::Url::parse(opened).unwrap();
    assert_eq!(
        (
            parsed.scheme(),
            parsed.host_str(),
            parsed.path(),
            parsed.query()
        ),
        ("http", Some("127.0.0.1"), "/start", None),
        "{opened}"
    );
    assert!(
        !opened.contains("state") && !opened.contains("code_challenge"),
        "{opened}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn the_browser_opens_a_start_page_without_the_secrets() {
    let h = Harness::with_start_page(Browser::Approve).await;
    assert_eq!(h.sign_in().await.user.name, "lan");
    let opened = h.opened.lock().unwrap().clone();
    assert_eq!(opened.len(), 1);
    assert_start_page(&opened[0]);
    assert_eq!(h.stored_tokens(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn opening_the_sign_in_page_again_opens_the_same_start_page() {
    let h = Harness::with_start_page(Browser::Ignore).await;
    let waiting = Arc::new(Notify::new());
    let (manager, signal) = (h.manager.clone(), waiting.clone());
    let task = tokio::spawn(async move {
        manager
            .begin(
                "",
                "self-hosted",
                PageLocale::En,
                false,
                move |_| signal.notify_one(),
                |_| {},
            )
            .await
    });
    waiting.notified().await;
    h.manager.reopen().unwrap();
    let opened = h.opened.lock().unwrap().clone();
    assert_eq!(opened.len(), 2);
    assert_eq!(opened[0], opened[1]);
    assert_start_page(&opened[0]);
    // Both lead to the same authorization URL, with this sign-in's secrets.
    let port = url::Url::parse(&opened[0]).unwrap().port().unwrap();
    for _ in 0..2 {
        let answer = get(port, "/start").await;
        let location = answer
            .lines()
            .find_map(|line| line.strip_prefix("Location: "))
            .unwrap_or_else(|| panic!("{answer}"));
        assert!(location.contains("code_challenge=") && location.contains("state="));
        assert_eq!(redirect_port(location), port);
    }
    h.manager.cancel();
    assert_eq!(task.await.unwrap().unwrap_err(), AuthFailure::Cancelled);
}

#[tokio::test(flavor = "multi_thread")]
async fn concurrent_calls_share_one_refresh() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    h.server.with(|s| s.expire_access_tokens());
    let m = &h.manager;
    let sessions = SessionsRequest {
        workspace_id: "ws_acme".into(),
        agent_key: None,
        limit: None,
        offset: None,
    };
    let (a, b, c, d) = tokio::join!(
        m.workspaces(None),
        m.agents("ws_acme", None),
        m.sessions(&sessions, None),
        m.workspaces(None)
    );
    for result in [a, b, c, d] {
        assert!(result.is_ok(), "{result:?}");
    }
    // A second refresh of the same token would have ended the sign-in.
    assert_eq!(h.server.with(|s| s.refresh_calls), 1);
    assert_eq!(h.server.with(|s| s.live_families()), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_refresh_ends_the_session() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    h.server.with(|s| s.revoke_all());
    assert_eq!(code(h.manager.workspaces(None).await), "UNAUTHENTICATED");
    assert_eq!(h.manager.session(), SessionView::SIGNED_OUT);
    assert_eq!(h.last_event(), Some(SessionView::SIGNED_OUT));
    assert_eq!(h.stored_tokens(), 0);
    assert!(h.manager.accounts().await.unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unavailable_refresh_keeps_the_session() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    h.server.with(|s| s.expire_access_tokens());
    // A 503, and a 400 that is not the server's own refusal (a proxy in between).
    for (status, expected) in [(503, "UNAVAILABLE"), (400, "INVALID_REQUEST")] {
        h.server.with(|s| s.refresh_status = Some(status));
        let error = h.manager.workspaces(None).await.unwrap_err();
        // The server did not flag it retryable, so neither does the relay.
        assert_eq!((error.code, error.retryable), (expected, None));
        assert!(matches!(h.manager.session(), SessionView::SignedIn { .. }));
        assert_eq!(h.stored_tokens(), 1);
    }
    h.server.with(|s| s.refresh_status = None);
    assert!(h.manager.workspaces(None).await.is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_that_ended_while_the_app_was_closed_ends_at_start() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;

    // Server unreachable at start: the stored session stays.
    h.server.with(|s| s.refresh_status = Some(503));
    let offline = h.restart();
    offline.manager.restore().await;
    offline.manager.confirm().await;
    assert!(matches!(
        offline.manager.session(),
        SessionView::SignedIn { .. }
    ));

    // Signed out elsewhere: the next start ends it and tells the app.
    h.server.with(|s| {
        s.refresh_status = None;
        s.revoke_all();
    });
    let next = h.restart();
    next.manager.restore().await;
    assert!(matches!(
        next.manager.session(),
        SessionView::SignedIn { .. }
    ));
    next.manager.confirm().await;
    assert_eq!(next.manager.session(), SessionView::SIGNED_OUT);
    assert_eq!(next.last_event(), Some(SessionView::SIGNED_OUT));
    assert_eq!(h.stored_tokens(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rotated_token_that_cannot_be_stored_is_revoked_and_the_session_ends() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    h.server.with(|s| s.expire_access_tokens());
    h.store.broken.store(true, Ordering::SeqCst);
    let error = h.manager.workspaces(None).await.unwrap_err();
    assert_eq!(error.code, "UNAUTHENTICATED");
    assert_eq!(
        error.details,
        Some(json!({ "relay_code": "secure_store_unavailable" }))
    );
    // The store refused, so the stored copy is deleted once it answers again.
    assert_eq!(
        h.manager.session(),
        SessionView::SignedOut {
            notice: Some(SignedOutNotice::LocalCopyPending)
        }
    );
    assert_eq!(h.server.with(|s| s.revoked.len()), 1);
    assert_eq!(h.server.with(|s| s.live_families()), 0);
    h.store.broken.store(false, Ordering::SeqCst);
    assert!(h.manager.accounts().await.unwrap().is_empty());
    assert_eq!(h.stored_tokens(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn sign_out_revokes_and_deletes() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    h.manager.sign_out(&account.id).await.unwrap();
    assert_eq!(h.server.with(|s| s.revoked.len()), 1);
    assert_eq!(h.server.with(|s| s.live_families()), 0);
    assert_eq!(h.stored_tokens(), 0);
    assert_eq!(h.last_event(), Some(SessionView::SIGNED_OUT));
    assert_eq!(code(h.manager.workspaces(None).await), "UNAUTHENTICATED");
}

#[tokio::test(flavor = "multi_thread")]
async fn sign_out_deletes_locally_when_the_server_cannot_be_reached() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    h.server.with(|s| s.drop_revoke = true);
    h.manager.sign_out(&account.id).await.unwrap();
    assert_eq!(h.stored_tokens(), 0);
    assert_eq!(h.manager.session(), SessionView::SIGNED_OUT);
}

#[tokio::test(flavor = "multi_thread")]
async fn switches_between_stored_accounts() {
    let h = Harness::new(Browser::Approve).await;
    let lan = h.sign_in().await;
    h.server.with(|s| s.user = "minh".into());
    let minh = h.sign_in().await;
    assert_ne!(lan.id, minh.id);
    assert_eq!(h.manager.accounts().await.unwrap().len(), 2);

    assert_eq!(h.manager.switch_to(&lan.id).await.unwrap(), lan);
    assert_eq!(
        h.manager.session(),
        SessionView::SignedIn {
            account: lan.clone()
        }
    );
    // A stored account whose sign-in ended is removed when chosen.
    h.server.with(|s| s.revoke_all());
    assert_eq!(
        h.manager.switch_to(&minh.id).await.unwrap_err(),
        AuthFailure::Expired
    );
    assert_eq!(
        h.manager.session(),
        SessionView::SignedIn {
            account: lan.clone()
        }
    );
    assert_eq!(h.manager.accounts().await.unwrap(), vec![lan]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_locked_managed_server_refuses_other_servers_and_keeps_their_accounts_listed() {
    let h = Harness::new(Browser::Approve).await;
    let lan = h.sign_in().await;
    h.server.with(|s| s.user = "minh".into());
    let minh = h.sign_in().await;

    // The next start reads a policy that locks this device to another server.
    let locked = h.restart_managed(
        Browser::Approve,
        Harness::locked_to("https://corp.example.com"),
    );
    assert_eq!(
        locked
            .manager
            .discover("", "self-hosted")
            .await
            .unwrap_err(),
        AuthFailure::ManagedServer
    );
    let opened = locked.opened.lock().unwrap().len();
    assert_eq!(
        locked
            .manager
            .begin("", "self-hosted", PageLocale::En, false, |_| {}, |_| {})
            .await
            .unwrap_err(),
        AuthFailure::ManagedServer
    );
    assert_eq!(
        locked.opened.lock().unwrap().len(),
        opened,
        "no browser opened"
    );
    assert_eq!(
        locked.manager.switch_to(&lan.id).await.unwrap_err(),
        AuthFailure::ManagedServer
    );
    // The accounts stay listed, and can still be signed out.
    assert_eq!(locked.manager.accounts().await.unwrap().len(), 2);
    locked.manager.sign_out(&minh.id).await.unwrap();
    assert_eq!(locked.manager.accounts().await.unwrap(), vec![lan.clone()]);

    // A policy that locks this device to this server allows it.
    let allowed = locked.restart_managed(Browser::Approve, Harness::locked_to(&h.origin()));
    assert!(allowed.manager.discover("", "self-hosted").await.is_ok());
    assert_eq!(allowed.manager.switch_to(&lan.id).await.unwrap(), lan);

    // A policy that is present but cannot be used allows no server at all.
    let unusable = h.restart_managed(
        Browser::Approve,
        ManagedConfig::Invalid {
            source: "test",
            problems: vec!["unknown setting \"LockSever\"".into()],
        },
    );
    assert_eq!(
        unusable
            .manager
            .discover("", "self-hosted")
            .await
            .unwrap_err(),
        AuthFailure::ManagedServer
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lock_keeps_the_restored_session_off_a_server_it_does_not_allow() {
    let h = Harness::new(Browser::Approve).await;
    let lan = h.sign_in().await;

    // The next start reads a policy that locks this device to another server.
    let locked = h.restart_managed(
        Browser::Ignore,
        Harness::locked_to("https://corp.example.com"),
    );
    let refreshes = h.server.with(|s| s.refresh_calls);
    locked.manager.restore().await;
    locked.manager.confirm().await;
    // Not activated: the person starts at sign-in, and nothing reached that server.
    assert_eq!(locked.manager.session(), SessionView::SIGNED_OUT);
    assert_eq!(h.server.with(|s| s.refresh_calls), refreshes, "no refresh");
    // Kept on this device and still listed.
    assert_eq!(locked.manager.accounts().await.unwrap(), vec![lan.clone()]);
    assert_eq!(h.stored_tokens(), 1, "its sign-in is kept");
    // The sign-in screen is told which server was skipped and which account it excludes.
    let view = locked.manager.managed_server().await;
    assert_eq!(view.restore_skipped.as_deref(), Some(h.origin().as_str()));
    assert_eq!(view.excluded_accounts, vec![lan.id.clone()]);

    // A policy that is present but cannot be used restores nothing either.
    let unusable = h.restart_managed(
        Browser::Ignore,
        ManagedConfig::Invalid {
            source: "test",
            problems: vec!["cannot be opened".into()],
        },
    );
    unusable.manager.restore().await;
    assert_eq!(unusable.manager.session(), SessionView::SIGNED_OUT);
    let view = unusable.manager.managed_server().await;
    assert!(matches!(view.policy, PolicyView::Invalid { .. }));
    assert_eq!(view.restore_skipped.as_deref(), Some(h.origin().as_str()));
    assert_eq!(view.excluded_accounts, vec![lan.id.clone()]);

    // Locked to this account's own server, the session is restored as before.
    let allowed = h.restart_managed(Browser::Ignore, Harness::locked_to(&h.origin()));
    allowed.manager.restore().await;
    assert_eq!(
        allowed.manager.session(),
        SessionView::SignedIn {
            account: lan.clone()
        }
    );
    let view = allowed.manager.managed_server().await;
    assert_eq!(view.restore_skipped, None);
    assert!(view.excluded_accounts.is_empty());

    // With no policy, nothing is skipped or excluded, and the store is not read for it.
    let open = h.restart_with(Browser::Ignore);
    open.manager.restore().await;
    assert_eq!(
        open.manager.managed_server().await,
        ManagedServerView::absent()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn the_capability_read_goes_to_the_named_workspace_as_the_signed_in_account() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let read = h.manager.capabilities("ws_acme", None).await.unwrap();
    assert_eq!(read["features"]["chat"]["state"], "on");
    assert_eq!(
        code(h.manager.capabilities("../x", None).await),
        "INVALID_REQUEST"
    );
    // A page instead of JSON says the route is missing; the app keeps its chat as before.
    h.server.with(|s| s.capabilities_page = Some(200));
    let page = h.manager.capabilities("ws_acme", None).await.unwrap_err();
    assert_eq!(page.code, "UNAVAILABLE");
    assert_eq!(page.details, Some(json!({ "relay_code": "not_json" })));
    // An older server's 404 page carries no relay code, so the app reads it as a missing route.
    h.server.with(|s| s.capabilities_page = Some(404));
    let missing = h.manager.capabilities("ws_acme", None).await.unwrap_err();
    assert_eq!(missing.code, "NOT_FOUND");
    assert_eq!(
        missing.details,
        Some(json!({ "relay_code": "", "status": 404 }))
    );
    h.server.with(|s| s.capabilities_page = None);
    // The server's JSON `not_found` (a workspace this member is not in) keeps its relay code,
    // which the app reads as no access, never as a missing route.
    let gone = h.manager.capabilities("ws_other", None).await.unwrap_err();
    assert_eq!(gone.code, "NOT_FOUND");
    assert_eq!(
        gone.details,
        Some(json!({ "relay_code": "not_found", "status": 404 }))
    );
    // The surface switched off answers `client_unavailable`, which the app reads as off.
    h.server.with(|s| s.gateway_on = false);
    let off = h.manager.capabilities("ws_acme", None).await.unwrap_err();
    assert_eq!(off.code, "NOT_IMPLEMENTED");
    assert_eq!(
        off.details,
        Some(json!({ "relay_code": "client_unavailable", "status": 404 }))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_without_the_usage_scope_keeps_everything_else_and_refuses_usage_as_sign_in_again(
) {
    // The usage group is off where the person signs in, so the server drops the scope; turning
    // it on later does not add it to that sign-in.
    let h = Harness::new(Browser::Approve).await;
    h.server.with(|s| s.usage_on = false);
    h.sign_in().await;
    h.server.with(|s| s.usage_on = true);
    let ask = UsageRequest {
        workspace_id: "ws_acme".into(),
        from: None,
        to: None,
        group_by: None,
        agent_id: None,
    };
    for refused in [
        h.manager.usage(&ask, None).await,
        h.manager.usage_quota("ws_acme", None).await,
        h.manager.usage_caps("ws_acme", None).await,
    ] {
        let refused = refused.unwrap_err();
        assert_eq!(refused.code, "PERMISSION_DENIED");
        assert_eq!(
            refused.details,
            Some(json!({ "relay_code": "scope_required", "status": 403 }))
        );
    }
    // Everything else the sign-in was granted keeps working.
    let agents = h.manager.agents("ws_acme", None).await.unwrap();
    assert_eq!(agents["agents"][0]["key"], json!("super-agent"));
}

#[test]
fn a_usage_request_with_an_unknown_field_is_refused_by_its_argument_check() {
    let known = json!({ "workspaceId": "ws_acme", "from": "2026-12-01", "groupBy": "agent" });
    assert!(serde_json::from_value::<UsageRequest>(known).is_ok());
    for unknown in [
        json!({ "workspaceId": "ws_acme", "period": "this-month" }),
        json!({ "workspaceId": "ws_acme", "group_by": "agent" }),
        json!({ "workspaceId": "ws_acme", "tenantId": "t1" }),
    ] {
        assert!(
            serde_json::from_value::<UsageRequest>(unknown.clone()).is_err(),
            "{unknown}"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_usage_reads_send_only_checked_queries_and_keep_the_servers_refusals() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let ask = |from: Option<&str>, group_by: Option<&str>, agent_id: Option<&str>| UsageRequest {
        workspace_id: "ws_acme".into(),
        from: from.map(Into::into),
        to: from.map(|_| "2026-12-12T15:04:05Z".into()),
        group_by: group_by.map(Into::into),
        agent_id: agent_id.map(Into::into),
    };
    let usage = h
        .manager
        .usage(
            &ask(
                Some("2026-12-01T00:00:00+07:00"),
                Some("agent"),
                Some("0b6f-1c1f"),
            ),
            None,
        )
        .await
        .unwrap();
    assert_eq!(usage["total_cost"], json!(4.5));
    h.manager.usage(&ask(None, None, None), None).await.unwrap();
    assert_eq!(
        h.server.with(|s| s.usage_queries.clone()),
        vec![
            "from=2026-12-01T00%3A00%3A00%2B07%3A00&to=2026-12-12T15%3A04%3A05Z&group_by=agent&agent_id=0b6f-1c1f".to_string(),
            String::new(),
        ]
    );
    let quota = h.manager.usage_quota("ws_acme", None).await.unwrap();
    assert_eq!(quota["requests_today"], json!(3));
    let caps = h.manager.usage_caps("ws_acme", None).await.unwrap();
    assert_eq!(caps, json!({ "policies": [], "utilization": [] }));

    // A value outside the server's shape, or a bad workspace, never leaves the host.
    let before = h.server.with(|s| s.calls.len());
    let long_time = format!("2{}", "0".repeat(40));
    let long_agent = "a".repeat(65);
    for bad in [
        ask(Some(""), None, None),
        ask(Some("yesterday"), None, None),
        ask(Some("2026-12-01 00:00"), None, None),
        ask(Some(long_time.as_str()), None, None),
        ask(None, Some("tenant"), None),
        ask(None, Some("Agent"), None),
        ask(None, None, Some("")),
        ask(None, None, Some("a_b")),
        ask(None, None, Some(long_agent.as_str())),
    ] {
        assert_eq!(
            code(h.manager.usage(&bad, None).await),
            "INVALID_REQUEST",
            "{bad:?}"
        );
    }
    let bad_workspace = UsageRequest {
        workspace_id: "../x".into(),
        ..ask(None, None, None)
    };
    assert_eq!(
        code(h.manager.usage(&bad_workspace, None).await),
        "INVALID_REQUEST"
    );
    assert_eq!(
        code(h.manager.usage_quota("../x", None).await),
        "INVALID_REQUEST"
    );
    assert_eq!(
        code(h.manager.usage_caps("ws acme", None).await),
        "INVALID_REQUEST"
    );
    assert_eq!(h.server.with(|s| s.calls.len()), before);

    // Caps for someone who is not an owner or admin: the server's own refusal, as a denial.
    h.server.with(|s| s.usage_caps_admin = false);
    let denied = h.manager.usage_caps("ws_acme", None).await.unwrap_err();
    assert_eq!(denied.code, "PERMISSION_DENIED");
    assert_eq!(
        denied.details,
        Some(json!({ "relay_code": "forbidden", "status": 403 }))
    );
    // The group switched off answers `client_unavailable` on every read.
    h.server.with(|s| s.gateway_on = false);
    for off in [
        h.manager.usage(&ask(None, None, None), None).await,
        h.manager.usage_quota("ws_acme", None).await,
        h.manager.usage_caps("ws_acme", None).await,
    ] {
        let off = off.unwrap_err();
        assert_eq!(off.code, "NOT_IMPLEMENTED");
        assert_eq!(
            off.details,
            Some(json!({ "relay_code": "client_unavailable", "status": 404 }))
        );
    }
}

fn documents(
    filter: Option<&str>,
    limit: Option<u32>,
    cursor: Option<&str>,
) -> KnowledgeDocumentsRequest {
    KnowledgeDocumentsRequest {
        workspace_id: "ws_acme".into(),
        filter: filter.map(Into::into),
        limit,
        cursor: cursor.map(Into::into),
    }
}

fn document(id: &str) -> KnowledgeDocumentRequest {
    KnowledgeDocumentRequest {
        workspace_id: "ws_acme".into(),
        document_id: id.into(),
    }
}

fn entities(query: Option<&str>, limit: Option<u32>) -> KnowledgeEntitiesRequest {
    KnowledgeEntitiesRequest {
        workspace_id: "ws_acme".into(),
        query: query.map(Into::into),
        limit,
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_knowledge_reads_send_only_checked_queries_and_one_document_id() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let list = h
        .manager
        .knowledge_documents(&documents(Some("team"), Some(25), Some("eyJwIjoyfQ")), None)
        .await
        .unwrap();
    assert_eq!(list["documents"][0]["id"], json!(FAKE_DOCUMENT));
    h.manager
        .knowledge_documents(&documents(None, None, None), None)
        .await
        .unwrap();
    // An empty filter is the server's "every document", passed on as such.
    h.manager
        .knowledge_documents(&documents(Some(""), Some(100), None), None)
        .await
        .unwrap();
    let detail = h
        .manager
        .knowledge_document(&document(FAKE_DOCUMENT), None)
        .await
        .unwrap();
    assert_eq!(detail["document"]["content"], json!(""));
    // A UUID in any case is a valid id and goes out as given (this fake holds only the
    // lower-case one, so it answers `not_found`).
    let upper = FAKE_DOCUMENT.to_uppercase();
    let other = h
        .manager
        .knowledge_document(&document(&upper), None)
        .await
        .unwrap_err();
    assert_eq!(other.code, "NOT_FOUND");
    h.manager
        .knowledge_entities(&entities(Some("Lan Bình"), Some(500)), None)
        .await
        .unwrap();
    let base = "/api/client/v1/workspaces/ws_acme/knowledge";
    assert_eq!(
        h.server.with(|s| s.knowledge_reads.clone()),
        vec![
            format!("{base}/documents?filter=team&limit=25&cursor=eyJwIjoyfQ"),
            format!("{base}/documents"),
            format!("{base}/documents?filter=&limit=100"),
            format!("{base}/documents/{FAKE_DOCUMENT}"),
            format!("{base}/documents/{upper}"),
            format!("{base}/entities?query=Lan+B%C3%ACnh&limit=500"),
        ]
    );

    // A value outside the server's shape never leaves the host.
    let before = h.server.with(|s| s.calls.len());
    let long_cursor = "a".repeat(129);
    for bad in [
        documents(Some("private"), None, None),
        documents(Some("Shared"), None, None),
        documents(None, Some(0), None),
        documents(None, Some(101), None),
        documents(None, None, Some("")),
        documents(None, None, Some("a=b")),
        documents(None, None, Some(long_cursor.as_str())),
        KnowledgeDocumentsRequest {
            workspace_id: "../x".into(),
            ..documents(None, None, None)
        },
    ] {
        assert_eq!(
            code(h.manager.knowledge_documents(&bad, None).await),
            "INVALID_REQUEST",
            "{bad:?}"
        );
    }
    let decoded_once = FAKE_DOCUMENT.replacen('-', "%2D", 1);
    let with_slash = format!("{FAKE_DOCUMENT}/x");
    for bad in [
        "",
        "not-a-uuid",
        "../entities",
        decoded_once.as_str(),
        with_slash.as_str(),
        "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4g",
    ] {
        assert_eq!(
            code(h.manager.knowledge_document(&document(bad), None).await),
            "INVALID_REQUEST",
            "{bad}"
        );
    }
    let long_query = format!("  {}  ", "a".repeat(201));
    for bad in [
        entities(Some(long_query.as_str()), None),
        entities(None, Some(0)),
        entities(None, Some(501)),
    ] {
        assert_eq!(
            code(h.manager.knowledge_entities(&bad, None).await),
            "INVALID_REQUEST",
            "{bad:?}"
        );
    }
    assert_eq!(h.server.with(|s| s.calls.len()), before);
}

#[test]
fn a_knowledge_request_with_an_unknown_field_is_refused_by_its_argument_check() {
    let known =
        json!({ "workspaceId": "ws_acme", "filter": "shared", "limit": 25, "cursor": "abc" });
    assert!(serde_json::from_value::<KnowledgeDocumentsRequest>(known).is_ok());
    for unknown in [
        json!({ "workspaceId": "ws_acme", "scope": "shared" }),
        json!({ "workspaceId": "ws_acme", "documentId": FAKE_DOCUMENT }),
        json!({ "workspaceId": "ws_acme", "limit": -1 }),
    ] {
        assert!(
            serde_json::from_value::<KnowledgeDocumentsRequest>(unknown.clone()).is_err(),
            "{unknown}"
        );
    }
    let path = json!({ "workspaceId": "ws_acme", "documentId": FAKE_DOCUMENT, "path": "x" });
    assert!(serde_json::from_value::<KnowledgeDocumentRequest>(path).is_err());
    let entity = json!({ "workspaceId": "ws_acme", "type": "person" });
    assert!(serde_json::from_value::<KnowledgeEntitiesRequest>(entity).is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_knowledge_reads_keep_the_servers_refusals() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    // A missing or invisible document: the server's `not_found`.
    let missing = h
        .manager
        .knowledge_document(&document("00000000-0000-4000-8000-000000000000"), None)
        .await
        .unwrap_err();
    assert_eq!(missing.code, "NOT_FOUND");
    assert_eq!(
        missing.details,
        Some(json!({ "relay_code": "not_found", "status": 404 }))
    );
    // A member the document read rule does not admit: a denial, on list and detail.
    h.server.with(|s| s.knowledge_reader = false);
    for denied in [
        h.manager
            .knowledge_documents(&documents(None, None, None), None)
            .await,
        h.manager
            .knowledge_document(&document(FAKE_DOCUMENT), None)
            .await,
    ] {
        let denied = denied.unwrap_err();
        assert_eq!(denied.code, "PERMISSION_DENIED");
        assert_eq!(
            denied.details,
            Some(json!({ "relay_code": "forbidden", "status": 403 }))
        );
    }
    // The knowledge group switched off, with the rest of the client still served, answers
    // `client_unavailable` on every knowledge read.
    h.server.with(|s| {
        s.knowledge_reader = true;
        s.knowledge_group_on = false;
    });
    for off in [
        h.manager
            .knowledge_documents(&documents(None, None, None), None)
            .await,
        h.manager
            .knowledge_document(&document(FAKE_DOCUMENT), None)
            .await,
        h.manager
            .knowledge_entities(&entities(None, None), None)
            .await,
    ] {
        let off = off.unwrap_err();
        assert_eq!(off.code, "NOT_IMPLEMENTED");
        assert_eq!(
            off.details,
            Some(json!({ "relay_code": "client_unavailable", "status": 404 }))
        );
    }
    // Only the knowledge group is off: the other reads of the same sign-in keep answering.
    let agents = h.manager.agents("ws_acme", None).await.unwrap();
    assert_eq!(agents["agents"][0]["key"], json!("super-agent"));
    assert!(h.manager.usage_quota("ws_acme", None).await.is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_without_the_knowledge_scope_keeps_everything_else_and_refuses_knowledge() {
    // The knowledge group is off where the person signs in, so the server drops the scope;
    // turning it on later does not add it to that sign-in.
    let h = Harness::new(Browser::Approve).await;
    h.server.with(|s| s.knowledge_on = false);
    h.sign_in().await;
    h.server.with(|s| s.knowledge_on = true);
    for refused in [
        h.manager
            .knowledge_documents(&documents(None, None, None), None)
            .await,
        h.manager
            .knowledge_document(&document(FAKE_DOCUMENT), None)
            .await,
        h.manager
            .knowledge_entities(&entities(None, None), None)
            .await,
        h.manager
            .knowledge_search(&search("returns", None), None)
            .await,
    ] {
        let refused = refused.unwrap_err();
        assert_eq!(refused.code, "PERMISSION_DENIED");
        assert_eq!(
            refused.details,
            Some(json!({ "relay_code": "scope_required", "status": 403 }))
        );
    }
    let agents = h.manager.agents("ws_acme", None).await.unwrap();
    assert_eq!(agents["agents"][0]["key"], json!("super-agent"));
    let usage = h.manager.usage_quota("ws_acme", None).await.unwrap();
    assert_eq!(usage["requests_today"], json!(3));
}

fn search(query: &str, limit: Option<Option<u64>>) -> KnowledgeSearchRequest {
    KnowledgeSearchRequest {
        workspace_id: "ws_acme".into(),
        query: query.into(),
        limit,
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_knowledge_search_sends_one_checked_body_trimmed_as_ecmascript_trims() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let found = h
        .manager
        .knowledge_search(&search("  return policy\u{3000}", Some(Some(50))), None)
        .await
        .unwrap();
    assert_eq!(found["results"][0]["document"]["id"], json!(FAKE_DOCUMENT));
    assert_eq!(found["results"][0]["score"], json!(0.82));
    // Absent `limit` stays absent, for the server's default.
    h.manager
        .knowledge_search(&search("Lan Bình", None), None)
        .await
        .unwrap();
    // U+0085 is not ECMAScript whitespace (Rust's `trim` would strip it): it is a query.
    h.manager
        .knowledge_search(&search("\u{85}", None), None)
        .await
        .unwrap();
    // 500 characters once trimmed, each astral character counted once.
    let longest = format!(" {} ", "😀".repeat(500));
    h.manager
        .knowledge_search(&search(&longest, Some(Some(1))), None)
        .await
        .unwrap();
    // The largest body a client may send: `{"query":"…"}` of exactly 8 KiB.
    let fits = format!("{}a", " ".repeat(8 * 1024 - 13));
    h.manager
        .knowledge_search(&search(&fits, None), None)
        .await
        .unwrap();
    let path = "/api/client/v1/workspaces/ws_acme/knowledge/search".to_string();
    assert_eq!(
        h.server.with(|s| s.knowledge_searches.clone()),
        vec![
            (
                path.clone(),
                json!({ "query": "return policy", "limit": 50 })
            ),
            (path.clone(), json!({ "query": "Lan Bình" })),
            (path.clone(), json!({ "query": "\u{85}" })),
            (
                path.clone(),
                json!({ "query": "😀".repeat(500), "limit": 1 })
            ),
            (path, json!({ "query": "a" })),
        ]
    );

    // A body outside the server's rule never leaves the host.
    let before = h.server.with(|s| s.calls.len());
    let too_long = "😀".repeat(501);
    let padded = format!("{}a", " ".repeat(8 * 1024 - 12));
    for bad in [
        search("", None),
        search(" \t\n\u{3000} ", None),
        // ECMAScript's trim strips U+FEFF and the line and paragraph separators.
        search("\u{FEFF}\u{FEFF}", None),
        search("\u{2028}\u{2029}", None),
        search(&too_long, None),
        // Fits once trimmed, but the body as a client sends it is one byte over 8 KiB.
        search(&padded, None),
        search("a", Some(None)),
        search("a", Some(Some(0))),
        search("a", Some(Some(51))),
        KnowledgeSearchRequest {
            workspace_id: "../x".into(),
            ..search("a", None)
        },
    ] {
        assert_eq!(
            code(h.manager.knowledge_search(&bad, None).await),
            "INVALID_REQUEST",
            "{bad:?}"
        );
    }
    assert_eq!(h.server.with(|s| s.calls.len()), before);
}

#[test]
fn a_knowledge_search_with_an_unknown_missing_or_mistyped_field_is_refused_by_its_argument_check() {
    let parse = |v: Value| serde_json::from_value::<KnowledgeSearchRequest>(v);
    let absent = parse(json!({ "workspaceId": "ws_acme", "query": "a" })).unwrap();
    assert_eq!(absent.limit, None);
    let sent = parse(json!({ "workspaceId": "ws_acme", "query": "a", "limit": 5 })).unwrap();
    assert_eq!(sent.limit, Some(Some(5)));
    // An explicit `null` is told apart from an absent `limit`, and is refused when checked.
    let null = parse(json!({ "workspaceId": "ws_acme", "query": "a", "limit": null })).unwrap();
    assert_eq!(null.limit, Some(None));
    for bad in [
        json!({ "workspaceId": "ws_acme" }),
        json!({ "workspaceId": "ws_acme", "query": null }),
        json!({ "workspaceId": "ws_acme", "query": 5 }),
        json!({ "workspaceId": "ws_acme", "query": "a", "filter": "team" }),
        json!({ "workspaceId": "ws_acme", "query": "a", "limit": 2.5 }),
        json!({ "workspaceId": "ws_acme", "query": "a", "limit": -1 }),
        json!({ "workspaceId": "ws_acme", "query": "a", "limit": "20" }),
    ] {
        assert!(parse(bad.clone()).is_err(), "{bad}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_knowledge_search_keeps_the_servers_refusals_and_is_sent_once() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    // A member the document read rule does not admit.
    h.server.with(|s| s.knowledge_reader = false);
    let denied = h
        .manager
        .knowledge_search(&search("returns", None), None)
        .await
        .unwrap_err();
    assert_eq!(denied.code, "PERMISSION_DENIED");
    assert_eq!(
        denied.details,
        Some(json!({ "relay_code": "forbidden", "status": 403 }))
    );
    // Only the knowledge group switched off: the search answers `client_unavailable` while
    // the other reads of the same sign-in keep answering.
    h.server.with(|s| {
        s.knowledge_reader = true;
        s.knowledge_group_on = false;
    });
    let off = h
        .manager
        .knowledge_search(&search("returns", None), None)
        .await
        .unwrap_err();
    assert_eq!(off.code, "NOT_IMPLEMENTED");
    assert_eq!(
        off.details,
        Some(json!({ "relay_code": "client_unavailable", "status": 404 }))
    );
    assert!(h.manager.agents("ws_acme", None).await.is_ok());
    assert!(h.manager.usage_quota("ws_acme", None).await.is_ok());
    // A rate limit carries its wait, and the search is not sent again by the host.
    h.server.with(|s| {
        s.knowledge_group_on = true;
        s.rate_limited = true;
    });
    let calls = h.server.with(|s| s.calls.len());
    let limited = h
        .manager
        .knowledge_search(&search("returns", None), None)
        .await
        .unwrap_err();
    assert_eq!(limited.code, "RATE_LIMITED");
    assert_eq!(limited.retry_after_ms, Some(7000));
    assert_eq!(
        limited.details,
        Some(json!({ "relay_code": "rate_limited", "status": 429 }))
    );
    assert_eq!(h.server.with(|s| s.calls.len()), calls + 1);
}

fn workspace_search_request(value: Value) -> crate::auth::search::WorkspaceSearchRequest {
    serde_json::from_value(value).expect("request shape")
}

#[tokio::test(flavor = "multi_thread")]
async fn the_workspace_search_sends_one_checked_body() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let found = h
        .manager
        .workspace_search(
            &workspace_search_request(json!({
                "workspaceId": "ws_acme",
                "q": " Đà Nẵng\u{3000}",
                "scopes": ["agents", "tasks"],
                "limit": 5
            })),
            None,
        )
        .await
        .unwrap();
    assert_eq!(found["sections"][0]["scope"], json!("tasks"));
    assert_eq!(found["sections"][1]["scope"], json!("agents"));
    h.manager
        .workspace_search(
            &workspace_search_request(json!({
                "workspaceId": "ws_acme",
                "q": "bao gia",
                "scopes": ["team_tasks"],
                "cursor": "c1"
            })),
            None,
        )
        .await
        .unwrap();
    let path = "/api/client/v1/workspaces/ws_acme/search".to_string();
    assert_eq!(
        h.server.with(|s| s.workspace_searches.clone()),
        vec![
            (
                path.clone(),
                json!({ "q": "Đà Nẵng", "scopes": ["tasks", "agents"], "limit": 5 })
            ),
            (
                path,
                json!({ "q": "bao gia", "scopes": ["team_tasks"], "cursor": "c1" })
            ),
        ]
    );
    // Refused before any request: nothing more reaches the server.
    let bad = h
        .manager
        .workspace_search(
            &workspace_search_request(json!({ "workspaceId": "ws_acme", "q": "a" })),
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(bad.code, "INVALID_REQUEST");
    assert_eq!(h.server.with(|s| s.workspace_searches.len()), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_workspace_search_keeps_a_rate_limit_and_is_sent_once() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    h.server.with(|s| s.rate_limited = true);
    let calls = h.server.with(|s| s.calls.len());
    let limited = h
        .manager
        .workspace_search(
            &workspace_search_request(json!({ "workspaceId": "ws_acme", "q": "returns" })),
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(limited.code, "RATE_LIMITED");
    assert_eq!(
        limited.details,
        Some(json!({ "relay_code": "rate_limited", "status": 429 }))
    );
    assert_eq!(h.server.with(|s| s.calls.len()), calls + 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn sign_in_asks_for_the_devices_and_search_scopes_only_from_a_server_that_knows_search() {
    for (meta, asked) in [
        (None, false),
        (
            Some(json!({ "contract_version": "2026-12-15", "supports": { "chat_files": true } })),
            false,
        ),
        (
            Some(json!({ "supports": { "workspace_search": false } })),
            true,
        ),
        (
            Some(json!({ "supports": { "workspace_search": true } })),
            true,
        ),
    ] {
        let h = Harness::new(Browser::Approve).await;
        h.server.with(|s| s.meta = meta.clone());
        h.sign_in().await;
        let base = "workspaces chat computer work usage knowledge activity connectors";
        let expected = if asked {
            format!("{base} devices search")
        } else {
            base.to_string()
        };
        assert_eq!(
            h.server.with(|s| s.authorize_scopes.clone()),
            vec![expected],
            "{meta:?}"
        );
        // The server check carries no token.
        assert_eq!(h.server.with(|s| s.meta_reads.clone()), vec![false]);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn sign_in_asks_for_the_devbox_scope_only_from_a_server_that_says_it_knows_it() {
    let base = "workspaces chat computer work usage knowledge activity connectors";
    for (supports, expected) in [
        (
            json!({ "workspace_search": true, "devbox": true }),
            format!("{base} devices search devbox"),
        ),
        (json!({ "devbox": true }), format!("{base} devbox")),
        (
            json!({ "workspace_search": true }),
            format!("{base} devices search"),
        ),
        (
            json!({ "workspace_search": true, "devbox": false }),
            format!("{base} devices search"),
        ),
        (json!({ "devbox": "true" }), base.to_string()),
        (
            json!({ "workspace_search": true, "devbox": true, "devbox_control": true }),
            format!("{base} devices search devbox devbox_control"),
        ),
        (
            json!({ "devbox": true, "devbox_control": true, "setup_actions": true }),
            format!("{base} devbox devbox_control actions agents"),
        ),
        (
            json!({ "devbox": true, "devbox_control": false }),
            format!("{base} devbox"),
        ),
        (
            json!({ "devbox": true, "devbox_control": "true" }),
            format!("{base} devbox"),
        ),
        // The server takes the actions' scope only together with the reads'.
        (
            json!({ "devbox": false, "devbox_control": true }),
            base.to_string(),
        ),
        (json!({ "devbox_control": true }), base.to_string()),
    ] {
        let h = Harness::new(Browser::Approve).await;
        h.server
            .with(|s| s.meta = Some(json!({ "supports": supports })));
        h.sign_in().await;
        assert_eq!(
            h.server.with(|s| s.authorize_scopes.clone()),
            vec![expected],
            "{supports}"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn sign_in_asks_for_the_setup_cards_scope_only_when_the_check_says_exactly_true() {
    let base = "workspaces chat computer work usage knowledge activity connectors";
    for (supports, expected) in [
        (
            json!({ "workspace_search": true, "setup_actions": true }),
            format!("{base} devices search actions agents"),
        ),
        (
            json!({ "setup_actions": true }),
            format!("{base} actions agents"),
        ),
        (
            json!({ "workspace_search": true, "devbox": true, "setup_actions": true }),
            format!("{base} devices search devbox actions agents"),
        ),
        (
            json!({ "devbox": true, "setup_actions": true }),
            format!("{base} devbox actions agents"),
        ),
        (
            json!({ "devbox": true, "setup_actions": false }),
            format!("{base} devbox agents"),
        ),
        (
            json!({ "workspace_search": true, "setup_actions": false }),
            format!("{base} devices search agents"),
        ),
        (json!({ "setup_actions": "true" }), base.to_string()),
    ] {
        let h = Harness::new(Browser::Approve).await;
        h.server
            .with(|s| s.meta = Some(json!({ "supports": supports.clone() })));
        h.sign_in().await;
        assert_eq!(
            h.server.with(|s| s.authorize_scopes.clone()),
            vec![expected],
            "{supports}"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn sign_in_asks_for_workspace_controls_only_when_told_and_the_server_knows_search() {
    let base = "workspaces chat computer work usage knowledge activity connectors";
    for (meta, controls, expected) in [
        (
            true,
            true,
            format!("{base} devices search workspace_controls"),
        ),
        (true, false, format!("{base} devices search")),
        (false, true, base.to_string()),
    ] {
        let h = Harness::new(Browser::Approve).await;
        let known = meta.then(|| json!({ "supports": { "workspace_search": true } }));
        h.server.with(|s| s.meta = known);
        h.manager
            .begin("", "self-hosted", PageLocale::En, controls, |_| {}, |_| {})
            .await
            .unwrap();
        assert_eq!(
            h.server.with(|s| s.authorize_scopes.clone()),
            vec![expected],
            "{meta} {controls}"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn sign_in_asks_to_change_the_computer_policy_only_with_workspace_controls() {
    let base = "workspaces chat computer work usage knowledge activity connectors devices search";
    for (known, controls, expected) in [
        (
            json!(true),
            true,
            format!("{base} workspace_controls computer_policy"),
        ),
        (json!(true), false, base.to_string()),
        (json!("true"), true, format!("{base} workspace_controls")),
    ] {
        let h = Harness::new(Browser::Approve).await;
        let meta = json!({ "supports": { "workspace_search": true, "computer_policy": known } });
        h.server.with(|s| s.meta = Some(meta));
        h.manager
            .begin("", "self-hosted", PageLocale::En, controls, |_| {}, |_| {})
            .await
            .unwrap();
        assert_eq!(
            h.server.with(|s| s.authorize_scopes.clone()),
            vec![expected],
            "{known} {controls}"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_account_keeps_the_console_origin_its_server_named_at_sign_in() {
    let console = "https://console.acme.example";
    for (meta, kept) in [
        (Some(json!({ "console_origin": console })), Some(console)),
        (Some(json!({ "console_origin": null })), None),
        (
            Some(json!({ "console_origin": format!("{console}/app") })),
            None,
        ),
        (None, None),
    ] {
        let h = Harness::new(Browser::Approve).await;
        h.server.with(|s| s.meta = meta.clone());
        let account = h.sign_in().await;
        assert_eq!(account.console_origin.as_deref(), kept, "{meta:?}");
        let view = serde_json::to_value(&account).unwrap();
        assert_eq!(
            view.get("consoleOrigin").and_then(Value::as_str),
            kept,
            "{meta:?}"
        );
        // The sign-in origin, the only one that may receive a file token, stays as it was.
        assert_eq!(account.origin.as_deref(), Some(h.origin().as_str()));
        // It is stored with the account, so the next start knows it without asking again.
        let next = h.restart();
        next.manager.restore().await;
        assert_eq!(next.manager.session(), SessionView::SignedIn { account });
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_start_and_a_switch_read_the_console_origin_again() {
    let console = |n: &str| Some(json!({ "console_origin": format!("https://{n}.acme.example") }));
    let shown = |h: &Harness| match h.manager.session() {
        SessionView::SignedIn { account } => account.console_origin.map(String::from),
        other => panic!("{other:?}"),
    };
    let h = Harness::new(Browser::Approve).await;
    // Signed in before the server named a console.
    let lan = h.sign_in().await;
    assert_eq!(lan.console_origin, None);

    h.server.with(|s| {
        s.meta = console("one");
        s.meta_reads.clear();
    });
    let next = h.restart();
    next.manager.restore().await;
    let before = next.manager.snapshot().generation;
    next.manager.confirm().await;
    assert_eq!(shown(&next).as_deref(), Some("https://one.acme.example"));
    // Running requests go on, and the check carried no token.
    assert_eq!(next.manager.snapshot().generation, before);
    assert_eq!(h.server.with(|s| s.meta_reads.clone()), vec![false]);
    assert_eq!(
        next.manager.accounts().await.unwrap()[0]
            .console_origin
            .as_deref(),
        Some("https://one.acme.example")
    );
    // Stored: the next start has it before it asks, and its token still works.
    let third = h.restart_with(Browser::Approve);
    third.manager.restore().await;
    assert_eq!(shown(&third).as_deref(), Some("https://one.acme.example"));
    assert!(third.manager.workspaces(None).await.is_ok());

    h.server.with(|s| s.user = "minh".into());
    third.sign_in().await;
    h.server.with(|s| s.meta = console("two"));
    let switched = third.manager.switch_to(&lan.id).await.unwrap();
    assert_eq!(
        switched.console_origin.as_deref(),
        Some("https://two.acme.example")
    );
    assert_eq!(shown(&third).as_deref(), Some("https://two.acme.example"));

    // A server that names none any more: links go back to the sign-in address.
    h.server
        .with(|s| s.meta = Some(json!({ "console_origin": null })));
    third.manager.confirm().await;
    assert_eq!(shown(&third), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_console_read_that_a_switch_overtook_is_not_kept_for_the_new_account() {
    let console = |n: &str| Some(json!({ "console_origin": format!("https://{n}.acme.example") }));
    let h = Harness::new(Browser::Approve).await;
    let lan = h.sign_in().await;
    h.server.with(|s| s.user = "minh".into());
    h.sign_in().await;

    h.server.with(|s| {
        s.meta = console("late");
        s.hold_meta = true;
    });
    let manager = h.manager.clone();
    let read = tokio::spawn(async move { manager.confirm().await });
    h.server.arrived.notified().await;
    h.server.with(|s| s.meta = console("lan"));
    h.manager.switch_to(&lan.id).await.unwrap();
    h.server.proceed.notify_one();
    let ended = tokio::time::timeout(SETTLE, read).await;
    ended.expect("the read ended").unwrap();

    let SessionView::SignedIn { account } = h.manager.session() else {
        panic!("signed out");
    };
    assert_eq!(
        account.console_origin.as_deref(),
        Some("https://lan.acme.example")
    );
    for stored in h.manager.accounts().await.unwrap() {
        assert_ne!(
            stored.console_origin.as_deref(),
            Some("https://late.acme.example")
        );
    }
}

fn activity() -> ActivityRequest {
    ActivityRequest {
        workspace_id: "ws_acme".into(),
        from: None,
        to: None,
        outcome: None,
        actor: None,
        action: None,
        cursor: None,
        limit: None,
    }
}

fn connector(id: &str) -> ConnectorRequest {
    ConnectorRequest {
        workspace_id: "ws_acme".into(),
        connector_id: id.into(),
    }
}

fn installed(kind: &str) -> InstalledRequest {
    InstalledRequest {
        workspace_id: "ws_acme".into(),
        kind: kind.into(),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_activity_read_sends_only_checked_queries() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let page = h.manager.activity(&activity(), None).await.unwrap();
    assert_eq!(page["rows"][0]["outcome"], json!("unknown"));
    let long_cursor = "a".repeat(200);
    let every = ActivityRequest {
        from: Some("2026-12-01".into()),
        to: Some("2026-12-01".into()),
        outcome: Some("denied".into()),
        actor: Some("Lan Bình".into()),
        action: Some("client.connector.reconnect".into()),
        cursor: Some(long_cursor.clone()),
        limit: Some(100),
        ..activity()
    };
    h.manager.activity(&every, None).await.unwrap();
    // An offset and a fraction are taken; within one second the bounds are equal.
    let instants = ActivityRequest {
        from: Some("2026-12-01T16:00:00.900+07:00".into()),
        to: Some("2026-12-01T09:00:00.1Z".into()),
        limit: Some(1),
        ..activity()
    };
    h.manager.activity(&instants, None).await.unwrap();
    // A day past its month's end rolls over, as the server's date parser reads it.
    let rolled = ActivityRequest {
        from: Some("2026-02-31".into()),
        to: Some("2026-03-03".into()),
        ..activity()
    };
    h.manager.activity(&rolled, None).await.unwrap();
    // The end of a day written as `24:00:00` is taken, as the server's date parser reads it.
    let midnight = ActivityRequest {
        from: Some("2026-12-02T00:00:00Z".into()),
        to: Some("2026-12-01T24:00:00.000Z".into()),
        ..activity()
    };
    h.manager.activity(&midnight, None).await.unwrap();
    let base = "/api/client/v1/workspaces/ws_acme/activity";
    assert_eq!(
        h.server.with(|s| s.inventory_reads.clone()),
        vec![
            base.to_string(),
            format!("{base}?from=2026-12-01&to=2026-12-01&outcome=denied&actor=Lan+B%C3%ACnh&action=client.connector.reconnect&cursor={long_cursor}&limit=100"),
            format!("{base}?from=2026-12-01T16%3A00%3A00.900%2B07%3A00&to=2026-12-01T09%3A00%3A00.1Z&limit=1"),
            format!("{base}?from=2026-02-31&to=2026-03-03"),
            format!("{base}?from=2026-12-02T00%3A00%3A00Z&to=2026-12-01T24%3A00%3A00.000Z"),
        ]
    );

    // A value outside the server's shape never leaves the host.
    let before = h.server.with(|s| s.calls.len());
    let over = |field: &str, value: &str| {
        let value = Some(value.to_string());
        match field {
            "from" => ActivityRequest {
                from: value,
                ..activity()
            },
            "to" => ActivityRequest {
                to: value,
                ..activity()
            },
            "outcome" => ActivityRequest {
                outcome: value,
                ..activity()
            },
            "actor" => ActivityRequest {
                actor: value,
                ..activity()
            },
            "action" => ActivityRequest {
                action: value,
                ..activity()
            },
            _ => ActivityRequest {
                cursor: value,
                ..activity()
            },
        }
    };
    let long_actor = "a".repeat(129);
    let long_action = "a".repeat(129);
    let too_long_cursor = "a".repeat(201);
    let mut bad = vec![
        over("from", ""),
        over("from", "yesterday"),
        over("from", "2026-12-01T09:00:00"),
        over("from", "2026-13-01"),
        over("from", "2026-12-00"),
        over("to", "2026-12-01T24:00:01Z"),
        over("to", "2026-12-01T24:01:00Z"),
        over("to", "2026-12-01T24:00:00.5Z"),
        over("to", "2026-12-01T25:00:00Z"),
        over("to", "2026-12-01T09:60:00Z"),
        over("to", "2026-12-01T09:00:00.Z"),
        over("to", "2026-12-01T09:00:00.1234567890Z"),
        over("to", "2026-12-01T09:00:00+0700"),
        over("outcome", ""),
        over("outcome", "allowed"),
        over("outcome", "Denied"),
        over("actor", ""),
        over("actor", "   "),
        over("actor", "\u{3000} "),
        over("actor", "\u{FEFF}"),
        over("actor", " \u{FEFF}\u{3000}"),
        over("actor", long_actor.as_str()),
        over("actor", "a\nb"),
        over("action", ""),
        over("action", "email send"),
        over("action", long_action.as_str()),
        over("cursor", ""),
        over("cursor", "a=b"),
        over("cursor", too_long_cursor.as_str()),
        ActivityRequest {
            from: Some("2026-12-02".into()),
            to: Some("2026-12-01".into()),
            ..activity()
        },
        ActivityRequest {
            from: Some("2026-12-01T10:00:00Z".into()),
            to: Some("2026-12-01T09:59:59Z".into()),
            ..activity()
        },
        ActivityRequest {
            limit: Some(0),
            ..activity()
        },
        ActivityRequest {
            limit: Some(101),
            ..activity()
        },
    ];
    bad.push(ActivityRequest {
        workspace_id: "../x".into(),
        ..activity()
    });
    for bad in bad {
        assert_eq!(
            code(h.manager.activity(&bad, None).await),
            "INVALID_REQUEST",
            "{bad:?}"
        );
    }
    assert_eq!(h.server.with(|s| s.calls.len()), before);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_connectors_reads_name_one_connector_and_one_installed_kind() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let list = h.manager.connectors("ws_acme", None).await.unwrap();
    assert_eq!(list["connectors"][0]["id"], json!(FAKE_CONNECTOR));
    let detail = h
        .manager
        .connector(&connector(FAKE_CONNECTOR), None)
        .await
        .unwrap();
    assert_eq!(detail["tools_reported"], json!(false));
    // Any case is a valid id and goes out as given (this fake holds only the lower-case one).
    let upper = FAKE_CONNECTOR.to_uppercase();
    let other = h
        .manager
        .connector(&connector(&upper), None)
        .await
        .unwrap_err();
    assert_eq!(other.code, "NOT_FOUND");
    let skills = h
        .manager
        .installed(&installed("skill"), None)
        .await
        .unwrap();
    assert_eq!(skills["items"][0]["name"], json!("pdf"));
    let packages = h
        .manager
        .installed(&installed("package"), None)
        .await
        .unwrap();
    assert_eq!(packages["unavailable_sources"], json!(["pip"]));
    let base = "/api/client/v1/workspaces/ws_acme";
    assert_eq!(
        h.server.with(|s| s.inventory_reads.clone()),
        vec![
            format!("{base}/connectors"),
            format!("{base}/connectors/{FAKE_CONNECTOR}"),
            format!("{base}/connectors/{upper}"),
            format!("{base}/installed?kind=skill"),
            format!("{base}/installed?kind=package"),
        ]
    );

    // A value outside the server's shape never leaves the host.
    let before = h.server.with(|s| s.calls.len());
    let uuid = &FAKE_CONNECTOR["mcp_".len()..];
    let skill_id = format!("skill_{uuid}");
    let reconnect = format!("{FAKE_CONNECTOR}/reconnect");
    let encoded = FAKE_CONNECTOR.replacen('-', "%2D", 1);
    for bad in [
        "",
        "mcp_",
        uuid,
        skill_id.as_str(),
        reconnect.as_str(),
        encoded.as_str(),
        "../agents",
    ] {
        assert_eq!(
            code(h.manager.connector(&connector(bad), None).await),
            "INVALID_REQUEST",
            "{bad}"
        );
    }
    for bad in ["", "skills", "Skill", "plugin", "skill&kind=package"] {
        assert_eq!(
            code(h.manager.installed(&installed(bad), None).await),
            "INVALID_REQUEST",
            "{bad}"
        );
    }
    assert_eq!(
        code(h.manager.connectors("../x", None).await),
        "INVALID_REQUEST"
    );
    assert_eq!(h.server.with(|s| s.calls.len()), before);
}

#[test]
fn an_activity_or_connectors_request_with_an_unknown_field_is_refused_by_its_argument_check() {
    let known = json!({ "workspaceId": "ws_acme", "from": "2026-12-01", "to": "2026-12-02", "outcome": "unknown", "actor": "u_1", "action": "a", "cursor": "abc", "limit": 50 });
    assert!(serde_json::from_value::<ActivityRequest>(known).is_ok());
    for unknown in [
        json!({ "workspaceId": "ws_acme", "view": "breakdown" }),
        json!({ "workspaceId": "ws_acme", "traceId": FAKE_DOCUMENT }),
        json!({ "workspaceId": "ws_acme", "limit": -1 }),
    ] {
        assert!(
            serde_json::from_value::<ActivityRequest>(unknown.clone()).is_err(),
            "{unknown}"
        );
    }
    let action =
        json!({ "workspaceId": "ws_acme", "connectorId": FAKE_CONNECTOR, "action": "reconnect" });
    assert!(serde_json::from_value::<ConnectorRequest>(action).is_err());
    let missing = json!({ "workspaceId": "ws_acme" });
    assert!(serde_json::from_value::<InstalledRequest>(missing).is_err());
    let limit = json!({ "workspaceId": "ws_acme", "kind": "skill", "limit": 10 });
    assert!(serde_json::from_value::<InstalledRequest>(limit).is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_activity_and_connectors_reads_keep_the_servers_refusals() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let missing = h
        .manager
        .connector(
            &connector("channel_00000000-0000-4000-8000-000000000000"),
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(missing.code, "NOT_FOUND");
    assert_eq!(
        missing.details,
        Some(json!({ "relay_code": "not_found", "status": 404 }))
    );
    let forbidden = || Some(json!({ "relay_code": "forbidden", "status": 403 }));
    // One installed kind refused by its own permission; the other still answers.
    h.server.with(|s| s.package_installer = false);
    let packages = h
        .manager
        .installed(&installed("package"), None)
        .await
        .unwrap_err();
    assert_eq!(packages.code, "PERMISSION_DENIED");
    assert_eq!(packages.details, forbidden());
    assert!(h.manager.installed(&installed("skill"), None).await.is_ok());
    // A member without `observability.read`: the activity read is denied, connectors answer.
    h.server.with(|s| s.activity_reader = false);
    let denied = h.manager.activity(&activity(), None).await.unwrap_err();
    assert_eq!(denied.code, "PERMISSION_DENIED");
    assert_eq!(denied.details, forbidden());
    assert!(h.manager.connectors("ws_acme", None).await.is_ok());
    // A member without `integrations.manage`: every connectors read is denied.
    h.server.with(|s| {
        s.activity_reader = true;
        s.connectors_manager = false;
    });
    for refused in [
        h.manager.connectors("ws_acme", None).await,
        h.manager.connector(&connector(FAKE_CONNECTOR), None).await,
        h.manager.installed(&installed("skill"), None).await,
    ] {
        let refused = refused.unwrap_err();
        assert_eq!(refused.code, "PERMISSION_DENIED");
        assert_eq!(refused.details, forbidden());
    }
    assert!(h.manager.activity(&activity(), None).await.is_ok());

    // Only the connectors group switched off: its reads answer `client_unavailable`, while
    // the activity read and the other groups of the same sign-in keep answering.
    let off = || Some(json!({ "relay_code": "client_unavailable", "status": 404 }));
    h.server.with(|s| {
        s.connectors_manager = true;
        s.connectors_group_on = false;
    });
    for refused in [
        h.manager.connectors("ws_acme", None).await,
        h.manager.connector(&connector(FAKE_CONNECTOR), None).await,
        h.manager.installed(&installed("skill"), None).await,
    ] {
        let refused = refused.unwrap_err();
        assert_eq!(refused.code, "NOT_IMPLEMENTED");
        assert_eq!(refused.details, off());
    }
    assert!(h.manager.activity(&activity(), None).await.is_ok());
    // Only the activity group switched off.
    h.server.with(|s| {
        s.connectors_group_on = true;
        s.activity_group_on = false;
    });
    let refused = h.manager.activity(&activity(), None).await.unwrap_err();
    assert_eq!(refused.code, "NOT_IMPLEMENTED");
    assert_eq!(refused.details, off());
    assert!(h.manager.connectors("ws_acme", None).await.is_ok());
    let agents = h.manager.agents("ws_acme", None).await.unwrap();
    assert_eq!(agents["agents"][0]["key"], json!("super-agent"));
    assert!(h.manager.usage_quota("ws_acme", None).await.is_ok());
}

const RECONNECT_KEY: &str = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

fn reconnect(id: &str, key: &str) -> ConnectorReconnectRequest {
    ConnectorReconnectRequest {
        workspace_id: "ws_acme".into(),
        connector_id: id.into(),
        idempotency_key: key.into(),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reconnect_sends_one_keyed_empty_body_and_answers_the_checked_console_link() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let answer = h
        .manager
        .connector_reconnect(&reconnect(FAKE_CONNECTOR, RECONNECT_KEY))
        .await
        .unwrap();
    let uuid = &FAKE_CONNECTOR["mcp_".len()..];
    let link = format!(
        "https://127.0.0.1:{}/workspaces/ws_acme/mcp/{uuid}?tab=credentials",
        h.server.port
    );
    // Only the two fields, built again.
    assert_eq!(
        answer,
        json!({ "handoff_url": link, "expires_at": "2026-12-13T05:10:00.000Z" })
    );
    let route = format!("/api/client/v1/workspaces/ws_acme/connectors/{FAKE_CONNECTOR}/reconnect");
    assert_eq!(
        h.server.with(|s| s.reconnects.clone()),
        vec![(route.clone(), Some(RECONNECT_KEY.into()), "{}".into())]
    );

    // A refused token sends it once more, with a fresh token and the same key.
    h.server.with(|s| {
        s.reconnects.clear();
        s.expire_access_tokens();
    });
    let refreshes = h.server.with(|s| s.refresh_calls);
    h.manager
        .connector_reconnect(&reconnect(FAKE_CONNECTOR, RECONNECT_KEY))
        .await
        .unwrap();
    assert_eq!(h.server.with(|s| s.refresh_calls), refreshes + 1);
    assert_eq!(
        h.server.with(|s| s.reconnects.clone()),
        vec![(route, Some(RECONNECT_KEY.into()), "{}".into())]
    );

    // A value outside the shape never leaves the host: the id and the key are never trimmed.
    let before = h.server.with(|s| s.calls.len());
    let reconnect_path = format!("{FAKE_CONNECTOR}/reconnect");
    let spaced = format!(" {FAKE_CONNECTOR}");
    let bom = format!("{FAKE_CONNECTOR}\u{FEFF}");
    for bad in [
        reconnect("", RECONNECT_KEY),
        reconnect(uuid, RECONNECT_KEY),
        reconnect(&reconnect_path, RECONNECT_KEY),
        reconnect(&spaced, RECONNECT_KEY),
        reconnect(&bom, RECONNECT_KEY),
        reconnect("../agents", RECONNECT_KEY),
        reconnect(FAKE_CONNECTOR, ""),
        reconnect(FAKE_CONNECTOR, "retry-1"),
        reconnect(FAKE_CONNECTOR, &format!(" {RECONNECT_KEY}")),
        reconnect(FAKE_CONNECTOR, &format!("{RECONNECT_KEY}\u{FEFF}")),
        ConnectorReconnectRequest {
            workspace_id: "../x".into(),
            ..reconnect(FAKE_CONNECTOR, RECONNECT_KEY)
        },
    ] {
        assert_eq!(
            code(h.manager.connector_reconnect(&bad).await),
            "INVALID_REQUEST",
            "{bad:?}"
        );
    }
    assert_eq!(h.server.with(|s| s.calls.len()), before);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reconnect_link_off_the_signed_in_server_is_refused_and_never_passed_on() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let uuid = &FAKE_CONNECTOR["mcp_".len()..];
    let port = h.server.port;
    for link in [
        format!("http://127.0.0.1:{port}/workspaces/ws_acme/mcp/{uuid}"),
        format!("https://evil.example/workspaces/ws_acme/mcp/{uuid}"),
        format!(
            "https://127.0.0.1:{}/workspaces/ws_acme/mcp/{uuid}",
            port + 1
        ),
        format!("https://127.0.0.1/workspaces/ws_acme/mcp/{uuid}"),
        format!("https://user@127.0.0.1:{port}/workspaces/ws_acme/mcp/{uuid}"),
        "javascript:alert(1)".to_string(),
        "/workspaces/ws_acme".to_string(),
    ] {
        h.server.with(|s| s.reconnect_link = Some(link.clone()));
        let refused = h
            .manager
            .connector_reconnect(&reconnect(FAKE_CONNECTOR, RECONNECT_KEY))
            .await
            .unwrap_err();
        assert_eq!(refused.code, "UNAVAILABLE", "{link}");
        assert_eq!(
            refused.details,
            Some(json!({ "relay_code": "handoff_refused" })),
            "{link}"
        );
    }
}

#[test]
fn a_reconnect_answer_is_passed_on_only_with_a_link_on_the_servers_https_origin() {
    let server = Issuer::parse("https://dewee.acme.example").unwrap();
    let link = "https://dewee.acme.example/workspaces/ws_1/mcp/x?tab=credentials";
    let at = "2026-12-13T05:10:00.000Z";
    let ok = reconnect_handoff(
        &server,
        &json!({ "handoff_url": link, "expires_at": at, "extra": "dropped" }),
        None,
    );
    assert_eq!(ok, Some(json!({ "handoff_url": link, "expires_at": at })));
    // The default port written out is the same origin.
    let explicit = "https://dewee.acme.example:443/workspaces/ws_1";
    assert!(reconnect_handoff(
        &server,
        &json!({ "handoff_url": explicit, "expires_at": at }),
        None
    )
    .is_some());
    for (handoff, expires) in [
        (
            json!("https://dewee.acme.example.evil.example/x"),
            json!(at),
        ),
        (json!("https://acme.example/x"), json!(at)),
        (json!("https://dewee.acme.example:8443/x"), json!(at)),
        (json!("http://dewee.acme.example/x"), json!(at)),
        (json!("https://a:b@dewee.acme.example/x"), json!(at)),
        (json!("not a url"), json!(at)),
        (json!(null), json!(at)),
        (json!(link), json!("")),
        (json!(link), json!(5)),
        (json!(link), json!("2026\n12")),
        (json!(link), json!("\u{85}")),
        (json!(link), json!("a".repeat(65))),
    ] {
        let answer = json!({ "handoff_url": handoff, "expires_at": expires });
        assert_eq!(reconnect_handoff(&server, &answer, None), None, "{answer}");
    }
    assert_eq!(
        reconnect_handoff(&server, &json!({ "handoff_url": link }), None),
        None
    );
    // 64 UTF-16 code units, as the web Worker counts them: 32 astral characters fit, 33 do not.
    let fits = json!({ "handoff_url": link, "expires_at": "😀".repeat(32) });
    assert!(reconnect_handoff(&server, &fits, None).is_some());
    let over = json!({ "handoff_url": link, "expires_at": "😀".repeat(33) });
    assert_eq!(reconnect_handoff(&server, &over, None), None);
}

#[test]
fn a_reconnect_answer_is_passed_on_with_a_link_on_the_console_origin_the_server_advertises() {
    let server = Issuer::parse("https://dewee.acme.example").unwrap();
    let console = "https://console.acme.example";
    let meta = json!({ "contract_version": "2026-12-03", "console_origin": console });
    let at = "2026-12-13T05:10:00.000Z";
    let answer = |link: &str| json!({ "handoff_url": link, "expires_at": at });
    let on_server = "https://dewee.acme.example/workspaces/ws_1/mcp/x?tab=credentials";
    let on_console = "https://console.acme.example/workspaces/ws_1/mcp/x?tab=credentials";

    // Allowed on the same origin, whatever the server check says.
    for meta in [None, Some(&meta), Some(&json!({ "console_origin": null }))] {
        assert_eq!(
            reconnect_handoff(&server, &answer(on_server), meta),
            Some(answer(on_server)),
            "{meta:?}"
        );
    }
    // Allowed exactly on the advertised console origin.
    assert_eq!(
        reconnect_handoff(&server, &answer(on_console), Some(&meta)),
        Some(answer(on_console))
    );
    assert!(reconnect_handoff(
        &server,
        &answer("https://console.acme.example:443/x"),
        Some(&meta)
    )
    .is_some());
    // Refused on any other origin, with user info, or over http.
    for link in [
        "https://evil.example/x",
        "https://console.acme.example.evil.example/x",
        "https://acme.example/x",
        "https://console.acme.example:8443/x",
        "https://a:b@console.acme.example/x",
        "https://a@console.acme.example/x",
        "http://console.acme.example/x",
        "http://dewee.acme.example/x",
    ] {
        assert_eq!(
            reconnect_handoff(&server, &answer(link), Some(&meta)),
            None,
            "{link}"
        );
    }
    // An old server without the field, or one that sends it null or malformed, keeps the old
    // rule: the sign-in origin only.
    for meta in [
        json!({}),
        json!({ "contract_version": "2026-12-03" }),
        json!({ "console_origin": null }),
        json!({ "console_origin": 5 }),
        json!({ "console_origin": "" }),
        json!({ "console_origin": "console.acme.example" }),
        json!({ "console_origin": "http://console.acme.example" }),
        json!({ "console_origin": "https://console.acme.example/" }),
        json!({ "console_origin": "https://console.acme.example/app" }),
        json!({ "console_origin": "https://console.acme.example?x=1" }),
        json!({ "console_origin": "https://console.acme.example#x" }),
        json!({ "console_origin": "https://a:b@console.acme.example" }),
        json!({ "console_origin": "https://console.acme.example:443" }),
        json!({ "console_origin": "https://Console.Acme.Example" }),
        json!([console]),
        json!(console),
    ] {
        assert_eq!(console_origin_of(&meta), None, "{meta}");
        assert_eq!(
            reconnect_handoff(&server, &answer(on_console), Some(&meta)),
            None,
            "{meta}"
        );
        assert!(
            reconnect_handoff(&server, &answer(on_server), Some(&meta)).is_some(),
            "{meta}"
        );
    }
    assert_eq!(console_origin_of(&meta).as_deref(), Some(console));
    // An internationalized host is advertised in its ASCII (punycode) form, as the web Worker
    // reads it.
    let idn = json!({ "console_origin": "https://xn--bcher-kva.example" });
    assert!(reconnect_handoff(&server, &answer("https://bücher.example/x"), Some(&idn)).is_some());
    assert_eq!(
        console_origin_of(&json!({ "console_origin": "https://bücher.example" })),
        None
    );

    // The server check is read only for a well-formed link off the sign-in origin.
    assert!(needs_console_origin(&server, &answer(on_console)));
    assert!(needs_console_origin(
        &server,
        &answer("https://evil.example/x")
    ));
    for answer in [
        answer(on_server),
        answer("http://console.acme.example/x"),
        answer("https://a@console.acme.example/x"),
        answer("javascript:alert(1)"),
        answer("not a url"),
        json!({ "handoff_url": on_console, "expires_at": "" }),
        json!({ "handoff_url": on_console }),
        json!(null),
    ] {
        assert!(!needs_console_origin(&server, &answer), "{answer}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reconnect_link_off_the_sign_in_origin_is_checked_against_the_servers_console_origin() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let console = "https://console.acme.example";
    let link = format!("{console}/workspaces/ws_acme/mcp/x?tab=credentials");
    h.server.with(|s| s.reconnect_link = Some(link.clone()));

    // An old server: no server check (404), one without the field, or a page. Refused as a link
    // off the server, after one write and one check.
    for (meta, page) in [
        (None, None),
        (Some(json!({ "contract_version": "2026-12-03" })), None),
        (Some(json!({ "console_origin": null })), None),
        (Some(json!({ "console_origin": console })), Some(200)),
    ] {
        h.server.with(|s| {
            s.meta = meta.clone();
            s.meta_page = page;
            s.meta_reads.clear();
            s.reconnects.clear();
        });
        let refused = h
            .manager
            .connector_reconnect(&reconnect(FAKE_CONNECTOR, RECONNECT_KEY))
            .await
            .unwrap_err();
        assert_eq!(refused.code, "UNAVAILABLE", "{meta:?} {page:?}");
        assert_eq!(
            refused.details,
            Some(json!({ "relay_code": "handoff_refused" })),
            "{meta:?} {page:?}"
        );
        assert_eq!(h.server.with(|s| s.reconnects.len()), 1);
        assert_eq!(h.server.with(|s| s.meta_reads.len()), 1);
    }

    // A server check without a usable answer (a server failure): nothing opened, the outcome
    // unknown, after one write.
    h.server.with(|s| {
        s.meta = Some(json!({ "console_origin": console }));
        s.meta_page = Some(502);
        s.reconnects.clear();
    });
    let unknown = h
        .manager
        .connector_reconnect(&reconnect(FAKE_CONNECTOR, RECONNECT_KEY))
        .await
        .unwrap_err();
    assert_eq!(unknown.code, "INTERNAL");
    assert_eq!(h.server.with(|s| s.reconnects.len()), 1);

    // A link no console origin could pass (http) never reads the server check.
    h.server.with(|s| {
        s.meta_page = None;
        s.meta_reads.clear();
        s.reconnect_link = Some("http://console.acme.example/x".into());
    });
    assert!(h
        .manager
        .connector_reconnect(&reconnect(FAKE_CONNECTOR, RECONNECT_KEY))
        .await
        .is_err());
    assert!(h.server.with(|s| s.meta_reads.is_empty()));

    // The advertised console origin: passed on, the server check read with no token.
    h.server.with(|s| s.reconnect_link = Some(link.clone()));
    h.server.with(|s| {
        s.meta = Some(json!({ "console_origin": console }));
        s.meta_reads.clear();
        s.reconnects.clear();
    });
    let answer = h
        .manager
        .connector_reconnect(&reconnect(FAKE_CONNECTOR, RECONNECT_KEY))
        .await
        .unwrap();
    assert_eq!(
        answer,
        json!({ "handoff_url": link, "expires_at": "2026-12-13T05:10:00.000Z" })
    );
    assert_eq!(h.server.with(|s| s.meta_reads.clone()), vec![false]);
    assert_eq!(h.server.with(|s| s.reconnects.len()), 1);

    // A link on the sign-in origin never reads the server check.
    h.server.with(|s| {
        s.reconnect_link = None;
        s.meta_reads.clear();
    });
    h.manager
        .connector_reconnect(&reconnect(FAKE_CONNECTOR, RECONNECT_KEY))
        .await
        .unwrap();
    assert!(h.server.with(|s| s.meta_reads.is_empty()));
}

#[test]
fn a_reconnect_request_with_an_unknown_or_missing_field_is_refused_by_its_argument_check() {
    let parse = |v: Value| serde_json::from_value::<ConnectorReconnectRequest>(v);
    let known = json!({ "workspaceId": "ws_acme", "connectorId": FAKE_CONNECTOR, "idempotencyKey": RECONNECT_KEY });
    assert!(parse(known).is_ok());
    for bad in [
        json!({ "workspaceId": "ws_acme", "connectorId": FAKE_CONNECTOR }),
        json!({ "workspaceId": "ws_acme", "idempotencyKey": RECONNECT_KEY }),
        json!({ "workspaceId": "ws_acme", "connectorId": FAKE_CONNECTOR, "idempotencyKey": RECONNECT_KEY, "body": {} }),
        json!({ "workspaceId": "ws_acme", "connectorId": FAKE_CONNECTOR, "idempotencyKey": 5 }),
    ] {
        assert!(parse(bad.clone()).is_err(), "{bad}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reconnect_keeps_the_servers_refusals_and_is_never_sent_again_by_the_host() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    // A member who may manage integrations but is not an owner or admin.
    h.server.with(|s| s.reconnect_admin = false);
    let denied = h
        .manager
        .connector_reconnect(&reconnect(FAKE_CONNECTOR, RECONNECT_KEY))
        .await
        .unwrap_err();
    assert_eq!(denied.code, "PERMISSION_DENIED");
    assert_eq!(
        denied.details,
        Some(json!({ "relay_code": "forbidden", "status": 403 }))
    );
    // A channel has nothing to reconnect here; another id names no connector.
    h.server.with(|s| s.reconnect_admin = true);
    let channel = h
        .manager
        .connector_reconnect(&reconnect(
            "channel_00000000-0000-4000-8000-000000000000",
            RECONNECT_KEY,
        ))
        .await
        .unwrap_err();
    assert_eq!(channel.code, "INVALID_REQUEST");
    let missing = h
        .manager
        .connector_reconnect(&reconnect(
            "mcp_00000000-0000-4000-8000-000000000000",
            RECONNECT_KEY,
        ))
        .await
        .unwrap_err();
    assert_eq!(missing.code, "NOT_FOUND");
    // The group switched off.
    h.server.with(|s| s.connectors_group_on = false);
    let off = h
        .manager
        .connector_reconnect(&reconnect(FAKE_CONNECTOR, RECONNECT_KEY))
        .await
        .unwrap_err();
    assert_eq!(off.code, "NOT_IMPLEMENTED");
    // A rate limit carries its wait, and the host does not send it again.
    h.server.with(|s| {
        s.connectors_group_on = true;
        s.rate_limited = true;
    });
    let calls = h.server.with(|s| s.calls.len());
    let limited = h
        .manager
        .connector_reconnect(&reconnect(FAKE_CONNECTOR, RECONNECT_KEY))
        .await
        .unwrap_err();
    assert_eq!(limited.code, "RATE_LIMITED");
    assert_eq!(limited.retry_after_ms, Some(7000));
    assert_eq!(h.server.with(|s| s.calls.len()), calls + 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_without_the_activity_and_connectors_scopes_keeps_everything_else() {
    // Both groups are off where the person signs in, so the server drops both scopes;
    // turning them on later does not add them to that sign-in.
    let h = Harness::new(Browser::Approve).await;
    h.server.with(|s| {
        s.activity_on = false;
        s.connectors_on = false;
    });
    h.sign_in().await;
    h.server.with(|s| {
        s.activity_on = true;
        s.connectors_on = true;
    });
    for refused in [
        h.manager.activity(&activity(), None).await,
        h.manager.connectors("ws_acme", None).await,
        h.manager.connector(&connector(FAKE_CONNECTOR), None).await,
        h.manager.installed(&installed("package"), None).await,
    ] {
        let refused = refused.unwrap_err();
        assert_eq!(refused.code, "PERMISSION_DENIED");
        assert_eq!(
            refused.details,
            Some(json!({ "relay_code": "scope_required", "status": 403 }))
        );
    }
    let agents = h.manager.agents("ws_acme", None).await.unwrap();
    assert_eq!(agents["agents"][0]["key"], json!("super-agent"));
    let documents = h
        .manager
        .knowledge_documents(&documents(None, None, None), None)
        .await
        .unwrap();
    assert_eq!(documents["documents"][0]["id"], json!(FAKE_DOCUMENT));
}

fn trace(id: &str) -> TraceRequest {
    TraceRequest {
        workspace_id: "ws_acme".into(),
        trace_id: id.into(),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_trace_read_names_one_trace_by_its_uuid_and_nothing_else() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let detail = h.manager.trace(&trace(FAKE_TRACE), None).await.unwrap();
    assert_eq!(detail["trace"]["id"], json!(FAKE_TRACE));
    assert_eq!(
        detail["trace"]["spans"][0]["hook"]["decision"],
        json!("allow")
    );
    // Any case is a valid id and goes out as given; the server reads it in lower case.
    let upper = FAKE_TRACE.to_uppercase();
    assert!(h.manager.trace(&trace(&upper), None).await.is_ok());
    let base = "/api/client/v1/workspaces/ws_acme/traces";
    assert_eq!(
        h.server.with(|s| s.inventory_reads.clone()),
        vec![format!("{base}/{FAKE_TRACE}"), format!("{base}/{upper}")]
    );

    // A value outside the server's shape never leaves the host. Nothing is trimmed, so
    // whitespace of any kind around the id, and a byte-order mark, are refused as the web
    // relay refuses them.
    let before = h.server.with(|s| s.calls.len());
    let spaced = [
        format!(" {FAKE_TRACE}"),
        format!("{FAKE_TRACE} "),
        format!("\u{3000}{FAKE_TRACE}"),
        format!("\u{FEFF}{FAKE_TRACE}"),
        format!("{FAKE_TRACE}\n"),
        format!("{FAKE_TRACE}x"),
        format!("{FAKE_TRACE}/spans"),
        format!("tr_{FAKE_TRACE}"),
        format!("../{FAKE_TRACE}"),
        FAKE_TRACE.replacen('-', "%2D", 1),
    ];
    let mut bad: Vec<&str> = vec!["", "not-a-uuid", "../agents"];
    bad.extend(spaced.iter().map(String::as_str));
    for bad in bad {
        assert_eq!(
            code(h.manager.trace(&trace(bad), None).await),
            "INVALID_REQUEST",
            "{bad:?}"
        );
    }
    let elsewhere = TraceRequest {
        workspace_id: "../x".into(),
        ..trace(FAKE_TRACE)
    };
    assert_eq!(
        code(h.manager.trace(&elsewhere, None).await),
        "INVALID_REQUEST"
    );
    assert_eq!(h.server.with(|s| s.calls.len()), before);
}

#[test]
fn a_trace_request_with_an_unknown_or_missing_field_is_refused_by_its_argument_check() {
    let known = json!({ "workspaceId": "ws_acme", "traceId": FAKE_TRACE });
    assert!(serde_json::from_value::<TraceRequest>(known).is_ok());
    for refused in [
        json!({ "workspaceId": "ws_acme" }),
        json!({ "workspaceId": "ws_acme", "traceId": FAKE_TRACE, "spans": true }),
        json!({ "workspaceId": "ws_acme", "traceId": 5 }),
    ] {
        assert!(
            serde_json::from_value::<TraceRequest>(refused.clone()).is_err(),
            "{refused}"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_trace_read_keeps_the_servers_refusals() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    // A trace that does not exist or is not this member's: `not_found`, as the server says.
    let missing = h
        .manager
        .trace(&trace("00000000-0000-4000-8000-000000000000"), None)
        .await
        .unwrap_err();
    assert_eq!(missing.code, "NOT_FOUND");
    assert_eq!(
        missing.details,
        Some(json!({ "relay_code": "not_found", "status": 404 }))
    );
    // A member who may read the feed but not open traces: the trace read is denied alone.
    h.server.with(|s| s.trace_reader = false);
    let denied = h.manager.trace(&trace(FAKE_TRACE), None).await.unwrap_err();
    assert_eq!(denied.code, "PERMISSION_DENIED");
    assert_eq!(
        denied.details,
        Some(json!({ "relay_code": "forbidden", "status": 403 }))
    );
    assert!(h.manager.activity(&activity(), None).await.is_ok());
    // Only the activity group switched off: the trace read answers `client_unavailable`,
    // while the other groups of the same sign-in keep answering.
    h.server.with(|s| {
        s.trace_reader = true;
        s.activity_group_on = false;
    });
    let off = h.manager.trace(&trace(FAKE_TRACE), None).await.unwrap_err();
    assert_eq!(off.code, "NOT_IMPLEMENTED");
    assert_eq!(
        off.details,
        Some(json!({ "relay_code": "client_unavailable", "status": 404 }))
    );
    assert!(h.manager.connectors("ws_acme", None).await.is_ok());
    let agents = h.manager.agents("ws_acme", None).await.unwrap();
    assert_eq!(agents["agents"][0]["key"], json!("super-agent"));
    assert!(h.manager.usage_quota("ws_acme", None).await.is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_without_the_activity_scope_cannot_open_a_trace() {
    let h = Harness::new(Browser::Approve).await;
    h.server.with(|s| s.activity_on = false);
    h.sign_in().await;
    h.server.with(|s| s.activity_on = true);
    let refused = h.manager.trace(&trace(FAKE_TRACE), None).await.unwrap_err();
    assert_eq!(refused.code, "PERMISSION_DENIED");
    assert_eq!(
        refused.details,
        Some(json!({ "relay_code": "scope_required", "status": 403 }))
    );
    assert!(h.manager.connectors("ws_acme", None).await.is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_run_status_read_names_one_session_by_its_encoded_key() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let ask = |key: &str| RunStatusRequest {
        workspace_id: "ws_acme".into(),
        session_key: key.into(),
    };
    let key = "agent:super-agent:app:direct:u_1-1";
    let idle = h.manager.run_status(&ask(key), None).await.unwrap();
    assert_eq!(idle, json!({ "running": false, "run_id": null }));
    h.server.with(|s| s.run_in_progress = true);
    let running = h.manager.run_status(&ask(key), None).await.unwrap();
    assert_eq!(running, json!({ "running": true, "run_id": "run_1" }));
    let encoded =
        "/api/client/v1/workspaces/ws_acme/sessions/agent%3Asuper-agent%3Aapp%3Adirect%3Au_1-1/status";
    let reads = h
        .server
        .with(|s| s.calls.iter().filter(|(route, _)| route == encoded).count());
    assert_eq!(reads, 2);
    // The server's 404 answers keep their relay codes; the app reads both as off for that conversation.
    let old = h.manager.run_status(&ask("old"), None).await.unwrap_err();
    assert_eq!(
        old.details,
        Some(json!({ "relay_code": "unsupported", "status": 404 }))
    );
    let other = h
        .manager
        .run_status(&ask("someone-else"), None)
        .await
        .unwrap_err();
    assert_eq!(
        other.details,
        Some(json!({ "relay_code": "not_found", "status": 404 }))
    );
    // A key that could name another path never leaves the host.
    let before = h.server.with(|s| s.calls.len());
    let long = "k".repeat(513);
    for bad in [
        "",
        ".",
        "..",
        "a/b",
        "a\\b",
        "a\nb",
        "a\u{7f}b",
        "a\u{85}b",
        "a%",
        "a%2",
        "a%zz",
        long.as_str(),
    ] {
        assert_eq!(
            code(h.manager.run_status(&ask(bad), None).await),
            "INVALID_REQUEST",
            "{bad:?}"
        );
    }
    let bad_workspace = RunStatusRequest {
        workspace_id: "../x".into(),
        session_key: key.into(),
    };
    assert_eq!(
        code(h.manager.run_status(&bad_workspace, None).await),
        "INVALID_REQUEST"
    );
    assert_eq!(h.server.with(|s| s.calls.len()), before);
    assert_eq!(
        super::session::session_key_segment("a b~.\u{e9}").unwrap(),
        "a%20b~.%C3%A9"
    );
    // A `%` that begins a valid escape is part of the key, and is itself encoded.
    assert_eq!(
        super::session::session_key_segment("a%41").unwrap(),
        "a%2541"
    );
    assert_eq!(
        super::session::session_key_segment("!'()*").unwrap(),
        "%21%27%28%29%2A"
    );
    // Characters, not bytes, count towards the 512.
    assert!(super::session::session_key_segment(&"\u{1F600}".repeat(512)).is_ok());
    assert!(super::session::session_key_segment(&"\u{1F600}".repeat(513)).is_err());
    assert_eq!(
        super::session::session_key_segment(&"k".repeat(512)).unwrap(),
        "k".repeat(512)
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn send_history_and_stop_take_a_session_key_under_the_same_rule_as_the_status_read() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    // A key of 300 characters, longer than the old 256-byte cap, is read and stopped alike.
    let long = "k".repeat(300);
    let history = HistoryRequest {
        workspace_id: "ws_acme".into(),
        session_key: long.clone(),
        cursor: None,
        limit: None,
    };
    let read = h.manager.history(&history, None).await.unwrap();
    // No signed file token reaches the WebView; everything else is as the server wrote it.
    assert!(!read.to_string().contains("ft="), "{read}");
    assert_eq!(
        read["messages"][0]["content"],
        "[r](/v1/files/app/u1/r.txt?dl=1)"
    );
    assert_eq!(
        read["messages"][0]["media_refs"][0]["path"],
        "/v1/files/app/u1/r.txt"
    );
    assert_eq!(
        read["messages"][0]["media_refs"][0]["size"],
        9_007_199_254_740_993u64
    );
    let stop = AbortRequest {
        workspace_id: "ws_acme".into(),
        session_key: long,
        run_id: None,
        agent_key: None,
    };
    assert!(h.manager.abort(&stop).await.is_ok());
    for bad in ["a/b", "..", "a%zz", &"k".repeat(513)] {
        let history = HistoryRequest {
            workspace_id: "ws_acme".into(),
            session_key: bad.to_string(),
            cursor: None,
            limit: None,
        };
        assert_eq!(
            code(h.manager.history(&history, None).await),
            "INVALID_REQUEST",
            "{bad:?}"
        );
        let stop = AbortRequest {
            workspace_id: "ws_acme".into(),
            session_key: bad.to_string(),
            run_id: None,
            agent_key: None,
        };
        assert_eq!(
            code(h.manager.abort(&stop).await),
            "INVALID_REQUEST",
            "{bad:?}"
        );
        let send = StreamRequest {
            session_key: Some(bad.to_string()),
            ..chat()
        };
        assert_eq!(
            code(
                h.manager
                    .stream(&send, &mut |_| {})
                    .await
                    .map(|()| Value::Null)
            ),
            "INVALID_REQUEST",
            "{bad:?}"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn relay_errors_keep_the_client_error_codes() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    assert_eq!(
        code(h.manager.agents("../x", None).await),
        "INVALID_REQUEST"
    );

    h.server.with(|s| s.gateway_on = false);
    assert_eq!(
        code(h.manager.agents("ws_acme", None).await),
        "NOT_IMPLEMENTED"
    );
    h.server.with(|s| s.suspended = true);
    assert_eq!(
        code(h.manager.workspaces(None).await),
        "TENANT_ACCESS_REVOKED"
    );
    assert!(
        matches!(h.manager.session(), SessionView::SignedIn { .. }),
        "a refusal is not a sign-out"
    );
    h.server.with(|s| {
        s.suspended = false;
        s.rate_limited = true;
    });
    let limited = h.manager.workspaces(None).await.unwrap_err();
    assert_eq!(
        (limited.code, limited.retry_after_ms),
        ("RATE_LIMITED", Some(7000))
    );

    h.server.with(|s| {
        s.rate_limited = false;
        s.gateway_on = true;
        s.run_in_progress = true;
    });
    let mut frames = Vec::new();
    let busy = h
        .manager
        .stream(&chat(), &mut |f| frames.push(f))
        .await
        .unwrap_err();
    assert_eq!(busy.code, "SESSION_CONFLICT");
}

fn chat() -> StreamRequest {
    StreamRequest {
        workspace_id: "ws_acme".into(),
        message: "hi".into(),
        agent_key: Some("super-agent".into()),
        session_key: None,
        media: None,
        setup_action_id: None,
    }
}

fn events(frames: &[StreamFrame]) -> Vec<&str> {
    frames.iter().map(|f| f.event.as_str()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn streams_a_chat_turn_and_retries_only_a_refused_token() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    h.server.with(|s| s.expire_access_tokens());
    let mut frames = Vec::new();
    h.manager
        .stream(&chat(), &mut |f| frames.push(f))
        .await
        .unwrap();
    assert_eq!(
        events(&frames),
        ["chat.started", "message.delta", "message.completed"]
    );
    assert_eq!(frames[1].data, json!({ "text": "Xin chào" }));
    // The 401 came before the turn was accepted, so it was sent once.
    let bodies = h.server.with(|s| s.stream_bodies.clone());
    assert_eq!(
        bodies,
        vec![json!({ "message": "hi", "agent_key": "super-agent" })]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_names_its_files_and_a_plain_turn_names_none() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let file = MediaRef {
        path: "/uploads/u1/notes.txt".into(),
        filename: "notes.txt".into(),
        mime_type: Some("text/plain".into()),
    };
    let with_file = StreamRequest {
        media: Some(vec![file]),
        ..chat()
    };
    let empty = StreamRequest {
        media: Some(Vec::new()),
        ..chat()
    };
    h.manager.stream(&with_file, &mut |_| {}).await.unwrap();
    h.manager.stream(&empty, &mut |_| {}).await.unwrap();
    let too_many = StreamRequest {
        media: Some(vec![
            MediaRef {
                path: "/a".into(),
                filename: "a".into(),
                mime_type: None,
            };
            11
        ]),
        ..chat()
    };
    let refused = h.manager.stream(&too_many, &mut |_| {}).await.unwrap_err();
    assert_eq!(refused.code, "INVALID_REQUEST");
    let bodies = h.server.with(|s| s.stream_bodies.clone());
    assert_eq!(
        bodies,
        vec![
            json!({ "message": "hi", "agent_key": "super-agent", "media": [
                { "path": "/uploads/u1/notes.txt", "filename": "notes.txt", "mime_type": "text/plain" }
            ] }),
            json!({ "message": "hi", "agent_key": "super-agent" }),
        ]
    );
}

fn upload_meta() -> UploadMeta {
    UploadMeta {
        workspace_id: "ws_acme".into(),
        file_name: "notes.txt".into(),
        request_id: "upload-1".into(),
        progress: "__CHANNEL__:1".into(),
        mime_type: "text/plain".into(),
    }
}

/// The one part of a stored upload: its header lines and its content.
fn upload_part(body: &str) -> (&str, &str) {
    let start = body.find("Content-Disposition").expect("a part");
    let (head, rest) = body[start..].split_once("\r\n\r\n").expect("part headers");
    let content = rest.rsplit_once("\r\n--").map_or(rest, |(c, _)| c);
    (head, content)
}

#[tokio::test(flavor = "multi_thread")]
async fn uploads_a_file_as_one_form_part_and_reports_its_bytes() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    h.server.with(|s| s.expire_access_tokens());
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let log = seen.clone();
    let progress: Progress = Arc::new(move |sent, total| log.lock().unwrap().push((sent, total)));
    // Several chunks, so progress moves more than once and restarts with the second attempt.
    let text = "hello from the desktop ".repeat(10_000);
    let total = text.len() as u64;
    let stored = h
        .manager
        .upload(&upload_meta(), Bytes::from(text.clone()), progress)
        .await
        .unwrap();
    assert_eq!(
        stored,
        json!({ "path": "/uploads/u1/notes.txt", "filename": "notes.txt", "mime_type": "text/plain" })
    );
    // The refused token's request stored nothing; the same bytes went again with a fresh one.
    let uploads = h.server.with(|s| s.uploads.clone());
    assert_eq!(uploads.len(), 1);
    let (content_type, body) = &uploads[0];
    assert!(content_type.starts_with("multipart/form-data; boundary="));
    let (head, content) = upload_part(body);
    assert!(head.contains("name=\"file\"; filename=\"notes.txt\""));
    assert!(head.contains("Content-Type: text/plain"));
    assert_eq!(content, text);
    assert_eq!(body.matches("Content-Disposition").count(), 1);
    let seen = seen.lock().unwrap().clone();
    assert!(seen.iter().all(|&(_, t)| t == total));
    assert_eq!(seen.last(), Some(&(total, total)));
    // Each attempt counts from nothing: the refused one, then the one stored.
    assert_eq!(
        seen.iter().filter(|&&(sent, _)| sent == 0).count(),
        2,
        "{seen:?}"
    );
    let second = seen.iter().rposition(|&(sent, _)| sent == 0).unwrap();
    assert!(
        seen[second..].windows(2).all(|w| w[0].0 < w[1].0),
        "{seen:?}"
    );
    assert!(
        seen[second..].len() > 3,
        "progress moves chunk by chunk: {seen:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_keeps_its_own_name_and_type_on_the_wire() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let quiet: Progress = Arc::new(|_, _| {});
    let meta = parse_upload_meta(
        "workspace=ws_acme&name=B%C3%A1o%20c%C3%A1o%20%22Q4%22.pdf&request=upload-2&progress=__CHANNEL__%3A2",
    )
    .unwrap();
    h.manager
        .upload(&meta, Bytes::from_static(b"%PDF-1.7"), quiet)
        .await
        .unwrap();
    let (_, body) = h.server.with(|s| s.uploads[0].clone());
    let (head, content) = upload_part(&body);
    // UTF-8 as browsers write it, with the quotes escaped.
    assert!(
        head.contains("filename=\"Báo cáo \\\"Q4\\\".pdf\""),
        "{head}"
    );
    assert!(head.contains("Content-Type: application/pdf"), "{head}");
    assert_eq!(content, "%PDF-1.7");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_upload_outside_the_bounds_never_leaves() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let quiet: Progress = Arc::new(|_, _| {});
    let empty = h
        .manager
        .upload(&upload_meta(), Bytes::new(), quiet.clone())
        .await
        .unwrap_err();
    assert_eq!(empty.code, "INVALID_REQUEST");
    let large = Bytes::from(vec![0u8; MAX_MEDIA_BYTES + 1]);
    let too_large = h
        .manager
        .upload(&upload_meta(), large, quiet.clone())
        .await
        .unwrap_err();
    assert_eq!(too_large.code, "INVALID_REQUEST");
    let elsewhere = UploadMeta {
        workspace_id: "../ws_other".into(),
        ..upload_meta()
    };
    let refused = h
        .manager
        .upload(&elsewhere, Bytes::from_static(b"x"), quiet)
        .await
        .unwrap_err();
    assert_eq!(refused.code, "INVALID_REQUEST");
    assert!(h.server.with(|s| s.uploads.is_empty()));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stream_ends_when_the_gateway_switches_off() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    h.server.with(|s| s.hold_stream = true);
    let server = h.server.clone();
    let mut frames = Vec::new();
    h.manager
        .stream(&chat(), &mut |f| {
            if f.event == "chat.started" {
                server.with(|s| s.gateway_on = false);
            }
            frames.push(f);
        })
        .await
        .unwrap();
    assert_eq!(events(&frames), ["chat.started", "chat.stopped"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stream_stops_forwarding_when_the_session_changes() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    h.server.with(|s| s.hold_stream = true);
    let (manager, server) = (h.manager.clone(), h.server.clone());
    let mut frames = Vec::new();
    let error = h
        .manager
        .stream(&chat(), &mut |f| {
            if f.event == "chat.started" {
                let (manager, server, id) = (manager.clone(), server.clone(), account.id.clone());
                tokio::spawn(async move {
                    manager.sign_out(&id).await.unwrap();
                    server.release.notify_one();
                });
            }
            frames.push(f);
        })
        .await
        .unwrap_err();
    // Cut off, never reported as a turn that ended.
    assert_eq!(error.code, "UNAUTHENTICATED");
    assert_eq!(events(&frames), ["chat.started"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stream_cut_off_by_an_account_switch_fails() {
    let (h, _, minh) = lan_then_minh().await;
    h.server.with(|s| s.hold_stream = true);
    let (manager, server) = (h.manager.clone(), h.server.clone());
    let mut frames = Vec::new();
    let error = h
        .manager
        .stream(&chat(), &mut |f| {
            if f.event == "chat.started" {
                let (manager, server, id) = (manager.clone(), server.clone(), minh.id.clone());
                tokio::spawn(async move {
                    manager.switch_to(&id).await.unwrap();
                    server.release.notify_one();
                });
            }
            frames.push(f);
        })
        .await
        .unwrap_err();
    assert_eq!(error.code, "ACCOUNT_CHANGED");
    assert_eq!(events(&frames), ["chat.started"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn no_token_reaches_what_the_webview_sees() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    let mut seen = vec![serde_json::to_string(&account).unwrap()];
    seen.push(serde_json::to_string(&h.manager.accounts().await.unwrap()).unwrap());
    seen.push(
        serde_json::to_string(&h.manager.discover("", "self-hosted").await.unwrap()).unwrap(),
    );
    h.server.with(|s| s.expire_access_tokens());
    seen.push(h.manager.workspaces(None).await.unwrap().to_string());
    let mut frames = Vec::new();
    h.manager
        .stream(&chat(), &mut |f| frames.push(f))
        .await
        .unwrap();
    seen.push(serde_json::to_string(&frames).unwrap());
    h.server.with(|s| s.revoke_all());
    seen.push(serde_json::to_string(&h.manager.workspaces(None).await.unwrap_err()).unwrap());
    for event in h.events.lock().unwrap().iter() {
        seen.push(serde_json::to_string(event).unwrap());
    }
    seen.push(serde_json::to_string(&h.manager.snapshot()).unwrap());
    for text in &seen {
        for prefix in ["dfa_", "dfr_", "dfc_"] {
            assert!(!text.contains(prefix), "{prefix} leaked into {text}");
        }
    }
    // The device keeps refresh tokens only: never an access token or a code.
    let stored = h.store.dump();
    assert!(!stored.contains("dfa_") && !stored.contains("dfc_"));
}

/// Two stored accounts, lan active, with the server's request log cleared.
async fn lan_then_minh() -> (Harness, AccountView, AccountView) {
    let h = Harness::new(Browser::Approve).await;
    let lan = h.sign_in().await;
    h.server.with(|s| s.user = "minh".into());
    let minh = h.sign_in().await;
    h.manager.switch_to(&lan.id).await.unwrap();
    h.server.with(|s| s.calls.clear());
    (h, lan, minh)
}

/// The people each request to `route` ran as.
fn ran_as(h: &Harness, route: &str) -> Vec<String> {
    h.server.with(|s| {
        s.calls
            .iter()
            .filter(|(r, _)| r == route)
            .map(|(_, user)| user.clone())
            .collect()
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn a_relay_retry_never_runs_as_the_account_switched_to() {
    let (h, _, minh) = lan_then_minh().await;
    // The first attempt is held, the person switches, then the server refuses the token.
    h.server.with(|s| s.hold_once = Some(401));
    let manager = h.manager.clone();
    let call = tokio::spawn(async move { manager.workspaces(None).await });
    h.server.arrived.notified().await;
    h.manager.switch_to(&minh.id).await.unwrap();
    h.server.proceed.notify_one();
    let error = call.await.unwrap().unwrap_err();
    assert_eq!(error.code, "ACCOUNT_CHANGED");
    assert_eq!(
        error.details,
        Some(json!({ "relay_code": "account_changed" }))
    );
    assert_eq!(ran_as(&h, "/api/client/v1/workspaces"), ["lan"]);
    assert!(matches!(h.manager.session(), SessionView::SignedIn { account } if account == minh));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answer_for_the_previous_account_is_not_handed_back() {
    let (h, _, minh) = lan_then_minh().await;
    h.server.with(|s| s.hold_once = Some(200));
    let manager = h.manager.clone();
    let call = tokio::spawn(async move { manager.agents("ws_acme", None).await });
    h.server.arrived.notified().await;
    h.manager.switch_to(&minh.id).await.unwrap();
    h.server.proceed.notify_one();
    assert_eq!(code(call.await.unwrap()), "ACCOUNT_CHANGED");
    assert_eq!(
        ran_as(&h, "/api/client/v1/workspaces/ws_acme/agents"),
        ["lan"]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_turn_is_never_resent_as_the_account_switched_to() {
    let (h, _, minh) = lan_then_minh().await;
    h.server.with(|s| s.hold_once = Some(401));
    let manager = h.manager.clone();
    let turn = tokio::spawn(async move {
        let mut frames = Vec::new();
        let outcome = manager.stream(&chat(), &mut |f| frames.push(f)).await;
        (outcome, frames)
    });
    h.server.arrived.notified().await;
    h.manager.switch_to(&minh.id).await.unwrap();
    h.server.proceed.notify_one();
    let (outcome, frames) = turn.await.unwrap();
    assert_eq!(outcome.unwrap_err().code, "ACCOUNT_CHANGED");
    assert!(frames.is_empty());
    assert!(
        h.server.with(|s| s.stream_bodies.is_empty()),
        "the turn was sent"
    );
    assert_eq!(
        ran_as(&h, "/api/client/v1/workspaces/ws_acme/chat/stream"),
        ["lan"]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn sign_out_ends_the_session_while_the_secure_store_is_unavailable() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    h.store.broken.store(true, Ordering::SeqCst);
    h.manager.sign_out(&account.id).await.unwrap();
    let pending = SessionView::SignedOut {
        notice: Some(SignedOutNotice::LocalCopyPending),
    };
    assert_eq!(h.manager.session(), pending);
    assert_eq!(h.last_event(), Some(pending));
    // Revoked with the token the app held in memory.
    assert_eq!(h.server.with(|s| s.live_families()), 0);
    assert_eq!(code(h.manager.workspaces(None).await), "UNAUTHENTICATED");
    assert_eq!(h.stored_tokens(), 1, "the store refused the deletion");

    // The store answers again: the copy is deleted and the notice goes away.
    h.store.broken.store(false, Ordering::SeqCst);
    assert!(h.manager.accounts().await.unwrap().is_empty());
    assert_eq!(h.stored_tokens(), 0);
    assert_eq!(h.manager.session(), SessionView::SIGNED_OUT);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_out_never_comes_back_after_a_restart() {
    // Offline and the store locked at sign-out: neither the revoke nor the deletion
    // happened, so only the tombstone stands between the stored copy and a restore.
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    h.server.with(|s| s.drop_revoke = true);
    h.store.broken.store(true, Ordering::SeqCst);
    h.manager.sign_out(&account.id).await.unwrap();
    assert_eq!(
        h.manager.session(),
        SessionView::SignedOut {
            notice: Some(SignedOutNotice::LocalCopyPending)
        }
    );
    assert_eq!(h.server.with(|s| s.live_families()), 1);
    // The tombstone holds the account id, the random sign-in id and a time, nothing else.
    let tombstone = std::fs::read_to_string(&h.tombstones).unwrap();
    assert!(tombstone.contains(&account.id));
    for private in ["dfr_", "dfa_", "lan", "acme"] {
        assert!(!tombstone.contains(private), "{private} in {tombstone}");
    }

    // Restart with the store still locked and the server still unreachable.
    let next = h.restart();
    next.manager.restore().await;
    next.manager.confirm().await;
    assert_eq!(next.manager.session(), SessionView::SIGNED_OUT);
    assert!(
        h.tombstones.exists(),
        "cleared before the deletion succeeded"
    );

    // Restart with the store readable, still offline: never restored; the copy is
    // deleted and the tombstone cleared.
    h.store.broken.store(false, Ordering::SeqCst);
    let next = h.restart();
    next.manager.restore().await;
    assert_eq!(next.manager.session(), SessionView::SIGNED_OUT);
    assert!(
        next.events.lock().unwrap().is_empty(),
        "nothing was restored"
    );
    next.manager.confirm().await;
    assert_eq!(next.manager.session(), SessionView::SIGNED_OUT);
    assert_eq!(h.stored_tokens(), 0);
    assert!(!h.tombstones.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_next_start_revokes_and_deletes_a_marked_account() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    h.server.with(|s| s.drop_revoke = true);
    h.store.broken.store(true, Ordering::SeqCst);
    h.manager.sign_out(&account.id).await.unwrap();
    assert_eq!(h.server.with(|s| s.live_families()), 1);

    // The store and the server answer again at the next start.
    h.store.broken.store(false, Ordering::SeqCst);
    h.server.with(|s| s.drop_revoke = false);
    let next = h.restart();
    next.manager.restore().await;
    next.manager.confirm().await;
    assert_eq!(next.manager.session(), SessionView::SIGNED_OUT);
    // The stored token was used only to revoke.
    assert_eq!(h.server.with(|s| s.live_families()), 0);
    assert_eq!(h.server.with(|s| s.refresh_calls), 0);
    assert_eq!(h.stored_tokens(), 0);
    assert!(!h.tombstones.exists());
    assert!(next.manager.accounts().await.unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn sign_out_says_so_when_the_device_may_still_hold_the_sign_in() {
    let blocker = test_path();
    std::fs::create_dir_all(blocker.parent().unwrap()).unwrap();
    std::fs::write(&blocker, "a file where the app data directory should be").unwrap();
    let h = Harness::build_with(
        FakeServer::start().await,
        MemoryStore::default(),
        Browser::Approve,
        Duration::from_secs(10),
        blocker.join("signed-out-accounts.json"),
        false,
    );
    let account = h.sign_in().await;
    h.store.broken.store(true, Ordering::SeqCst);
    h.manager.sign_out(&account.id).await.unwrap();
    assert_eq!(
        h.manager.session(),
        SessionView::SignedOut {
            notice: Some(SignedOutNotice::LocalCopyKept)
        }
    );
    // Still hidden and unusable in this run; revoked with the token held in memory.
    assert_eq!(code(h.manager.workspaces(None).await), "UNAUTHENTICATED");
    assert_eq!(h.server.with(|s| s.live_families()), 0);
    std::fs::remove_file(blocker).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_damaged_tombstone_file_is_explained_repaired_and_recovered_from() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    std::fs::create_dir_all(h.tombstones.parent().unwrap()).unwrap();
    std::fs::write(&h.tombstones, "damaged").unwrap();

    // Which accounts were signed out is unknown: none is restored, each is marked, the
    // file is rewritten, and the person is told why.
    let next = h.restart_with(Browser::Approve);
    next.manager.restore().await;
    assert_eq!(
        next.manager.session(),
        SessionView::SignedOut {
            notice: Some(SignedOutNotice::RecordUnreadable)
        }
    );
    let rewritten = std::fs::read_to_string(&h.tombstones).unwrap();
    assert!(rewritten.contains(&account.id), "{rewritten}");
    next.manager.confirm().await;
    assert_eq!(h.stored_tokens(), 0);
    assert_eq!(h.server.with(|s| s.live_families()), 0);
    assert!(!h.tombstones.exists());

    // Signing in again works, and the start after that restores it.
    let again = next.sign_in().await;
    let third = h.restart();
    third.manager.restore().await;
    third.manager.confirm().await;
    assert_eq!(
        third.manager.session(),
        SessionView::SignedIn { account: again }
    );
}

/// Set every tombstone's sign-out time, as a clock that moved would have written it.
fn set_signed_out_at(path: &std::path::Path, since: u64) {
    let mut file: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    for entry in file["accounts"].as_array_mut().unwrap() {
        entry["since"] = json!(since);
    }
    std::fs::write(path, file.to_string()).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_out_holds_when_the_clock_read_earlier_than_at_sign_in() {
    for revoke_fails in [true, false] {
        for restart_first in [true, false] {
            let h = Harness::new(Browser::Approve).await;
            let account = h.sign_in().await;
            h.server.with(|s| s.drop_revoke = revoke_fails);
            h.store.broken.store(true, Ordering::SeqCst);
            h.manager.sign_out(&account.id).await.unwrap();
            // The clock was set back between the sign-in and the sign-out.
            set_signed_out_at(&h.tombstones, 0);
            h.store.broken.store(false, Ordering::SeqCst);

            let case = format!("revoke fails: {revoke_fails}, restart: {restart_first}");
            let manager = if restart_first {
                let next = h.restart();
                next.manager.restore().await;
                assert_eq!(next.manager.session(), SessionView::SIGNED_OUT, "{case}");
                next.manager
            } else {
                h.manager.clone()
            };
            assert!(manager.accounts().await.unwrap().is_empty(), "{case}");
            assert_eq!(h.stored_tokens(), 0, "{case}");
            assert!(!h.tombstones.exists(), "{case}");
            let next = h.restart();
            next.manager.restore().await;
            assert_eq!(next.manager.session(), SessionView::SIGNED_OUT, "{case}");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_sign_in_survives_a_clock_set_back_after_the_sign_out() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    h.store.broken.store(true, Ordering::SeqCst);
    h.manager.sign_out(&account.id).await.unwrap();
    // The sign-out reads later than any sign-in that follows.
    set_signed_out_at(&h.tombstones, u64::MAX);
    let stale = std::fs::read_to_string(&h.tombstones).unwrap();
    h.store.broken.store(false, Ordering::SeqCst);

    let again = h.sign_in().await;
    // Suppose the file could not be rewritten at that sign-in (held open): it still
    // names the account, with a sign-out time after the new sign-in.
    std::fs::write(&h.tombstones, &stale).unwrap();
    let next = h.restart();
    next.manager.restore().await;
    next.manager.confirm().await;
    assert_eq!(
        next.manager.session(),
        SessionView::SignedIn { account: again }
    );
    assert_eq!(h.stored_tokens(), 1);
    assert_eq!(h.server.with(|s| s.live_families()), 1);
    assert!(!h.tombstones.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn recovery_never_marks_a_sign_in_made_while_the_store_could_not_list_accounts() {
    let h = Harness::new(Browser::Approve).await;
    let earlier = h.sign_in().await;
    std::fs::create_dir_all(h.tombstones.parent().unwrap()).unwrap();
    std::fs::write(&h.tombstones, "damaged").unwrap();

    // The record is damaged and the store cannot list accounts at start, so recovery
    // waits for the store.
    h.store.broken.store(true, Ordering::SeqCst);
    let next = h.restart_with(Browser::Approve);
    next.manager.restore().await;
    h.store.broken.store(false, Ordering::SeqCst);

    // The store fails briefly again while the person signs in to another account: the
    // check before the browser opens passes, then the account list fails at both points
    // recovery tries it, and storing the new sign-in works.
    h.server.with(|s| s.user = "minh".into());
    h.store.script.lock().unwrap().extend([true, false, false]);
    let fresh = next.sign_in().await;
    assert!(h.store.script.lock().unwrap().is_empty());
    assert_eq!(std::fs::read_to_string(&h.tombstones).unwrap(), "damaged");
    assert_ne!(fresh.id, earlier.id);

    // Recovery runs at the next store access: it ends the sign-in stored before this
    // run and leaves the one made in it alone.
    assert_eq!(
        next.manager.accounts().await.unwrap(),
        std::slice::from_ref(&fresh)
    );
    assert_eq!(
        next.manager.session(),
        SessionView::SignedIn {
            account: fresh.clone()
        }
    );
    assert_eq!(h.stored_tokens(), 1);
    assert_eq!(h.server.with(|s| s.live_families()), 1);
    assert!(next.manager.workspaces(None).await.is_ok());
    let after = h.restart();
    after.manager.restore().await;
    assert_eq!(
        after.manager.session(),
        SessionView::SignedIn { account: fresh }
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_damaged_record_that_cannot_be_rewritten_never_ends_a_fresh_sign_in() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    std::fs::create_dir_all(h.tombstones.parent().unwrap()).unwrap();
    std::fs::write(&h.tombstones, "damaged").unwrap();
    // No rewrite can land: the temporary file's place is taken.
    let blocker = h.tombstones.with_extension("json.tmp");
    std::fs::create_dir_all(&blocker).unwrap();

    let next = h.restart_with(Browser::Approve);
    next.manager.restore().await;
    assert_eq!(
        next.manager.session(),
        SessionView::SignedOut {
            notice: Some(SignedOutNotice::RecordUnreadable)
        }
    );
    next.manager.confirm().await;
    assert_eq!(h.stored_tokens(), 0);
    assert_eq!(h.server.with(|s| s.live_families()), 0);

    // Signing in again holds, however often the store is used afterwards.
    let again = next.sign_in().await;
    next.manager.accounts().await.unwrap();
    next.manager.confirm().await;
    assert_eq!(
        next.manager.accounts().await.unwrap(),
        std::slice::from_ref(&again)
    );
    assert_eq!(
        next.manager.session(),
        SessionView::SignedIn {
            account: again.clone()
        }
    );
    assert_eq!(h.stored_tokens(), 1);
    assert_eq!(h.server.with(|s| s.live_families()), 1);
    std::fs::remove_dir(&blocker).unwrap();
    let third = h.restart();
    third.manager.restore().await;
    assert_eq!(
        third.manager.session(),
        SessionView::SignedIn { account: again }
    );
}

/// Restart with the tombstone file impossible to open, check that nothing is signed out
/// or offered, then make it readable with `release` and check everything is back.
async fn check_a_record_that_cannot_be_opened(
    h: &Harness,
    lan: &AccountView,
    minh: &AccountView,
    release: impl FnOnce(),
) {
    let next = h.restart();
    next.manager.restore().await;
    assert_eq!(
        next.manager.session(),
        SessionView::SignedOut {
            notice: Some(SignedOutNotice::RecordUnavailable)
        }
    );
    next.manager.confirm().await;
    // Nothing revoked, nothing deleted, nothing offered or reachable meanwhile.
    assert_eq!(h.stored_tokens(), 2);
    assert_eq!(h.server.with(|s| s.live_families()), 2);
    assert!(next.manager.accounts().await.unwrap().is_empty());
    assert!(next.manager.switch_to(&lan.id).await.is_err());
    assert_eq!(h.stored_tokens(), 2);

    // Read again at the next store access: the accounts are back. The notice stays, as
    // it still explains why nobody was signed back in.
    release();
    let listed = next.manager.accounts().await.unwrap();
    assert_eq!(listed.len(), 2, "{listed:?}");
    assert_eq!(
        next.manager.session(),
        SessionView::SignedOut {
            notice: Some(SignedOutNotice::RecordUnavailable)
        }
    );
    assert_eq!(next.manager.switch_to(&lan.id).await.unwrap(), *lan);
    let after = h.restart();
    after.manager.restore().await;
    assert_eq!(
        after.manager.session(),
        SessionView::SignedIn {
            account: lan.clone()
        }
    );
    assert_ne!(lan.id, minh.id);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_record_that_cannot_be_opened_signs_nothing_out() {
    let (h, lan, minh) = lan_then_minh().await;
    // A directory in its place: it cannot be opened as a file, on every platform.
    std::fs::create_dir_all(&h.tombstones).unwrap();
    let path = h.tombstones.clone();
    check_a_record_that_cannot_be_opened(&h, &lan, &minh, || std::fs::remove_dir(&path).unwrap())
        .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_while_the_record_cannot_be_opened_is_used_normally() {
    let (h, lan, minh) = lan_then_minh().await;
    std::fs::create_dir_all(&h.tombstones).unwrap();
    let next = h.restart_with(Browser::Approve);
    next.manager.restore().await;

    // Only the sign-in made in this run is offered; the earlier ones stay withheld.
    let fresh = next.sign_in().await;
    assert_eq!(fresh.id, minh.id);
    assert_eq!(
        next.manager.accounts().await.unwrap(),
        std::slice::from_ref(&fresh)
    );
    assert!(next.manager.switch_to(&lan.id).await.is_err());
    assert_eq!(
        next.manager.session(),
        SessionView::SignedIn {
            account: fresh.clone()
        }
    );
    assert!(next.manager.workspaces(None).await.is_ok());

    std::fs::remove_dir(&h.tombstones).unwrap();
    assert_eq!(next.manager.accounts().await.unwrap().len(), 2);
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn a_record_held_open_at_start_signs_nothing_out() {
    use super::tombstones::Mark;
    use std::collections::HashMap;
    use std::os::windows::fs::OpenOptionsExt;
    let (h, lan, minh) = lan_then_minh().await;
    // A valid record naming an account this device no longer holds, held open by
    // another program (a backup tool, an indexer) while the app starts.
    let unrelated = Mark {
        sign_in: "0".repeat(24),
        since: 1,
    };
    Tombstones::new(Some(h.tombstones.clone()))
        .save(&HashMap::from([("f".repeat(24), unrelated)]))
        .unwrap();
    let held = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&h.tombstones)
        .unwrap();
    check_a_record_that_cannot_be_opened(&h, &lan, &minh, move || drop(held)).await;
    // The entry for the account no longer stored was dropped once read.
    assert!(!h.tombstones.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stale_mark_never_ends_a_newer_sign_in() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    h.store.broken.store(true, Ordering::SeqCst);
    h.manager.sign_out(&account.id).await.unwrap();
    let stale = std::fs::read_to_string(&h.tombstones).unwrap();
    h.store.broken.store(false, Ordering::SeqCst);

    // Signed in again; the mark is cleared from the file...
    let again = h.sign_in().await;
    assert!(!h.tombstones.exists());
    // ...but suppose that rewrite had failed (the file held open): the old mark stays.
    std::fs::write(&h.tombstones, &stale).unwrap();

    let next = h.restart();
    next.manager.restore().await;
    next.manager.confirm().await;
    assert_eq!(
        next.manager.session(),
        SessionView::SignedIn { account: again }
    );
    assert_eq!(h.stored_tokens(), 1);
    assert_eq!(h.server.with(|s| s.live_families()), 1);
    // The stale mark is gone, so later starts do not trip over it either.
    assert!(!h.tombstones.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn sign_out_is_announced_before_the_store_answers() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    h.store.broken.store(true, Ordering::SeqCst);
    h.store.delay_ms.store(500, Ordering::SeqCst);
    let manager = h.manager.clone();
    let signing_out = tokio::spawn(async move { manager.sign_out(&account.id).await });
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(!signing_out.is_finished());
    assert_eq!(h.last_event(), Some(SessionView::SIGNED_OUT));
    signing_out.await.unwrap().unwrap();
    assert_eq!(
        h.last_event(),
        Some(SessionView::SignedOut {
            notice: Some(SignedOutNotice::LocalCopyPending)
        })
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lost_refresh_answer_ends_the_sign_in_with_a_notice() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    h.server.with(|s| {
        s.expire_access_tokens();
        s.lose_refresh_answer = true;
    });
    let error = h.manager.workspaces(None).await.unwrap_err();
    assert_eq!(error.code, "UNAUTHENTICATED");
    assert_eq!(
        error.details,
        Some(json!({ "relay_code": "signed_out_for_safety" }))
    );
    let ended = SessionView::SignedOut {
        notice: Some(SignedOutNotice::EndedForSafety),
    };
    assert_eq!(h.manager.session(), ended);
    assert_eq!(h.last_event(), Some(ended));
    // The same token was sent once more and the server read it as reuse.
    assert_eq!(h.server.with(|s| s.refresh_calls), 2);
    assert_eq!(h.server.with(|s| s.live_families()), 0);
    assert_eq!(h.stored_tokens(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refresh_that_never_arrived_is_sent_again() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    h.server.with(|s| {
        s.expire_access_tokens();
        s.drop_refresh = true;
    });
    assert!(h.manager.workspaces(None).await.is_ok());
    assert!(matches!(h.manager.session(), SessionView::SignedIn { .. }));
    assert_eq!(h.server.with(|s| s.refresh_calls), 1);
    assert_eq!(h.server.with(|s| s.live_families()), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn signing_in_again_ends_the_replaced_sign_in() {
    let h = Harness::new(Browser::Approve).await;
    let first = h.sign_in().await;
    let again = h.sign_in().await;
    assert_eq!(first.id, again.id);
    assert_eq!(h.stored_tokens(), 1);
    assert_eq!(h.server.with(|s| s.live_families()), 1);
    assert_eq!(h.server.with(|s| s.revoked.len()), 1);
    assert!(h.manager.workspaces(None).await.is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancel_that_arrives_during_the_exchange_keeps_nothing() {
    let h = Harness::new(Browser::Approve).await;
    let lan = h.sign_in().await;
    // Signing in to the same account again; the person cancels while the app reads who
    // signed in. The new sign-in is revoked and the stored account stays as it was.
    h.server.with(|s| s.hold_once = Some(200));
    let manager = h.manager.clone();
    let attempt = tokio::spawn(async move {
        manager
            .begin("", "self-hosted", PageLocale::En, false, |_| {}, |_| {})
            .await
    });
    h.server.arrived.notified().await;
    h.manager.cancel();
    h.server.proceed.notify_one();
    assert_eq!(attempt.await.unwrap().unwrap_err(), AuthFailure::Cancelled);
    assert_eq!(h.manager.session(), SessionView::SignedIn { account: lan });
    assert_eq!(h.stored_tokens(), 1);
    assert_eq!(h.server.with(|s| s.live_families()), 1);
    assert!(h.manager.workspaces(None).await.is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_full_device_is_explained_before_the_browser_opens() {
    let h = Harness::new(Browser::Approve).await;
    let accounts = Accounts::new(Arc::new(h.store.clone()));
    for n in 0..MAX_ACCOUNTS {
        let record = AccountRecord::new("https://dewee.example", &format!("user_{n}"), "N", None);
        accounts
            .save_active(&record, &Secret::new(format!("stored-{n}")))
            .unwrap();
    }
    assert_eq!(
        h.manager
            .begin("", "self-hosted", PageLocale::En, false, |_| {}, |_| {})
            .await
            .unwrap_err(),
        AuthFailure::AccountLimit
    );
    assert!(
        h.opened.lock().unwrap().is_empty(),
        "the browser must not open"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn a_slow_secure_store_does_not_block_the_app() {
    let h = Harness::new(Browser::Approve).await;
    h.store.delay_ms.store(300, Ordering::SeqCst);
    let ticks = Arc::new(AtomicU32::new(0));
    let counter = ticks.clone();
    let ticker = tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(5)).await;
            counter.fetch_add(1, Ordering::SeqCst);
        }
    });
    // One thread runs everything here: a store call made on it would stop the ticker.
    assert!(h.manager.accounts().await.unwrap().is_empty());
    ticker.abort();
    assert!(ticks.load(Ordering::SeqCst) >= 5, "the runtime was blocked");

    // The list is cached: listing again does not need the store.
    h.store.delay_ms.store(0, Ordering::SeqCst);
    h.store.broken.store(true, Ordering::SeqCst);
    assert!(h.manager.accounts().await.unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn signing_in_again_after_a_pending_deletion_keeps_the_account() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    h.store.broken.store(true, Ordering::SeqCst);
    h.manager.sign_out(&account.id).await.unwrap();
    h.store.broken.store(false, Ordering::SeqCst);
    let again = h.sign_in().await;
    assert_eq!(again.id, account.id);
    assert_eq!(h.manager.accounts().await.unwrap(), vec![again.clone()]);
    assert_eq!(h.stored_tokens(), 1);
    assert_eq!(
        h.manager.session(),
        SessionView::SignedIn { account: again }
    );
}

#[test]
fn the_webview_sees_the_documented_shapes() {
    let pending = SessionSnapshot {
        generation: 7,
        session: SessionView::SignedOut {
            notice: Some(SignedOutNotice::LocalCopyPending),
        },
        secure_store: SECURE_STORE,
        secure_store_entry: Some("sh.dewee.desktop"),
    };
    assert_eq!(
        serde_json::to_value(&pending).unwrap(),
        json!({
            "generation": 7,
            "session": { "status": "signed-out", "notice": "local-copy-pending" },
            "secureStore": SECURE_STORE,
            "secureStoreEntry": "sh.dewee.desktop",
        })
    );
    assert_eq!(
        serde_json::to_value(SessionSnapshot::signed_out()).unwrap(),
        json!({ "generation": 0, "session": { "status": "signed-out" }, "secureStore": SECURE_STORE })
    );
    assert_eq!(
        serde_json::to_value(SignedOutNotice::EndedForSafety).unwrap(),
        json!("ended-for-safety")
    );
    assert_eq!(
        serde_json::to_value(SignedOutNotice::RecordUnreadable).unwrap(),
        json!("record-unreadable")
    );
    assert_eq!(
        serde_json::to_value(SignedOutNotice::RecordUnavailable).unwrap(),
        json!("record-unavailable")
    );
    assert_eq!(
        serde_json::to_value(AuthError::from(AuthFailure::AccountLimit)).unwrap(),
        json!({ "reason": "account-limit" })
    );
    assert_eq!(
        serde_json::to_value(ClientError::account_changed()).unwrap()["code"],
        json!("ACCOUNT_CHANGED")
    );
    let expected = if cfg!(target_os = "macos") {
        "keychain"
    } else if cfg!(windows) {
        "credential-manager"
    } else {
        "secret-service"
    };
    assert_eq!(SECURE_STORE, expected);
}

#[test]
fn a_relay_call_with_no_answer_is_marked_so_the_app_can_say_so() {
    let marked = Some(json!({ "relay_code": NO_ANSWER }));
    let read = map_api_error(&ApiError::Network, false);
    assert_eq!((read.code, &read.details), ("UNAVAILABLE", &marked));
    // A side effect's outcome stays unknown; the mark only says no answer came.
    let effect = map_api_error(&ApiError::Network, true);
    assert_eq!((effect.code, &effect.details), ("INTERNAL", &marked));
    // The server's own answer is never marked, whatever its status.
    let answered = ApiError::Status {
        status: 503,
        code: String::new(),
        message: "busy".to_string(),
        retry_after_seconds: None,
        reason: None,
        conflict_case: None,
        owner_can_reconnect: false,
    };
    for side_effect in [false, true] {
        assert_ne!(map_api_error(&answered, side_effect).details, marked);
    }
}

#[test]
fn a_refused_file_type_is_final_and_carries_the_servers_reason_code() {
    let refused = |reason: Option<&str>| ApiError::Status {
        status: 415,
        code: "media_type_refused".to_string(),
        message: "This file type is not allowed.".to_string(),
        retry_after_seconds: None,
        reason: reason.map(str::to_owned),
        conflict_case: None,
        owner_can_reconnect: false,
    };
    let mapped = map_api_error(&refused(Some("content_mismatch")), true);
    assert_eq!(mapped.code, "INVALID_REQUEST");
    assert_eq!(mapped.retryable, Some(false));
    assert_eq!(
        mapped.details,
        Some(
            json!({ "relay_code": "media_type_refused", "status": 415, "reason": "content_mismatch" })
        )
    );
    // An older server gives no reason: the refusal is still final, with the code alone.
    let bare = map_api_error(&refused(None), true);
    assert_eq!(bare.retryable, Some(false));
    assert_eq!(
        bare.details,
        Some(json!({ "relay_code": "media_type_refused", "status": 415 }))
    );
}

#[test]
fn an_answer_that_could_not_be_read_is_an_unexpected_answer_not_a_missing_one() {
    let marked = Some(json!({ "relay_code": UNEXPECTED_ANSWER }));
    let read = map_api_error(&ApiError::Unreadable, false);
    assert_eq!((read.code, &read.details), ("UNAVAILABLE", &marked));
    // A side effect whose answer broke off still has an unknown outcome.
    let effect = map_api_error(&ApiError::Unreadable, true);
    assert_eq!((effect.code, &effect.details), ("INTERNAL", &marked));
}

/// Long enough for a local request to end, short enough to fail fast.
const SETTLE: Duration = Duration::from_secs(5);

#[tokio::test(flavor = "multi_thread")]
async fn a_read_the_app_stops_waiting_for_closes_its_request() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    h.server.with(|s| s.hold_once = Some(200));
    let manager = h.manager.clone();
    let read = tokio::spawn(async move { manager.agents("ws_acme", Some("read-1")).await });
    h.server.arrived.notified().await;
    h.manager.cancel_read("read-1");
    let ended = tokio::time::timeout(SETTLE, read).await;
    let error = ended.expect("the read ended").unwrap().unwrap_err();
    assert_eq!(
        (error.code, error.details),
        ("CANCELLED", Some(json!({ "relay_code": "cancelled" })))
    );
    let closed = tokio::time::timeout(SETTLE, async {
        while !h.server.with(|s| s.left_while_held) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    assert!(closed.is_ok(), "the server still holds the request open");
    // The session is untouched and the next read runs.
    assert!(h.manager.agents("ws_acme", Some("read-1")).await.is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancel_that_reaches_the_host_before_its_read_still_stops_it() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let sent = || ran_as(&h, "/api/client/v1/workspaces").len();
    let before = sent();
    h.manager.cancel_read("read-2");
    assert_eq!(
        code(h.manager.workspaces(Some("read-2")).await),
        "CANCELLED"
    );
    assert_eq!(sent(), before, "nothing was sent");
    assert!(h.manager.workspaces(Some("read-2")).await.is_ok());
    assert_eq!(
        code(h.manager.workspaces(Some("../x")).await),
        "INVALID_REQUEST"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancel_that_arrives_during_a_refresh_lets_the_refresh_finish() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    // A restored session has only its refresh token, so its first read refreshes.
    let next = h.restart();
    next.manager.restore().await;
    let refreshes = h.server.with(|s| s.refresh_calls);
    h.server.with(|s| s.hold_refresh = true);
    let manager = next.manager.clone();
    let read = tokio::spawn(async move { manager.workspaces(Some("read-3")).await });
    h.server.arrived.notified().await;
    next.manager.cancel_read("read-3");
    h.server.proceed.notify_one();
    let ended = tokio::time::timeout(SETTLE, read).await;
    assert_eq!(code(ended.expect("the read ended").unwrap()), "CANCELLED");
    assert_eq!(h.server.with(|s| s.refresh_calls), refreshes + 1);
    // The rotated token was kept: no second refresh, which the server would read as
    // reuse and end the sign-in for.
    assert!(next.manager.workspaces(None).await.is_ok());
    assert_eq!(h.server.with(|s| s.refresh_calls), refreshes + 1);
    let third = h.restart();
    third.manager.restore().await;
    assert!(third.manager.workspaces(None).await.is_ok());
    assert_eq!(h.server.with(|s| s.live_families()), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancel_that_arrives_before_the_retry_after_a_401_stops_the_retry() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    // The first attempt is refused; the cancel arrives while the token is refreshed.
    h.server.with(|s| s.expire_access_tokens());
    h.server.with(|s| s.hold_refresh = true);
    let sent = || ran_as(&h, "/api/client/v1/workspaces").len();
    let before = sent();
    let manager = h.manager.clone();
    let read = tokio::spawn(async move { manager.workspaces(Some("read-4")).await });
    h.server.arrived.notified().await;
    h.manager.cancel_read("read-4");
    h.server.proceed.notify_one();
    let ended = tokio::time::timeout(SETTLE, read).await;
    assert_eq!(code(ended.expect("the read ended").unwrap()), "CANCELLED");
    assert_eq!(sent(), before, "the retry was sent");
    assert!(h.manager.workspaces(None).await.is_ok());
}

#[tokio::test]
async fn a_read_cancelled_before_it_starts_is_never_polled() {
    let reads = Reads::default();
    // Without a set order the work would be polled first about half the time.
    for n in 0..64 {
        let id = format!("read-{n}");
        reads.cancel(&id);
        let read = reads.start(&id).unwrap();
        let polled = AtomicBool::new(false);
        let work = async { polled.store(true, Ordering::SeqCst) };
        let outcome = unless_cancelled(Some(&read), work).await;
        assert_eq!(outcome.unwrap_err().code, "CANCELLED");
        assert!(!polled.load(Ordering::SeqCst), "the work started");
    }
}

#[test]
fn opens_the_first_workspace_open_now_and_none_still_being_set_up() {
    let pick = |statuses: &[&str]| {
        let list: Vec<Value> = statuses
            .iter()
            .enumerate()
            .map(|(i, status)| json!({ "id": format!("ws_{i}"), "status": status }))
            .collect();
        first_open(&list).map(|w| w.id)
    };
    assert_eq!(pick(&["setting_up"]), None);
    assert_eq!(pick(&[]), None);
    assert_eq!(
        pick(&["setting_up", "active", "ready"]).as_deref(),
        Some("ws_1")
    );
    assert_eq!(pick(&["suspended", "ready"]).as_deref(), Some("ws_1"));
    assert_eq!(
        pick(&["not_ready", "suspended", "active"]).as_deref(),
        Some("ws_2")
    );
    assert_eq!(pick(&["not_ready", "suspended", "ACTIVE", ""]), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn signs_in_with_no_workspace_while_none_is_open_and_passes_the_list_on_unchanged() {
    let h = Harness::new(Browser::Approve).await;
    let waiting = json!({ "workspaces": [
        { "id": "ws_new", "name": "Nhà Sách Mây", "role": "owner", "status": "not_ready" },
        { "id": "ws_old", "name": "Old", "role": "member", "status": "suspended" },
    ]});
    h.server.with(|s| s.workspaces = Some(waiting.clone()));
    let account = h.sign_in().await;
    assert_eq!(account.workspace, None);
    // The page names these and says why neither can be opened.
    assert_eq!(h.manager.workspaces(None).await.unwrap(), waiting);
    // One that opened later is in the next read, without another sign-in.
    let opened = json!({ "workspaces": [
        { "id": "ws_new", "name": "Nhà Sách Mây", "role": "owner", "status": "active" },
    ]});
    h.server.with(|s| s.workspaces = Some(opened.clone()));
    assert_eq!(h.manager.workspaces(None).await.unwrap(), opened);
    assert_eq!(h.manager.session(), SessionView::SignedIn { account });
}

/// A policy that pins `server`, as an organization sets one.
fn pinned_by_organization(server: &str) -> ManagedConfig {
    pinned_by_organization_to(server, CertificatePin([9; 32]))
}

fn pinned_by_organization_to(server: &str, pin: CertificatePin) -> ManagedConfig {
    ManagedConfig::Set {
        source: "test",
        policy: ManagedPolicy {
            server: Some(server.to_string()),
            certificate_pins: vec![pin],
            allow_user_certificate_trust: true,
            lock_server: false,
        },
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_capability_read_with_tls_server_trust_off_removes_the_persons_pins_only() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let issuer = Issuer::local_for_tests(h.server.port);
    h.manager
        .api()
        .set_pins(&issuer, &[CertificatePin([1; 32])]);
    // `on`, or no entry, leaves the pin.
    h.server.with(|s| s.tls_server_trust = Some("on"));
    h.manager.capabilities("ws_acme", None).await.unwrap();
    assert!(h.manager.api().is_pinned(&issuer));
    h.server.with(|s| s.tls_server_trust = Some("off"));
    let read = h.manager.capabilities("ws_acme", None).await.unwrap();
    assert_eq!(read["features"]["tls_server_trust"]["state"], "off");
    assert!(!h.manager.api().is_pinned(&issuer));
    assert!(h
        .logs
        .lock()
        .unwrap()
        .iter()
        .any(|line| line.contains("turned tls_server_trust off")));
    // Remembered for the review and the list, until a read says otherwise.
    let off = || h.manager.server_trust().list().unwrap().off;
    assert_eq!(off(), vec![h.origin()]);
    h.server.with(|s| s.tls_server_trust = Some("on"));
    h.manager.capabilities("ws_acme", None).await.unwrap();
    assert!(off().is_empty());

    // An organization's pins stay: the server cannot lower the device's policy.
    let managed = h.restart_managed(Browser::Ignore, pinned_by_organization(&h.origin()));
    managed.manager.restore().await;
    managed
        .manager
        .api()
        .set_pins(&issuer, &[CertificatePin([9; 32])]);
    managed.manager.capabilities("ws_acme", None).await.unwrap();
    assert!(managed.manager.api().is_pinned(&issuer));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pinned_server_that_fails_its_preflight_never_opens_the_browser() {
    let world = World::new();
    let interceptor = world.interceptor();
    let api = world.api();
    let issuer = Issuer::parse(&interceptor.origin()).unwrap();
    api.set_pins(&issuer, &[world.pin()]);
    let h = Harness::elsewhere(
        Browser::Approve,
        ManagedConfig::Absent,
        Elsewhere {
            api,
            issuer,
            pinning: true,
        },
    )
    .await;
    let failed = h
        .manager
        .begin("", "self-hosted", PageLocale::En, false, |_| {}, |_| {})
        .await
        .unwrap_err();
    assert_eq!(failed, AuthFailure::CertificateChanged);
    assert!(
        h.opened.lock().unwrap().is_empty(),
        "the browser did not open"
    );
    assert!(interceptor.requests().is_empty(), "nothing reached it");
    assert!(h
        .logs
        .lock()
        .unwrap()
        .iter()
        .any(|line| line.contains("does not match its pins")));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pinned_server_that_passes_its_preflight_opens_the_browser() {
    let world = World::new();
    let server = world.server();
    let api = world.api();
    let issuer = Issuer::parse(&server.origin()).unwrap();
    api.set_pins(&issuer, &[world.pin()]);
    // The browser goes nowhere; the sign-in is cancelled once it has opened.
    let h = Harness::elsewhere(
        Browser::Ignore,
        ManagedConfig::Absent,
        Elsewhere {
            api,
            issuer,
            pinning: true,
        },
    )
    .await;
    let manager = h.manager.clone();
    let begun = tokio::spawn(async move {
        manager
            .begin("", "self-hosted", PageLocale::En, false, |_| {}, |_| {})
            .await
    });
    for _ in 0..200 {
        if !h.opened.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(h.opened.lock().unwrap().len(), 1, "the browser opened");
    // The preflight, then the server check that decides whether the search scope is asked for.
    assert_eq!(
        server.requests(),
        vec![
            "GET /api/client/v1/me HTTP/1.1".to_string(),
            "GET /api/client/v1/meta HTTP/1.1".to_string()
        ]
    );
    begun.abort();
}

#[tokio::test(flavor = "multi_thread")]
async fn an_organizations_pin_applies_from_the_start_only_in_a_build_that_pins() {
    let world = World::new();
    let interceptor = world.interceptor();
    let issuer = Issuer::parse(&interceptor.origin()).unwrap();
    let policy = || pinned_by_organization_to(issuer.as_str(), world.pin());

    let pinned = Harness::elsewhere(
        Browser::Approve,
        policy(),
        Elsewhere {
            api: world.api(),
            issuer: issuer.clone(),
            pinning: true,
        },
    )
    .await;
    assert!(pinned.manager.api().is_pinned(&issuer));
    assert!(pinned
        .logs
        .lock()
        .unwrap()
        .iter()
        .any(|line| line.contains("pinned by the organization")));
    let failed = pinned
        .manager
        .begin("", "self-hosted", PageLocale::En, false, |_| {}, |_| {})
        .await
        .unwrap_err();
    assert_eq!(failed, AuthFailure::CertificateChanged);
    assert!(pinned.opened.lock().unwrap().is_empty());

    // Without pinning in the build, nothing is applied, and it is said, not silent.
    let unpinned = Harness::elsewhere(
        Browser::Ignore,
        policy(),
        Elsewhere {
            api: world.api(),
            issuer: issuer.clone(),
            pinning: false,
        },
    )
    .await;
    assert!(!unpinned.manager.api().is_pinned(&issuer));
    // The screens say so too.
    assert!(unpinned.manager.managed_server().await.pin_not_enforced);
    assert!(!pinned.manager.managed_server().await.pin_not_enforced);
    assert!(unpinned
        .logs
        .lock()
        .unwrap()
        .iter()
        .any(|line| line.contains("not enforced")));
}

/// What the device broker is handed for its relay socket follows the build, as
/// `auth_commands` wires it: an organization's pin reaches the socket only in a build with
/// `tls-pinning`. CI runs this with the feature and without it.
#[tokio::test(flavor = "multi_thread")]
async fn only_a_build_with_tls_pinning_hands_the_relay_socket_its_pin() {
    let world = World::new();
    let server = world.server();
    let issuer = Issuer::parse(&server.origin()).unwrap();
    let h = Harness::elsewhere(
        Browser::Ignore,
        pinned_by_organization_to(issuer.as_str(), world.pin()),
        Elsewhere {
            api: world.api(),
            issuer: issuer.clone(),
            pinning: super::tls_pins::BUILD_ALLOWS,
        },
    )
    .await;
    let ws_url = format!("{}/ws", issuer.as_str().replacen("https", "wss", 1));
    let expected = if cfg!(feature = "tls-pinning") {
        vec![world.pin().to_string()]
    } else {
        Vec::new()
    };
    assert_eq!(h.manager.relay_pins(&issuer, &ws_url), expected);
}

/// The same, when the operating system refuses the certificate before the pin is looked at.
#[tokio::test(flavor = "multi_thread")]
async fn a_signed_in_call_the_system_refuses_on_a_pinned_server_says_it_is_not_trusted() {
    let world = World::new();
    let stranger = world.untrusted_server();
    let issuer = Issuer::parse(&stranger.origin()).unwrap();
    let h = Harness::elsewhere(
        Browser::Ignore,
        pinned_by_organization_to(issuer.as_str(), world.pin()),
        Elsewhere {
            api: world.api(),
            issuer: issuer.clone(),
            pinning: true,
        },
    )
    .await;
    let record = AccountRecord::new(issuer.as_str(), "u1", "Mai", None);
    Accounts::new(Arc::new(h.store.clone()))
        .save_active(&record, &Secret::new("refresh-1".to_string()))
        .unwrap();
    h.manager.restore().await;

    let refused = h.manager.workspaces(None).await.unwrap_err();
    assert_eq!(
        refused.details,
        Some(json!({ "relay_code": CERTIFICATE_UNTRUSTED, "certificate_untrusted": true }))
    );
    assert!(stranger.requests().is_empty(), "nothing reached it");
    assert_eq!(h.stored_tokens(), 1, "the stored account is kept");
}

/// A restored sign-in whose server stops matching its pin: the call says so apart from "no
/// answer", carries nothing about the certificate, reaches nothing and keeps the account.
#[tokio::test(flavor = "multi_thread")]
async fn a_signed_in_call_refused_by_the_pin_says_so_and_keeps_the_account() {
    let world = World::new();
    let interceptor = world.interceptor();
    let issuer = Issuer::parse(&interceptor.origin()).unwrap();
    let h = Harness::elsewhere(
        Browser::Ignore,
        pinned_by_organization_to(issuer.as_str(), world.pin()),
        Elsewhere {
            api: world.api(),
            issuer: issuer.clone(),
            pinning: true,
        },
    )
    .await;
    let record = AccountRecord::new(issuer.as_str(), "u1", "Mai", None);
    Accounts::new(Arc::new(h.store.clone()))
        .save_active(&record, &Secret::new("refresh-1".to_string()))
        .unwrap();
    h.manager.restore().await;

    let refused = h.manager.workspaces(None).await.unwrap_err();
    assert_eq!(refused.code, "UNAVAILABLE");
    assert_eq!(
        refused.details,
        Some(json!({ "relay_code": CERTIFICATE_CHANGED, "certificate_changed": true }))
    );
    assert!(interceptor.requests().is_empty(), "nothing reached it");
    assert!(matches!(h.manager.session(), SessionView::SignedIn { .. }));
    assert_eq!(h.stored_tokens(), 1, "the stored account is kept");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pinned_server_unreachable_at_its_preflight_never_opens_the_browser() {
    let world = World::new();
    let (_refusing, port) = refusing_port();
    let api = world.api();
    let issuer = Issuer::parse(&format!("https://localhost:{port}")).unwrap();
    api.set_pins(&issuer, &[world.pin()]);
    let h = Harness::elsewhere(
        Browser::Approve,
        ManagedConfig::Absent,
        Elsewhere {
            api,
            issuer,
            pinning: true,
        },
    )
    .await;
    let failed = h
        .manager
        .begin("", "self-hosted", PageLocale::En, false, |_| {}, |_| {})
        .await
        .unwrap_err();
    assert_eq!(failed, AuthFailure::Unreachable);
    assert!(
        h.opened.lock().unwrap().is_empty(),
        "the browser did not open"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_the_system_does_not_trust_is_refused_before_the_browser() {
    let world = World::new();
    let server = world.untrusted_server();
    let h = Harness::elsewhere(
        Browser::Approve,
        ManagedConfig::Absent,
        Elsewhere {
            api: world.api(),
            issuer: Issuer::parse(&server.origin()).unwrap(),
            pinning: false,
        },
    )
    .await;
    assert_eq!(
        h.manager.discover("", "self-hosted").await.unwrap_err(),
        AuthFailure::CertificateUntrusted
    );
    let failed = h
        .manager
        .begin("", "self-hosted", PageLocale::En, false, |_| {}, |_| {})
        .await
        .unwrap_err();
    assert_eq!(failed, AuthFailure::CertificateUntrusted);
    assert!(
        h.opened.lock().unwrap().is_empty(),
        "the browser did not open"
    );
    assert!(server.requests().is_empty(), "nothing reached it");
}

/// Two accounts signed in: Lan stored, Minh active.
async fn lan_stored_minh_active(h: &Harness) -> (AccountView, AccountView) {
    let lan = h.sign_in().await;
    h.server.with(|s| s.user = "minh".into());
    let minh = h.sign_in().await;
    assert_eq!(h.server.with(|s| s.live_families()), 2);
    (lan, minh)
}

#[tokio::test(flavor = "multi_thread")]
async fn signing_out_a_stored_account_deletes_it_and_leaves_the_active_one() {
    let h = Harness::new(Browser::Approve).await;
    let (lan, minh) = lan_stored_minh_active(&h).await;
    assert_eq!(h.manager.sign_out(&lan.id).await.unwrap(), None);
    assert_eq!(h.manager.accounts().await.unwrap(), vec![minh.clone()]);
    assert_eq!(h.manager.session(), SessionView::SignedIn { account: minh });
    assert_eq!(h.server.with(|s| s.live_families()), 1);
    assert_eq!(h.stored_tokens(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stored_account_the_store_will_not_delete_is_signed_out_and_marked() {
    let h = Harness::new(Browser::Approve).await;
    let (lan, minh) = lan_stored_minh_active(&h).await;
    h.store.refuse_delete.store(true, Ordering::SeqCst);
    let notice = h.manager.sign_out(&lan.id).await.unwrap();
    assert_eq!(notice, Some(SignedOutNotice::LocalCopyPending));
    assert_eq!(
        serde_json::to_value(notice).unwrap(),
        json!("local-copy-pending")
    );
    // Withheld at once, revoked, and the active session untouched (no notice on it).
    assert_eq!(h.manager.accounts().await.unwrap(), vec![minh.clone()]);
    assert_eq!(h.manager.session(), SessionView::SignedIn { account: minh });
    assert_eq!(h.server.with(|s| s.live_families()), 1);
    // Signing it out again says the same; nothing more to do.
    assert_eq!(
        h.manager.sign_out(&lan.id).await.unwrap(),
        Some(SignedOutNotice::LocalCopyPending)
    );

    // The next start, with the store deleting again, never lists it and deletes the copy.
    h.store.refuse_delete.store(false, Ordering::SeqCst);
    let next = h.restart();
    next.manager.restore().await;
    next.manager.confirm().await;
    assert!(next
        .manager
        .accounts()
        .await
        .unwrap()
        .iter()
        .all(|a| a.id != lan.id));
    assert_eq!(h.stored_tokens(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stored_account_that_could_not_be_marked_says_it_may_come_back() {
    let blocker = test_path();
    std::fs::create_dir_all(blocker.parent().unwrap()).unwrap();
    std::fs::write(&blocker, "a file where the app data directory should be").unwrap();
    let h = Harness::build_with(
        FakeServer::start().await,
        MemoryStore::default(),
        Browser::Approve,
        Duration::from_secs(10),
        blocker.join("signed-out-accounts.json"),
        false,
    );
    let (lan, minh) = lan_stored_minh_active(&h).await;
    h.store.refuse_delete.store(true, Ordering::SeqCst);
    let notice = h.manager.sign_out(&lan.id).await.unwrap();
    assert_eq!(notice, Some(SignedOutNotice::LocalCopyKept));
    assert_eq!(
        serde_json::to_value(notice).unwrap(),
        json!("local-copy-kept")
    );
    // Hidden and revoked in this run; the active session is untouched.
    assert_eq!(h.manager.accounts().await.unwrap(), vec![minh.clone()]);
    assert_eq!(h.manager.session(), SessionView::SignedIn { account: minh });
    assert_eq!(h.server.with(|s| s.live_families()), 1);

    // Nothing recorded the sign-out, so the next start lists the copy again.
    h.store.refuse_delete.store(false, Ordering::SeqCst);
    let next = h.restart();
    assert!(next
        .manager
        .accounts()
        .await
        .unwrap()
        .iter()
        .any(|a| a.id == lan.id));
    std::fs::remove_file(blocker).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn signing_out_an_unmarked_account_again_says_whether_it_is_marked_now() {
    let blocker = test_path();
    std::fs::create_dir_all(blocker.parent().unwrap()).unwrap();
    std::fs::write(&blocker, "a file where the app data directory should be").unwrap();
    let h = Harness::build_with(
        FakeServer::start().await,
        MemoryStore::default(),
        Browser::Approve,
        Duration::from_secs(10),
        blocker.join("signed-out-accounts.json"),
        false,
    );
    let (lan, minh) = lan_stored_minh_active(&h).await;
    h.store.refuse_delete.store(true, Ordering::SeqCst);
    assert_eq!(
        h.manager.sign_out(&lan.id).await.unwrap(),
        Some(SignedOutNotice::LocalCopyKept)
    );
    // Still not recorded: the repeat says so, rather than claiming the copy is marked.
    assert_eq!(
        h.manager.sign_out(&lan.id).await.unwrap(),
        Some(SignedOutNotice::LocalCopyKept)
    );
    assert_eq!(h.manager.accounts().await.unwrap(), vec![minh.clone()]);
    assert_eq!(h.server.with(|s| s.live_families()), 1);

    // Once the record can be read and written again, the repeat says the copy is marked,
    // and the next start never lists it.
    std::fs::remove_file(&blocker).unwrap();
    assert_eq!(h.manager.accounts().await.unwrap(), vec![minh.clone()]);
    assert_eq!(
        h.manager.sign_out(&lan.id).await.unwrap(),
        Some(SignedOutNotice::LocalCopyPending)
    );
    h.store.refuse_delete.store(false, Ordering::SeqCst);
    let next = h.restart();
    next.manager.restore().await;
    next.manager.confirm().await;
    assert!(next
        .manager
        .accounts()
        .await
        .unwrap()
        .iter()
        .all(|a| a.id != lan.id));
    let _ = std::fs::remove_dir_all(blocker);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stored_account_whose_sign_in_cannot_be_read_is_not_signed_out() {
    let h = Harness::new(Browser::Approve).await;
    let (lan, _minh) = lan_stored_minh_active(&h).await;
    h.store.broken.store(true, Ordering::SeqCst);
    assert_eq!(
        h.manager.sign_out(&lan.id).await.unwrap_err(),
        AuthFailure::SecureStore
    );
    h.store.broken.store(false, Ordering::SeqCst);
    assert!(h
        .manager
        .accounts()
        .await
        .unwrap()
        .iter()
        .any(|a| a.id == lan.id));
    assert_eq!(h.server.with(|s| s.live_families()), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn enrols_the_install_key_and_fetches_a_relay_key_for_that_device() {
    use super::fake_server::FAKE_DEVICE;
    use super::session::ComputerEnrollment;
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    let enrollment = ComputerEnrollment {
        public_key: "ed25519:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        platform: "macos",
        broker_version: "0.1.0",
        name: None,
    };
    let device = h
        .manager
        .computer_enroll(&account.id, "ws_acme", &enrollment)
        .await
        .unwrap();
    assert_eq!(device, FAKE_DEVICE);

    let ticket = h.manager.computer_ticket("ws_acme", &device).await.unwrap();
    assert_eq!(ticket.device_id, FAKE_DEVICE);
    assert_eq!(ticket.relay_key.expose(), "dcr_relay_key_value");
    assert_eq!(ticket.ws_url.as_deref(), Some("wss://gateway.example/ws"));
    assert_eq!(Some(ticket.server.as_str()), account.origin.as_deref());
    assert!(!format!("{ticket:?}").contains("dcr_relay_key_value"));

    // A Gateway with no public URL names no socket.
    h.server.with(|s| s.ticket_ws_url = None);
    let ticket = h.manager.computer_ticket("ws_acme", &device).await.unwrap();
    assert_eq!(ticket.ws_url, None);

    // A device id that could name another path never leaves the host.
    let bad = h
        .manager
        .computer_ticket("ws_acme", "a/b")
        .await
        .unwrap_err();
    assert_eq!(bad.code, "INVALID_REQUEST");

    // Switched off: the codes say so, in fixed words.
    h.server.with(|s| s.gateway_on = false);
    let off = h
        .manager
        .computer_ticket("ws_acme", &device)
        .await
        .unwrap_err();
    assert_eq!(off.code, "NOT_IMPLEMENTED");
    assert_eq!(off.message, "The server refused the Computer Use request.");
    assert_eq!(
        off.details,
        Some(json!({ "relay_code": "client_unavailable", "status": 404 }))
    );
}

const ENROLMENT: super::session::ComputerEnrollment<'static> = super::session::ComputerEnrollment {
    public_key: "ed25519:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    platform: "macos",
    broker_version: "0.1.0",
    name: None,
};

#[tokio::test]
async fn a_sign_in_granted_computer_use_keeps_it_across_a_refresh() {
    use super::fake_server::FAKE_DEVICE;
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    let device = h
        .manager
        .computer_enroll(&account.id, "ws_acme", &ENROLMENT)
        .await
        .unwrap();
    assert_eq!(device, FAKE_DEVICE);

    // The refresh sends no scope: the new token carries what the sign-in was granted.
    h.server.with(|s| s.expire_access_tokens());
    assert!(h.manager.workspaces(None).await.is_ok());
    assert_eq!(h.server.with(|s| s.refresh_calls), 1);
    let ticket = h.manager.computer_ticket("ws_acme", &device).await.unwrap();
    assert_eq!(ticket.device_id, FAKE_DEVICE);
}

#[tokio::test]
async fn a_sign_in_without_computer_use_is_asked_to_sign_in_again_and_keeps_everything_else() {
    use super::fake_server::FAKE_DEVICE;
    use crate::computer_use::gateway::{failure_of, GatewayFailure};
    // Computer Use is off where the person signs in, so the server drops the scope; turning
    // it on later does not add it to that sign-in.
    let h = Harness::new(Browser::Approve).await;
    h.server.with(|s| s.computer_use_on = false);
    let account = h.sign_in().await;
    h.server.with(|s| s.computer_use_on = true);

    let refused = h
        .manager
        .computer_enroll(&account.id, "ws_acme", &ENROLMENT)
        .await
        .unwrap_err();
    assert_eq!(failure_of(&refused), GatewayFailure::SignInAgain);
    let refused = h
        .manager
        .computer_ticket("ws_acme", FAKE_DEVICE)
        .await
        .unwrap_err();
    assert_eq!(failure_of(&refused), GatewayFailure::SignInAgain);

    // Never a sign-out, and the rest keeps working, before and after a refresh.
    assert!(matches!(h.manager.session(), SessionView::SignedIn { .. }));
    assert!(h.manager.workspaces(None).await.is_ok());
    assert!(h.manager.agents("ws_acme", None).await.is_ok());
    h.server.with(|s| s.expire_access_tokens());
    assert!(h.manager.workspaces(None).await.is_ok());
    assert_eq!(h.server.with(|s| s.refresh_calls), 1);
    let refused = h
        .manager
        .computer_enroll(&account.id, "ws_acme", &ENROLMENT)
        .await
        .unwrap_err();
    assert_eq!(failure_of(&refused), GatewayFailure::SignInAgain);
    assert!(matches!(h.manager.session(), SessionView::SignedIn { .. }));
}

#[tokio::test(flavor = "multi_thread")]
async fn devboxes_and_their_tasks_are_read_on_one_route_each() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let base = "/api/client/v1/workspaces/ws_acme/devboxes";
    let listed = h.manager.devboxes("ws_acme", None).await.unwrap();
    assert_eq!(listed["devboxes"][0]["id"], json!(FAKE_DEVBOX));
    h.manager
        .devbox_tasks("ws_acme", FAKE_DEVBOX, None)
        .await
        .unwrap();
    let reads = vec![base.to_string(), format!("{base}/{FAKE_DEVBOX}/tasks")];
    assert_eq!(h.server.with(|s| s.work_reads.clone()), reads);
    // A malformed id never reaches the server.
    for id in ["", "build", "../x", " 00000000-0000-4000-8000-0000000000b1"] {
        assert!(h.manager.devbox_tasks("ws_acme", id, None).await.is_err());
    }
    assert!(h.manager.devboxes("../x", None).await.is_err());
    assert_eq!(h.server.with(|s| s.work_reads.clone()), reads);
}

fn devbox_control(action: DevboxAction, interrupt_tasks: Option<bool>) -> DevboxControlRequest {
    DevboxControlRequest {
        workspace_id: "ws_acme".into(),
        devbox_id: FAKE_DEVBOX.into(),
        action,
        revision: "r1".into(),
        interrupt_tasks,
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_devbox_action_is_one_post_with_the_revision_and_only_a_confirmed_interruption() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let woken = h
        .manager
        .devbox_control(&devbox_control(DevboxAction::Wake, None))
        .await
        .unwrap();
    assert_eq!(woken["devbox"]["state"], json!("provisioning"));
    for interrupt in [None, Some(true)] {
        let request = devbox_control(DevboxAction::Sleep, interrupt);
        h.manager.devbox_control(&request).await.unwrap();
    }
    h.manager
        .devbox_control(&devbox_control(DevboxAction::Stop, None))
        .await
        .unwrap();
    let base = format!("/api/client/v1/workspaces/ws_acme/devboxes/{FAKE_DEVBOX}");
    let sent = |action: &str, body: Value| (format!("{base}/{action}"), None, body.to_string());
    let expected = vec![
        sent("wake", json!({ "revision": "r1" })),
        sent("sleep", json!({ "revision": "r1" })),
        sent(
            "sleep",
            json!({ "revision": "r1", "interrupt_tasks": true }),
        ),
        sent("stop", json!({ "revision": "r1" })),
    ];
    assert_eq!(h.server.with(|s| s.decisions.clone()), expected);

    // What this host refuses never reaches the server, and says so.
    let ok = || devbox_control(DevboxAction::Stop, None);
    for bad in [
        DevboxControlRequest {
            devbox_id: "build".into(),
            ..ok()
        },
        DevboxControlRequest {
            devbox_id: format!("{FAKE_DEVBOX}/x"),
            ..ok()
        },
        DevboxControlRequest {
            workspace_id: "../x".into(),
            ..ok()
        },
        DevboxControlRequest {
            revision: "a b".into(),
            ..ok()
        },
        devbox_control(DevboxAction::Wake, Some(true)),
        devbox_control(DevboxAction::Stop, Some(false)),
    ] {
        let refused = h.manager.devbox_control(&bad).await.unwrap_err();
        assert_eq!(refused.details, Some(json!({ "relay_code": "not_sent" })));
    }
    assert_eq!(h.server.with(|s| s.decisions.clone()), expected);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_devbox_action_refused_for_its_token_is_not_sent_again() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let calls = |h: &Harness| {
        h.server.with(|s| {
            s.calls
                .iter()
                .filter(|(route, _)| route.ends_with("/stop"))
                .count()
        })
    };
    h.server.with(|s| s.hold_once = Some(401));
    let manager = h.manager.clone();
    let stop = tokio::spawn(async move {
        manager
            .devbox_control(&devbox_control(DevboxAction::Stop, None))
            .await
    });
    h.server.arrived.notified().await;
    h.server.proceed.notify_one();
    let refused = stop.await.unwrap().unwrap_err();
    assert_eq!(refused.code, "FAILED_PRECONDITION");
    assert_eq!(
        refused.details,
        Some(json!({ "relay_code": "devbox_not_repeated" }))
    );
    assert_eq!(calls(&h), 1);
    assert_eq!(h.server.with(|s| s.refresh_calls), 1);
    // The person's next press goes out with the new token.
    h.manager
        .devbox_control(&devbox_control(DevboxAction::Stop, None))
        .await
        .unwrap();
    assert_eq!(calls(&h), 2);
    assert_eq!(h.server.with(|s| s.refresh_calls), 1);
}

/// How many times the server got the stop.
fn stops(h: &Harness) -> usize {
    h.server.with(|s| {
        s.calls
            .iter()
            .filter(|(route, _)| route.ends_with("/stop"))
            .count()
    })
}

/// A stop the server holds, to be answered with `status` once told to proceed.
async fn held_stop(
    h: &Harness,
    status: u16,
) -> tokio::task::JoinHandle<Result<Value, ClientError>> {
    h.server.with(|s| s.hold_once = Some(status));
    let manager = h.manager.clone();
    let stop = tokio::spawn(async move {
        manager
            .devbox_control(&devbox_control(DevboxAction::Stop, None))
            .await
    });
    h.server.arrived.notified().await;
    stop
}

/// Leaves the signed-in account without an access token: the one it had was refused, and the
/// renewal failed. The next call has to renew the sign-in before it can send anything.
async fn lose_access_token(h: &Harness) {
    h.server.with(|s| {
        s.expire_access_tokens();
        s.refresh_status = Some(503);
    });
    h.manager.workspaces(None).await.unwrap_err();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_devbox_action_that_could_not_leave_says_it_was_not_sent() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    lose_access_token(&h).await;
    // The server still fails to renew the sign-in, which has to come first.
    let failed = h
        .manager
        .devbox_control(&devbox_control(DevboxAction::Stop, None))
        .await
        .unwrap_err();
    assert_eq!(failed.code, "UNAVAILABLE");
    assert_eq!(failed.details.unwrap()["relay_code"], json!("not_sent"));
    assert_eq!(stops(&h), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_devbox_action_before_which_the_sign_in_ended_keeps_that_reason() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    lose_access_token(&h).await;
    h.server.with(|s| {
        s.refresh_status = None;
        s.revoke_all();
    });
    let ended = h
        .manager
        .devbox_control(&devbox_control(DevboxAction::Stop, None))
        .await
        .unwrap_err();
    assert_eq!((ended.code, ended.details), ("UNAUTHENTICATED", None));
    assert_eq!(stops(&h), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_devbox_action_whose_sign_in_cannot_be_renewed_says_it_was_not_done() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let stop = held_stop(&h, 401).await;
    h.server.with(|s| s.refresh_status = Some(503));
    h.server.proceed.notify_one();
    let failed = stop.await.unwrap().unwrap_err();
    assert_eq!(failed.code, "UNAVAILABLE");
    assert_eq!(
        failed.details.unwrap()["relay_code"],
        json!("devbox_not_done")
    );
    assert_eq!(stops(&h), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_devbox_action_whose_account_changed_says_it_was_not_done() {
    let (h, _, minh) = lan_then_minh().await;
    let stop = held_stop(&h, 401).await;
    h.manager.switch_to(&minh.id).await.unwrap();
    h.server.proceed.notify_one();
    let failed = stop.await.unwrap().unwrap_err();
    assert_eq!(failed.code, "ACCOUNT_CHANGED");
    assert_eq!(
        failed.details.unwrap()["relay_code"],
        json!("devbox_not_done")
    );
    assert_eq!(stops(&h), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_devbox_action_carried_out_as_the_person_signed_out_is_not_called_refused() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    let stop = held_stop(&h, 200).await;
    h.manager.sign_out(&account.id).await.unwrap();
    h.server.proceed.notify_one();
    // "Sign in to continue" would say that nothing happened.
    let dropped = stop.await.unwrap().unwrap_err();
    assert_eq!(dropped.code, "ACCOUNT_CHANGED");
    assert_eq!(
        dropped.details.unwrap()["relay_code"],
        json!("account_changed")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_devbox_action_without_a_usable_answer_is_sent_once_and_its_result_is_not_known() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let to = format!("http://127.0.0.1:{}/followed", h.server.port);
    for (raw, relay_code) in [
        (String::new(), "no_answer"),
        (
            format!("HTTP/1.1 307 Moved\r\nLocation: {to}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
            "unexpected_answer",
        ),
        (
            "HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\n<html>".to_string(),
            "unexpected_answer",
        ),
    ] {
        h.server.with(|s| {
            s.decisions.clear();
            s.devbox_answer = Some(raw.into_bytes());
        });
        let lost = h
            .manager
            .devbox_control(&devbox_control(DevboxAction::Sleep, None))
            .await
            .unwrap_err();
        assert_eq!(lost.details.unwrap()["relay_code"], json!(relay_code));
        assert_eq!(h.server.with(|s| s.decisions.len()), 1);
    }
    assert!(!h.server.with(|s| s.followed));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_devbox_refusal_keeps_its_code_and_only_a_known_reason() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    for (status, code, reason, mapped, kept) in [
        (409, "devbox_changed", None, "FAILED_PRECONDITION", None),
        (409, "devbox_busy", None, "FAILED_PRECONDITION", None),
        (
            409,
            "devbox_tasks_running",
            None,
            "FAILED_PRECONDITION",
            None,
        ),
        (409, "devbox_capacity", None, "FAILED_PRECONDITION", None),
        (
            503,
            "runtime_unavailable",
            Some("devbox_unavailable"),
            "INTERNAL",
            Some("devbox_unavailable"),
        ),
        (
            503,
            "runtime_unavailable",
            Some("devbox_result_unknown"),
            "INTERNAL",
            Some("devbox_result_unknown"),
        ),
        (503, "runtime_unavailable", Some("host-7"), "INTERNAL", None),
    ] {
        let mut error = json!({ "error": { "code": code, "message": "m" } });
        if let Some(reason) = reason {
            error["error"]["details"] = json!({ "reason": reason });
        }
        let body = error.to_string();
        let raw = format!("HTTP/1.1 {status} No\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
        h.server.with(|s| s.devbox_answer = Some(raw.into_bytes()));
        let refused = h
            .manager
            .devbox_control(&devbox_control(DevboxAction::Wake, None))
            .await
            .unwrap_err();
        assert_eq!(refused.code, mapped, "{code}");
        let details = refused.details.unwrap();
        assert_eq!(details["relay_code"], json!(code));
        assert_eq!(details.get("reason").and_then(Value::as_str), kept);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_devbox_action_answered_after_the_account_changed_is_not_handed_back() {
    let (h, _, minh) = lan_then_minh().await;
    h.server.with(|s| s.hold_once = Some(200));
    let manager = h.manager.clone();
    let stop = tokio::spawn(async move {
        manager
            .devbox_control(&devbox_control(DevboxAction::Stop, None))
            .await
    });
    h.server.arrived.notified().await;
    h.manager.switch_to(&minh.id).await.unwrap();
    h.server.proceed.notify_one();
    assert_eq!(code(stop.await.unwrap()), "ACCOUNT_CHANGED");
}

#[tokio::test(flavor = "multi_thread")]
async fn devices_and_their_grants_are_read_and_revoked_on_one_route_each() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let base = "/api/client/v1/workspaces/ws_acme/devices";
    let listed = h.manager.devices("ws_acme", None).await.unwrap();
    assert_eq!(listed["devices"][0]["id"], json!(FAKE_DEVICE));
    h.manager.device_grants("ws_acme", None).await.unwrap();
    assert_eq!(
        h.server.with(|s| s.work_reads.clone()),
        vec![base.to_string(), format!("{base}/grants")]
    );

    let device = |id: &str, key: &str| DeviceRevokeRequest {
        workspace_id: "ws_acme".into(),
        device_id: id.into(),
        idempotency_key: key.into(),
    };
    let grant = |id: &str, key: &str| DeviceGrantRevokeRequest {
        workspace_id: "ws_acme".into(),
        grant_id: id.into(),
        idempotency_key: key.into(),
    };
    let gone = h
        .manager
        .device_revoke(&device(FAKE_DEVICE, DECISION_KEY))
        .await
        .unwrap();
    assert_eq!(gone["device"]["state"], json!("revoked"));
    let ended = h
        .manager
        .device_grant_revoke(&grant(WORK_UUID, DECISION_KEY))
        .await
        .unwrap();
    assert_eq!(ended["grant"]["id"], json!(WORK_UUID));
    let key = Some(DECISION_KEY.to_string());
    assert_eq!(
        h.server.with(|s| s.decisions.clone()),
        vec![
            (
                format!("{base}/{FAKE_DEVICE}/revoke"),
                key.clone(),
                "{}".to_string()
            ),
            (
                format!("{base}/grants/{WORK_UUID}/revoke"),
                key,
                "{}".to_string()
            ),
        ]
    );

    // A malformed id or key, or a workspace id that is not one, never reaches the server.
    let mut elsewhere = device(FAKE_DEVICE, DECISION_KEY);
    elsewhere.workspace_id = "../x".into();
    let mut refused = vec![h.manager.device_revoke(&elsewhere).await.unwrap_err()];
    for (id, key) in [
        ("grants", DECISION_KEY),
        ("../x", DECISION_KEY),
        ("", DECISION_KEY),
        (FAKE_DEVICE, ""),
        (FAKE_DEVICE, "revoke-1"),
    ] {
        refused.push(h.manager.device_revoke(&device(id, key)).await.unwrap_err());
        refused.push(
            h.manager
                .device_grant_revoke(&grant(id, key))
                .await
                .unwrap_err(),
        );
    }
    for error in refused {
        assert_eq!(error.details.unwrap()["relay_code"], json!("not_sent"));
    }
    assert_eq!(h.server.with(|s| s.decisions.len()), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn setup_cards_are_listed_for_one_conversation_and_answered_once() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let base = "/api/client/v1/workspaces/ws_acme/actions";
    let list = |key: &str, status: Option<&str>| SetupActionsRequest {
        workspace_id: "ws_acme".into(),
        session_key: key.into(),
        status: status.map(str::to_owned),
    };
    h.manager
        .setup_actions(&list("agent:a:app", None), None)
        .await
        .unwrap();
    h.manager
        .setup_actions(&list("agent:a:app", Some("pending")), None)
        .await
        .unwrap();
    h.manager
        .setup_actions(&list("agent:a:app", Some("resolved")), None)
        .await
        .unwrap();
    let asked = format!("{base}?session_key=agent%3Aa%3Aapp");
    assert_eq!(
        h.server.with(|s| s.work_reads.clone()),
        vec![
            asked.clone(),
            format!("{asked}&status=pending"),
            format!("{asked}&status=resolved")
        ]
    );
    let long = "k".repeat(257);
    for (key, status) in [
        ("", None),
        ("a/b", None),
        (long.as_str(), None),
        ("k", Some("failed")),
    ] {
        assert!(h
            .manager
            .setup_actions(&list(key, status), None)
            .await
            .is_err());
    }

    let answer = |id: &str, response: serde_json::Value| SetupActionRespondRequest {
        workspace_id: "ws_acme".into(),
        action_id: id.into(),
        response,
    };
    // The fake server answers every card "finish this in the console".
    let refused = h
        .manager
        .setup_action_respond(&answer(WORK_UUID, json!({ "decision": "confirm" })))
        .await
        .unwrap_err();
    assert_eq!(refused.code, "FAILED_PRECONDITION");
    let details = refused.details.unwrap();
    assert_eq!(details["relay_code"], json!("console_required"));
    assert_eq!(
        details["console_url"],
        json!("https://console.example/workspaces/ws_acme")
    );
    let sent = vec![(
        format!("{base}/{WORK_UUID}/respond"),
        None,
        r#"{"response":{"decision":"confirm"}}"#.to_string(),
    )];
    assert_eq!(h.server.with(|s| s.decisions.clone()), sent);

    // A malformed id or an answer this app never sends stays here.
    for bad in [
        answer("../x", json!({})),
        answer(WORK_UUID, json!({ "secret": "x" })),
        answer(WORK_UUID, json!(null)),
    ] {
        let error = h.manager.setup_action_respond(&bad).await.unwrap_err();
        assert_eq!(error.details.unwrap()["relay_code"], json!("not_sent"));
    }
    assert_eq!(h.server.with(|s| s.decisions.len()), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_that_hands_over_a_setup_card_names_it_and_says_nothing() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let hand_over = || StreamRequest {
        message: String::new(),
        session_key: Some("agent:a:app".into()),
        setup_action_id: Some(WORK_UUID.into()),
        ..chat()
    };
    h.manager.stream(&hand_over(), &mut |_| {}).await.unwrap();
    let calls = h.server.with(|s| s.calls.len());
    for bad in [
        StreamRequest {
            message: "hi".into(),
            ..hand_over()
        },
        StreamRequest {
            session_key: None,
            ..hand_over()
        },
        StreamRequest {
            setup_action_id: Some("../x".into()),
            ..hand_over()
        },
        StreamRequest {
            media: Some(Vec::new()),
            ..hand_over()
        },
        StreamRequest {
            setup_action_id: None,
            ..hand_over()
        },
    ] {
        assert!(h.manager.stream(&bad, &mut |_| {}).await.is_err());
    }
    assert_eq!(h.server.with(|s| s.calls.len()), calls);
}

const DECISION_KEY: &str = "0b7f3c1e-2a4d-4c8e-9f10-1234567890ab";
const WORK_UUID: &str = "5d0c2a9e-7b1f-4e3a-8c6d-0f9e8d7c6b5a";

fn decision(id: &str, kind: &str, reason: Option<&str>) -> ApprovalDecisionRequest {
    ApprovalDecisionRequest {
        workspace_id: "ws_acme".into(),
        approval_id: id.into(),
        decision: kind.into(),
        command_hash: Some("sha256:a".into()),
        approval_type: None,
        reason: reason.map(str::to_owned),
        idempotency_key: DECISION_KEY.into(),
    }
}

/// A decision on a workflow approval, which the server serves without a command or hash.
fn workflow_decision(
    kind: &str,
    approval_type: &str,
    reason: Option<&str>,
) -> ApprovalDecisionRequest {
    ApprovalDecisionRequest {
        command_hash: None,
        approval_type: Some(approval_type.into()),
        ..decision("wfnode:run-1:approve_step:1", kind, reason)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_work_reads_name_one_route_each_and_refuse_values_outside_the_shape() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let ws = |scope: &str| ApprovalsRequest {
        workspace_id: "ws_acme".into(),
        scope: scope.into(),
        status: None,
    };
    let list = h.manager.approvals(&ws("workspace"), None).await.unwrap();
    assert_eq!(list["approvals"][0]["external_id"], json!("exec-1"));
    h.manager.work_tasks("ws_acme", None).await.unwrap();
    let task = WorkTaskRequest {
        workspace_id: "ws_acme".into(),
        task_id: WORK_UUID.into(),
    };
    h.manager.work_task(&task, None).await.unwrap();
    h.manager.teams("ws_acme", None).await.unwrap();
    let team_tasks = TeamTasksRequest {
        workspace_id: "ws_acme".into(),
        team_id: WORK_UUID.into(),
    };
    h.manager.team_tasks(&team_tasks, None).await.unwrap();
    let team_task = TeamTaskRequest {
        workspace_id: "ws_acme".into(),
        team_id: WORK_UUID.into(),
        task_id: WORK_UUID.into(),
    };
    h.manager.team_task(&team_task, None).await.unwrap();
    let timeline = RunTimelineRequest {
        workspace_id: "ws_acme".into(),
        run_id: "run-1".into(),
        limit: Some(200),
    };
    h.manager.run_timeline(&timeline, None).await.unwrap();
    let base = "/api/client/v1/workspaces/ws_acme";
    assert_eq!(
        h.server.with(|s| s.work_reads.clone()),
        vec![
            format!("{base}/approvals?scope=workspace&status=pending&limit=100"),
            format!("{base}/tasks?mine=true&limit=100"),
            format!("{base}/tasks/{WORK_UUID}"),
            format!("{base}/teams"),
            format!("{base}/teams/{WORK_UUID}/tasks?filter=all&limit=100"),
            format!("{base}/teams/{WORK_UUID}/tasks/{WORK_UUID}"),
            format!("{base}/runs/run-1/timeline?limit=200"),
        ]
    );

    // A value outside the server's shape never leaves the host.
    let before = h.server.with(|s| s.calls.len());
    assert_eq!(
        code(h.manager.approvals(&ws("all"), None).await),
        "INVALID_REQUEST"
    );
    for id in ["abc", "../teams", &format!(" {WORK_UUID}")] {
        let bad = WorkTaskRequest {
            workspace_id: "ws_acme".into(),
            task_id: id.into(),
        };
        assert_eq!(
            code(h.manager.work_task(&bad, None).await),
            "INVALID_REQUEST",
            "{id:?}"
        );
    }
    for (run, limit) in [
        ("..", None),
        ("a/b", None),
        ("run-1", Some(0)),
        ("run-1", Some(500)),
    ] {
        let bad = RunTimelineRequest {
            workspace_id: "ws_acme".into(),
            run_id: run.into(),
            limit,
        };
        assert_eq!(
            code(h.manager.run_timeline(&bad, None).await),
            "INVALID_REQUEST",
            "{run:?}"
        );
    }
    assert_eq!(h.server.with(|s| s.calls.len()), before);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_decided_approvals_read_names_only_the_persons_own_and_an_unknown_status_never_leaves() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let read = |scope: &str, status: Option<&str>| ApprovalsRequest {
        workspace_id: "ws_acme".into(),
        scope: scope.into(),
        status: status.map(str::to_owned),
    };
    // A decided status goes out as the person's own approvals only, at most 20, whatever scope
    // was asked; the pending read keeps the scope it was given.
    for (scope, status) in [
        ("mine", "approved"),
        ("workspace", "denied"),
        ("mine", "expired"),
        ("workspace", "pending"),
    ] {
        h.manager
            .approvals(&read(scope, Some(status)), None)
            .await
            .unwrap();
    }
    let base = "/api/client/v1/workspaces/ws_acme/approvals";
    assert_eq!(
        h.server.with(|s| s.work_reads.clone()),
        vec![
            format!("{base}?scope=mine&status=approved&limit=20"),
            format!("{base}?scope=mine&status=denied&limit=20"),
            format!("{base}?scope=mine&status=expired&limit=20"),
            format!("{base}?scope=workspace&status=pending&limit=100"),
        ]
    );

    // A status outside the server's four is refused before anything is sent.
    let before = h.server.with(|s| s.calls.len());
    for status in ["all", "Approved", "", "approved&scope=workspace"] {
        assert_eq!(
            code(h.manager.approvals(&read("mine", Some(status)), None).await),
            "INVALID_REQUEST",
            "{status:?}"
        );
    }
    assert_eq!(h.server.with(|s| s.calls.len()), before);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_member_who_may_not_decide_gets_the_servers_refusal_code_for_the_workspace_read() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    h.server.with(|s| s.approvals_decider = false);
    let read = ApprovalsRequest {
        workspace_id: "ws_acme".into(),
        scope: "workspace".into(),
        status: None,
    };
    let refused = h.manager.approvals(&read, None).await.unwrap_err();
    assert_eq!(refused.code, "PERMISSION_DENIED");
    assert_eq!(
        refused.details.as_ref().unwrap()["relay_code"],
        json!("workspace_approvals_forbidden")
    );
    // A decision is refused the same way, sent once.
    let denied = h
        .manager
        .approval_decide(&decision("exec-1", "approve", None))
        .await
        .unwrap_err();
    assert_eq!(denied.code, "PERMISSION_DENIED");
    assert_eq!(h.server.with(|s| s.decisions.len()), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_decision_sends_one_keyed_rebuilt_body_and_keeps_a_conflicts_reason() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let answer = h
        .manager
        .approval_decide(&decision("exec-1", "deny", Some("  not now  ")))
        .await
        .unwrap();
    assert_eq!(answer["approval"]["status"], json!("denied"));
    let route = "/api/client/v1/workspaces/ws_acme/approvals/exec-1/deny".to_string();
    let sent = h.server.with(|s| s.decisions.clone());
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].0, route);
    assert_eq!(sent[0].1.as_deref(), Some(DECISION_KEY));
    let body: Value = serde_json::from_str(&sent[0].2).unwrap();
    assert_eq!(
        body,
        json!({ "command_hash": "sha256:a", "reason": "not now" })
    );

    // Someone else decided first: the conflict keeps its reason code, and is not sent again.
    h.server.with(|s| {
        s.decisions.clear();
        s.approval_conflict = Some("already_decided".into());
    });
    let conflict = h
        .manager
        .approval_decide(&decision("exec-1", "approve", None))
        .await
        .unwrap_err();
    assert_eq!(conflict.code, "FAILED_PRECONDITION");
    let details = conflict.details.unwrap();
    assert_eq!(details["relay_code"], json!("approval_conflict"));
    assert_eq!(details["reason"], json!("already_decided"));
    assert_eq!(h.server.with(|s| s.decisions.len()), 1);

    // The workflow's reason for refusing this person's approve is passed on as its code.
    for code in [
        "requester_cannot_decide",
        "draft_changed",
        "optimizer_draft",
        "invalid_scope",
    ] {
        h.server.with(|s| s.approval_conflict = Some(code.into()));
        let refused = h
            .manager
            .approval_decide(&decision("exec-1", "approve", None))
            .await
            .unwrap_err();
        assert_eq!(refused.code, "FAILED_PRECONDITION");
        assert_eq!(refused.details.unwrap()["reason"], json!(code));
    }

    // A reason code the client does not know is dropped, never the server's text passed on.
    h.server
        .with(|s| s.approval_conflict = Some("Someone else did it".into()));
    let unknown = h
        .manager
        .approval_decide(&decision("exec-1", "approve", None))
        .await
        .unwrap_err();
    assert!(unknown.details.unwrap().get("reason").is_none());

    // A value outside the shape never leaves the host.
    let before = h.server.with(|s| s.calls.len());
    for bad in [
        decision("exec-1", "deny", None),
        decision("exec-1", "deny", Some("   ")),
        decision("exec-1", "always", None),
        decision("..", "approve", None),
        decision("exec-1", "deny", Some("bad\u{0}")),
        decision("exec-1", "deny", Some(&"x".repeat(1001))),
        ApprovalDecisionRequest {
            command_hash: Some(String::new()),
            ..decision("exec-1", "approve", None)
        },
        ApprovalDecisionRequest {
            command_hash: Some("has space".into()),
            ..decision("exec-1", "approve", None)
        },
        // No hash is taken only for a workflow approval: never for a command's.
        ApprovalDecisionRequest {
            command_hash: None,
            ..decision("exec-1", "approve", None)
        },
        ApprovalDecisionRequest {
            command_hash: None,
            approval_type: Some("exec_shell".into()),
            ..decision("exec-1", "approve", None)
        },
        ApprovalDecisionRequest {
            approval_type: Some("exec_shell".into()),
            ..decision("exec-1", "approve", None)
        },
        workflow_decision("deny", "workflow_node", None),
        ApprovalDecisionRequest {
            idempotency_key: "retry-1".into(),
            ..decision("exec-1", "approve", None)
        },
    ] {
        let refused = h.manager.approval_decide(&bad).await.unwrap_err();
        assert_eq!(refused.code, "INVALID_REQUEST", "{bad:?}");
        // Refused here, so the app says nothing was sent rather than that the server refused it.
        assert_eq!(
            refused.details.unwrap()["relay_code"],
            json!("not_sent"),
            "{bad:?}"
        );
    }
    assert_eq!(h.server.with(|s| s.calls.len()), before);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_workflow_decision_is_sent_without_a_hash_or_its_type() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let route = |kind: &str| {
        format!("/api/client/v1/workspaces/ws_acme/approvals/wfnode:run-1:approve_step:1/{kind}")
    };
    for (request, kind, body) in [
        (
            workflow_decision("approve", "workflow_node", None),
            "approve",
            json!({}),
        ),
        (
            workflow_decision("deny", "workflow_node", Some("  wrong data  ")),
            "deny",
            json!({ "reason": "wrong data" }),
        ),
        (
            workflow_decision("approve", "workflow_publish", Some("ok")),
            "approve",
            json!({ "reason": "ok" }),
        ),
    ] {
        h.server.with(|s| s.decisions.clear());
        // The server's answer is the server's: this host only shapes what it sends.
        let _ = h.manager.approval_decide(&request).await;
        let sent = h.server.with(|s| s.decisions.clone());
        assert_eq!(sent.len(), 1, "{request:?}");
        assert_eq!(sent[0].0, route(kind));
        assert_eq!(sent[0].1.as_deref(), Some(DECISION_KEY));
        assert_eq!(serde_json::from_str::<Value>(&sent[0].2).unwrap(), body);
    }

    // A served hash is still sent as given, with the type checked and dropped.
    h.server.with(|s| s.decisions.clear());
    let hashed = ApprovalDecisionRequest {
        command_hash: Some("sha256:wf".into()),
        ..workflow_decision("approve", "workflow_node", None)
    };
    h.manager.approval_decide(&hashed).await.unwrap();
    let sent = h.server.with(|s| s.decisions.clone());
    assert_eq!(
        serde_json::from_str::<Value>(&sent[0].2).unwrap(),
        json!({ "command_hash": "sha256:wf" })
    );

    // The server's own refusal of a body keeps no `not_sent` code.
    h.server.with(|s| s.decisions.clear());
    let refused = h
        .manager
        .approval_decide(&workflow_decision("approve", "workflow_node", None))
        .await
        .unwrap_err();
    assert_ne!(
        refused.details.and_then(|d| d.get("relay_code").cloned()),
        Some(json!("not_sent"))
    );
    assert_eq!(h.server.with(|s| s.decisions.len()), 1);
}

#[path = "session_file_tests.rs"]
mod file_open;

fn resolve(decision: &str, response: Option<&str>) -> InteractionResolveRequest {
    InteractionResolveRequest {
        workspace_id: "ws_acme".into(),
        case_id: FAKE_CASE.into(),
        decision: decision.into(),
        expected_action_hash: "ah-1".into(),
        response: response.map(str::to_owned),
        idempotency_key: DECISION_KEY.into(),
    }
}

fn stop() -> WorkTaskStopRequest {
    WorkTaskStopRequest {
        workspace_id: "ws_acme".into(),
        task_id: FAKE_DOCUMENT.into(),
        idempotency_key: DECISION_KEY.into(),
    }
}

fn review(decision: &str, text: Option<&str>) -> TeamTaskReviewRequest {
    TeamTaskReviewRequest {
        workspace_id: "ws_acme".into(),
        team_id: FAKE_CASE.into(),
        task_id: FAKE_DOCUMENT.into(),
        decision: decision.into(),
        text: text.map(str::to_owned),
        idempotency_key: DECISION_KEY.into(),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_task_stop_sends_one_keyed_empty_body() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let answer = h.manager.work_task_stop(&stop()).await.unwrap();
    assert_eq!(answer["task"]["status"], json!("cancelled"));
    let path = format!("/api/client/v1/workspaces/ws_acme/tasks/{FAKE_DOCUMENT}/stop");
    let one = (path, Some(DECISION_KEY.to_string()), "{}".to_string());
    assert_eq!(h.server.with(|s| s.decisions.clone()), vec![one.clone()]);

    // Not stopped yet: said once with its code, never sent again by the host. The app's retry
    // carries the same key.
    h.server.with(|s| {
        s.decisions.clear();
        s.stop_pending = true;
    });
    let pending = h.manager.work_task_stop(&stop()).await.unwrap_err();
    assert_eq!(
        pending.details,
        Some(json!({ "relay_code": "runtime_unavailable", "status": 503 }))
    );
    assert_eq!(h.server.with(|s| s.decisions.clone()), vec![one]);

    let before = h.server.with(|s| s.calls.len());
    for bad in [
        WorkTaskStopRequest {
            task_id: "..".into(),
            ..stop()
        },
        WorkTaskStopRequest {
            idempotency_key: "retry-1".into(),
            ..stop()
        },
        WorkTaskStopRequest {
            workspace_id: "../x".into(),
            ..stop()
        },
    ] {
        let refused = h.manager.work_task_stop(&bad).await.unwrap_err();
        assert_eq!(
            refused.details.unwrap()["relay_code"],
            json!("not_sent"),
            "{bad:?}"
        );
    }
    assert_eq!(h.server.with(|s| s.calls.len()), before);
    // A reason is not part of the request at all.
    let with_reason =
        json!({ "workspaceId": "w", "taskId": "t", "idempotencyKey": "k", "reason": "x" });
    assert!(serde_json::from_value::<WorkTaskStopRequest>(with_reason).is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_team_task_review_sends_one_keyed_rebuilt_body_and_keeps_a_closed_task() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let long = "đ".repeat(2000);
    for (asked, body) in [
        (review("approve", None), json!({})),
        (
            review("approve", Some("  Good.  ")),
            json!({ "comment": "Good." }),
        ),
        (review("reject", Some("   ")), json!({})),
        (review("reject", Some(&long)), json!({ "reason": long })),
    ] {
        h.server.with(|s| s.decisions.clear());
        h.manager.team_task_review(&asked).await.unwrap();
        let sent = h.server.with(|s| s.decisions.clone());
        assert_eq!(sent.len(), 1);
        assert_eq!(
            sent[0].0,
            format!(
                "/api/client/v1/workspaces/ws_acme/teams/{FAKE_CASE}/tasks/{FAKE_DOCUMENT}/{}",
                asked.decision
            )
        );
        assert_eq!(sent[0].1.as_deref(), Some(DECISION_KEY));
        assert_eq!(serde_json::from_str::<Value>(&sent[0].2).unwrap(), body);
    }

    // The task left review first: the reason code and the task as it stands are kept.
    h.server.with(|s| {
        s.decisions.clear();
        s.review_closed = Some("state_changed".into());
    });
    let closed = h
        .manager
        .team_task_review(&review("reject", None))
        .await
        .unwrap_err();
    assert_eq!(closed.code, "FAILED_PRECONDITION");
    let details = closed.details.unwrap();
    assert_eq!(details["relay_code"], json!("action_closed"));
    assert_eq!(details["reason"], json!("state_changed"));
    assert_eq!(details["task"]["status"], json!("completed"));
    assert!(details.get("case").is_none());
    assert_eq!(h.server.with(|s| s.decisions.len()), 1);
    h.server
        .with(|s| s.review_closed = Some("Someone else did it".into()));
    let unknown = h
        .manager
        .team_task_review(&review("reject", None))
        .await
        .unwrap_err();
    assert!(unknown.details.unwrap().get("reason").is_none());

    // A value outside the shape never leaves the host.
    let before = h.server.with(|s| s.calls.len());
    for bad in [
        review("deny", None),
        review("../stop", None),
        review("approve", Some("bad\u{0}")),
        review("reject", Some(&"x".repeat(2001))),
        TeamTaskReviewRequest {
            team_id: "..".into(),
            ..review("approve", None)
        },
        TeamTaskReviewRequest {
            task_id: "abc".into(),
            ..review("approve", None)
        },
        TeamTaskReviewRequest {
            idempotency_key: String::new(),
            ..review("approve", None)
        },
    ] {
        let refused = h.manager.team_task_review(&bad).await.unwrap_err();
        assert_eq!(
            refused.details.unwrap()["relay_code"],
            json!("not_sent"),
            "{bad:?}"
        );
    }
    assert_eq!(h.server.with(|s| s.calls.len()), before);
}

#[tokio::test(flavor = "multi_thread")]
async fn interaction_reads_name_one_shown_kind_and_one_case() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let list = |kind: &str| InteractionsRequest {
        workspace_id: "ws_acme".into(),
        kind: kind.into(),
    };
    for kind in ["approval", "consultation"] {
        let answer = h.manager.interactions(&list(kind), None).await.unwrap();
        assert_eq!(answer["cases"][0]["id"], json!(FAKE_CASE));
    }
    let one = InteractionRequest {
        workspace_id: "ws_acme".into(),
        case_id: FAKE_CASE.into(),
    };
    let answer = h.manager.interaction(&one, None).await.unwrap();
    assert_eq!(answer["case"]["state"], json!("pending"));
    let base = "/api/client/v1/workspaces/ws_acme/interactions";
    assert_eq!(
        h.server.with(|s| s.work_reads.clone()),
        vec![
            format!("{base}?kind=approval&state=pending&limit=100"),
            format!("{base}?kind=consultation&state=pending&limit=100"),
            format!("{base}/{FAKE_CASE}"),
        ]
    );

    // A takeover, an unknown kind or a case id that is not one UUID is refused before anything is sent.
    let before = h.server.with(|s| s.calls.len());
    for kind in ["takeover", "", "approval&kind=takeover", "Approval"] {
        assert_eq!(
            code(h.manager.interactions(&list(kind), None).await),
            "INVALID_REQUEST",
            "{kind:?}"
        );
    }
    for id in ["..", "abc", &format!("{FAKE_CASE}/resolve")] {
        let bad = InteractionRequest {
            workspace_id: "ws_acme".into(),
            case_id: id.to_string(),
        };
        assert_eq!(
            code(h.manager.interaction(&bad, None).await),
            "INVALID_REQUEST",
            "{id:?}"
        );
    }
    assert_eq!(h.server.with(|s| s.calls.len()), before);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_case_decision_sends_one_keyed_rebuilt_body_and_keeps_a_conflicts_case() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let answer = h
        .manager
        .interaction_resolve(&resolve("respond", Some("  Use the March invoice.  ")))
        .await
        .unwrap();
    assert_eq!(answer["case"]["state"], json!("responded"));
    let sent = h.server.with(|s| s.decisions.clone());
    assert_eq!(sent.len(), 1);
    assert_eq!(
        sent[0].0,
        format!("/api/client/v1/workspaces/ws_acme/interactions/{FAKE_CASE}/resolve")
    );
    assert_eq!(sent[0].1.as_deref(), Some(DECISION_KEY));
    let body: Value = serde_json::from_str(&sent[0].2).unwrap();
    assert_eq!(
        body,
        json!({ "decision": "respond", "expected_action_hash": "ah-1", "response": "Use the March invoice." })
    );
    h.manager
        .interaction_resolve(&resolve("approve", None))
        .await
        .unwrap();
    let body: Value = serde_json::from_str(&h.server.with(|s| s.decisions[1].2.clone())).unwrap();
    assert_eq!(
        body,
        json!({ "decision": "approve", "expected_action_hash": "ah-1" })
    );

    // Someone else decided first: the conflict keeps its reason code and the case as it stands,
    // and is not sent again.
    h.server.with(|s| {
        s.decisions.clear();
        s.interaction_conflict = Some("already_resolved".into());
    });
    let conflict = h
        .manager
        .interaction_resolve(&resolve("deny", None))
        .await
        .unwrap_err();
    assert_eq!(conflict.code, "FAILED_PRECONDITION");
    let details = conflict.details.unwrap();
    assert_eq!(details["relay_code"], json!("interaction_conflict"));
    assert_eq!(details["reason"], json!("already_resolved"));
    assert_eq!(details["case"]["state"], json!("approved"));
    assert_eq!(h.server.with(|s| s.decisions.len()), 1);

    // A reason code the client does not know is dropped, never the server's text passed on.
    h.server
        .with(|s| s.interaction_conflict = Some("Someone else did it".into()));
    let unknown = h
        .manager
        .interaction_resolve(&resolve("deny", None))
        .await
        .unwrap_err();
    assert!(unknown.details.unwrap().get("reason").is_none());

    // A value outside the shape never leaves the host.
    let before = h.server.with(|s| s.calls.len());
    for bad in [
        resolve("ask_more", None),
        resolve("always", None),
        resolve("respond", None),
        resolve("respond", Some("   ")),
        resolve("respond", Some("bad\u{0}")),
        resolve("respond", Some(&"x".repeat(4001))),
        resolve("approve", Some("an answer")),
        InteractionResolveRequest {
            expected_action_hash: String::new(),
            ..resolve("approve", None)
        },
        InteractionResolveRequest {
            expected_action_hash: "has space".into(),
            ..resolve("approve", None)
        },
        InteractionResolveRequest {
            expected_action_hash: "h".repeat(129),
            ..resolve("approve", None)
        },
        InteractionResolveRequest {
            case_id: "..".into(),
            ..resolve("approve", None)
        },
        InteractionResolveRequest {
            idempotency_key: "retry-1".into(),
            ..resolve("approve", None)
        },
    ] {
        let refused = h.manager.interaction_resolve(&bad).await.unwrap_err();
        assert_eq!(refused.code, "INVALID_REQUEST", "{bad:?}");
        assert_eq!(
            refused.details.unwrap()["relay_code"],
            json!("not_sent"),
            "{bad:?}"
        );
    }
    assert_eq!(h.server.with(|s| s.calls.len()), before);
}

#[tokio::test(flavor = "multi_thread")]
async fn only_a_conflict_answer_is_read_past_the_error_body_limit() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    // A conflict whose case is larger than any other error answer is read still keeps the case.
    h.server.with(|s| {
        s.interaction_conflict = Some("already_resolved".into());
        s.interaction_padding = 200 * 1024;
    });
    let conflict = h
        .manager
        .interaction_resolve(&resolve("deny", None))
        .await
        .unwrap_err();
    let details = conflict.details.unwrap();
    assert_eq!(details["relay_code"], json!("interaction_conflict"));
    assert_eq!(details["case"]["state"], json!("approved"));

    // A refusal of the same size is not read whole: no code from its body is passed on.
    h.server.with(|s| s.interaction_read_refused = true);
    let read = InteractionRequest {
        workspace_id: "ws_acme".into(),
        case_id: FAKE_CASE.to_string(),
    };
    let large = h.manager.interaction(&read, None).await.unwrap_err();
    assert_eq!(large.code, "PERMISSION_DENIED");
    assert_ne!(
        large.details.unwrap()["relay_code"],
        json!("interaction_forbidden")
    );
    // Within the limit, its code is passed on.
    h.server.with(|s| s.interaction_padding = 0);
    let small = h.manager.interaction(&read, None).await.unwrap_err();
    assert_eq!(
        small.details.unwrap()["relay_code"],
        json!("interaction_forbidden")
    );
}

#[test]
fn a_case_conflicts_case_is_kept_only_for_that_code() {
    let conflict = |code: &str| ApiError::Status {
        status: 409,
        code: code.to_string(),
        message: "server text".to_string(),
        retry_after_seconds: None,
        reason: Some("already_resolved".into()),
        conflict_case: Some(Box::new(json!({ "id": FAKE_CASE, "state": "approved" }))),
        owner_can_reconnect: false,
    };
    let mapped = map_api_error(&conflict("interaction_conflict"), true);
    assert_eq!(mapped.code, "FAILED_PRECONDITION");
    let details = mapped.details.unwrap();
    assert_eq!(details["case"]["state"], json!("approved"));
    assert_eq!(details["reason"], json!("already_resolved"));
}

/// A server list of workspaces by id and status.
fn listed(entries: &[(&str, &str)]) -> Option<Value> {
    let workspaces: Vec<Value> = entries
        .iter()
        .map(|(id, status)| json!({ "id": id, "name": format!("Name {id}"), "role": "member", "status": status }))
        .collect();
    Some(json!({ "workspaces": workspaces }))
}

fn opened(session: &SessionView) -> Option<String> {
    match session {
        SessionView::SignedIn { account } => account.workspace.as_ref().map(|w| w.id.clone()),
        SessionView::SignedOut { .. } => None,
    }
}

/// Signed in while no workspace was open, as every record without a workspace is made.
async fn without_workspace() -> Harness {
    let h = Harness::new(Browser::Approve).await;
    h.server
        .with(|s| s.workspaces = listed(&[("ws_new", "not_ready")]));
    assert_eq!(h.sign_in().await.workspace, None);
    h
}

#[tokio::test(flavor = "multi_thread")]
async fn an_opened_workspace_is_the_one_open_after_a_restart() {
    let h = without_workspace().await;
    let before = h.manager.snapshot().generation;
    // An older workspace opened too, and the server lists it first.
    h.server
        .with(|s| s.workspaces = listed(&[("ws_old", "active"), ("ws_new", "active")]));
    h.manager.open_workspace("ws_new", None).await.unwrap();
    assert_eq!(opened(&h.manager.session()).as_deref(), Some("ws_new"));
    // Published like any session change.
    assert_eq!(h.last_event(), Some(h.manager.session()));
    assert_eq!(h.manager.snapshot().generation, before + 1);
    let accounts = h.manager.accounts().await.unwrap();
    assert_eq!(accounts[0].workspace.as_ref().unwrap().name, "Name ws_new");

    let next = h.restart();
    next.manager.restore().await;
    assert_eq!(next.manager.session(), h.manager.session());
    // Opening it again changes nothing, and a call that does not know it never replaces it.
    let known = next.manager.snapshot();
    next.manager.open_workspace("ws_new", None).await.unwrap();
    for from in [None, Some("ws_older")] {
        let refused = next
            .manager
            .open_workspace("ws_old", from)
            .await
            .unwrap_err();
        assert_eq!(refused.code, "FAILED_PRECONDITION");
        assert_eq!(
            refused.details,
            Some(json!({ "relay_code": "workspace_in_use" }))
        );
    }
    assert_eq!(next.manager.snapshot(), known);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restored_record_without_a_workspace_opens_one() {
    let h = without_workspace().await;
    let next = h.restart();
    next.manager.restore().await;
    assert_eq!(opened(&next.manager.session()), None);
    h.server
        .with(|s| s.workspaces = listed(&[("ws_a", "ready"), ("ws_b", "active")]));
    next.manager.open_workspace("ws_a", None).await.unwrap();
    let third = h.restart();
    third.manager.restore().await;
    assert_eq!(opened(&third.manager.session()).as_deref(), Some("ws_a"));
    // The sign-in itself is untouched.
    assert!(third.manager.workspaces(None).await.is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_person_leaves_a_suspended_workspace_and_comes_back_to_it_later() {
    for gone in [&[("ws_acme", "suspended")][..], &[]] {
        let h = Harness::new(Browser::Approve).await;
        h.sign_in().await;
        let list: Vec<_> = gone.iter().copied().chain([("ws_b", "active")]).collect();
        h.server.with(|s| s.workspaces = listed(&list));
        // Without naming the workspace left, as when the app opens a first one, nothing moves.
        let refused = h.manager.open_workspace("ws_b", None).await.unwrap_err();
        assert_eq!(refused.code, "FAILED_PRECONDITION");
        assert_eq!(opened(&h.manager.session()).as_deref(), Some("ws_acme"));
        h.manager
            .open_workspace("ws_b", Some("ws_acme"))
            .await
            .unwrap();
        let next = h.restart();
        next.manager.restore().await;
        assert_eq!(opened(&next.manager.session()).as_deref(), Some("ws_b"));

        // Active again: the way back is open although the other one is still open too.
        h.server
            .with(|s| s.workspaces = listed(&[("ws_acme", "active"), ("ws_b", "active")]));
        next.manager
            .open_workspace("ws_acme", Some("ws_b"))
            .await
            .unwrap();
        let third = h.restart();
        third.manager.restore().await;
        assert_eq!(opened(&third.manager.session()).as_deref(), Some("ws_acme"));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn only_a_listed_open_workspace_is_opened() {
    let h = without_workspace().await;
    h.server.with(|s| {
        s.workspaces = listed(&[
            ("ws_off", "suspended"),
            ("ws_new", "not_ready"),
            ("ws_odd", "setting_up"),
            ("ws/x", "active"),
            ("ws_ok", "active"),
        ])
    });
    let before = h.manager.snapshot();
    for id in ["ws_off", "ws_new", "ws_odd", "ws_unknown"] {
        let refused = h.manager.open_workspace(id, None).await.unwrap_err();
        assert_eq!(refused.code, "NOT_FOUND", "{id}");
        assert_eq!(
            refused.details,
            Some(json!({ "relay_code": "workspace_not_open" })),
            "{id}"
        );
    }
    let asked = ran_as(&h, "/api/client/v1/workspaces").len();
    let long = "a".repeat(65);
    for id in ["", "..", "ws/x", "ws_ok/..", "ws ok", long.as_str()] {
        let refused = h.manager.open_workspace(id, None).await.unwrap_err();
        assert_eq!(refused.code, "INVALID_REQUEST", "{id}");
    }
    // A malformed id is refused before the server is asked.
    assert_eq!(ran_as(&h, "/api/client/v1/workspaces").len(), asked);
    assert_eq!(h.manager.snapshot(), before);
    let next = h.restart();
    next.manager.restore().await;
    assert_eq!(opened(&next.manager.session()), None);
}

/// Success answers that do not say which workspaces are open. A broken entry counts wherever it is,
/// also beside one that could be opened.
fn unreadable_lists() -> Vec<Value> {
    let mut answers = vec![
        json!({}),
        json!({ "workspaces": null }),
        json!({ "workspaces": {} }),
        json!([]),
    ];
    for broken in [
        json!(null),
        json!("x"),
        json!({ "name": "A", "status": "active" }),
        json!({ "id": 7, "name": "A", "status": "active" }),
        json!({ "id": "", "name": "A", "status": "active" }),
        json!({ "id": "ws_a", "name": "A" }),
        json!({ "id": "ws_a", "name": "A", "status": 1 }),
    ] {
        let good = json!({ "id": "ws_new", "name": "New", "role": "member", "status": "active" });
        answers.push(json!({ "workspaces": [good, broken] }));
        answers.push(json!({ "workspaces": [broken] }));
    }
    answers
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unreadable_list_opens_nothing_and_is_no_refusal() {
    let h = without_workspace().await;
    let before = h.manager.snapshot();
    for answer in unreadable_lists() {
        h.server.with(|s| s.workspaces = Some(answer.clone()));
        let failed = h.manager.open_workspace("ws_new", None).await.unwrap_err();
        assert_eq!(failed.code, "UNAVAILABLE", "{answer}");
        assert_eq!(
            failed.details,
            Some(json!({ "relay_code": UNEXPECTED_ANSWER })),
            "{answer}"
        );
    }
    assert_eq!(h.manager.snapshot(), before);
    // A workspace without a name is opened under its id, beside one of an unknown status.
    h.server.with(|s| {
        s.workspaces = Some(json!({ "workspaces": [
            { "id": "ws_odd", "status": "setting_up" },
            { "id": "ws_new", "status": "active" },
        ]}))
    });
    h.manager.open_workspace("ws_new", None).await.unwrap();
    assert_eq!(opened(&h.manager.session()).as_deref(), Some("ws_new"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_with_an_unreadable_list_fails_and_can_be_tried_again() {
    let h = Harness::new(Browser::Approve).await;
    for answer in unreadable_lists() {
        h.server.with(|s| s.workspaces = Some(answer.clone()));
        let failed = h
            .manager
            .begin("", "self-hosted", PageLocale::En, false, |_| {}, |_| {})
            .await
            .unwrap_err();
        assert_eq!(failed, AuthFailure::Failed, "{answer}");
        assert!(matches!(h.manager.session(), SessionView::SignedOut { .. }));
        assert!(h.manager.accounts().await.unwrap().is_empty());
    }
    // An empty list does say it: signed in, with no workspace.
    h.server.with(|s| s.workspaces = listed(&[]));
    assert_eq!(h.sign_in().await.workspace, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_workspace_answer_after_a_sign_out_opens_nothing() {
    let h = without_workspace().await;
    let SessionView::SignedIn { account } = h.manager.session() else {
        panic!("signed out");
    };
    h.server.with(|s| {
        s.workspaces = listed(&[("ws_new", "active")]);
        s.hold_once = Some(200);
    });
    let manager = h.manager.clone();
    let call = tokio::spawn(async move { manager.open_workspace("ws_new", None).await });
    h.server.arrived.notified().await;
    h.manager.sign_out(&account.id).await.unwrap();
    h.server.proceed.notify_one();
    assert_eq!(call.await.unwrap().unwrap_err().code, "UNAUTHENTICATED");
    assert_eq!(h.manager.session(), SessionView::SIGNED_OUT);
    assert!(h
        .store
        .values
        .lock()
        .unwrap()
        .keys()
        .all(|k| !k.starts_with("account:")));
    let next = h.restart();
    next.manager.restore().await;
    assert_eq!(next.manager.session(), SessionView::SIGNED_OUT);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_workspace_answer_after_a_switch_or_a_new_sign_in_opens_nothing() {
    let (h, lan, minh) = lan_then_minh().await;
    for again in [false, true] {
        // Neither account has an open workspace when the command is sent.
        h.server.with(|s| {
            s.workspaces = listed(&[("ws_acme", "suspended"), ("ws_new", "active")]);
            s.hold_once = Some(200);
        });
        let manager = h.manager.clone();
        let call =
            tokio::spawn(async move { manager.open_workspace("ws_new", Some("ws_acme")).await });
        h.server.arrived.notified().await;
        h.manager.switch_to(&minh.id).await.unwrap();
        if again {
            // The same account again, by a later session.
            h.manager.switch_to(&lan.id).await.unwrap();
        }
        h.server.proceed.notify_one();
        assert_eq!(call.await.unwrap().unwrap_err().code, "ACCOUNT_CHANGED");
        for account in h.manager.accounts().await.unwrap() {
            assert_eq!(account.workspace.unwrap().id, "ws_acme");
        }
        assert_eq!(opened(&h.manager.session()).as_deref(), Some("ws_acme"));
        h.manager.switch_to(&lan.id).await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_switch_that_ends_first_wins_over_an_answer_that_waited_for_it() {
    let (h, _, minh) = lan_then_minh().await;
    h.server.with(|s| {
        s.workspaces = listed(&[("ws_acme", "suspended"), ("ws_new", "active")]);
        s.hold_once = Some(200);
    });
    let manager = h.manager.clone();
    let call = tokio::spawn(async move { manager.open_workspace("ws_new", Some("ws_acme")).await });
    h.server.arrived.notified().await;
    // The switch holds the session while its refresh is out; the list is answered meanwhile.
    h.server.with(|s| s.hold_refresh = true);
    let (manager, id) = (h.manager.clone(), minh.id.clone());
    let switch = tokio::spawn(async move { manager.switch_to(&id).await });
    h.server.arrived.notified().await;
    h.server.proceed.notify_one();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!call.is_finished());
    h.server.proceed.notify_one();
    assert_eq!(switch.await.unwrap().unwrap().id, minh.id);
    assert_eq!(call.await.unwrap().unwrap_err().code, "ACCOUNT_CHANGED");
    assert_eq!(opened(&h.manager.session()).as_deref(), Some("ws_acme"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_store_that_refuses_the_opened_workspace_keeps_it_for_this_run() {
    let h = without_workspace().await;
    h.server
        .with(|s| s.workspaces = listed(&[("ws_new", "active")]));
    h.store.broken.store(true, Ordering::SeqCst);
    h.manager.open_workspace("ws_new", None).await.unwrap();
    assert_eq!(opened(&h.manager.session()).as_deref(), Some("ws_new"));
    h.store.broken.store(false, Ordering::SeqCst);
    // The next start has none again and asks for one the same way.
    let next = h.restart();
    next.manager.restore().await;
    assert_eq!(opened(&next.manager.session()), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_store_that_refuses_a_replacement_starts_with_the_earlier_workspace_again() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    h.server
        .with(|s| s.workspaces = listed(&[("ws_acme", "suspended"), ("ws_b", "active")]));
    h.store.broken.store(true, Ordering::SeqCst);
    h.manager
        .open_workspace("ws_b", Some("ws_acme"))
        .await
        .unwrap();
    assert_eq!(opened(&h.manager.session()).as_deref(), Some("ws_b"));
    h.store.broken.store(false, Ordering::SeqCst);
    let next = h.restart();
    next.manager.restore().await;
    assert_eq!(opened(&next.manager.session()).as_deref(), Some("ws_acme"));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_change_is_sent_once_under_its_key_and_a_pending_approval_is_passed_on() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let key = "00000000-0000-4000-8000-0000000000b1";
    let change = |agent: Option<&str>, body: serde_json::Value, key: &str| AgentChangeRequest {
        workspace_id: "ws_acme".into(),
        agent_id: agent.map(str::to_owned),
        body,
        idempotency_key: key.into(),
    };
    let answer = h
        .manager
        .agent_change(&change(None, json!({ "name": "Support" }), key))
        .await
        .unwrap();
    assert_eq!(answer["approval"]["status"], "pending");
    h.manager
        .agent_change(&change(
            Some("support"),
            json!({ "deny_add": ["group:web"], "expected_version": "v1" }),
            key,
        ))
        .await
        .unwrap();
    for (agent, body, key) in [
        (None, json!({ "name": "a", "model": "m" }), key),
        (Some("a/b"), json!({ "validate_only": true }), key),
        (None, json!({ "name": "a" }), "not-a-uuid"),
    ] {
        let error = h
            .manager
            .agent_change(&change(agent, body, key))
            .await
            .unwrap_err();
        assert_eq!(error.details, Some(json!({ "relay_code": "not_sent" })));
    }
    let sent = h.server.with(|s| s.decisions.clone());
    let base = "/api/client/v1/workspaces/ws_acme/agents";
    assert_eq!(
        sent.iter()
            .map(|(target, key, _)| (target.as_str(), key.as_deref()))
            .collect::<Vec<_>>(),
        vec![
            (base, Some(key)),
            (&*format!("{base}/support/tools"), Some(key))
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_that_shows_no_certificate_never_opens_the_browser() {
    let world = World::new();
    let (_refusing, port) = refusing_port();
    let h = Harness::elsewhere(
        Browser::Approve,
        ManagedConfig::Absent,
        Elsewhere {
            api: world.api(),
            issuer: Issuer::parse(&format!("https://localhost:{port}")).unwrap(),
            pinning: false,
        },
    )
    .await;
    let failed = h
        .manager
        .begin("", "self-hosted", PageLocale::En, false, |_| {}, |_| {})
        .await
        .unwrap_err();
    assert_eq!(failed, AuthFailure::Unreachable);
    assert!(
        h.opened.lock().unwrap().is_empty(),
        "the browser did not open"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pinned_server_the_system_now_refuses_is_named_untrusted_at_its_preflight() {
    let world = World::new();
    let server = world.untrusted_server();
    let api = world.api();
    let issuer = Issuer::parse(&server.origin()).unwrap();
    api.set_pins(&issuer, &[world.pin()]);
    let h = Harness::elsewhere(
        Browser::Approve,
        ManagedConfig::Absent,
        Elsewhere {
            api,
            issuer,
            pinning: true,
        },
    )
    .await;
    let failed = h
        .manager
        .begin("", "self-hosted", PageLocale::En, false, |_| {}, |_| {})
        .await
        .unwrap_err();
    assert_eq!(failed, AuthFailure::CertificateUntrusted);
    assert!(
        h.opened.lock().unwrap().is_empty(),
        "the browser did not open"
    );
    assert!(server.requests().is_empty(), "nothing reached it");
}

/// The host's record of enrolments, as the session uses it.
#[derive(Default)]
struct FakeRecord {
    signing_out: Vec<super::session::Installation>,
    said: Mutex<Vec<String>>,
}

impl super::session::ComputerInstallations for FakeRecord {
    fn signing_out(&self, _account_id: &str) -> Vec<super::session::Installation> {
        self.signing_out.clone()
    }

    fn unenrolled(&self, _account_id: &str, device_id: &str) {
        self.said.lock().unwrap().push(format!("gone {device_id}"));
    }

    fn removing(&self, device_id: &str) {
        self.said
            .lock()
            .unwrap()
            .push(format!("removing {device_id}"));
    }

    fn removal_answered(&self, device_id: &str, removed: bool) {
        self.said
            .lock()
            .unwrap()
            .push(format!("answered {device_id} {removed}"));
    }
}

fn installation(workspace_id: &str) -> super::session::Installation {
    super::session::Installation {
        workspace_id: workspace_id.into(),
        device_id: super::fake_server::FAKE_DEVICE.into(),
    }
}

fn keep_record(h: &Harness, signing_out: Vec<super::session::Installation>) -> Arc<FakeRecord> {
    let record = Arc::new(FakeRecord {
        signing_out,
        ..FakeRecord::default()
    });
    h.manager.keep_installations(record.clone());
    record
}

#[tokio::test(flavor = "multi_thread")]
async fn sign_out_unenrols_this_computer_before_the_sign_in_is_revoked() {
    use super::fake_server::FAKE_DEVICE;
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    let record = keep_record(&h, vec![installation("ws_acme")]);
    // The access token held has run out on the server: a new one is taken for this.
    h.server.with(|s| s.expire_access_tokens());
    h.manager.sign_out(&account.id).await.unwrap();
    assert_eq!(
        h.server.with(|s| s.unenrolled.clone()),
        [(
            format!("/api/client/v1/workspaces/ws_acme/computer/devices/{FAKE_DEVICE}"),
            "lan".to_string()
        )]
    );
    assert_eq!(
        *record.said.lock().unwrap(),
        [format!("gone {FAKE_DEVICE}")]
    );
    assert_eq!(h.server.with(|s| s.live_families()), 0);
    assert_eq!(h.stored_tokens(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_unenrolment_stays_recorded_and_the_sign_out_still_holds() {
    use super::fake_server::FAKE_DEVICE;
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    let record = keep_record(&h, vec![installation("ws_acme")]);
    h.server.with(|s| s.unenroll_status = 500);
    h.manager.sign_out(&account.id).await.unwrap();
    assert!(record.said.lock().unwrap().is_empty());
    assert_eq!(h.manager.session(), SessionView::SIGNED_OUT);
    assert_eq!(h.server.with(|s| s.live_families()), 0);

    // One the server no longer has is done with.
    let account = h.sign_in().await;
    h.server.with(|s| s.unenroll_status = 404);
    h.manager.sign_out(&account.id).await.unwrap();
    assert_eq!(
        *record.said.lock().unwrap(),
        [format!("gone {FAKE_DEVICE}")]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn unenrols_only_as_the_account_that_enrolled() {
    let h = Harness::new(Browser::Approve).await;
    let lan = h.sign_in().await;
    h.server.with(|s| s.user = "minh".into());
    let minh = h.sign_in().await;
    let installation = installation("ws_acme");
    let refused = h
        .manager
        .computer_unenroll(&lan.id, &installation)
        .await
        .unwrap_err();
    assert_eq!(refused.code, "ACCOUNT_CHANGED");
    assert!(h.server.with(|s| s.unenrolled.is_empty()), "nothing sent");
    h.manager
        .computer_unenroll(&minh.id, &installation)
        .await
        .unwrap();
    assert_eq!(h.server.with(|s| s.unenrolled.len()), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_switch_under_way_never_lends_its_token_to_the_account_being_left() {
    let h = Harness::new(Browser::Approve).await;
    let lan = h.sign_in().await;
    h.server.with(|s| s.user = "minh".into());
    let minh = h.sign_in().await;

    // The switch holds the session while it reads the server check; `minh` is still shown.
    h.server.with(|s| s.hold_meta = true);
    let manager = h.manager.clone();
    let target = lan.id.clone();
    let switch = tokio::spawn(async move { manager.switch_to(&target).await });
    h.server.arrived.notified().await;
    let manager = h.manager.clone();
    let left = minh.id.clone();
    let unenrol = tokio::spawn(async move {
        manager
            .computer_unenroll(&left, &installation("ws_acme"))
            .await
    });
    let manager = h.manager.clone();
    let left = minh.id.clone();
    let enrol =
        tokio::spawn(async move { manager.computer_enroll(&left, "ws_acme", &ENROLMENT).await });
    tokio::time::sleep(Duration::from_millis(100)).await;
    h.server.proceed.notify_one();
    switch.await.unwrap().unwrap();

    assert_eq!(unenrol.await.unwrap().unwrap_err().code, "ACCOUNT_CHANGED");
    assert_eq!(enrol.await.unwrap().unwrap_err().code, "ACCOUNT_CHANGED");
    assert!(h.server.with(|s| s.unenrolled.is_empty()), "nothing sent");
}

#[tokio::test(flavor = "multi_thread")]
async fn removing_a_device_in_the_app_tells_the_record_before_and_after() {
    use super::fake_server::FAKE_DEVICE;
    use super::session::DeviceRevokeRequest;
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let record = keep_record(&h, Vec::new());
    let request: DeviceRevokeRequest = serde_json::from_value(json!({
        "workspaceId": "ws_acme",
        "deviceId": FAKE_DEVICE,
        "idempotencyKey": "3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
    }))
    .unwrap();
    h.manager.device_revoke(&request).await.unwrap();
    assert_eq!(
        *record.said.lock().unwrap(),
        [
            format!("removing {FAKE_DEVICE}"),
            format!("answered {FAKE_DEVICE} true")
        ]
    );
}

#[tokio::test]
async fn a_relay_socket_takes_the_pins_of_its_own_origin() {
    let h = Harness::new(Browser::Ignore).await;
    let manager = &h.manager;
    let origin = Issuer::parse("https://gw.example").unwrap();
    let unpinned = Issuer::parse("https://account.example").unwrap();
    let pin = CertificatePin([5; 32]);
    let mut changes = manager.pin_changes();
    let pins = |url| manager.relay_pins(&unpinned, url);
    assert!(pins("wss://gw.example/ws").is_empty());

    h.manager
        .api()
        .set_pins(&origin, std::slice::from_ref(&pin));
    assert!(changes.has_changed().unwrap());
    changes.mark_unchanged();
    for url in ["wss://gw.example/ws", "wss://GW.example:443/ws?x=1"] {
        assert_eq!(pins(url), [pin.to_string()], "{url}");
    }
    for url in [
        "wss://other.example/ws",
        "wss://gw.example:8443/ws",
        "ws://gw.example/ws",
        "not a url",
    ] {
        assert!(pins(url).is_empty(), "{url}");
    }

    h.manager.api().set_pins(&origin, &[]);
    assert!(changes.has_changed().unwrap());
    assert!(pins("wss://gw.example/ws").is_empty());
}

/// A pin is per server and applies to every connection made for it: the socket its ticket
/// names takes its pins wherever that socket is.
#[tokio::test]
async fn a_pinned_servers_socket_takes_its_pins_on_any_origin() {
    let h = Harness::new(Browser::Ignore).await;
    let manager = &h.manager;
    let server = Issuer::parse("https://gw.example").unwrap();
    let other = Issuer::parse("https://other.example").unwrap();
    let (mine, theirs) = (CertificatePin([5; 32]), CertificatePin([6; 32]));
    manager.api().set_pins(&server, std::slice::from_ref(&mine));
    for url in [
        "wss://gw.example/ws",
        "wss://relay.gw.example/ws",
        "wss://gw.example:8443/ws",
        "wss://gw.example./ws",
        // A plain socket with pins is one the broker never opens.
        "ws://localhost:1234/ws",
        "not a url",
    ] {
        assert_eq!(
            manager.relay_pins(&server, url),
            [mine.to_string()],
            "{url}"
        );
    }

    // The socket is another pinned origin: only a CA both accept.
    let socket = "wss://other.example/ws";
    manager.api().set_pins(&other, &[theirs, mine]);
    assert_eq!(manager.relay_pins(&server, socket), [mine.to_string()]);
    // With none in common the list is not empty, which would pin nothing.
    manager
        .api()
        .set_pins(&other, std::slice::from_ref(&theirs));
    assert_eq!(
        manager.relay_pins(&server, socket),
        [CertificatePin([0; 32]).to_string()]
    );
}
