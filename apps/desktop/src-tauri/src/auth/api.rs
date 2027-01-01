//! HTTP calls to the issuer's client API (`/api/client/v1`). Token bodies are exact
//! structs, because the server refuses unknown keys. Redirects are never followed: a
//! redirected POST would resend a code or refresh token to another location.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use std::time::Duration;

use bytes::Bytes;

use rustls::client::danger::ServerCertVerifier;
use rustls::crypto::CryptoProvider;
use rustls::crypto::WebPkiSupportedAlgorithms;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::watch;

use super::issuer::Issuer;
use super::managed::CertificatePin;
use super::media::UploadMeta;
use super::pinning::{
    os_refused, pin_refusal, MarkingVerifier, Observation, PinnedVerifier, RecordingVerifier,
};
use super::secret::Secret;

pub const CLIENT_ID: &str = "dewee-desktop";
/// Largest JSON answer accepted from the server.
const MAX_JSON: usize = 4 * 1024 * 1024;
/// Largest server check (`GET /api/client/v1/meta`) answer read, as the web Worker reads it.
const MAX_META: usize = 16 * 1024;
/// How long the server check may take, body included, as on the web Worker.
const META_TIMEOUT: Duration = Duration::from_secs(5);
/// Largest single server-sent event accepted during a chat stream.
const MAX_EVENT: usize = 1024 * 1024;
/// Bytes of a chat file handed to the connection at a time; progress moves by this much.
const UPLOAD_CHUNK: usize = 64 * 1024;

/// Told how many bytes of a file have left so far, and of how many.
pub type Progress = Arc<dyn Fn(u64, u64) + Send + Sync>;

/// A failed call: an answer from the server, an answer that could not be read, or no
/// answer at all.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApiError {
    /// The server answered with this status and its error envelope (`code` is empty
    /// when the body was not an envelope).
    Status {
        status: u16,
        code: String,
        message: String,
        retry_after_seconds: Option<u64>,
        /// `details.reason` when it is one of the codes a refused file type or a decision an
        /// approval no longer takes says why with (`known_reason`); the server's free text is
        /// never kept.
        reason: Option<String>,
        /// The case a refused interaction decision answers as it stands (409
        /// `interaction_conflict`, the body's `case` beside `error`), or the team task a closed
        /// review answers (409 `action_closed`, `details.task`), passed on for the app to rebuild
        /// from named fields; or the link of a setup card finished in the console (409
        /// `console_required`, `details.console_url`, a string), which the app checks before it
        /// opens anything. None for any other answer. Boxed to keep the error small.
        conflict_case: Option<Box<Value>>,
        /// `details.owner_can_reconnect` of a connected source with no usable connection
        /// (`source_not_connected`): whether this person may reconnect it themselves.
        owner_can_reconnect: bool,
    },
    /// No answer arrived: the request failed before the server's status line (connect,
    /// TLS, a timeout before the status line, or a connection reset). A timeout while the
    /// body is still arriving is an unexpected answer, not this.
    Network,
    /// The request certainly never left this device: no client for its origin, or no
    /// connection to send it on. Told apart from `Network` only by `post_json_within`.
    NotSent,
    /// The server answered with a success status, but its body could not be read: not
    /// JSON, too large, broken off, or not a valid event stream.
    Unreadable,
    /// The server's chain did not run through a CA pinned for its origin, so the
    /// connection was refused before any request was sent.
    CertificateChanged,
    /// The operating system refused the certificate of a pinned origin, before the pin was
    /// looked at, so the connection was refused before any request was sent.
    CertificateUntrusted,
}

impl ApiError {
    pub fn status(&self) -> Option<u16> {
        match self {
            ApiError::Status { status, .. } => Some(*status),
            ApiError::Network
            | ApiError::NotSent
            | ApiError::Unreadable
            | ApiError::CertificateChanged
            | ApiError::CertificateUntrusted => None,
        }
    }
}

/// Exchange and refresh answer. Tokens stay in `Secret`s.
pub struct TokenSet {
    pub access: Secret,
    pub refresh: Secret,
    pub expires_in: u64,
}

#[derive(Deserialize)]
struct TokenWire {
    access_token: String,
    refresh_token: String,
    expires_in: u64,
}

#[derive(Serialize)]
struct ExchangeBody<'a> {
    grant_type: &'a str,
    code: &'a str,
    code_verifier: &'a str,
    redirect_uri: &'a str,
    client_id: &'a str,
}

#[derive(Serialize)]
struct RefreshBody<'a> {
    refresh_token: &'a str,
    client_id: &'a str,
}

#[derive(Serialize)]
struct RevokeBody<'a> {
    token: &'a str,
    client_id: &'a str,
    token_type_hint: &'a str,
}

/// Whether a server offers this app's sign-in.
#[derive(Debug, PartialEq, Eq)]
pub enum Probe {
    Available,
    NotOffered,
    Unreachable,
    /// The server's chain does not run through the CA pinned for it.
    CertificateChanged,
}

/// One server-sent event from `chat/stream`, forwarded to the WebView unchanged.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct StreamFrame {
    pub event: String,
    pub data: Value,
}

/// The clients every request to one origin goes through.
#[derive(Clone)]
struct Clients {
    http: reqwest::Client,
    stream_http: reqwest::Client,
    upload_http: reqwest::Client,
}

#[derive(Clone, Copy)]
enum Kind {
    /// Requests and reads: 30 s in total.
    Http,
    /// The chat stream: no total timeout, 90 s between reads.
    Stream,
    /// A chat file: 600 s in total.
    Upload,
}

/// How clients verify servers. Production uses the operating system's verifier, which
/// reqwest builds itself for unpinned origins; tests pass their own base verifier.
#[derive(Clone)]
struct Tls {
    provider: Arc<CryptoProvider>,
    /// `None`: the operating system's verifier (`rustls-platform-verifier`).
    base: Option<Arc<dyn ServerCertVerifier>>,
}

/// One pinned origin's clients, or `None` when they could not be built: that origin is
/// then refused, never sent through the unpinned clients.
type PinnedClients = Option<Clients>;

#[derive(Clone)]
pub struct Api {
    default: Clients,
    tls: Tls,
    /// Clients of each pinned origin, by origin as `Issuer::as_str` writes it.
    pinned: Arc<RwLock<HashMap<String, PinnedClients>>>,
    /// The pins of each pinned origin, for the connection this process does not make itself.
    pin_sets: Arc<RwLock<HashMap<String, Vec<CertificatePin>>>>,
    /// Told when any origin is pinned or unpinned.
    pins_changed: Arc<watch::Sender<()>>,
    /// Told when an origin is pinned, so that its long transfers on the clients it had
    /// before stop. Locked only while `pinned` is.
    repinned: Arc<Mutex<HashMap<String, watch::Sender<()>>>>,
}

/// `work` on the clients an origin had when `repinned` was taken, dropped (which closes its
/// connection) if the origin is pinned meanwhile. Its outcome is then unknown, as for a lost
/// connection.
async fn unless_repinned<T>(
    mut repinned: watch::Receiver<()>,
    work: impl std::future::Future<Output = Result<T, ApiError>>,
) -> Result<T, ApiError> {
    tokio::select! {
        biased;
        _ = repinned.changed() => Err(ApiError::Network),
        answer = work => answer,
    }
}

/// The only place a `reqwest` client is built, so no client can skip an origin's pin:
/// `clippy.toml` refuses client and TLS connector construction everywhere else, and a test
/// in `tests/capabilities.rs` checks the source too. `tls` is a rustls config for that
/// client alone; `None` lets reqwest use the operating system's verifier.
#[allow(clippy::disallowed_methods)]
fn build_client(kind: Kind, tls: Option<rustls::ClientConfig>) -> Result<reqwest::Client, String> {
    let user_agent = concat!("DeweeDesktop/", env!("CARGO_PKG_VERSION"));
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(user_agent)
        .connect_timeout(Duration::from_secs(10));
    builder = match kind {
        Kind::Http => builder.timeout(Duration::from_secs(30)),
        // A stream may be quiet while an agent works; the server sends frames at least
        // every few seconds, so a long silence means the connection is gone.
        Kind::Stream => builder.read_timeout(Duration::from_secs(90)),
        // A file of up to 10 MiB still has to leave on a slow connection (about 140 kbit/s
        // within this bound) and be stored.
        Kind::Upload => builder.timeout(Duration::from_secs(600)),
    };
    if let Some(tls) = tls {
        builder = builder.tls_backend_preconfigured(tls);
    }
    builder.build().map_err(|e| e.to_string())
}

