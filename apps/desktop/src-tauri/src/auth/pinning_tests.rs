//! The pinned clients over real TLS: a local server presents a chain, and the host's
//! clients either reach it or refuse it before sending anything.

use std::sync::Arc;

use rustls::client::danger::ServerCertVerifier;
use rustls::client::WebPkiServerVerifier;
use rustls::pki_types::CertificateDer;
use rustls::{HandshakeKind, RootCertStore};
use serde_json::{json, Value};

use super::api::{Api, ApiError, Probe, StreamEnd};
use super::issuer::Issuer;
use super::managed::CertificatePin;
use super::pinning::pin_of;
use super::pinning::test_pki::Ca;
use super::secret::Secret;
use super::tls_server::TlsServer;

/// What the operating system trusts in these tests: the company root and an interceptor.
pub(super) struct World {
    root: Ca,
    ca: Ca,
    interceptor: Ca,
}

impl World {
    pub(super) fn new() -> Self {
        let root = Ca::root("Company Root");
        let ca = root.intermediate("Company Issuing CA");
        Self {
            root,
            ca,
            interceptor: Ca::root("Interceptor"),
        }
    }

    fn base(&self) -> Arc<dyn ServerCertVerifier> {
        let mut store = RootCertStore::empty();
        store.add(self.root.cert.clone()).unwrap();
        store.add(self.interceptor.cert.clone()).unwrap();
        WebPkiServerVerifier::builder_with_provider(
            Arc::new(store),
            Arc::new(rustls::crypto::aws_lc_rs::default_provider()),
        )
        .build()
        .unwrap()
    }

    pub(super) fn api(&self) -> Api {
        Api::with_base_verifier(self.base()).unwrap()
    }

    /// The real server: a leaf under the company's issuing CA, which it sends.
    pub(super) fn server(&self) -> TlsServer {
        let (leaf, key) = self.ca.leaf("localhost");
        TlsServer::start(vec![leaf, self.ca.cert.clone()], key)
    }

    /// An interceptor the operating system trusts, answering for the same name.
    pub(super) fn interceptor(&self) -> TlsServer {
        let (leaf, key) = self.interceptor.leaf("localhost");
        TlsServer::start(vec![leaf, self.interceptor.cert.clone()], key)
    }

    /// The company's CA, which `server` sends, and its root, which it does not.
    pub(super) fn ca_certificates(&self) -> [CertificateDer<'static>; 2] {
        [self.ca.cert.clone(), self.root.cert.clone()]
    }

    /// A server with a certificate from the company's CA that sends the leaf alone, or the
    /// given certificates after it.
    pub(super) fn server_sending(&self, above: Vec<CertificateDer<'static>>) -> TlsServer {
        let (leaf, key) = self.ca.leaf("localhost");
        let mut chain = vec![leaf];
        chain.extend(above);
        TlsServer::start(chain, key)
    }

    /// A server whose private CA the operating system does not trust.
    pub(super) fn untrusted_server(&self) -> TlsServer {
        let ca = Ca::root("Unknown Private CA");
        let (leaf, key) = ca.leaf("localhost");
        TlsServer::start(vec![leaf, ca.cert.clone()], key)
    }

    pub(super) fn pin(&self) -> CertificatePin {
        pin_of(&self.ca.cert).unwrap()
    }
}

fn issuer(server: &TlsServer) -> Issuer {
    Issuer::parse(&server.origin()).unwrap()
}

async fn read(api: &Api, issuer: &Issuer) -> Result<serde_json::Value, ApiError> {
    api.get_json(
        issuer,
        "/api/client/v1/workspaces",
        &[],
        &Secret::new("t".into()),
    )
    .await
}

async fn stream(api: &Api, issuer: &Issuer) -> Result<StreamEnd, ApiError> {
    let mut frames = Vec::new();
    api.stream(
        issuer,
        "/api/client/v1/chat/stream",
        &json!({ "message": "hi" }),
        &Secret::new("t".into()),
        &|| true,
        &mut |frame| frames.push(frame),
    )
    .await
}

async fn upload(api: &Api, origin: &Issuer) -> Result<Value, ApiError> {
    api.upload(
        origin,
        "/api/client/v1/workspaces/ws_1/chat/media",
        &super::media::parse_upload_meta("workspace=w&name=a.txt&request=r&progress=p").unwrap(),
        bytes::Bytes::from_static(b"hello"),
        &Secret::new("t".into()),
        Arc::new(|_, _| {}),
    )
    .await
}

