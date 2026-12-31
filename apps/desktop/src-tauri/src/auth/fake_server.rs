//! A stateful fake of the issuer's client API for tests, following the published
//! contract: exact token bodies, PKCE S256, single-use codes, strict refresh rotation
//! (a reused refresh token ends the whole sign-in), the 404/401 availability probe,
//! the server-side switch for this client, membership checks and an SSE chat stream
//! that re-checks that switch.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;

use super::secret::s256;

const CLIENT_ID: &str = "dewee-desktop";

struct CodeGrant {
    challenge: String,
    redirect_uri: String,
    user: String,
    computer: bool,
    usage: bool,
    knowledge: bool,
    activity: bool,
    connectors: bool,
}

struct RefreshEntry {
    family: String,
    used: bool,
}

/// A sign-in: its person, and whether it was granted the `computer`, `usage`, `knowledge`,
/// `activity` and `connectors` scopes. A refresh keeps the scopes of the sign-in it continues.
struct Family {
    user: String,
    computer: bool,
    usage: bool,
    knowledge: bool,
    activity: bool,
    connectors: bool,
}

/// Server state and the switches tests turn.
pub struct State {
    /// The server offers the client sign-in and API at all.
    pub enabled: bool,
    /// The server lets this client reach workspaces (its operator switch).
    pub gateway_on: bool,
    pub suspended: bool,
    /// The workspace list to answer instead of the usual one.
    pub workspaces: Option<Value>,
    /// Answer the capability read with a page of this status, as a server without the
    /// route does (its generic 404 page, or a success page).
    pub capabilities_page: Option<u16>,
    /// The state the capability read reports for `tls_server_trust`, when it reports one.
    pub tls_server_trust: Option<&'static str>,
    /// The socket a Computer Use ticket names; none as for a Gateway with no public URL.
    pub ticket_ws_url: Option<&'static str>,
    /// Computer Use is on where the person signs in, so the consent grants the `computer`
    /// scope the client asks for; while it is off the scope is dropped without a word.
    pub computer_use_on: bool,
    /// The usage group is on, so the consent grants the `usage` scope the client asks for;
    /// while it is off the scope is dropped without a word and the usage reads answer 403
    /// `scope_required`.
    pub usage_on: bool,
    /// The knowledge group is on, so the consent grants the `knowledge` scope; while it is off
    /// the scope is dropped without a word and the knowledge reads answer 403 `scope_required`.
    pub knowledge_on: bool,
    /// The person may read Knowledge Base documents (the owner, or an explicit grant);
    /// otherwise the document reads answer 403 `forbidden`.
    pub knowledge_reader: bool,
    /// The knowledge group is served for a sign-in that already holds the scope. While it is
    /// switched off every knowledge read answers 404 `client_unavailable`; the other groups
    /// keep answering.
    pub knowledge_group_on: bool,
    /// The activity group is on, so the consent grants the `activity` scope; while it is off
    /// the scope is dropped without a word and the activity read answers 403 `scope_required`.
    pub activity_on: bool,
    /// The activity group is served for a sign-in that already holds the scope; while it is
    /// switched off the activity read answers 404 `client_unavailable` and the other groups
    /// keep answering.
    pub activity_group_on: bool,
    /// The person may read the Activity feed (`observability.read`); otherwise 403 `forbidden`.
    pub activity_reader: bool,
    /// The person may open traces (the Traces surface, checked apart from the Activity feed);
    /// otherwise the trace read answers 403 `forbidden` while the feed still answers.
    pub trace_reader: bool,
    /// The connectors group is on, so the consent grants the `connectors` scope; while it is
    /// off the scope is dropped without a word and the connectors reads answer 403
    /// `scope_required`.
    pub connectors_on: bool,
    /// The connectors group is served for a sign-in that already holds the scope; while it is
    /// switched off every connectors read answers 404 `client_unavailable` and the other
    /// groups keep answering.
    pub connectors_group_on: bool,
    /// The person may manage integrations (`integrations.manage`); otherwise every connectors
    /// read answers 403 `forbidden`.
    pub connectors_manager: bool,
    /// The person may install packages (`packages.install`); otherwise the package inventory
    /// answers 403 `forbidden` while the skill inventory still answers.
    pub package_installer: bool,
    /// The route and query of each activity and connectors read, as they arrived.
    pub inventory_reads: Vec<String>,
    /// The person is a workspace owner or admin, the reconnect's own rule; otherwise a reconnect
    /// answers 403 `forbidden` while the connectors reads still answer.
    pub reconnect_admin: bool,
    /// The link a reconnect answers; None answers the console page on this server's own address.
    pub reconnect_link: Option<String>,
    /// Each reconnect as it arrived: its route, its `Idempotency-Key` and its body.
    pub reconnects: Vec<(String, Option<String>, String)>,
    /// The raw HTTP answer to a chat file open; None answers a small PDF named `q3.pdf`.
    pub file_answer: Option<Vec<u8>>,
    /// The body of each chat file open as it arrived.
    pub file_opens: Vec<String>,
    /// A request reached `/followed`, where a test's redirect points.
    pub followed: bool,
    /// The route and query of each work group read (approvals, tasks, teams, timelines).
    pub work_reads: Vec<String>,
    /// The person decides approvals (a workspace owner or admin who manages tasks); otherwise
    /// the workspace-wide approvals read and every decision answer 403
    /// `workspace_approvals_forbidden`.
    pub approvals_decider: bool,
    /// A decision answers 409 `approval_conflict` with this `details.reason` when set.
    pub approval_conflict: Option<String>,
    /// Each decision as it arrived: its route, its `Idempotency-Key` and its body.
    pub decisions: Vec<(String, Option<String>, String)>,
    /// The raw HTTP answer to a DevBox action; None answers the box, starting, with a 202.
    pub devbox_answer: Option<Vec<u8>>,
    /// A case decision answers 409 `interaction_conflict` with this `details.reason`, and the
    /// case as it stands, when set.
    pub interaction_conflict: Option<String>,
    /// A stop answers 503: the task has not stopped yet.
    pub stop_pending: bool,
    /// Every team task review is refused as `action_closed` with this reason.
    pub review_closed: Option<String>,
    /// A case read answers 403 `interaction_forbidden` when set.
    pub interaction_read_refused: bool,
    /// Bytes of padding added to the case a case conflict answers with, and to the message of a
    /// refused case read, so an answer can be made larger than an error body is read.
    pub interaction_padding: usize,
    /// The server check's answer (`GET /api/client/v1/meta`); None answers 404, as a server
    /// without it.
    pub meta: Option<Value>,
    /// The server check answers a page with this status instead of `meta`.
    pub meta_page: Option<u16>,
    /// Each server check read as it arrived: whether it carried a bearer token.
    pub meta_reads: Vec<bool>,
    /// The `scope` of each authorize request, as it arrived.
    pub authorize_scopes: Vec<String>,
    /// The person who approves the next consent.
    pub user: String,
    pub rate_limited: bool,
    pub run_in_progress: bool,
    /// Answer refreshes with this status and a body that is not an error envelope,
    /// as a proxy in front of the server would.
    pub refresh_status: Option<u16>,
    /// Close the connection without answering a revoke.
    pub drop_revoke: bool,
    /// Rotate on the next refresh, then close the connection without answering, as when
    /// the answer is lost on the way back.
    pub lose_refresh_answer: bool,
    /// Close the connection of the next refresh before reading it, as when the request
    /// never arrives.
    pub drop_refresh: bool,
    /// Hold the next workspace request after its sign-in check until `proceed` is
    /// notified (`arrived` is notified when it is held), then answer with this status:
    /// 401 refuses its token, anything else answers it normally.
    pub hold_once: Option<u16>,
    /// The client closed the connection of a held request instead of waiting for it.
    pub left_while_held: bool,
    /// Hold the next refresh after it was read until `proceed` is notified (`arrived` is
    /// notified when it is held), then rotate and answer it, whether or not the client
    /// still waits, as a server that already took the request does.
    pub hold_refresh: bool,
    /// Hold the next server check after its answer was chosen until `proceed` is notified
    /// (`arrived` is notified when it is held).
    pub hold_meta: bool,
    /// Each workspace request that passed the sign-in check: its route and its person.
    pub calls: Vec<(String, String)>,
    /// Hold a chat stream after its first frame until released or the flag goes off.
    pub hold_stream: bool,
    pub refresh_calls: u32,
    pub revoked: Vec<String>,
    /// Each Computer Use unenrolment asked: its route and its person.
    pub unenrolled: Vec<(String, String)>,
    /// The status an unenrolment answers.
    pub unenroll_status: u16,
    pub stream_bodies: Vec<Value>,
    /// Each chat media upload: its content type and its body.
    pub uploads: Vec<(String, String)>,
    /// The query of each usage read, as it arrived.
    pub usage_queries: Vec<String>,
    /// The person may read spend caps (a workspace owner or admin); otherwise 403 `forbidden`.
    pub usage_caps_admin: bool,
    /// The route and query of each knowledge read, as they arrived.
    pub knowledge_reads: Vec<String>,
    /// The route, query and body of each knowledge search, as they arrived.
    pub knowledge_searches: Vec<(String, Value)>,
    /// The route and body of each workspace search, as they arrived.
    pub workspace_searches: Vec<(String, Value)>,
    codes: HashMap<String, CodeGrant>,
    used_codes: HashSet<String>,
    refresh: HashMap<String, RefreshEntry>,
    access: HashMap<String, String>,
    families: HashMap<String, Family>,
    revoked_families: HashSet<String>,
    next: u64,
}