impl Tls {
    /// A fresh rustls config with `verifier`: its own session cache, so a TLS session set
    /// up under one verifier is never resumed under another (a resumed session skips
    /// certificate verification).
    fn config(
        &self,
        verifier: Arc<dyn ServerCertVerifier>,
    ) -> Result<rustls::ClientConfig, String> {
        let mut config = rustls::ClientConfig::builder_with_provider(self.provider.clone())
            .with_safe_default_protocol_versions()
            .map_err(|e| e.to_string())?
            .dangerous()
            .with_custom_certificate_verifier(verifier)
            .with_no_client_auth();
        // reqwest sets these itself only for configs it builds.
        config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
        Ok(config)
    }

    fn base_verifier(&self) -> Result<Arc<dyn ServerCertVerifier>, String> {
        match &self.base {
            Some(base) => Ok(base.clone()),
            None => Ok(Arc::new(
                rustls_platform_verifier::Verifier::new(self.provider.clone())
                    .map_err(|e| e.to_string())?,
            )),
        }
    }

    /// The unpinned clients: unchanged in production; over the test verifier in tests.
    fn default_clients(&self) -> Result<Clients, String> {
        let config = || match &self.base {
            None => Ok(None),
            Some(base) => self.config(base.clone()).map(Some),
        };
        Ok(Clients {
            http: build_client(Kind::Http, config()?)?,
            stream_http: build_client(Kind::Stream, config()?)?,
            upload_http: build_client(Kind::Upload, config()?)?,
        })
    }

    /// An origin's clients: the base verifier narrowed to `pins`.
    fn pinned_clients(&self, pins: &[CertificatePin]) -> Result<Clients, String> {
        let config = || -> Result<rustls::ClientConfig, String> {
            let base = Arc::new(MarkingVerifier(self.base_verifier()?));
            let verifier = PinnedVerifier::new(base, pins.to_vec(), &self.provider);
            self.config(Arc::new(verifier))
        };
        Ok(Clients {
            http: build_client(Kind::Http, Some(config()?))?,
            stream_http: build_client(Kind::Stream, Some(config()?))?,
            upload_http: build_client(Kind::Upload, Some(config()?))?,
        })
    }
}

/// A request that got no answer: refused by an origin's pin, refused by the operating system
/// on a pinned origin, or no answer at all.
fn send_error(error: reqwest::Error) -> ApiError {
    if pin_refusal(&error).is_some() {
        ApiError::CertificateChanged
    } else if os_refused(&error) {
        ApiError::CertificateUntrusted
    } else {
        ApiError::Network
    }
}

/// `send_error` for a side effect: a failure to connect says that nothing was sent. A timeout, a
/// reset or anything else after that does not.
fn action_send_error(error: reqwest::Error) -> ApiError {
    let unsent = error.is_connect() || error.is_builder();
    match send_error(error) {
        ApiError::Network if unsent => ApiError::NotSent,
        other => other,
    }
}

impl Api {
    pub fn new() -> Result<Self, String> {
        let provider = CryptoProvider::get_default()
            .cloned()
            .unwrap_or_else(|| Arc::new(rustls::crypto::aws_lc_rs::default_provider()));
        Self::with_tls(Tls {
            provider,
            base: None,
        })
    }

    /// Clients that check servers with `base` instead of the operating system.
    #[cfg(test)]
    pub fn with_base_verifier(base: Arc<dyn ServerCertVerifier>) -> Result<Self, String> {
        Self::with_tls(Tls {
            provider: Arc::new(rustls::crypto::aws_lc_rs::default_provider()),
            base: Some(base),
        })
    }

    fn with_tls(tls: Tls) -> Result<Self, String> {
        Ok(Self {
            default: tls.default_clients()?,
            tls,
            pinned: Arc::new(RwLock::new(HashMap::new())),
            pin_sets: Arc::default(),
            pins_changed: Arc::new(watch::channel(()).0),
            repinned: Arc::default(),
        })
    }

    /// Pin `origin` to `pins` (1 to 3), or, with none, remove its pins. The origin is keyed
    /// as requests name it (`Issuer::as_str`), so a pin can never miss its own requests. New
    /// clients are built each time, so nothing set up before carries over. If they cannot
    /// be built, the origin is refused rather than left unpinned.
    pub fn set_pins(&self, origin: &Issuer, pins: &[CertificatePin]) {
        let clients = (!pins.is_empty()).then(|| self.tls.pinned_clients(pins).ok());
        self.set_clients(origin, clients);
        {
            let mut sets = self
                .pin_sets
                .write()
                .unwrap_or_else(PoisonError::into_inner);
            if pins.is_empty() {
                sets.remove(origin.as_str());
            } else {
                sets.insert(origin.as_str().to_string(), pins.to_vec());
            }
        }
        self.pins_changed.send_replace(());
    }

    /// The pins `origin` is held to; empty when it has none.
    pub fn pins_of(&self, origin: &Issuer) -> Vec<CertificatePin> {
        self.pin_sets
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .get(origin.as_str())
            .cloned()
            .unwrap_or_default()
    }

    /// Changes whenever any origin is pinned or unpinned.
    pub fn pin_changes(&self) -> watch::Receiver<()> {
        self.pins_changed.subscribe()
    }

    /// `Some(None)` pins `origin` to clients that could not be built; `None` unpins it.
    fn set_clients(&self, origin: &Issuer, clients: Option<PinnedClients>) {
        let mut pinned = self.pinned.write().unwrap_or_else(PoisonError::into_inner);
        match clients {
            None => {
                pinned.remove(origin.as_str());
            }
            Some(clients) => {
                pinned.insert(origin.as_str().to_string(), clients);
                if let Some(repinned) = self
                    .repinned
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .get(origin.as_str())
                {
                    repinned.send_replace(());
                }
            }
        };
    }

    /// The clients for `issuer`, and what tells when it is pinned after they were taken.
    fn clients_until_repinned(
        &self,
        issuer: &Issuer,
    ) -> Result<(Clients, watch::Receiver<()>), ApiError> {
        let pinned = self.pinned.read().unwrap_or_else(PoisonError::into_inner);
        let repinned = self
            .repinned
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entry(issuer.as_str().to_string())
            .or_insert_with(|| watch::channel(()).0)
            .subscribe();
        Ok((Self::choose(&self.default, &pinned, issuer)?, repinned))
    }

    /// The verifier that stands for the operating system's decision.
    pub fn base_verifier(&self) -> Result<Arc<dyn ServerCertVerifier>, String> {
        self.tls.base_verifier()
    }

    /// The signature algorithms paths are checked with.
    pub fn algorithms(&self) -> WebPkiSupportedAlgorithms {
        self.tls.provider.signature_verification_algorithms
    }

    /// What `issuer` presents, and whether the operating system trusts it. One handshake
    /// with a verifier that records and then always refuses, so nothing is sent to the
    /// server. `None`: no certificate was received.
    pub async fn observe(&self, issuer: &Issuer) -> Option<Observation> {
        let seen = Arc::new(Mutex::new(None));
        let recorder = RecordingVerifier::new(self.tls.base_verifier().ok()?, seen.clone());
        let config = self.tls.config(Arc::new(recorder)).ok()?;
        let http = build_client(Kind::Http, Some(config)).ok()?;
        // Always fails: the recorder refuses every handshake.
        let _ = http.get(issuer.url("/api/client/v1/me")).send().await;
        let observed = seen.lock().unwrap_or_else(PoisonError::into_inner).take();
        observed
    }

