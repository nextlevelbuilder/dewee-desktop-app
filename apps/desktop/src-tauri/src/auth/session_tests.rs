//! The session manager against the fake issuer: sign-in through the loopback, refresh
//! rotation, sign-out, store failures, relay errors and the chat stream.

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Notify;

use super::api::{Api, StreamFrame};
use super::fake_server::FakeServer;
use super::issuer::Issuer;
use super::loopback::PageLocale;
use super::session::{
    AccountView, AuthFailure, ClientError, Host, SessionManager, SessionSnapshot, SessionView,
    SessionsRequest, StreamRequest,
};
use super::store::memory::MemoryStore;
use super::store::Accounts;

#[derive(Clone, Copy)]
enum Browser {
    Approve,
    Deny,
    /// A request with a guessed `state` reaches the loopback before the real callback.
    ForgedThenApprove,
    Ignore,
}

struct Harness {
    server: FakeServer,
    store: MemoryStore,
    manager: Arc<SessionManager>,
    events: Arc<Mutex<Vec<SessionView>>>,
    opened: Arc<Mutex<Vec<String>>>,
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
        let events = Arc::new(Mutex::new(Vec::new()));
        let opened = Arc::new(Mutex::new(Vec::new()));
        let port = server.port;
        let (seen, browsed, fake) = (events.clone(), opened.clone(), server.clone());
        let host = Host {
            api: Api::new().unwrap(),
            accounts: Accounts::new(Box::new(store.clone())),
            open_browser: Box::new(move |url: &str| {
                browsed.lock().unwrap().push(url.to_string());
                let (fake, url) = (fake.clone(), url.to_string());
                tokio::spawn(async move { visit(&fake, &url, browser).await });
                Ok(())
            }),
            notify: Box::new(move |snapshot: &SessionSnapshot| {
                seen.lock().unwrap().push(snapshot.session.clone())
            }),
            resolve_issuer: Box::new(move |_, _| Ok(Issuer::local_for_tests(port))),
            callback_timeout,
        };
        Self {
            server,
            store,
            manager: Arc::new(SessionManager::new(host)),
            events,
            opened,
        }
    }

    /// Another app start on the same device: same store and server, fresh process state.
    fn restart(&self) -> Self {
        Self::build(
            self.server.clone(),
            self.store.clone(),
            Browser::Ignore,
            Duration::from_secs(10),
        )
    }

    async fn sign_in(&self) -> AccountView {
        self.manager
            .begin("", "self-hosted", PageLocale::En, |_| {})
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
        Browser::Approve | Browser::ForgedThenApprove => true,
    };
    let Some(target) = server.authorize(url, approve) else {
        return;
    };
    let redirect = url::Url::parse(url)
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == "redirect_uri")
        .map(|(_, v)| url::Url::parse(&v).unwrap())
        .unwrap();
    let port = redirect.port().unwrap();
    if matches!(browser, Browser::ForgedThenApprove) {
        let forged = target.replace("state=", "state=forged");
        assert!(get(port, &forged).await.starts_with("HTTP/1.1 400"));
    }
    get(port, &target).await;
}

async fn get(port: u16, target: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let request = format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut page = String::new();
    let _ = stream.read_to_string(&mut page).await;
    page
}

fn code(result: Result<Value, ClientError>) -> &'static str {
    result.expect_err("expected an error").code
}