#[tokio::test(flavor = "multi_thread")]
async fn a_matching_pin_reaches_the_server_for_reads_and_the_stream() {
    let world = World::new();
    let server = world.server();
    let api = world.api();
    let origin = issuer(&server);
    api.set_pins(&origin, &[world.pin()]);
    assert!(api.is_pinned(&origin));
    assert_eq!(api.probe(&origin).await, Probe::Available);
    assert_eq!(read(&api, &origin).await.unwrap(), json!({ "ok": true }));
    assert_eq!(stream(&api, &origin).await, Ok(StreamEnd::Finished));
    // The upload client is pinned like the others: its answer is the fake's, not a refusal.
    assert!(!matches!(
        upload(&api, &origin).await,
        Err(ApiError::CertificateChanged | ApiError::Network)
    ));
    assert_eq!(server.requests().len(), 4);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_interceptor_the_system_trusts_is_refused_for_every_client_before_any_request() {
    let world = World::new();
    let interceptor = world.interceptor();
    let api = world.api();
    let origin = issuer(&interceptor);
    // Unpinned, the system's trust is enough.
    assert_eq!(api.probe(&origin).await, Probe::Available);
    let before = interceptor.requests().len();

    api.set_pins(&origin, &[world.pin()]);
    assert_eq!(api.probe(&origin).await, Probe::CertificateChanged);
    assert_eq!(read(&api, &origin).await, Err(ApiError::CertificateChanged));
    assert_eq!(
        stream(&api, &origin).await,
        Err(ApiError::CertificateChanged)
    );
    let tokens = api.refresh(&origin, &Secret::new("r".into())).await;
    assert!(matches!(tokens, Err(ApiError::CertificateChanged)));
    assert_eq!(
        upload(&api, &origin).await,
        Err(ApiError::CertificateChanged)
    );
    assert_eq!(interceptor.requests().len(), before, "nothing reached it");

    // Removing the pin returns the origin to the system's trust.
    api.set_pins(&origin, &[]);
    assert!(!api.is_pinned(&origin));
    assert_eq!(api.probe(&origin).await, Probe::Available);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pin_applies_only_to_its_own_origin() {
    let world = World::new();
    let (pinned, other) = (world.interceptor(), world.interceptor());
    let api = world.api();
    api.set_pins(&issuer(&pinned), &[world.pin()]);
    assert_eq!(api.probe(&issuer(&pinned)).await, Probe::CertificateChanged);
    // Another origin keeps the default clients and the system's trust.
    assert_eq!(api.probe(&issuer(&other)).await, Probe::Available);
    assert_eq!(
        read(&api, &issuer(&other)).await.unwrap(),
        json!({ "ok": true })
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pinned_origin_never_resumes_a_session_set_up_without_its_pin() {
    let world = World::new();
    let server = world.server();
    let api = world.api();
    let origin = issuer(&server);
    // Two unpinned connections: the second may resume the first's session.
    assert_eq!(api.probe(&origin).await, Probe::Available);
    api.set_pins(&origin, &[world.pin()]);
    assert_eq!(api.probe(&origin).await, Probe::Available);
    // The pinned clients have their own config, so their first session is a full handshake.
    let kinds = server.handshakes();
    assert_eq!(kinds.len(), 2, "{kinds:?}");
    assert_eq!(kinds[1], HandshakeKind::Full);
}

/// The control for the test above: the test server does resume a session when one config
/// connects twice, so a `Full` there is the separate configs' doing.
#[test]
fn the_test_server_resumes_a_session_offered_from_the_same_config() {
    use std::io::{Read, Write};
    use std::net::TcpStream;

    let world = World::new();
    let server = world.server();
    let mut config = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .dangerous()
    .with_custom_certificate_verifier(world.base())
    .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    let config = Arc::new(config);
    for _ in 0..2 {
        let name = "localhost".try_into().unwrap();
        let conn = rustls::ClientConnection::new(config.clone(), name).unwrap();
        let tcp = TcpStream::connect(("127.0.0.1", server.port)).unwrap();
        let mut tls = rustls::StreamOwned::new(conn, tcp);
        tls.write_all(b"GET /ok HTTP/1.1\r\nhost: localhost\r\ncontent-length: 0\r\n\r\n")
            .unwrap();
        let mut answer = [0u8; 512];
        // The answer is read so the session ticket that comes before it is stored.
        assert!(tls.read(&mut answer).unwrap() > 0);
    }
    assert_eq!(
        server.handshakes(),
        vec![HandshakeKind::Full, HandshakeKind::Resumed]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pin_set_accepts_any_of_its_cas() {
    let world = World::new();
    let server = world.server();
    let api = world.api();
    let origin = issuer(&server);
    let next = pin_of(&Ca::root("Next CA").cert).unwrap();
    api.set_pins(&origin, &[next.clone(), world.pin()]);
    assert_eq!(api.probe(&origin).await, Probe::Available);
    api.set_pins(&origin, &[next]);
    assert_eq!(api.probe(&origin).await, Probe::CertificateChanged);
}

#[tokio::test(flavor = "multi_thread")]
async fn pinning_an_origin_ends_the_streams_it_already_had_open() {
    let world = World::new();
    let server = world.server();
    let other = world.server();
    let api = world.api();
    let origin = issuer(&server);
    let open = |origin: Issuer| {
        let api = api.clone();
        let (seen, first) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            let mut seen = Some(seen);
            api.stream(
                &origin,
                "/api/client/v1/open/stream",
                &json!({}),
                &Secret::new("t".into()),
                &|| true,
                &mut |_| {
                    let _ = seen.take().map(|seen| seen.send(()));
                },
            )
            .await
        });
        (task, first)
    };
    let (pinned, first) = open(origin.clone());
    first.await.unwrap();
    let (untouched, first) = open(issuer(&other));
    first.await.unwrap();

    api.set_pins(&origin, &[world.pin()]);
    let ended = tokio::time::timeout(std::time::Duration::from_secs(10), pinned)
        .await
        .expect("the stream ended")
        .unwrap();
    assert_eq!(ended, Err(ApiError::Network));
    assert!(!untouched.is_finished(), "another origin's stream stays");
    untouched.abort();
}