    /// Whether `issuer` has pins.
    pub fn is_pinned(&self, issuer: &Issuer) -> bool {
        self.pinned
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .contains_key(issuer.as_str())
    }

    /// The clients for `issuer`: its pinned pair, or the default pair if it has no pins.
    fn clients(&self, issuer: &Issuer) -> Result<Clients, ApiError> {
        let pinned = self.pinned.read().unwrap_or_else(PoisonError::into_inner);
        Self::choose(&self.default, &pinned, issuer)
    }

    fn choose(
        default: &Clients,
        pinned: &HashMap<String, PinnedClients>,
        issuer: &Issuer,
    ) -> Result<Clients, ApiError> {
        match pinned.get(issuer.as_str()) {
            None => Ok(default.clone()),
            Some(Some(clients)) => Ok(clients.clone()),
            // Pinned, but its clients could not be built: refused, never unpinned.
            Some(None) => Err(ApiError::Network),
        }
    }

    fn http(&self, issuer: &Issuer) -> Result<reqwest::Client, ApiError> {
        self.clients(issuer).map(|c| c.http)
    }

    pub async fn probe(&self, issuer: &Issuer) -> Probe {
        let Ok(http) = self.http(issuer) else {
            return Probe::Unreachable;
        };
        // Without a token, an enabled client API answers 401 `unauthenticated`; a
        // server without it (switched off, older, self-hosted without it) answers 404.
        match http.get(issuer.url("/api/client/v1/me")).send().await {
            Err(error) => match send_error(error) {
                ApiError::CertificateChanged => Probe::CertificateChanged,
                _ => Probe::Unreachable,
            },
            Ok(resp) => match resp.status().as_u16() {
                401 => match read_error(resp).await {
                    ApiError::Status { code, .. } if code == "unauthenticated" => Probe::Available,
                    _ => Probe::NotOffered,
                },
                404 => Probe::NotOffered,
                _ => Probe::Unreachable,
            },
        }
    }

    /// The server check (`GET /api/client/v1/meta`), read with no token through the origin's own
    /// clients, so its pins apply and no redirect is followed, within `META_TIMEOUT` and
    /// `MAX_META` bytes, under the rule the web Worker applies (`readMeta`). Its only use is the
    /// console origin a reconnect link may be on. `Some`: a 200 JSON answer. `None`: a server
    /// without the check (a 200 that is not JSON, such as an older server's page, or any other
    /// answer below 500 but 408 and 429), which advertises no console origin. An error: no usable
    /// answer (no answer, a timeout, 408, 429, 5xx, or a JSON body that is empty, too large or
    /// cut off), an unknown outcome.
    pub async fn meta(&self, issuer: &Issuer) -> Result<Option<Value>, ApiError> {
        tokio::time::timeout(META_TIMEOUT, self.read_meta(issuer))
            .await
            .unwrap_or(Err(ApiError::Network))
    }