#[tokio::test(flavor = "multi_thread")]
async fn signs_in_through_the_loopback_and_restores_on_the_next_start() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    assert_eq!(account.user.name, "lan");
    // The first ready workspace, not merely the first.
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
    assert!(next.manager.workspaces().await.is_ok());
    assert_eq!(h.server.with(|s| s.refresh_calls), 1);
    // The rotated token was stored: a third start still works without a replay.
    let third = h.restart();
    third.manager.restore().await;
    assert!(third.manager.workspaces().await.is_ok());
    assert_eq!(h.server.with(|s| s.live_families()), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_declined_callback_stores_nothing() {
    let h = Harness::new(Browser::Deny).await;
    let outcome = h
        .manager
        .begin("", "self-hosted", PageLocale::En, |_| {})
        .await;
    assert_eq!(outcome.unwrap_err(), AuthFailure::Denied);
    assert_eq!(h.stored_tokens(), 0);
    assert_eq!(h.manager.session(), SessionView::SignedOut);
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
            .begin("", "self-hosted", PageLocale::En, |_| {})
            .await
            .unwrap_err(),
        AuthFailure::Expired
    );

    let h = Harness::new(Browser::Ignore).await;
    let waiting = Arc::new(Notify::new());
    let (manager, signal) = (h.manager.clone(), waiting.clone());
    let task = tokio::spawn(async move {
        manager
            .begin("", "self-hosted", PageLocale::En, move |_| {
                signal.notify_one()
            })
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

    let closed = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = closed.local_addr().unwrap().port();
    drop(closed);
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
            .begin("", "self-hosted", PageLocale::En, |_| {})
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
        m.workspaces(),
        m.agents("ws_acme"),
        m.sessions(&sessions),
        m.workspaces()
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
    assert_eq!(code(h.manager.workspaces().await), "UNAUTHENTICATED");
    assert_eq!(h.manager.session(), SessionView::SignedOut);
    assert_eq!(h.last_event(), Some(SessionView::SignedOut));
    assert_eq!(h.stored_tokens(), 0);
    assert!(h.manager.accounts().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unavailable_refresh_keeps_the_session() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    h.server.with(|s| s.expire_access_tokens());
    // A 503, and a 400 that is not the server's own refusal (a proxy in between).
    for (status, expected) in [(503, "UNAVAILABLE"), (400, "INVALID_REQUEST")] {
        h.server.with(|s| s.refresh_status = Some(status));
        let error = h.manager.workspaces().await.unwrap_err();
        // The server did not flag it retryable, so neither does the relay.
        assert_eq!((error.code, error.retryable), (expected, None));
        assert!(matches!(h.manager.session(), SessionView::SignedIn { .. }));
        assert_eq!(h.stored_tokens(), 1);
    }
    h.server.with(|s| s.refresh_status = None);
    assert!(h.manager.workspaces().await.is_ok());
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
    assert_eq!(next.manager.session(), SessionView::SignedOut);
    assert_eq!(next.last_event(), Some(SessionView::SignedOut));
    assert_eq!(h.stored_tokens(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rotated_token_that_cannot_be_stored_is_revoked_and_the_session_ends() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    h.server.with(|s| s.expire_access_tokens());
    h.store.broken.store(true, Ordering::SeqCst);
    let error = h.manager.workspaces().await.unwrap_err();
    assert_eq!(error.code, "UNAUTHENTICATED");
    assert_eq!(
        error.details,
        Some(json!({ "relay_code": "secure_store_unavailable" }))
    );
    assert_eq!(h.manager.session(), SessionView::SignedOut);
    assert_eq!(h.server.with(|s| s.revoked.len()), 1);
    assert_eq!(h.server.with(|s| s.live_families()), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn sign_out_revokes_and_deletes() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    h.manager.sign_out(&account.id).await.unwrap();
    assert_eq!(h.server.with(|s| s.revoked.len()), 1);
    assert_eq!(h.server.with(|s| s.live_families()), 0);
    assert_eq!(h.stored_tokens(), 0);
    assert_eq!(h.last_event(), Some(SessionView::SignedOut));
    assert_eq!(code(h.manager.workspaces().await), "UNAUTHENTICATED");
}

#[tokio::test(flavor = "multi_thread")]
async fn sign_out_deletes_locally_when_the_server_cannot_be_reached() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    h.server.with(|s| s.drop_revoke = true);
    h.manager.sign_out(&account.id).await.unwrap();
    assert_eq!(h.stored_tokens(), 0);
    assert_eq!(h.manager.session(), SessionView::SignedOut);
}

#[tokio::test(flavor = "multi_thread")]
async fn switches_between_stored_accounts() {
    let h = Harness::new(Browser::Approve).await;
    let lan = h.sign_in().await;
    h.server.with(|s| s.user = "minh".into());
    let minh = h.sign_in().await;
    assert_ne!(lan.id, minh.id);
    assert_eq!(h.manager.accounts().unwrap().len(), 2);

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
    assert_eq!(h.manager.accounts().unwrap(), vec![lan]);
}

#[tokio::test(flavor = "multi_thread")]
async fn relay_errors_keep_the_client_error_codes() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    assert_eq!(code(h.manager.agents("../x").await), "INVALID_REQUEST");

    h.server.with(|s| s.gateway_on = false);
    assert_eq!(code(h.manager.agents("ws_acme").await), "NOT_IMPLEMENTED");
    h.server.with(|s| s.suspended = true);
    assert_eq!(code(h.manager.workspaces().await), "TENANT_ACCESS_REVOKED");
    assert!(
        matches!(h.manager.session(), SessionView::SignedIn { .. }),
        "a refusal is not a sign-out"
    );
    h.server.with(|s| {
        s.suspended = false;
        s.rate_limited = true;
    });
    let limited = h.manager.workspaces().await.unwrap_err();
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
    h.manager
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
        .unwrap();
    assert_eq!(events(&frames), ["chat.started"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn no_token_reaches_what_the_webview_sees() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    let mut seen = vec![serde_json::to_string(&account).unwrap()];
    seen.push(serde_json::to_string(&h.manager.accounts().unwrap()).unwrap());
    seen.push(
        serde_json::to_string(&h.manager.discover("", "self-hosted").await.unwrap()).unwrap(),
    );
    h.server.with(|s| s.expire_access_tokens());
    seen.push(h.manager.workspaces().await.unwrap().to_string());
    let mut frames = Vec::new();
    h.manager
        .stream(&chat(), &mut |f| frames.push(f))
        .await
        .unwrap();
    seen.push(serde_json::to_string(&frames).unwrap());
    h.server.with(|s| s.revoke_all());
    seen.push(serde_json::to_string(&h.manager.workspaces().await.unwrap_err()).unwrap());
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