impl State {
    fn token(&mut self, prefix: &str) -> String {
        self.next += 1;
        format!("{prefix}{:043}", self.next)
    }

    fn issue(&mut self, family: &str) -> Value {
        let access = self.token("dfa_");
        let refresh = self.token("dfr_");
        self.access.insert(access.clone(), family.to_string());
        self.refresh.insert(
            refresh.clone(),
            RefreshEntry {
                family: family.to_string(),
                used: false,
            },
        );
        let granted = self.families.get(family);
        let mut scope = String::from("workspaces chat");
        if granted.is_some_and(|f| f.computer) {
            scope.push_str(" computer");
        }
        if granted.is_some_and(|f| f.usage) {
            scope.push_str(" usage");
        }
        if granted.is_some_and(|f| f.knowledge) {
            scope.push_str(" knowledge");
        }
        if granted.is_some_and(|f| f.activity) {
            scope.push_str(" activity");
        }
        if granted.is_some_and(|f| f.connectors) {
            scope.push_str(" connectors");
        }
        json!({
            "access_token": access, "token_type": "Bearer", "expires_in": 900,
            "refresh_token": refresh, "refresh_expires_in": 2_592_000, "scope": scope,
        })
    }

    fn revoke_family(&mut self, family: &str) {
        self.revoked_families.insert(family.to_string());
        self.access.retain(|_, f| f != family);
    }

    /// Make every current access token invalid, as if all had expired.
    pub fn expire_access_tokens(&mut self) {
        self.access.clear();
    }

    /// End every sign-in, as a sign-out elsewhere or a password recovery would.
    pub fn revoke_all(&mut self) {
        let families: Vec<String> = self.refresh.values().map(|e| e.family.clone()).collect();
        for family in families {
            self.revoke_family(&family);
        }
    }

    pub fn live_families(&self) -> usize {
        let all: HashSet<&String> = self.refresh.values().map(|e| &e.family).collect();
        all.iter()
            .filter(|f| !self.revoked_families.contains(**f))
            .count()
    }
}

/// What a client API request carried besides its route and token.
struct Sent<'a> {
    body: &'a str,
    content_type: &'a str,
    /// Its `Idempotency-Key` header, when it had one.
    key: Option<&'a str>,
}

#[derive(Clone)]
pub struct FakeServer {
    pub port: u16,
    pub state: Arc<Mutex<State>>,
    pub release: Arc<Notify>,
    pub arrived: Arc<Notify>,
    pub proceed: Arc<Notify>,
}