    async fn read_meta(&self, issuer: &Issuer) -> Result<Option<Value>, ApiError> {
        let resp = self
            .http(issuer)?
            .get(issuer.url("/api/client/v1/meta"))
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
            .map_err(send_error)?;
        let status = resp.status().as_u16();
        let json = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| {
                v.split(';')
                    .next()
                    .is_some_and(|t| t.trim().eq_ignore_ascii_case("application/json"))
            });
        if status != 200 || !json {
            return if status >= 500 || status == 408 || status == 429 {
                Err(ApiError::Unreadable)
            } else {
                Ok(None)
            };
        }
        let bytes = read_limited(resp, MAX_META).await?;
        serde_json::from_slice::<Value>(&bytes)
            .map(Some)
            .map_err(|_| ApiError::Unreadable)
    }

    pub async fn exchange(
        &self,
        issuer: &Issuer,
        code: &Secret,
        verifier: &Secret,
        redirect_uri: &str,
    ) -> Result<TokenSet, ApiError> {
        let body = ExchangeBody {
            grant_type: "authorization_code",
            code: code.expose(),
            code_verifier: verifier.expose(),
            redirect_uri,
            client_id: CLIENT_ID,
        };
        self.tokens(issuer, "/api/client/v1/auth/exchange", &body)
            .await
    }

    pub async fn refresh(&self, issuer: &Issuer, refresh: &Secret) -> Result<TokenSet, ApiError> {
        let body = RefreshBody {
            refresh_token: refresh.expose(),
            client_id: CLIENT_ID,
        };
        self.tokens(issuer, "/api/client/v1/auth/refresh", &body)
            .await
    }

    /// Revoke the whole sign-in this refresh token belongs to.
    pub async fn revoke(&self, issuer: &Issuer, refresh: &Secret) -> Result<(), ApiError> {
        let body = RevokeBody {
            token: refresh.expose(),
            client_id: CLIENT_ID,
            token_type_hint: "refresh_token",
        };
        let resp = self
            .http(issuer)?
            .post(issuer.url("/api/client/v1/auth/revoke"))
            .json(&body)
            .send()
            .await
            .map_err(send_error)?;
        if resp.status().is_success() {
            Ok(())
        } else {
            Err(read_error(resp).await)
        }
    }

    async fn tokens<B: Serialize>(
        &self,
        issuer: &Issuer,
        path: &str,
        body: &B,
    ) -> Result<TokenSet, ApiError> {
        let resp = self
            .http(issuer)?
            .post(issuer.url(path))
            .json(body)
            .send()
            .await
            .map_err(send_error)?;
        if !resp.status().is_success() {
            return Err(read_error(resp).await);
        }
        let bytes = read_limited(resp, MAX_JSON).await?;
        let wire: TokenWire = serde_json::from_slice(&bytes).map_err(|_| ApiError::Unreadable)?;
        Ok(TokenSet {
            access: Secret::new(wire.access_token),
            refresh: Secret::new(wire.refresh_token),
            expires_in: wire.expires_in,
        })
    }

    pub async fn get_json(
        &self,
        issuer: &Issuer,
        path: &str,
        query: &[(&str, String)],
        token: &Secret,
    ) -> Result<Value, ApiError> {
        let mut url = issuer.url(path);
        if !query.is_empty() {
            url.query_pairs_mut()
                .extend_pairs(query.iter().map(|(k, v)| (*k, v.as_str())));
        }
        let resp = self
            .http(issuer)?
            .get(url)
            .bearer_auth(token.expose())
            .send()
            .await
            .map_err(send_error)?;
        json_answer(resp).await
    }

    pub async fn post_json(
        &self,
        issuer: &Issuer,
        path: &str,
        body: &Value,
        token: &Secret,
    ) -> Result<Value, ApiError> {
        let resp = self
            .http(issuer)?
            .post(issuer.url(path))
            .bearer_auth(token.expose())
            .json(body)
            .send()
            .await
            .map_err(send_error)?;
        json_answer(resp).await
    }

    /// `post_json` with `timeout` in place of the client's own, for a step that can take longer.
    /// A request that certainly never left fails with `NotSent`.
    pub async fn post_json_within(
        &self,
        issuer: &Issuer,
        path: &str,
        body: &Value,
        token: &Secret,
        timeout: Duration,
    ) -> Result<Value, ApiError> {
        let resp = self
            .http(issuer)
            .map_err(|_| ApiError::NotSent)?
            .post(issuer.url(path))
            .timeout(timeout)
            .bearer_auth(token.expose())
            .json(body)
            .send()
            .await
            .map_err(action_send_error)?;
        json_answer(resp).await
    }

    /// A `DELETE` with no body, reading the JSON answer.
    pub async fn delete_json(
        &self,
        issuer: &Issuer,
        path: &str,
        token: &Secret,
    ) -> Result<Value, ApiError> {
        let resp = self
            .http(issuer)?
            .delete(issuer.url(path))
            .bearer_auth(token.expose())
            .send()
            .await
            .map_err(send_error)?;
        json_answer(resp).await
    }

    /// A `DELETE` answered with no content (a Computer Use unenrolment).
    pub async fn delete_no_content(
        &self,
        issuer: &Issuer,
        path: &str,
        token: &Secret,
    ) -> Result<(), ApiError> {
        let resp = self
            .http(issuer)?
            .delete(issuer.url(path))
            .bearer_auth(token.expose())
            .send()
            .await
            .map_err(send_error)?;
        if !resp.status().is_success() {
            return Err(read_error(resp).await);
        }
        Ok(())
    }

    /// A `PATCH` with a JSON body: a spend cap change.
    pub async fn patch_json(
        &self,
        issuer: &Issuer,
        path: &str,
        body: &Value,
        token: &Secret,
    ) -> Result<Value, ApiError> {
        let resp = self
            .http(issuer)?
            .patch(issuer.url(path))
            .bearer_auth(token.expose())
            .json(body)
            .send()
            .await
            .map_err(send_error)?;
        json_answer(resp).await
    }

    /// `post_json` with an `Idempotency-Key` header, for the one route that requires one (the
    /// connector reconnect). `key` is already checked by the caller.
    pub async fn put_json(
        &self,
        issuer: &Issuer,
        path: &str,
        body: &Value,
        token: &Secret,
    ) -> Result<Value, ApiError> {
        let resp = self
            .http(issuer)?
            .put(issuer.url(path))
            .bearer_auth(token.expose())
            .json(body)
            .send()
            .await
            .map_err(send_error)?;
        json_answer(resp).await
    }

    pub async fn post_json_keyed(
        &self,
        issuer: &Issuer,
        path: &str,
        body: &Value,
        token: &Secret,
        key: &str,
    ) -> Result<Value, ApiError> {
        let resp = self
            .http(issuer)?
            .post(issuer.url(path))
            .bearer_auth(token.expose())
            .header("Idempotency-Key", key)
            .json(body)
            .send()
            .await
            .map_err(send_error)?;
        json_answer(resp).await
    }

    /// Upload one chat file as a form with a single `file` part, under `file`'s name and type, and read
    /// the JSON answer. The parts are slices of `bytes`, never copies. `progress` counts the
    /// bytes the connection has taken: a chunk is counted when the next one is asked for (or
    /// the body ends), so all bytes counted means all bytes taken, and the answer is still to come.
    pub async fn upload(
        &self,
        issuer: &Issuer,
        path: &str,
        file: &UploadMeta,
        bytes: Bytes,
        token: &Secret,
        progress: Progress,
    ) -> Result<Value, ApiError> {
        let total = bytes.len();
        let chunks = futures_util::stream::unfold(0usize, move |at| {
            let (bytes, progress) = (bytes.clone(), progress.clone());
            async move {
                progress(at as u64, total as u64);
                (at < total).then(|| {
                    let end = (at + UPLOAD_CHUNK).min(total);
                    (Ok::<Bytes, std::io::Error>(bytes.slice(at..end)), end)
                })
            }
        });
        let part = reqwest::multipart::Part::stream_with_length(
            reqwest::Body::wrap_stream(chunks),
            total as u64,
        )
        .file_name(file.file_name.clone())
        .mime_str(&file.mime_type)
        .map_err(|_| ApiError::Network)?;
        let (clients, repinned) = self.clients_until_repinned(issuer)?;
        unless_repinned(repinned, async {
            let resp = clients
                .upload_http
                .post(issuer.url(path))
                .bearer_auth(token.expose())
                .multipart(reqwest::multipart::Form::new().part("file", part))
                .send()
                .await
                .map_err(send_error)?;
            json_answer(resp).await
        })
        .await
    }

    /// Post `body` and read the file the server answers: only a 200 is a file. A redirect is
    /// never followed (`redirect::Policy::none()`) and reads as an unexpected answer, as does
    /// any other success; a body that breaks off reads as no answer. The bytes are counted as
    /// they arrive: a declared length or a body past `max` stops the read and fails as the server's own `413 file_too_large` would. Uses
    /// the upload client, whose bound fits a file of `max` bytes on a slow connection.
    pub async fn download(
        &self,
        issuer: &Issuer,
        path: &str,
        body: &Value,
        token: &Secret,
        max: usize,
    ) -> Result<Download, ApiError> {
        let (clients, repinned) = self.clients_until_repinned(issuer)?;
        unless_repinned(repinned, async {
            let mut resp = clients
                .upload_http
                .post(issuer.url(path))
                .bearer_auth(token.expose())
                .header(reqwest::header::ACCEPT, "*/*")
                .json(body)
                .send()
                .await
                .map_err(send_error)?;
            let status = resp.status();
            if status.is_redirection() || (status.is_success() && status != reqwest::StatusCode::OK)
            {
                return Err(ApiError::Unreadable);
            }
            if !status.is_success() {
                return Err(read_error(resp).await);
            }
            if resp.content_length().is_some_and(|len| len > max as u64) {
                return Err(too_large());
            }
            let header = |name: reqwest::header::HeaderName| {
                resp.headers()
                    .get(name)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned)
            };
            let content_type = header(reqwest::header::CONTENT_TYPE);
            let disposition = header(reqwest::header::CONTENT_DISPOSITION);
            let mut bytes = Vec::new();
            // A body that breaks off is a lost connection, worth trying again, not an answer of
            // the wrong kind.
            while let Some(chunk) = resp.chunk().await.map_err(|_| ApiError::Network)? {
                if bytes.len() + chunk.len() > max {
                    return Err(too_large());
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(Download {
                bytes,
                content_type,
                disposition,
            })
        })
        .await
    }

    /// Send a chat turn and forward each event while `keep_going` holds. An error
    /// before any event means the turn was refused; after one, it is part of the stream.
    /// `Stopped` means `keep_going` ended the forwarding before the stream did.
    pub async fn stream(
        &self,
        issuer: &Issuer,
        path: &str,
        body: &Value,
        token: &Secret,
        keep_going: &(dyn Fn() -> bool + Send + Sync),
        on_frame: &mut (dyn FnMut(StreamFrame) + Send),
    ) -> Result<StreamEnd, ApiError> {
        let (clients, repinned) = self.clients_until_repinned(issuer)?;
        unless_repinned(repinned, async {
            let mut resp = clients
                .stream_http
                .post(issuer.url(path))
                .bearer_auth(token.expose())
                .header(reqwest::header::ACCEPT, "text/event-stream")
                .json(body)
                .send()
                .await
                .map_err(send_error)?;
            if !resp.status().is_success() {
                return Err(read_error(resp).await);
            }
            let mut parser = SseParser::default();
            while let Some(chunk) = resp.chunk().await.map_err(|_| ApiError::Unreadable)? {
                if !keep_going() {
                    return Ok(StreamEnd::Stopped);
                }
                for frame in parser.push(&chunk)? {
                    on_frame(frame);
                }
            }
            Ok(StreamEnd::Finished)
        })
        .await
    }
}

/// How a chat stream's forwarding ended.
#[derive(Debug, PartialEq, Eq)]
pub enum StreamEnd {
    /// The server closed the stream.
    Finished,
    /// Forwarding stopped first, because the session changed.
    Stopped,
}

impl Api {
    /// Like `get_json`, but a success answer that is a page is `None`, not an error: an older
    /// server answers a path it does not have with one. Decided by content type: a body whose
    /// content type is not JSON is a page. An empty body, a JSON body that does not parse (cut
    /// off) and a body too large are still `Unreadable`.
    pub async fn get_json_if_json(
        &self,
        issuer: &Issuer,
        path: &str,
        token: &Secret,
    ) -> Result<Option<Value>, ApiError> {
        let resp = self
            .http(issuer)?
            .get(issuer.url(path))
            .bearer_auth(token.expose())
            .send()
            .await
            .map_err(send_error)?;
        if !resp.status().is_success() {
            return Err(read_error(resp).await);
        }
        let json = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| {
                v.split(';')
                    .next()
                    .is_some_and(|t| t.trim().eq_ignore_ascii_case("application/json"))
            });
        let bytes = read_limited(resp, MAX_JSON).await?;
        if bytes.iter().all(u8::is_ascii_whitespace) {
            return Err(ApiError::Unreadable);
        }
        if !json {
            return Ok(None);
        }
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| ApiError::Unreadable)
    }
}

