//! The pinned clients over real TLS: a local server presents a chain, and the host's
//! clients either reach it or refuse it before sending anything.

use std::sync::Arc;

use rustls::client::danger::ServerCertVerifier;
use rustls::client::WebPkiServerVerifier;
use rustls::{HandshakeKind, RootCertStore};
use serde_json::json;

use super::api::{Api, ApiError, Probe, StreamEnd};
use super::issuer::Issuer;
use super::managed::CertificatePin;
use super::pinning::pin_of;
use super::pinning::test_pki::Ca;
use super::secret::Secret;
use super::tls_server::TlsServer;

/// What the operating system trusts in these tests: the company root and an interceptor.
struct World {
    root: Ca,
    ca: Ca,
    interceptor: Ca,
}

impl World {
    fn new() -> Self {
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

    fn api(&self) -> Api {
        Api::with_base_verifier(self.base()).unwrap()
    }

    /// The real server: a leaf under the company's issuing CA, which it sends.
    fn server(&self) -> TlsServer {
        let (leaf, key) = self.ca.leaf("localhost");
        TlsServer::start(vec![leaf, self.ca.cert.clone()], key)
    }

    /// An interceptor the operating system trusts, answering for the same name.
    fn interceptor(&self) -> TlsServer {
        let (leaf, key) = self.interceptor.leaf("localhost");
        TlsServer::start(vec![leaf, self.interceptor.cert.clone()], key)
    }

    fn pin(&self) -> CertificatePin {
        pin_of(&self.ca.cert).unwrap()
    }
}

fn issuer(server: &TlsServer) -> Issuer {
    Issuer::parse(&server.origin()).unwrap()
}

async fn read(api: &Api, issuer: &Issuer) -> Result<serde_json::Value, ApiError> {
    api.get_json(issuer, "/api/client/v1/workspaces", &[], &Secret::new("t".into()))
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

#[tokio::test(flavor = "multi_thread")]
async fn a_matching_pin_reaches_the_server_for_reads_and_the_stream() {
    let world = World::new();
    let server = world.server();
    let api = world.api();
    let origin = issuer(&server);
    api.set_pins(origin.as_str(), &[world.pin()]);
    assert!(api.is_pinned(&origin));
    assert_eq!(api.probe(&origin).await, Probe::Available);
    assert_eq!(read(&api, &origin).await.unwrap(), json!({ "ok": true }));
    assert_eq!(stream(&api, &origin).await, Ok(StreamEnd::Finished));
    assert_eq!(server.requests().len(), 3);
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

    api.set_pins(origin.as_str(), &[world.pin()]);
    assert_eq!(api.probe(&origin).await, Probe::CertificateChanged);
    assert_eq!(read(&api, &origin).await, Err(ApiError::CertificateChanged));
    assert_eq!(stream(&api, &origin).await, Err(ApiError::CertificateChanged));
    let tokens = api.refresh(&origin, &Secret::new("r".into())).await;
    assert!(matches!(tokens, Err(ApiError::CertificateChanged)));
    assert_eq!(interceptor.requests().len(), before, "nothing reached it");

    // Removing the pin returns the origin to the system's trust.
    api.set_pins(origin.as_str(), &[]);
    assert!(!api.is_pinned(&origin));
    assert_eq!(api.probe(&origin).await, Probe::Available);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pin_applies_only_to_its_own_origin() {
    let world = World::new();
    let (pinned, other) = (world.interceptor(), world.interceptor());
    let api = world.api();
    api.set_pins(issuer(&pinned).as_str(), &[world.pin()]);
    assert_eq!(api.probe(&issuer(&pinned)).await, Probe::CertificateChanged);
    // Another origin keeps the default clients and the system's trust.
    assert_eq!(api.probe(&issuer(&other)).await, Probe::Available);
    assert_eq!(read(&api, &issuer(&other)).await.unwrap(), json!({ "ok": true }));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pinned_origin_never_resumes_a_session_set_up_without_its_pin() {
    let world = World::new();
    let server = world.server();
    let api = world.api();
    let origin = issuer(&server);
    // Two unpinned connections: the second may resume the first's session.
    assert_eq!(api.probe(&origin).await, Probe::Available);
    api.set_pins(origin.as_str(), &[world.pin()]);
    assert_eq!(api.probe(&origin).await, Probe::Available);
    // The pinned clients have their own config, so their first session is a full handshake.
    let kinds = server.handshakes();
    assert_eq!(kinds.len(), 2, "{kinds:?}");
    assert_eq!(kinds[1], HandshakeKind::Full);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pin_set_accepts_any_of_its_cas() {
    let world = World::new();
    let server = world.server();
    let api = world.api();
    let origin = issuer(&server);
    let next = pin_of(&Ca::root("Next CA").cert).unwrap();
    api.set_pins(origin.as_str(), &[next.clone(), world.pin()]);
    assert_eq!(api.probe(&origin).await, Probe::Available);
    api.set_pins(origin.as_str(), &[next]);
    assert_eq!(api.probe(&origin).await, Probe::CertificateChanged);
}