impl FakeServer {
    pub async fn start() -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = Self {
            port,
            state: Arc::new(Mutex::new(State {
                enabled: true,
                gateway_on: true,
                suspended: false,
                workspaces: None,
                capabilities_page: None,
                ticket_ws_url: Some("wss://gateway.example/ws"),
                computer_use_on: true,
                usage_on: true,
                knowledge_on: true,
                knowledge_reader: true,
                knowledge_group_on: true,
                activity_on: true,
                activity_group_on: true,
                activity_reader: true,
                trace_reader: true,
                connectors_on: true,
                connectors_group_on: true,
                connectors_manager: true,
                package_installer: true,
                inventory_reads: Vec::new(),
                reconnect_admin: true,
                reconnect_link: None,
                reconnects: Vec::new(),
                file_answer: None,
                file_opens: Vec::new(),
                followed: false,
                devbox_answer: None,
                work_reads: Vec::new(),
                approvals_decider: true,
                approval_conflict: None,
                decisions: Vec::new(),
                interaction_conflict: None,
                stop_pending: false,
                review_closed: None,
                interaction_read_refused: false,
                interaction_padding: 0,
                meta: None,
                meta_page: None,
                meta_reads: Vec::new(),
                authorize_scopes: Vec::new(),
                tls_server_trust: None,
                user: "lan".into(),
                rate_limited: false,
                run_in_progress: false,
                refresh_status: None,
                drop_revoke: false,
                lose_refresh_answer: false,
                drop_refresh: false,
                hold_once: None,
                left_while_held: false,
                hold_refresh: false,
                hold_meta: false,
                calls: Vec::new(),
                hold_stream: false,
                refresh_calls: 0,
                revoked: Vec::new(),
                unenrolled: Vec::new(),
                unenroll_status: 204,
                stream_bodies: Vec::new(),
                uploads: Vec::new(),
                usage_queries: Vec::new(),
                usage_caps_admin: true,
                knowledge_reads: Vec::new(),
                knowledge_searches: Vec::new(),
                workspace_searches: Vec::new(),
                codes: HashMap::new(),
                used_codes: HashSet::new(),
                refresh: HashMap::new(),
                access: HashMap::new(),
                families: HashMap::new(),
                revoked_families: HashSet::new(),
                next: 0,
            })),
            release: Arc::new(Notify::new()),
            arrived: Arc::new(Notify::new()),
            proceed: Arc::new(Notify::new()),
        };
        let accept = server.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let server = accept.clone();
                tokio::spawn(async move { server.serve(stream).await });
            }
        });
        server
    }

    pub fn with<R>(&self, f: impl FnOnce(&mut State) -> R) -> R {
        f(&mut self.state.lock().unwrap())
    }

    /// The consent page: checks the authorize request and returns the loopback
    /// callback target the browser would be redirected to, or `None` when Dewee would
    /// show an error page instead of redirecting.
    pub fn authorize(&self, url: &str, approve: bool) -> Option<String> {
        let url = url::Url::parse(url).ok()?;
        if url.path() != "/oauth/client/authorize" {
            return None;
        }
        let q: HashMap<String, String> = url.query_pairs().into_owned().collect();
        let redirect = q.get("redirect_uri")?;
        let ok_redirect = redirect
            .strip_prefix("http://127.0.0.1:")
            .and_then(|r| r.strip_suffix("/callback"));
        if q.get("client_id").map(String::as_str) != Some(CLIENT_ID)
            || !ok_redirect.is_some_and(|p| p.parse::<u16>().is_ok())
        {
            return None;
        }
        let state = q.get("state")?;
        let valid = q.get("response_type").map(String::as_str) == Some("code")
            && q.get("code_challenge_method").map(String::as_str) == Some("S256")
            && q.get("code_challenge").is_some_and(|c| c.len() == 43)
            && q.get("scope").is_some_and(|scope| {
                let scope = scope.strip_suffix(" agents").unwrap_or(scope);
                let scope = scope.strip_suffix(" actions").unwrap_or(scope);
                // The actions' scope is known only together with the reads'.
                let scope = scope
                    .strip_suffix(" devbox devbox_control")
                    .or_else(|| scope.strip_suffix(" devbox"))
                    .unwrap_or(scope);
                scope == "workspaces chat computer work usage knowledge activity connectors"
                    || scope == "workspaces chat computer work usage knowledge activity connectors devices search"
                    || scope == "workspaces chat computer work usage knowledge activity connectors devices search workspace_controls"
                    || scope == "workspaces chat computer work usage knowledge activity connectors devices search workspace_controls computer_policy"
            });
        if let Some(scope) = q.get("scope") {
            self.with(|s| s.authorize_scopes.push(scope.clone()));
        }
        let target = |query: String| format!("{}?{query}", "/callback");
        if !valid {
            return Some(target(format!("error=invalid_request&state={state}")));
        }
        if !approve {
            return Some(target(format!("error=access_denied&state={state}")));
        }
        let code = self.with(|s| {
            let code = s.token("dfc_");
            s.codes.insert(
                code.clone(),
                CodeGrant {
                    challenge: q["code_challenge"].clone(),
                    redirect_uri: redirect.clone(),
                    user: s.user.clone(),
                    computer: s.computer_use_on,
                    usage: s.usage_on,
                    knowledge: s.knowledge_on,
                    activity: s.activity_on,
                    connectors: s.connectors_on,
                },
            );
            code
        });
        Some(target(format!("code={code}&state={state}")))
    }

    async fn serve(&self, mut stream: TcpStream) {
        let Some((method, path, headers, body)) = read_request(&mut stream).await else {
            return;
        };
        let (route, query) = path.split_once('?').unwrap_or((path.as_str(), ""));
        if !self.with(|s| s.enabled)
            && (route.starts_with("/api/client/v1") || route.starts_with("/oauth/client"))
        {
            return respond(&mut stream, 404, &error("not_found", "Not found.")).await;
        }
        let bearer = headers
            .get("authorization")
            .and_then(|v| v.strip_prefix("Bearer "))
            .map(str::to_string);
        match (method.as_str(), route) {
            ("POST", "/api/client/v1/auth/exchange") => self.exchange(&mut stream, &body).await,
            ("POST", "/api/client/v1/auth/refresh") => {
                if !self.with(|s| std::mem::take(&mut s.drop_refresh)) {
                    self.refresh(&mut stream, &body).await
                }
            }
            ("POST", "/api/client/v1/auth/revoke") => self.revoke(&mut stream, &body).await,
            // The server check, answered with no credential: `meta`, or 404 as an older server.
            ("GET", "/api/client/v1/meta") => {
                let (meta, page) = self.with(|s| {
                    s.meta_reads.push(bearer.is_some());
                    (s.meta.clone(), s.meta_page)
                });
                if self.with(|s| std::mem::take(&mut s.hold_meta)) {
                    self.arrived.notify_one();
                    self.proceed.notified().await;
                }
                match (page, meta) {
                    (Some(status), _) => {
                        let page = format!("HTTP/1.1 {status} Page\r\nContent-Type: text/html\r\nContent-Length: 6\r\nConnection: close\r\n\r\n<html>");
                        let _ = stream.write_all(page.as_bytes()).await;
                        let _ = stream.shutdown().await;
                    }
                    (None, Some(meta)) => respond(&mut stream, 200, &meta).await,
                    (None, None) => {
                        respond(&mut stream, 404, &error("not_found", "Not found.")).await
                    }
                }
            }
            (_, "/followed") => {
                self.with(|s| s.followed = true);
                respond(&mut stream, 200, &json!({})).await
            }
            (_, r) if r.starts_with("/api/client/v1/") => {
                let content_type = headers.get("content-type").cloned().unwrap_or_default();
                let key = headers.get("idempotency-key").cloned();
                // The query goes along with the route, for the reads that take one.
                let target = if query.is_empty() {
                    r.to_string()
                } else {
                    format!("{r}?{query}")
                };
                let sent = Sent {
                    body: &body,
                    content_type: &content_type,
                    key: key.as_deref(),
                };
                self.member(&mut stream, &method, &target, bearer, sent)
                    .await
            }
            _ => respond(&mut stream, 404, &error("not_found", "Not found.")).await,
        }
    }

    async fn exchange(&self, stream: &mut TcpStream, body: &str) {
        let Some(b) = exact(
            body,
            &[
                "grant_type",
                "code",
                "code_verifier",
                "redirect_uri",
                "client_id",
            ],
        ) else {
            return respond(stream, 400, &error("invalid_request", "Bad body.")).await;
        };
        let answer = self.with(|s| {
            let code = b["code"].as_str().unwrap_or_default().to_string();
            if b["grant_type"] != "authorization_code"
                || b["client_id"] != CLIENT_ID
                || !s.used_codes.insert(code.clone())
            {
                return None;
            }
            let grant = s.codes.remove(&code)?;
            let verifier = b["code_verifier"].as_str().unwrap_or_default();
            if s256(verifier) != grant.challenge || b["redirect_uri"] != grant.redirect_uri.as_str()
            {
                return None;
            }
            let family = s.token("family_");
            s.families.insert(
                family.clone(),
                Family {
                    user: grant.user,
                    computer: grant.computer,
                    usage: grant.usage,
                    knowledge: grant.knowledge,
                    activity: grant.activity,
                    connectors: grant.connectors,
                },
            );
            Some(s.issue(&family))
        });
        match answer {
            Some(tokens) => respond(stream, 200, &tokens).await,
            None => {
                respond(
                    stream,
                    400,
                    &error("invalid_grant", "The code is not valid."),
                )
                .await
            }
        }
    }

    async fn refresh(&self, stream: &mut TcpStream, body: &str) {
        let Some(b) = exact(body, &["refresh_token", "client_id"]) else {
            return respond(stream, 400, &error("invalid_request", "Bad body.")).await;
        };
        if self.with(|s| std::mem::take(&mut s.hold_refresh)) {
            self.arrived.notify_one();
            self.proceed.notified().await;
        }
        let answer = self.with(|s| {
            s.refresh_calls += 1;
            if let Some(status) = s.refresh_status {
                return Err((status, json!({})));
            }
            let token = b["refresh_token"].as_str().unwrap_or_default();
            let invalid = || (400, error("invalid_grant", "The sign-in has ended."));
            let entry = s.refresh.get_mut(token).ok_or_else(invalid)?;
            let family = entry.family.clone();
            if entry.used {
                // Reuse of a rotated token: end the whole sign-in.
                s.revoke_family(&family);
                return Err(invalid());
            }
            entry.used = true;
            if s.revoked_families.contains(&family) || b["client_id"] != CLIENT_ID {
                return Err((401, error("token_revoked", "The sign-in was revoked.")));
            }
            s.access.retain(|_, f| *f != family);
            Ok(s.issue(&family))
        });
        if self.with(|s| std::mem::take(&mut s.lose_refresh_answer)) {
            return;
        }
        match answer {
            Ok(tokens) => respond(stream, 200, &tokens).await,
            Err((status, body)) => respond(stream, status, &body).await,
        }
    }

    async fn revoke(&self, stream: &mut TcpStream, body: &str) {
        if self.with(|s| s.drop_revoke) {
            return;
        }
        let Some(b) = exact(body, &["token", "client_id", "token_type_hint"]) else {
            return respond(stream, 400, &error("invalid_request", "Bad body.")).await;
        };
        self.with(|s| {
            let token = b["token"].as_str().unwrap_or_default().to_string();
            if let Some(family) = s.refresh.get(&token).map(|e| e.family.clone()) {
                s.revoke_family(&family);
            }
            s.revoked.push(token);
        });
        respond(stream, 200, &json!({ "revoked": true })).await
    }

    async fn member(
        &self,
        stream: &mut TcpStream,
        method: &str,
        target: &str,
        bearer: Option<String>,
        sent: Sent<'_>,
    ) {
        let Sent {
            body,
            content_type,
            key,
        } = sent;
        let (route, query) = target.split_once('?').unwrap_or((target, ""));
        let user = self.with(|s| {
            let family = bearer.as_ref().and_then(|t| s.access.get(t))?;
            s.families.get(family).map(|f| {
                let groups = (f.usage, f.knowledge, f.activity, f.connectors);
                (f.user.clone(), f.computer, groups)
            })
        });
        let Some((user, computer, (usage, knowledge, activity, connectors))) = user else {
            return respond(stream, 401, &error("unauthenticated", "Sign in again.")).await;
        };
        let hold = self.with(|s| {
            s.calls.push((route.to_string(), user.clone()));
            s.hold_once.take()
        });
        if let Some(status) = hold {
            self.arrived.notify_one();
            // The request was read whole, so the client sends nothing more: a read that
            // ends means it closed the connection.
            let mut byte = [0u8; 1];
            tokio::select! {
                () = self.proceed.notified() => {}
                Ok(0) | Err(_) = stream.read(&mut byte) => {
                    self.with(|s| s.left_while_held = true);
                    return;
                }
            }
            if status == 401 {
                return respond(stream, 401, &error("unauthenticated", "Sign in again.")).await;
            }
        }
        if self.with(|s| s.rate_limited) {
            let mut body = error("rate_limited", "Slow down.");
            body["error"]["retry_after_seconds"] = json!(7);
            return respond(stream, 429, &body).await;
        }
        if route == "/api/client/v1/me" {
            let me = json!({ "user": { "id": format!("user_{user}"), "email": format!("{user}@acme.example"), "display_name": user } });
            return respond(stream, 200, &me).await;
        }
        if self.with(|s| s.suspended) {
            return respond(
                stream,
                403,
                &error("membership_suspended", "Your access was suspended."),
            )
            .await;
        }
        if route == "/api/client/v1/workspaces" {
            let list = self.with(|s| s.workspaces.clone()).unwrap_or_else(|| {
                json!({ "workspaces": [
                    { "id": "ws_setup", "name": "Setting up", "role": "member", "status": "setting_up" },
                    { "id": "ws_acme", "name": "Acme", "role": "owner", "status": "ready" },
                ]})
            });
            return respond(stream, 200, &list).await;
        }
        if !self.with(|s| s.gateway_on) {
            return respond(stream, 404, &error("client_unavailable", "Not available.")).await;
        }
        let tail = route.strip_prefix("/api/client/v1/workspaces/ws_acme/");
        if tail.is_some_and(|t| t.starts_with("knowledge/")) && !self.with(|s| s.knowledge_group_on)
        {
            return respond(stream, 404, &error("client_unavailable", "Not available.")).await;
        }
        if tail.is_some_and(|t| t == "usage" || t.starts_with("usage/")) && !usage {
            return respond(
                stream,
                403,
                &error("scope_required", "Sign in again to see usage."),
            )
            .await;
        }
        if tail.is_some_and(|t| t.starts_with("knowledge/")) && !knowledge {
            return respond(
                stream,
                403,
                &error("scope_required", "Sign in again to see Knowledge."),
            )
            .await;
        }
        if tail.is_some_and(|t| t.starts_with("knowledge/documents") || t == "knowledge/search")
            && !self.with(|s| s.knowledge_reader)
        {
            return respond(
                stream,
                403,
                &error("forbidden", "Your workspace role does not allow this."),
            )
            .await;
        }
        // The activity and connectors groups: the group switch, then the scope, then the role.
        // A trace is read under the activity group, with the Traces surface as its role check.
        let group = tail.and_then(|t| match t {
            "activity" => Some("activity"),
            _ if t.starts_with("traces/") => Some("activity"),
            "connectors" | "installed" => Some("connectors"),
            _ if t.starts_with("connectors/") => Some("connectors"),
            _ => None,
        });
        if let Some(group) = group {
            let trace = tail.is_some_and(|t| t.starts_with("traces/"));
            let (served, granted, allowed) = if group == "activity" {
                let s = self.with(|s| {
                    let reader = if trace {
                        s.trace_reader
                    } else {
                        s.activity_reader
                    };
                    (s.activity_group_on, reader)
                });
                (s.0, activity, s.1)
            } else {
                let s = self.with(|s| (s.connectors_group_on, s.connectors_manager));
                (s.0, connectors, s.1)
            };
            if !served {
                return respond(stream, 404, &error("client_unavailable", "Not available.")).await;
            }
            if !granted {
                return respond(stream, 403, &error("scope_required", "Sign in again.")).await;
            }
            if !allowed {
                return respond(
                    stream,
                    403,
                    &error("forbidden", "Your workspace role does not allow this."),
                )
                .await;
            }
        }
        if tail.is_some_and(|t| t.starts_with("computer/")) && !computer {
            return respond(
                stream,
                403,
                &error("scope_required", "This sign-in cannot use Computer Use."),
            )
            .await;
        }
        match (method, tail) {
            ("GET", Some("agents")) => {
                respond(
                    stream,
                    200,
                    &json!({ "agents": [{ "key": "super-agent", "name": "Super" }] }),
                )
                .await
            }
            ("GET", Some("capabilities")) if self.with(|s| s.capabilities_page.is_some()) => {
                let status = self.with(|s| s.capabilities_page).unwrap_or(200);
                let page = format!("HTTP/1.1 {status} Page\r\nContent-Type: text/html\r\nContent-Length: 6\r\nConnection: close\r\n\r\n<html>");
                let _ = stream.write_all(page.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
            ("GET", Some("capabilities")) => {
                let mut features = json!({ "chat": { "state": "on" } });
                if let Some(state) = self.with(|s| s.tls_server_trust) {
                    features["tls_server_trust"] = json!({ "state": state });
                }
                respond(stream, 200, &json!({ "features": features })).await
            }
            // Computer Use, shaped as the server answers: an enrolment names its device, and a
            // ticket carries `ws_url` only when the Gateway has a public URL.
            ("POST", Some("computer/enroll")) => {
                let device = json!({ "id": FAKE_DEVICE, "name": "Dewee Desktop on macOS", "platform": "macos", "broker_version": "0.1.0", "created_at": "2026-12-06T00:00:00Z" });
                respond(stream, 201, &json!({ "device": device, "created": true })).await
            }
            ("POST", Some("computer/ticket")) => {
                let asked: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                if asked["device_id"] != FAKE_DEVICE {
                    return respond(stream, 404, &error("not_found", "Not found.")).await;
                }
                let mut ticket = json!({ "device_id": FAKE_DEVICE, "api_key": { "id": "key_1", "key": "dcr_relay_key_value", "expires_at": "2026-12-06T00:10:00Z" } });
                if let Some(url) = self.with(|s| s.ticket_ws_url) {
                    ticket["ws_url"] = json!(url);
                }
                respond(stream, 200, &ticket).await
            }
            ("DELETE", Some(t)) if t.starts_with("computer/devices/") => {
                let status = self.with(|s| {
                    s.unenrolled.push((route.to_string(), user.clone()));
                    s.unenroll_status
                });
                let answer = match status {
                    404 => error("not_found", "Not found."),
                    _ => error("internal", "Failed."),
                };
                respond(stream, status, &answer).await
            }
            // The DevBox reads. Neither takes a query.
            ("GET", Some("devboxes")) if query.is_empty() => {
                self.with(|s| s.work_reads.push(target.to_string()));
                let devbox = json!({ "id": FAKE_DEVBOX, "name": "build", "state": "sleeping", "preset": "small" });
                let list = json!({ "devboxes": [devbox], "truncated": false });
                respond(stream, 200, &list).await
            }
            ("GET", Some(t))
                if query.is_empty() && t.starts_with("devboxes/") && t.ends_with("/tasks") =>
            {
                self.with(|s| s.work_reads.push(target.to_string()));
                respond(stream, 200, &json!({ "tasks": [] })).await
            }
            ("POST", Some(t))
                if query.is_empty()
                    && t.starts_with("devboxes/")
                    && ["/wake", "/sleep", "/stop"].iter().any(|a| t.ends_with(a)) =>
            {
                let answer = self.with(|s| {
                    s.decisions.push((
                        target.to_string(),
                        key.map(str::to_string),
                        body.to_string(),
                    ));
                    s.devbox_answer.clone()
                });
                if let Some(raw) = answer {
                    let _ = stream.write_all(&raw).await;
                    let _ = stream.shutdown().await;
                    return;
                }
                let devbox = json!({ "id": FAKE_DEVBOX, "name": "build", "state": "provisioning", "preset": "small", "revision": "r2", "can_control": true });
                respond(stream, 202, &json!({ "devbox": devbox })).await
            }
            // The setup cards of one conversation, and an answer to one, which this server always
            // sends to the console.
            ("GET", Some("actions")) => {
                self.with(|s| s.work_reads.push(target.to_string()));
                respond(stream, 200, &json!({ "actions": [] })).await
            }
            ("POST", Some(t)) if t.starts_with("actions/") && t.ends_with("/respond") => {
                self.with(|s| {
                    s.decisions.push((
                        target.to_string(),
                        key.map(str::to_string),
                        body.to_string(),
                    ));
                });
                let refusal = json!({ "error": { "code": "console_required", "message": "m", "details": { "kind": "secret_request", "console_url": "https://console.example/workspaces/ws_acme" } } });
                respond(stream, 409, &refusal).await
            }
            // An agent change: held for a person's approval, as this server answers every write
            // that is not a preview.
            ("POST", Some(t)) if t == "agents" || t.starts_with("agents/") => {
                self.with(|s| {
                    s.decisions.push((
                        target.to_string(),
                        key.map(str::to_string),
                        body.to_string(),
                    ));
                });
                let approval = json!({ "approval": { "status": "pending", "approval_id": "a-1", "decision_deadline": "2099-01-01T00:00:00Z" } });
                respond(stream, 202, &approval).await
            }
            // The devices group, shaped as the server answers: the person's own devices, their
            // active grants, and a revoke that needs an `Idempotency-Key` and an empty body.
            ("GET", Some("devices")) if query.is_empty() => {
                self.with(|s| s.work_reads.push(target.to_string()));
                let device = json!({ "kind": "desktop", "id": FAKE_DEVICE, "name": "Studio Mac", "platform": "macos", "broker_version": null, "last_seen_at": null, "state": "offline" });
                respond(stream, 200, &json!({ "devices": [device] })).await
            }
            ("GET", Some("devices/grants")) if query.is_empty() => {
                self.with(|s| s.work_reads.push(target.to_string()));
                respond(stream, 200, &json!({ "grants": [] })).await
            }
            ("POST", Some(t)) if t.starts_with("devices/") && t.ends_with("/revoke") => {
                self.with(|s| {
                    s.decisions.push((
                        target.to_string(),
                        key.map(str::to_string),
                        body.to_string(),
                    ));
                });
                if key.is_none() || body != "{}" {
                    return respond(stream, 400, &error("invalid_request", "Not valid.")).await;
                }
                let kind = if t.starts_with("devices/grants/") {
                    "grant"
                } else {
                    "device"
                };
                let id = t.rsplit('/').nth(1).unwrap_or_default();
                respond(
                    stream,
                    200,
                    &json!({ kind: { "id": id, "state": "revoked" } }),
                )
                .await
            }
            ("GET", Some("sessions")) => respond(stream, 200, &json!({ "sessions": [] })).await,
            // The usage group, shaped as the server answers; caps only for an owner or admin.
            ("GET", Some("usage")) => {
                self.with(|s| s.usage_queries.push(query.to_string()));
                let usage = json!({ "from": "2026-12-01T00:00:00Z", "to": "2026-12-12T00:00:00Z", "currency": "USD", "breakdown_group_by": "agent", "total_cost": 4.5, "breakdown": [{ "key": "", "total_cost": 4.5 }] });
                respond(stream, 200, &usage).await
            }
            ("GET", Some("usage/quota")) if query.is_empty() => {
                let quota = json!({ "enabled": false, "requests_today": 3, "input_tokens_today": 10, "output_tokens_today": 20, "cost_today": 0.5, "unique_users_today": 1, "entries": [] });
                respond(stream, 200, &quota).await
            }
            ("GET", Some("usage/caps")) if query.is_empty() => {
                if !self.with(|s| s.usage_caps_admin) {
                    return respond(
                        stream,
                        403,
                        &error(
                            "forbidden",
                            "Only the workspace owner or an admin can see spend caps.",
                        ),
                    )
                    .await;
                }
                respond(stream, 200, &json!({ "policies": [], "utilization": [] })).await
            }
            // The workspace search, shaped as the server answers: one `ok` section per scope asked
            // for (all four when absent), each with no result.
            ("POST", Some("search")) => {
                let asked: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                self.with(|s| {
                    s.workspace_searches
                        .push((target.to_string(), asked.clone()))
                });
                if !content_type.starts_with("application/json") || !asked["q"].is_string() {
                    return respond(stream, 400, &error("invalid_request", "Not valid.")).await;
                }
                let scopes = asked["scopes"].as_array().cloned().unwrap_or_else(|| {
                    vec![
                        json!("knowledge"),
                        json!("tasks"),
                        json!("team_tasks"),
                        json!("agents"),
                    ]
                });
                let sections: Vec<Value> = scopes
                    .into_iter()
                    .map(|scope| json!({ "scope": scope, "status": "ok", "total": 0, "total_capped": false, "results": [] }))
                    .collect();
                respond(stream, 200, &json!({ "sections": sections })).await
            }
            // The knowledge search, shaped as the server answers: a JSON body of `query` and,
            // optionally, `limit`, and nothing else (400 otherwise); one hit, the known document.
            ("POST", Some("knowledge/search")) => {
                let asked: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                self.with(|s| {
                    s.knowledge_searches
                        .push((target.to_string(), asked.clone()))
                });
                let known = asked
                    .as_object()
                    .is_some_and(|o| o.keys().all(|k| k == "query" || k == "limit"));
                if !content_type.starts_with("application/json")
                    || !known
                    || !asked["query"].is_string()
                {
                    return respond(stream, 400, &error("invalid_request", "Not valid.")).await;
                }
                let doc = json!({ "id": FAKE_DOCUMENT, "title": "Return policy", "doc_type": "markdown", "scope": "shared", "summary": "Refunds within 30 days" });
                respond(
                    stream,
                    200,
                    &json!({ "results": [{ "document": doc, "score": 0.82 }] }),
                )
                .await
            }
            // The knowledge group, shaped as the server answers: one known document, and any
            // other id is `not_found` (missing and invisible read the same).
            ("GET", Some(t)) if t.starts_with("knowledge/") => {
                self.with(|s| s.knowledge_reads.push(target.to_string()));
                match t {
                    "knowledge/documents" => {
                        let doc = json!({ "id": FAKE_DOCUMENT, "title": "Return policy", "path": "policies/returns.md", "doc_type": "markdown", "scope": "shared", "summary": "", "created_at": "2026-12-01T00:00:00Z", "updated_at": "2026-12-10T00:00:00Z" });
                        respond(stream, 200, &json!({ "documents": [doc] })).await
                    }
                    "knowledge/entities" => respond(stream, 200, &json!({ "entities": [] })).await,
                    _ if t == format!("knowledge/documents/{FAKE_DOCUMENT}")
                        && query.is_empty() =>
                    {
                        let doc = json!({ "id": FAKE_DOCUMENT, "title": "Return policy", "scope": "shared", "content": "" });
                        respond(stream, 200, &json!({ "document": doc })).await
                    }
                    _ => respond(stream, 404, &error("not_found", "Not found.")).await,
                }
            }
            // The work group, shaped as the server answers: a decider reads the workspace's
            // approvals and decides (403 `workspace_approvals_forbidden` otherwise); a decision
            // needs an `Idempotency-Key` and `command_hash`, and answers the decided approval or
            // the set conflict. The other reads answer an empty page.
            ("POST", Some(t))
                if t.starts_with("approvals/")
                    && (t.ends_with("/approve") || t.ends_with("/deny")) =>
            {
                self.with(|s| {
                    s.decisions.push((
                        target.to_string(),
                        key.map(str::to_string),
                        body.to_string(),
                    ));
                });
                if !self.with(|s| s.approvals_decider) {
                    let only = "Only a workspace owner or admin can decide approvals.";
                    return respond(stream, 403, &error("workspace_approvals_forbidden", only))
                        .await;
                }
                let asked: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                if key.is_none() || !asked["command_hash"].is_string() {
                    return respond(stream, 400, &error("invalid_request", "Not valid.")).await;
                }
                if let Some(reason) = self.with(|s| s.approval_conflict.clone()) {
                    let conflict = json!({ "error": { "code": "approval_conflict", "message": "Someone else decided it.", "details": { "reason": reason } }, "approval": { "id": "apv-1", "status": "approved" } });
                    return respond(stream, 409, &conflict).await;
                }
                let status = if t.ends_with("/approve") {
                    "approved"
                } else {
                    "denied"
                };
                respond(
                    stream,
                    200,
                    &json!({ "approval": { "id": "apv-1", "status": status } }),
                )
                .await
            }
            // A task stop, or a team task review, shaped as the server answers: an `Idempotency-Key`
            // and the task after it; or the set refusal, a closed review with the task inside its
            // details and a stop that has not taken effect yet as a 503.
            ("POST", Some(t))
                if t.starts_with("tasks/") && t.ends_with("/stop")
                    || t.starts_with("teams/")
                        && (t.ends_with("/approve") || t.ends_with("/reject")) =>
            {
                self.with(|s| {
                    s.decisions.push((
                        target.to_string(),
                        key.map(str::to_string),
                        body.to_string(),
                    ));
                });
                if key.is_none() {
                    return respond(stream, 400, &error("invalid_request", "Not valid.")).await;
                }
                if t.ends_with("/stop") {
                    if self.with(|s| s.stop_pending) {
                        let wait = "The task has not stopped yet.";
                        return respond(stream, 503, &error("runtime_unavailable", wait)).await;
                    }
                    let task = json!({ "task_id": FAKE_DOCUMENT, "status": "cancelled" });
                    return respond(stream, 200, &json!({ "task": task })).await;
                }
                if let Some(reason) = self.with(|s| s.review_closed.clone()) {
                    let task = json!({ "id": FAKE_DOCUMENT, "status": "completed" });
                    let closed = json!({ "error": { "code": "action_closed", "message": "This task is no longer in review.", "details": { "reason": reason, "task": task } } });
                    return respond(stream, 409, &closed).await;
                }
                let status = if t.ends_with("/approve") {
                    "completed"
                } else {
                    "cancelled"
                };
                let task = json!({ "id": FAKE_DOCUMENT, "status": status });
                respond(stream, 200, &json!({ "task": task })).await
            }
            // An interaction case decision, shaped as the server answers: an `Idempotency-Key`,
            // a decision and the reviewed action hash; the decided case, or the set conflict with
            // the case as it stands beside the error.
            ("POST", Some(t)) if t.starts_with("interactions/") && t.ends_with("/resolve") => {
                self.with(|s| {
                    s.decisions.push((
                        target.to_string(),
                        key.map(str::to_string),
                        body.to_string(),
                    ));
                });
                let asked: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                if key.is_none() || !asked["expected_action_hash"].is_string() {
                    return respond(stream, 400, &error("invalid_request", "Not valid.")).await;
                }
                if let Some(reason) = self.with(|s| s.interaction_conflict.clone()) {
                    let padding = "x".repeat(self.with(|s| s.interaction_padding));
                    let case = json!({ "id": FAKE_CASE, "kind": "approval", "state": "approved", "action_hash": "ah-1", "decided_by": "someone-else", "padding": padding });
                    let conflict = json!({ "error": { "code": "interaction_conflict", "message": "This case was already decided.", "details": { "reason": reason } }, "case": case });
                    return respond(stream, 409, &conflict).await;
                }
                let state = match asked["decision"].as_str() {
                    Some("approve") => "approved",
                    Some("deny") => "denied",
                    _ => "responded",
                };
                let case = json!({ "id": FAKE_CASE, "kind": "approval", "state": state, "action_hash": "ah-1" });
                respond(stream, 200, &json!({ "case": case })).await
            }
            ("GET", Some(t)) if t == "interactions" || t.starts_with("interactions/") => {
                self.with(|s| s.work_reads.push(target.to_string()));
                if self.with(|s| s.interaction_read_refused) {
                    let padding = "x".repeat(self.with(|s| s.interaction_padding));
                    let refused = json!({ "error": { "code": "interaction_forbidden", "message": padding, "details": { "reason": "forbidden" } } });
                    return respond(stream, 403, &refused).await;
                }
                let case = json!({ "id": FAKE_CASE, "kind": "approval", "state": "pending", "action_hash": "ah-1", "action_summary": "Send the invoice", "can_decide": true });
                let answer = if t == "interactions" {
                    json!({ "cases": [case] })
                } else {
                    json!({ "case": case })
                };
                respond(stream, 200, &answer).await
            }
            ("GET", Some(t))
                if t == "approvals"
                    || t.starts_with("approvals/")
                    || t == "tasks"
                    || t.starts_with("tasks/")
                    || t == "teams"
                    || t.starts_with("teams/")
                    || t.starts_with("runs/") =>
            {
                self.with(|s| s.work_reads.push(target.to_string()));
                if t.starts_with("approvals")
                    && query.contains("scope=workspace")
                    && !self.with(|s| s.approvals_decider)
                {
                    let only =
                        "Only a workspace owner or admin can read the workspace's approvals.";
                    return respond(stream, 403, &error("workspace_approvals_forbidden", only))
                        .await;
                }
                let approval = json!({ "id": "apv-1", "external_id": "exec-1", "command_summary": "Deploy", "command_hash": "sha256:a", "status": "pending", "created_at": 1_765_000_000, "expires_at": 1_765_003_600, "expired": false, "actionable": true });
                let answer = match t {
                    "approvals" => json!({ "approvals": [approval], "total": 1 }),
                    _ if t.starts_with("approvals/") => json!({ "approval": approval }),
                    "tasks" => json!({ "tasks": [], "has_more": false }),
                    "teams" => json!({ "teams": [] }),
                    _ if t.starts_with("runs/") => {
                        json!({ "run_id": "run-1", "items": [], "has_more": false })
                    }
                    _ => json!({ "tasks": [] }),
                };
                respond(stream, 200, &answer).await
            }
            // The reconnect, shaped as the server answers: a workspace owner or admin only (403
            // `forbidden` otherwise), an `Idempotency-Key` of 1 to 128 printable characters and
            // an empty body or `{}` (400 otherwise); a channel is 400, any other id `not_found`;
            // the answer a link to the console page on this server's own address.
            // A chat file open (a proposed route): the body as sent, then the file as a test set it.
            ("POST", Some("chat/files/open")) => {
                let answer = self.with(|s| {
                    s.file_opens.push(body.to_string());
                    s.file_answer.clone()
                });
                let answer = answer.unwrap_or_else(|| {
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"q3.pdf\"\r\nContent-Length: 8\r\nConnection: close\r\n\r\n%PDF-1.7".to_vec()
                });
                let _ = stream.write_all(&answer).await;
                let _ = stream.shutdown().await;
            }
            ("POST", Some(t)) if t.starts_with("connectors/") && t.ends_with("/reconnect") => {
                self.with(|s| {
                    s.reconnects.push((
                        target.to_string(),
                        key.map(str::to_string),
                        body.to_string(),
                    ));
                });
                if !self.with(|s| s.reconnect_admin) {
                    let only = "Only a workspace owner or admin can reconnect a connector.";
                    return respond(stream, 403, &error("forbidden", only)).await;
                }
                let key_ok = key.is_some_and(|k| {
                    (1..=128).contains(&k.len()) && k.bytes().all(|b| (0x21..=0x7e).contains(&b))
                });
                let empty = body.trim().is_empty()
                    || serde_json::from_str::<Value>(body)
                        .ok()
                        .and_then(|v| v.as_object().map(serde_json::Map::is_empty))
                        == Some(true);
                if !key_ok || !empty {
                    return respond(stream, 400, &error("invalid_request", "Not valid.")).await;
                }
                let id = t["connectors/".len()..t.len() - "/reconnect".len()].to_ascii_lowercase();
                if id.starts_with("channel_") {
                    let channel = "Channels are reconnected in the Dewee console.";
                    return respond(stream, 400, &error("invalid_request", channel)).await;
                }
                if id != FAKE_CONNECTOR {
                    return respond(stream, 404, &error("not_found", "Not found.")).await;
                }
                let link = self.with(|s| s.reconnect_link.clone()).unwrap_or_else(|| {
                    format!(
                        "https://127.0.0.1:{}/workspaces/ws_acme/mcp/{}?tab=credentials",
                        self.port,
                        &FAKE_CONNECTOR["mcp_".len()..]
                    )
                });
                let answer =
                    json!({ "handoff_url": link, "expires_at": "2026-12-13T05:10:00.000Z" });
                respond(stream, 200, &answer).await
            }
            // The activity and connectors groups, shaped as the server answers: one activity row
            // with a further page, one MCP server needing reconnecting, and per-kind inventories.
            ("GET", Some(t)) if group.is_some() => {
                self.with(|s| s.inventory_reads.push(target.to_string()));
                let connector = json!({ "id": FAKE_CONNECTOR, "kind": "mcp", "name": "Sheets", "transport": "streamable-http", "enabled": true, "status": "authorization_required", "needs_reconnect": true });
                match t {
                    "activity" => {
                        let row = json!({ "at": "2026-12-12T09:16:02Z", "actor_chain": [{ "kind": "user", "id": "u_1", "name": "Lan" }], "action": "email.send", "target": { "type": "chat" }, "outcome": "unknown" });
                        respond(
                            stream,
                            200,
                            &json!({ "rows": [row], "next_cursor": "eyJwIjoyfQ" }),
                        )
                        .await
                    }
                    "connectors" => {
                        respond(stream, 200, &json!({ "connectors": [connector] })).await
                    }
                    "installed" if query == "kind=skill" => {
                        let skill = json!({ "name": "pdf", "version": "3", "source": "workspace", "status": "active" });
                        respond(stream, 200, &json!({ "items": [skill] })).await
                    }
                    "installed" if query == "kind=package" => {
                        if !self.with(|s| s.package_installer) {
                            return respond(
                                stream,
                                403,
                                &error("forbidden", "Your workspace role does not allow this."),
                            )
                            .await;
                        }
                        respond(
                            stream,
                            200,
                            &json!({ "items": [], "unavailable_sources": ["pip"] }),
                        )
                        .await
                    }
                    // One trace, by its id in any case, as the server lowercases it; any other
                    // id is a trace this person cannot see (`not_found`).
                    _ if t.to_ascii_lowercase() == format!("traces/{FAKE_TRACE}")
                        && query.is_empty() =>
                    {
                        let span = json!({ "id": "s1", "type": "tool", "name": "sheets.read", "status": "completed", "started_at": "2026-12-12T09:16:02Z", "duration_ms": 120, "tool_name": "sheets.read", "hook": { "decision": "allow" } });
                        let trace = json!({ "id": FAKE_TRACE, "name": "Quote run", "status": "completed", "started_at": "2026-12-12T09:16:00Z", "ended_at": "2026-12-12T09:16:05Z", "duration_ms": 5000, "tokens": { "input": 10, "output": 20 }, "cost": 0, "span_count": 1, "spans": [span] });
                        respond(stream, 200, &json!({ "trace": trace })).await
                    }
                    _ if t == format!("connectors/{FAKE_CONNECTOR}") && query.is_empty() => {
                        let detail = json!({ "connector": connector, "tools_reported": false });
                        respond(stream, 200, &detail).await
                    }
                    _ => respond(stream, 404, &error("not_found", "Not found.")).await,
                }
            }
            // The run status of one conversation, under its encoded key: `old` stands for a
            // server whose Gateway cannot tell, and any other key for another member's session.
            ("GET", Some(t)) if t.starts_with("sessions/") && t.ends_with("/status") => {
                let key = &t["sessions/".len()..t.len() - "/status".len()];
                match key {
                    "agent%3Asuper-agent%3Aapp%3Adirect%3Au_1-1" => {
                        let running = self.with(|s| s.run_in_progress);
                        let run_id = running.then_some("run_1");
                        respond(
                            stream,
                            200,
                            &json!({ "running": running, "run_id": run_id }),
                        )
                        .await
                    }
                    "old" => respond(stream, 404, &error("unsupported", "Not supported.")).await,
                    _ => respond(stream, 404, &error("not_found", "Not found.")).await,
                }
            }
            ("POST", Some("chat/history")) => {
                // An agent turn as the Gateway signs it today: a file token in its text and media.
                let turn = json!({
                    "role": "assistant",
                    "content": "[r](/v1/files/app/u1/r.txt?ft=tok.1&dl=1)",
                    "media_refs": [{ "path": "/v1/files/app/u1/r.txt?ft=tok.1", "size": 9_007_199_254_740_993u64 }],
                });
                respond(
                    stream,
                    200,
                    &json!({ "messages": [turn], "next_cursor": null }),
                )
                .await
            }
            ("POST", Some("chat/abort")) => respond(stream, 200, &json!({ "aborted": true })).await,
            ("POST", Some("chat/stream")) => self.stream(stream, body).await,
            ("POST", Some("chat/media")) => {
                self.with(|s| s.uploads.push((content_type.to_string(), body.to_string())));
                let stored = json!({ "path": "/uploads/u1/notes.txt", "filename": "notes.txt", "mime_type": "text/plain" });
                respond(stream, 201, &stored).await
            }
            _ => respond(stream, 404, &error("not_found", "Not found.")).await,
        }
    }

    async fn stream(&self, stream: &mut TcpStream, body: &str) {
        if self.with(|s| s.run_in_progress) {
            return respond(
                stream,
                409,
                &error("run_in_progress", "A reply is still running."),
            )
            .await;
        }
        self.with(|s| {
            s.stream_bodies
                .push(serde_json::from_str(body).unwrap_or(Value::Null))
        });
        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
        if stream.write_all(head.as_bytes()).await.is_err() {
            return;
        }
        let _ = stream
            .write_all(b"event: chat.started\ndata: {\"run_id\":\"run_1\"}\n\n")
            .await;
        if self.with(|s| s.hold_stream) {
            // Re-check the flag the way the server does, until released.
            let released = self.release.notified();
            tokio::pin!(released);
            loop {
                tokio::select! {
                    _ = &mut released => break,
                    _ = tokio::time::sleep(Duration::from_millis(10)) => {
                        if !self.with(|s| s.gateway_on) {
                            let _ = stream.write_all(b"event: chat.stopped\ndata: {}\n\n").await;
                            let _ = stream.shutdown().await;
                            return;
                        }
                    }
                }
            }
        }
        let _ = stream
            .write_all(
                b": keep-alive\n\nevent: message.delta\ndata: {\"text\":\"Xin ch\xc3\xa0o\"}\n\n",
            )
            .await;
        let _ = stream
            .write_all(b"event: message.completed\ndata: {\"run_id\":\"run_1\"}\n\n")
            .await;
        let _ = stream.shutdown().await;
    }
}

/// The one DevBox the fake server holds.
pub const FAKE_DEVBOX: &str = "00000000-0000-4000-8000-0000000000b1";

/// The device id the fake server enrols every installation as.
pub const FAKE_DEVICE: &str = "0b6f3c1e-8d2a-4c55-9b1e-2f4a6c8d0e12";

/// The one Knowledge Base document the fake server holds.
pub const FAKE_DOCUMENT: &str = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";

/// The interaction case the fake server answers.
pub const FAKE_CASE: &str = "3c9a1f2e-5b6d-4e7f-8a9b-0c1d2e3f4a5b";

/// The one trace the fake server holds.
pub const FAKE_TRACE: &str = "3c2b1a0f-8e7d-4c6b-9a5f-4e3d2c1b0a9f";

/// The one connector the fake server holds: an MCP server.
pub const FAKE_CONNECTOR: &str = "mcp_0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";

fn error(code: &str, message: &str) -> Value {
    json!({ "error": { "code": code, "message": message } })
}

/// The JSON body when it has exactly these keys, as the server's strict parser requires.
fn exact(body: &str, keys: &[&str]) -> Option<Value> {
    let value: Value = serde_json::from_str(body).ok()?;
    let object = value.as_object()?;
    (object.len() == keys.len()
        && keys
            .iter()
            .all(|k| object.get(*k).is_some_and(Value::is_string)))
    .then_some(value)
}

async fn read_request(
    stream: &mut TcpStream,
) -> Option<(String, String, HashMap<String, String>, String)> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
    };
    let head = String::from_utf8(buf[..head_end].to_vec()).ok()?;
    let mut lines = head.lines();
    let mut first = lines.next()?.split(' ');
    let (method, path) = (first.next()?.to_string(), first.next()?.to_string());
    let headers: HashMap<String, String> = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
        .collect();
    let length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let mut body = buf[head_end..].to_vec();
    while body.len() < length {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    Some((method, path, headers, String::from_utf8(body).ok()?))
}

async fn respond(stream: &mut TcpStream, status: u16, body: &Value) {
    let body = body.to_string();
    let response = format!(
        "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}