async fn json_answer(resp: reqwest::Response) -> Result<Value, ApiError> {
    if !resp.status().is_success() {
        return Err(read_error(resp).await);
    }
    let bytes = read_limited(resp, MAX_JSON).await?;
    serde_json::from_slice(&bytes).map_err(|_| ApiError::Unreadable)
}

/// A file the server answered (`Api::download`): its bytes and the type and name it gave.
#[derive(Debug)]
pub struct Download {
    pub bytes: Vec<u8>,
    pub content_type: Option<String>,
    pub disposition: Option<String>,
}

/// A file past the client's limit, refused as the server refuses one past its own.
fn too_large() -> ApiError {
    ApiError::Status {
        status: 413,
        code: "file_too_large".to_owned(),
        message: "This file is too large to open here.".to_owned(),
        retry_after_seconds: None,
        reason: None,
        conflict_case: None,
        owner_can_reconnect: false,
    }
}

async fn read_limited(mut resp: reqwest::Response, max: usize) -> Result<Vec<u8>, ApiError> {
    let mut out = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|_| ApiError::Unreadable)? {
        if out.len() + chunk.len() > max {
            return Err(ApiError::Unreadable);
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

#[derive(Deserialize)]
struct Envelope {
    error: EnvelopeError,
    /// An interaction conflict's case as it stands; read only for that code.
    #[serde(default)]
    case: Option<Value>,
}

#[derive(Deserialize)]
struct EnvelopeError {
    code: String,
    #[serde(default)]
    message: String,
    retry_after_seconds: Option<u64>,
    /// Any shape: only a known `reason` code in it is kept; anything else leaves the code intact.
    #[serde(default)]
    details: Option<Value>,
}

/// The codes a refused file type gives as `details.reason`; any other value is dropped.
/// Keep in step with `MEDIA_REFUSAL_REASONS` in the web client (apps/web/src/bff/bff-client.ts)
/// and `TYPE_REFUSALS` in app-core
/// (packages/app-core/src/features/conversation/use-attachments.ts).
const MEDIA_REFUSAL_REASONS: [&str; 5] = [
    "type_not_allowed",
    "declared_type_mismatch",
    "content_mismatch",
    "macro_content",
    "text_encoding_unsupported",
];

/// The relay codes of a decision an approval no longer takes as asked (409). Keep in step with
/// `APPROVAL_CONFLICT_CODES` in packages/core/src/work-routes.ts.
pub const APPROVAL_CONFLICT_CODES: [&str; 2] = ["approval_conflict", "approval_expired"];

/// The codes such a conflict gives as `details.reason`; any other value is dropped. Keep in step
/// with `APPROVAL_CONFLICT_REASONS` in packages/core/src/work-routes.ts.
/// The first four are the workflow's reasons for refusing this person's approve
/// (`APPROVE_BLOCKED_REASONS` there).
const APPROVAL_CONFLICT_REASONS: [&str; 13] = [
    "requester_cannot_decide",
    "draft_changed",
    "optimizer_draft",
    "invalid_scope",
    "already_decided",
    "command_changed",
    "approve_not_allowed",
    "idempotency_key_reused",
    "confirmation_not_applicable",
    "approval_prior_outcome_unknown",
    "not_accepted",
    "expired",
    "approval_run_not_waiting",
];

/// The relay code of a decision an interaction case no longer takes as asked (409); the answer
/// carries the case as it stands. Keep in step with `INTERACTION_CONFLICT` in
/// packages/core/src/work-routes.ts.
pub const INTERACTION_CONFLICT: &str = "interaction_conflict";

/// The relay code of a case this person may not see or decide (403). Keep in step with
/// `INTERACTION_FORBIDDEN` in packages/core/src/work-routes.ts.
pub const INTERACTION_FORBIDDEN: &str = "interaction_forbidden";

/// The relay code of a review a team task no longer takes (409); `details.task` is the task as it
/// stands. Keep in step with `TEAM_REVIEW_CLOSED` in packages/core/src/work-routes.ts.
pub const TEAM_REVIEW_CLOSED: &str = "action_closed";

/// The relay code of a setup card that is finished in the console (409); `details.console_url` says
/// where. Keep in step with `CONSOLE_REQUIRED` in packages/core/src/setup-action-routes.ts.
pub const CONSOLE_REQUIRED: &str = "console_required";

/// The codes a closed review gives as `details.reason`. Keep in step with
/// `TEAM_REVIEW_CLOSED_REASONS` in packages/core/src/work-routes.ts.
const TEAM_REVIEW_CLOSED_REASONS: [&str; 2] = ["state_changed", "retry_budget_exhausted"];

/// The codes an interaction conflict gives as `details.reason`. Keep in step with
/// `INTERACTION_CONFLICT_REASONS` in packages/core/src/work-routes.ts.
const INTERACTION_CONFLICT_REASONS: [&str; 5] = [
    "action_mismatch",
    "case_expired",
    "already_resolved",
    "idempotency_key_reused",
    "invalid_transition",
];

/// The codes a refused case gives as `details.reason`. Keep in step with
/// `INTERACTION_FORBIDDEN_REASONS` in packages/core/src/work-routes.ts.
const INTERACTION_FORBIDDEN_REASONS: [&str; 3] = [
    "approver_not_authorized",
    "live_handle_required",
    "forbidden",
];

/// The relay code of a refused hand-over of a setup card's answer; `HAND_OVER_CONFLICT` in
/// packages/core/src/setup-action-routes.ts.
const HAND_OVER_CONFLICT: &str = "conflict";
/// `HAND_OVER_REASONS` in packages/core/src/setup-action-routes.ts.
const HAND_OVER_REASONS: [&str; 3] = [
    "continuation_sent",
    "continuation_in_progress",
    "action_closed",
];

/// The relay code of a connected source with no usable connection.
pub const SOURCE_NOT_CONNECTED: &str = "source_not_connected";

/// The codes `source_not_connected` gives as `details.reason`. Keep in step with
/// `NOT_CONNECTED_REASONS` in apps/web/src/bff/bff-client.ts.
const NOT_CONNECTED_REASONS: [&str; 6] = [
    "not_connected",
    "reconnect_required",
    "account_changed",
    "client_changed",
    "owner_authority_lost",
    "scope_missing",
];

/// The code of a server that could not reach or use a DevBox, and why: nothing was changed, or it
/// is not known whether anything was.
const DEVBOX_UNAVAILABLE: &str = "runtime_unavailable";
const DEVBOX_UNAVAILABLE_REASONS: [&str; 2] = ["devbox_unavailable", "devbox_result_unknown"];

/// The `details.reason` passed on for `code`: only a known refusal code (why a file was refused,
/// why an approval or an interaction case no longer takes a decision, why a case was refused, why a
/// source is not connected, why a setup card's answer was not handed over, or whether a DevBox may
/// have changed), never the server's text.
fn known_reason(code: &str, reason: &str) -> bool {
    if code == SOURCE_NOT_CONNECTED {
        NOT_CONNECTED_REASONS.contains(&reason)
    } else if APPROVAL_CONFLICT_CODES.contains(&code) {
        APPROVAL_CONFLICT_REASONS.contains(&reason)
    } else if code == INTERACTION_CONFLICT {
        INTERACTION_CONFLICT_REASONS.contains(&reason)
    } else if code == TEAM_REVIEW_CLOSED {
        TEAM_REVIEW_CLOSED_REASONS.contains(&reason)
    } else if code == INTERACTION_FORBIDDEN {
        INTERACTION_FORBIDDEN_REASONS.contains(&reason)
    } else if code == HAND_OVER_CONFLICT {
        HAND_OVER_REASONS.contains(&reason)
    } else if code == DEVBOX_UNAVAILABLE {
        DEVBOX_UNAVAILABLE_REASONS.contains(&reason)
    } else {
        MEDIA_REFUSAL_REASONS.contains(&reason)
    }
}

/// The largest error answer read.
const ERROR_BODY_MAX: usize = 64 * 1024;

/// The largest 409 answer read: large enough for an interaction conflict's case, whose facts the
/// server bounds at 16 of 64 KiB each and which is passed on whole or not at all.
const CONFLICT_BODY_MAX: usize = 2 * 1024 * 1024;

/// The error envelope `{"error":{"code","message","retry_after_seconds"?}}`, or a
/// code made from the status when the body is not one.
async fn read_error(resp: reqwest::Response) -> ApiError {
    let status = resp.status().as_u16();
    let max = if status == 409 {
        CONFLICT_BODY_MAX
    } else {
        ERROR_BODY_MAX
    };
    let parsed = read_limited(resp, max)
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Envelope>(&bytes).ok());
    match parsed {
        Some(Envelope { error, case }) => ApiError::Status {
            status,
            conflict_case: match error.code.as_str() {
                INTERACTION_CONFLICT => case.filter(Value::is_object),
                TEAM_REVIEW_CLOSED => error
                    .details
                    .as_ref()
                    .and_then(|d| d.get("task"))
                    .filter(|v| v.is_object())
                    .cloned(),
                CONSOLE_REQUIRED => error
                    .details
                    .as_ref()
                    .and_then(|d| d.get("console_url"))
                    .filter(|v| v.is_string())
                    .cloned(),
                _ => None,
            }
            .map(Box::new),
            reason: error
                .details
                .as_ref()
                .and_then(|d| d.get("reason"))
                .and_then(Value::as_str)
                .filter(|r| known_reason(&error.code, r))
                .map(str::to_owned),
            owner_can_reconnect: error.code == SOURCE_NOT_CONNECTED
                && error
                    .details
                    .as_ref()
                    .and_then(|d| d.get("owner_can_reconnect"))
                    .and_then(Value::as_bool)
                    == Some(true),
            code: error.code,
            message: error.message,
            retry_after_seconds: error.retry_after_seconds,
        },
        // Not the server's envelope (a proxy, or a plain 404): no code to act on.
        None => ApiError::Status {
            status,
            code: String::new(),
            message: String::new(),
            retry_after_seconds: None,
            reason: None,
            conflict_case: None,
            owner_can_reconnect: false,
        },
    }
}

/// Incremental `text/event-stream` parser.
#[derive(Default)]
pub struct SseParser {
    buffer: String,
    pending: Vec<u8>,
}

impl SseParser {
    pub fn push(&mut self, bytes: &[u8]) -> Result<Vec<StreamFrame>, ApiError> {
        // Keep an incomplete UTF-8 sequence until its remaining bytes arrive.
        self.pending.extend_from_slice(bytes);
        let valid = match std::str::from_utf8(&self.pending) {
            Ok(text) => text.len(),
            Err(e) if e.error_len().is_none() => e.valid_up_to(),
            Err(_) => return Err(ApiError::Unreadable),
        };
        let text = String::from_utf8(self.pending.drain(..valid).collect())
            .map_err(|_| ApiError::Unreadable)?;
        self.buffer.push_str(&text.replace("\r\n", "\n"));
        if self.buffer.len() > MAX_EVENT {
            return Err(ApiError::Unreadable);
        }
        let mut frames = Vec::new();
        while let Some(end) = self.buffer.find("\n\n") {
            let block: String = self.buffer.drain(..end + 2).collect();
            if let Some(frame) = parse_block(&block) {
                frames.push(frame);
            }
        }
        Ok(frames)
    }
}

fn parse_block(block: &str) -> Option<StreamFrame> {
    let mut event = String::from("message");
    let mut data: Vec<&str> = Vec::new();
    for line in block.lines() {
        if line.starts_with(':') {
            continue;
        }
        let (field, value) = line
            .split_once(':')
            .map_or((line, ""), |(f, v)| (f, v.strip_prefix(' ').unwrap_or(v)));
        match field {
            "event" => event = value.to_string(),
            "data" => data.push(value),
            _ => {}
        }
    }
    if data.is_empty() {
        return None;
    }
    let raw = data.join("\n");
    let mut data = serde_json::from_str(&raw).unwrap_or(Value::String(raw));
    // The WebView opens files by path through the authorized route: no signed file token reaches it.
    super::file_tokens::strip(&mut data);
    Some(StreamFrame { event, data })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// A server that reads one request, writes `answer` as is and closes the connection;
    /// with an empty `answer` it closes without answering.
    async fn serve_once(answer: &'static [u8]) -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = [0u8; 4096];
            let _ = stream.read(&mut request).await;
            let _ = stream.write_all(answer).await;
        });
        port
    }

    async fn error_of(answer: &'static [u8]) -> ApiError {
        let port = serve_once(answer).await;
        let resp = build_client(Kind::Http, None)
            .unwrap()
            .get(format!("http://127.0.0.1:{port}/"))
            .send()
            .await
            .unwrap();
        read_error(resp).await
    }

    #[tokio::test]
    async fn an_error_keeps_a_known_reason_code_and_its_code_whatever_the_details_hold() {
        // Each known reason code is kept with the refusal.
        for (body, kept) in [
            (
                &b"HTTP/1.1 415 Unsupported Media Type
content-type: application/json
connection: close

              {\"error\":{\"code\":\"media_type_refused\",\"details\":{\"reason\":\"type_not_allowed\"}}}"[..],
                "type_not_allowed",
            ),
            (
                &b"HTTP/1.1 415 Unsupported Media Type
content-type: application/json
connection: close

              {\"error\":{\"code\":\"media_type_refused\",\"details\":{\"reason\":\"declared_type_mismatch\"}}}"[..],
                "declared_type_mismatch",
            ),
            (
                &b"HTTP/1.1 415 Unsupported Media Type
content-type: application/json
connection: close

              {\"error\":{\"code\":\"media_type_refused\",\"details\":{\"reason\":\"content_mismatch\"}}}"[..],
                "content_mismatch",
            ),
            (
                &b"HTTP/1.1 415 Unsupported Media Type
content-type: application/json
connection: close

              {\"error\":{\"code\":\"media_type_refused\",\"details\":{\"reason\":\"macro_content\"}}}"[..],
                "macro_content",
            ),
            (
                &b"HTTP/1.1 415 Unsupported Media Type
content-type: application/json
connection: close

              {\"error\":{\"code\":\"media_type_refused\",\"details\":{\"reason\":\"text_encoding_unsupported\"}}}"[..],
                "text_encoding_unsupported",
            ),
        ] {
            let refused = error_of(body).await;
            assert!(
                matches!(
                    refused,
                    ApiError::Status { status: 415, ref code, reason: Some(ref r), .. }
                        if code == "media_type_refused" && r == kept
                ),
                "{kept} must be kept"
            );
        }
        // A withdrawn workflow approval keeps its reason with the approval conflict.
        let withdrawn = error_of(
            b"HTTP/1.1 409 Conflict
content-type: application/json
connection: close

              {\"error\":{\"code\":\"approval_conflict\",\"details\":{\"reason\":\"approval_run_not_waiting\"}}}",
        )
        .await;
        assert!(matches!(
            withdrawn,
            ApiError::Status { status: 409, ref code, reason: Some(ref r), .. }
                if code == "approval_conflict" && r == "approval_run_not_waiting"
        ));
        // Free text, or a code this build does not know: the code still counts, with no reason.
        let free_text = error_of(
            b"HTTP/1.1 415 Unsupported Media Type
content-type: application/json
connection: close

              {\"error\":{\"code\":\"media_type_refused\",\"details\":{\"reason\":\"Executables are not allowed\"}}}",
        )
        .await;
        assert!(matches!(
            free_text,
            ApiError::Status { status: 415, ref code, reason: None, .. } if code == "media_type_refused"
        ));
        let unknown = error_of(
            b"HTTP/1.1 415 Unsupported Media Type
content-type: application/json
connection: close

              {\"error\":{\"code\":\"media_type_refused\",\"details\":{\"reason\":\"archive_nested\"}}}",
        )
        .await;
        assert!(matches!(
            unknown,
            ApiError::Status { status: 415, ref code, reason: None, .. } if code == "media_type_refused"
        ));
        // An older server, or details of another shape: the code still counts, with no reason.
        let other = error_of(
            b"HTTP/1.1 400 Bad Request
content-type: application/json
connection: close

              {\"error\":{\"code\":\"invalid_request\",\"details\":\"text\"}}",
        )
        .await;
        assert!(matches!(
            other,
            ApiError::Status { status: 400, ref code, reason: None, .. } if code == "invalid_request"
        ));
    }

    #[tokio::test]
    async fn a_refused_hand_over_keeps_only_a_known_reason() {
        for (answer, kept) in [
            (
                &b"HTTP/1.1 409 Conflict
content-type: application/json
connection: close

              {\"error\":{\"code\":\"conflict\",\"details\":{\"reason\":\"continuation_sent\"}}}"[..],
                Some("continuation_sent"),
            ),
            (
                &b"HTTP/1.1 409 Conflict
content-type: application/json
connection: close

              {\"error\":{\"code\":\"conflict\",\"details\":{\"reason\":\"continuation_in_progress\"}}}"[..],
                Some("continuation_in_progress"),
            ),
            (
                &b"HTTP/1.1 409 Conflict
content-type: application/json
connection: close

              {\"error\":{\"code\":\"conflict\",\"details\":{\"reason\":\"action_closed\"}}}"[..],
                Some("action_closed"),
            ),
            (
                &b"HTTP/1.1 409 Conflict
content-type: application/json
connection: close

              {\"error\":{\"code\":\"conflict\",\"details\":{\"reason\":\"Ask Bob\"}}}"[..],
                None,
            ),
            (
                &b"HTTP/1.1 409 Conflict
content-type: application/json
connection: close

              {\"error\":{\"code\":\"conflict\"}}"[..],
                None,
            ),
        ] {
            let mapped = crate::auth::session::map_api_error(&error_of(answer).await, false);
            let details = mapped.details.expect("details");
            assert_eq!(details["relay_code"], "conflict");
            assert_eq!(details.get("reason").and_then(Value::as_str), kept);
        }
    }

    #[tokio::test]
    async fn a_source_not_connected_keeps_its_reason_and_owner_flag_through_to_the_app() {
        let refused = error_of(
            b"HTTP/1.1 409 Conflict
content-type: application/json
connection: close

              {\"error\":{\"code\":\"source_not_connected\",\"message\":\"x\",\"details\":{\"reason\":\"reconnect_required\",\"owner_can_reconnect\":true}}}",
        )
        .await;
        assert!(matches!(
            refused,
            ApiError::Status { status: 409, ref code, reason: Some(ref r), owner_can_reconnect: true, .. }
                if code == "source_not_connected" && r == "reconnect_required"
        ));
        let mapped = crate::auth::session::map_api_error(&refused, false);
        assert_eq!(
            mapped.details,
            Some(serde_json::json!({
                "relay_code": "source_not_connected",
                "status": 409,
                "reason": "reconnect_required",
                "owner_can_reconnect": true
            }))
        );
        // Free text as the reason is dropped, and a missing flag reads as "cannot reconnect".
        let plain = error_of(
            b"HTTP/1.1 409 Conflict
content-type: application/json
connection: close

              {\"error\":{\"code\":\"source_not_connected\",\"details\":{\"reason\":\"Ask Bob\"}}}",
        )
        .await;
        assert_eq!(
            crate::auth::session::map_api_error(&plain, false).details,
            Some(serde_json::json!({
                "relay_code": "source_not_connected",
                "status": 409,
                "owner_can_reconnect": false
            }))
        );
        // The flag means nothing on any other code.
        let other = error_of(
            b"HTTP/1.1 409 Conflict
content-type: application/json
connection: close

              {\"error\":{\"code\":\"conflict\",\"details\":{\"owner_can_reconnect\":true}}}",
        )
        .await;
        assert!(matches!(
            other,
            ApiError::Status {
                owner_can_reconnect: false,
                ..
            }
        ));
        // A rate-limited source read keeps the server's wait.
        let busy = error_of(
            b"HTTP/1.1 429 Too Many Requests
content-type: application/json
connection: close

              {\"error\":{\"code\":\"source_rate_limited\",\"retry_after_seconds\":12}}",
        )
        .await;
        let mapped = crate::auth::session::map_api_error(&busy, false);
        assert_eq!(
            (mapped.code, mapped.retry_after_ms),
            ("RATE_LIMITED", Some(12_000))
        );
    }

    #[tokio::test]
    async fn a_refused_setup_answer_keeps_its_code_and_only_a_console_link_that_is_text() {
        for (answer, code, kept) in [
            (
                &b"HTTP/1.1 409 Conflict
content-type: application/json
connection: close

              {\"error\":{\"code\":\"console_required\",\"details\":{\"console_url\":\"https://console.example/a\"}}}"[..],
                "console_required",
                Some("console_url"),
            ),
            (
                &b"HTTP/1.1 409 Conflict
content-type: application/json
connection: close

              {\"error\":{\"code\":\"console_required\",\"details\":{\"console_url\":{\"href\":\"https://console.example/a\"}}}}"[..],
                "console_required",
                None,
            ),
            (
                &b"HTTP/1.1 409 Conflict
content-type: application/json
connection: close

              {\"error\":{\"code\":\"console_required\"}}"[..],
                "console_required",
                None,
            ),
            (
                &b"HTTP/1.1 409 Conflict
content-type: application/json
connection: close

              {\"error\":{\"code\":\"response_conflict\",\"details\":{\"console_url\":\"https://console.example/a\"}}}"[..],
                "response_conflict",
                None,
            ),
            (
                &b"HTTP/1.1 409 Conflict
content-type: application/json
connection: close

              {\"error\":{\"code\":\"action_in_progress\"}}"[..],
                "action_in_progress",
                None,
            ),
            (
                &b"HTTP/1.1 409 Conflict
content-type: application/json
connection: close

              {\"error\":{\"code\":\"action_closed\",\"details\":{\"task\":\"text\"}}}"[..],
                "action_closed",
                None,
            ),
            (
                &b"HTTP/1.1 409 Conflict
content-type: application/json
connection: close

              {\"error\":{\"code\":\"interaction_conflict\"},\"case\":\"text\"}"[..],
                "interaction_conflict",
                None,
            ),
        ] {
            let mapped = crate::auth::session::map_api_error(&error_of(answer).await, true);
            // The server refused it, so it is not an unknown outcome.
            assert_eq!(mapped.code, "FAILED_PRECONDITION", "{code}");
            let details = mapped.details.unwrap();
            assert_eq!(details["relay_code"], serde_json::json!(code));
            for field in ["console_url", "task", "case"] {
                let is = details.get(field).is_some();
                assert_eq!(is, kept == Some(field), "{code}: {field}");
            }
        }
    }

    #[tokio::test]
    async fn a_pinned_origin_whose_clients_could_not_be_built_is_refused_without_connecting() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let issuer = Issuer::local_for_tests(listener.local_addr().unwrap().port());
        let api = Api::new().unwrap();
        api.set_clients(&issuer, Some(None));
        assert!(api.is_pinned(&issuer));
        let token = Secret::new("t".into());
        assert_eq!(api.probe(&issuer).await, Probe::Unreachable);
        assert_eq!(
            api.get_json(&issuer, "/api/client/v1/workspaces", &[], &token)
                .await,
            Err(ApiError::Network)
        );
        let streamed = api
            .stream(
                &issuer,
                "/x",
                &serde_json::json!({}),
                &token,
                &|| true,
                &mut |_| {},
            )
            .await;
        assert_eq!(streamed, Err(ApiError::Network));
        // Nothing connected: the default clients were not used in its place.
        let accepted = tokio::time::timeout(Duration::from_millis(200), listener.accept()).await;
        assert!(accepted.is_err(), "no connection reached the server");
    }

    #[tokio::test]
    async fn an_action_that_found_no_connection_was_not_sent_and_a_lost_one_may_have_been() {
        async fn act(api: &Api, port: u16) -> Result<Value, ApiError> {
            let issuer = Issuer::local_for_tests(port);
            let token = Secret::new("t".into());
            let wait = Duration::from_secs(20);
            api.post_json_within(&issuer, "/x", &serde_json::json!({}), &token, wait)
                .await
        }
        let api = Api::new().unwrap();
        let closed = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = closed.local_addr().unwrap().port();
        drop(closed);
        let relay_code = |answer: Result<Value, ApiError>| {
            let error = crate::auth::session::map_api_error(&answer.unwrap_err(), true);
            error.details.unwrap()["relay_code"].clone()
        };
        assert_eq!(relay_code(act(&api, port).await), "not_sent");
        let taken = serve_once(b"").await;
        assert_eq!(relay_code(act(&api, taken).await), "no_answer");
        // An origin whose clients could not be built gets no request at all.
        let issuer = Issuer::local_for_tests(port);
        api.set_clients(&issuer, Some(None));
        assert_eq!(relay_code(act(&api, port).await), "not_sent");
    }

    #[test]
    fn the_operating_system_verifier_builds_a_pinned_pair() {
        let api = Api::new().unwrap();
        let origin = Issuer::parse("https://chat.example.com").unwrap();
        api.set_pins(&origin, &[CertificatePin([7; 32])]);
        let pinned = api.pinned.read().unwrap();
        assert!(matches!(pinned.get(origin.as_str()), Some(Some(_))));
        drop(pinned);
        api.set_pins(&origin, &[]);
        assert!(!api.is_pinned(&origin));
    }

    async fn get(answer: &'static [u8]) -> Result<Value, ApiError> {
        let issuer = Issuer::local_for_tests(serve_once(answer).await);
        let token = Secret::new("t".into());
        Api::new()
            .unwrap()
            .get_json(&issuer, "/api/client/v1/workspaces", &[], &token)
            .await
    }

    async fn get_if_json(answer: &'static [u8]) -> Result<Option<Value>, ApiError> {
        let issuer = Issuer::local_for_tests(serve_once(answer).await);
        let token = Secret::new("t".into());
        Api::new()
            .unwrap()
            .get_json_if_json(
                &issuer,
                "/api/client/v1/workspaces/ws_acme/capabilities",
                &token,
            )
            .await
    }

    #[tokio::test]
    async fn a_page_is_none_and_an_empty_or_cut_json_answer_is_unreadable() {
        let html: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 6\r\nConnection: close\r\n\r\n<html>";
        assert_eq!(get_if_json(html).await, Ok(None));
        let json: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
        assert_eq!(get_if_json(json).await, Ok(Some(serde_json::json!({}))));
        let cut: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\nConnection: close\r\n\r\n[\"features\", ";
        assert_eq!(get_if_json(cut).await, Err(ApiError::Unreadable));
        // Cut off by a clean close, with no length to tell: decided by the content type.
        let closed: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n[\"features\", ";
        assert_eq!(get_if_json(closed).await, Err(ApiError::Unreadable));
        let empty: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        assert_eq!(get_if_json(empty).await, Err(ApiError::Unreadable));
        let missing: &[u8] = b"HTTP/1.1 404 Not Found\r\nContent-Type: text/html\r\nContent-Length: 6\r\nConnection: close\r\n\r\n<html>";
        assert_eq!(get_if_json(missing).await.unwrap_err().status(), Some(404));
        assert_eq!(get_if_json(b"").await, Err(ApiError::Network));
    }

    #[tokio::test]
    async fn only_a_request_that_got_no_status_line_has_no_answer() {
        assert_eq!(get(b"").await, Err(ApiError::Network));
        let html: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 6\r\nConnection: close\r\n\r\n<html>";
        assert_eq!(get(html).await, Err(ApiError::Unreadable));
        let cut: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\nConnection: close\r\n\r\n[\"ws_acme\", ";
        assert_eq!(get(cut).await, Err(ApiError::Unreadable));
    }

    #[tokio::test]
    async fn a_stream_cut_off_after_its_first_frame_is_an_unreadable_answer() {
        let cut: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 1000\r\nConnection: close\r\n\r\nevent: chat.started\ndata: {}\n\n";
        let issuer = Issuer::local_for_tests(serve_once(cut).await);
        let token = Secret::new("t".into());
        let mut frames = Vec::new();
        let ended = Api::new()
            .unwrap()
            .stream(
                &issuer,
                "/api/client/v1/workspaces/ws_acme/chat/stream",
                &serde_json::json!({}),
                &token,
                &|| true,
                &mut |frame: StreamFrame| frames.push(frame),
            )
            .await;
        assert_eq!(ended, Err(ApiError::Unreadable));
        assert_eq!(frames.len(), 1);
    }

    #[test]
    fn a_stream_that_is_not_text_is_an_unreadable_answer() {
        let mut parser = SseParser::default();
        assert_eq!(parser.push(&[0xFF, b'\n']), Err(ApiError::Unreadable));
    }

    #[test]
    fn parses_events_across_chunks() {
        let mut parser = SseParser::default();
        assert!(parser
            .push(b"event: chat.started\ndata: {\"run_")
            .unwrap()
            .is_empty());
        let frames = parser
            .push(b"id\":\"r1\"}\n\n: keep-alive\n\nevent: message.completed\r\ndata: {}\r\n\r\n")
            .unwrap();
        assert_eq!(
            frames,
            vec![
                StreamFrame {
                    event: "chat.started".into(),
                    data: serde_json::json!({"run_id": "r1"})
                },
                StreamFrame {
                    event: "message.completed".into(),
                    data: serde_json::json!({})
                },
            ]
        );
    }

    #[test]
    fn takes_file_tokens_off_a_frame_split_inside_the_token() {
        let mut parser = SseParser::default();
        assert!(parser
            .push(b"event: message.completed\ndata: {\"content\":\"[r](/v1/files/a.pdf?ft=ab")
            .unwrap()
            .is_empty());
        let frames = parser
            .push(b"c.1&dl=1)\",\"media\":[{\"path\":\"/v1/files/a.pdf?ft=t\"}]}\n\ndata: /v1/media/c.png?ft=t\n\n")
            .unwrap();
        assert_eq!(
            frames[0].data,
            serde_json::json!({"content": "[r](/v1/files/a.pdf?dl=1)", "media": [{"path": "/v1/files/a.pdf"}]})
        );
        assert_eq!(frames[1].data, serde_json::json!("/v1/media/c.png"));
    }

    #[test]
    fn keeps_a_split_utf8_character() {
        let mut parser = SseParser::default();
        let text = "data: \"xin chào\"\n\n".as_bytes();
        let split = text.iter().position(|b| *b == 0xC3).unwrap() + 1;
        assert!(parser.push(&text[..split]).unwrap().is_empty());
        let frames = parser.push(&text[split..]).unwrap();
        assert_eq!(frames[0].data, serde_json::json!("xin chào"));
    }

    #[test]
    fn token_bodies_carry_exactly_the_contract_keys() {
        let body = serde_json::to_value(RefreshBody {
            refresh_token: "r",
            client_id: CLIENT_ID,
        })
        .unwrap();
        assert_eq!(
            body,
            serde_json::json!({"refresh_token": "r", "client_id": "dewee-desktop"})
        );
        let body = serde_json::to_value(ExchangeBody {
            grant_type: "authorization_code",
            code: "c",
            code_verifier: "v",
            redirect_uri: "http://127.0.0.1:1/callback",
            client_id: CLIENT_ID,
        })
        .unwrap();
        assert_eq!(body.as_object().unwrap().len(), 5);
    }
}
