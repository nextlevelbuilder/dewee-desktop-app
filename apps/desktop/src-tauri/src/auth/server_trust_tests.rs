//! The certificate review, the person's pin and the pin list, over real TLS.

use std::sync::{Arc, Mutex};

use super::*;
use crate::auth::api::Probe;
use crate::auth::managed::ManagedPolicy;
use crate::auth::pinning_tests::World;
use crate::auth::tls_pins::test_path;
use crate::auth::tls_server::TlsServer;

struct Setup {
    api: Api,
    managed: ManagedConfig,
    pins: PinStore,
    pinning: bool,
    log: Logger,
    lines: Arc<Mutex<Vec<String>>>,
}

impl Setup {
    fn new(world: &World) -> Self {
        let lines = Arc::new(Mutex::new(Vec::new()));
        let logged = lines.clone();
        Self {
            api: world.api(),
            managed: ManagedConfig::Absent,
            pins: PinStore::new(Some(test_path())),
            pinning: true,
            log: Box::new(move |line: &str| logged.lock().unwrap().push(line.to_string())),
            lines,
        }
    }

    fn trust(&self) -> ServerTrust<'_> {
        ServerTrust {
            api: &self.api,
            managed: &self.managed,
            pins: &self.pins,
            pinning: self.pinning,
            log: &self.log,
        }
    }
}

fn issuer(server: &TlsServer) -> Issuer {
    Issuer::parse(&server.origin()).unwrap()
}

async fn offered(setup: &Setup, origin: &Issuer) -> CertificateFacts {
    match setup.trust().review(origin).await {
        Review::Offer { ca } => ca,
        other => panic!("expected an offer, got {other:?}"),
    }
}

fn organization(origin: &Issuer, pins: &[CertificatePin], allow_user: bool) -> ManagedConfig {
    ManagedConfig::Set {
        source: "test",
        policy: ManagedPolicy {
            server: Some(origin.as_str().to_string()),
            certificate_pins: pins.to_vec(),
            allow_user_certificate_trust: allow_user,
            lock_server: false,
        },
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_untrusted_server_is_disclosed_and_receives_nothing() {
    let world = World::new();
    let server = world.untrusted_server();
    let setup = Setup::new(&world);
    let review = setup.trust().review(&issuer(&server)).await;
    let Review::Untrusted {
        sent,
        missing_issuer,
    } = &review
    else {
        panic!("{review:?}");
    };
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].subject, "CN=Unknown Private CA");
    assert_eq!(missing_issuer, &None);
    assert!(server.requests().is_empty());
    let window = review_window(&review, &server.origin(), PageLocale::En);
    assert!(window.body.contains(&sent[0].pin.to_string()));
    assert_eq!(window.confirm, None, "there is nothing to click through");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_highest_sent_ca_on_the_path_is_offered_and_nothing_is_sent() {
    let world = World::new();
    let setup = Setup::new(&world);
    let [ca, root] = world.ca_certificates();

    let server = world.server();
    let offer = offered(&setup, &issuer(&server)).await;
    assert_eq!(offer.pin, world.pin());
    assert!(server.requests().is_empty());

    let with_root = world.server_sending(vec![ca.clone(), root.clone()]);
    assert_eq!(
        offered(&setup, &issuer(&with_root)).await.pin,
        pin_of(&root).unwrap()
    );

    // A certificate appended beside the chain is never offered.
    let other = crate::auth::pinning::test_pki::Ca::root("Appended");
    let appended = world.server_sending(vec![ca, other.cert.clone()]);
    assert_eq!(offered(&setup, &issuer(&appended)).await.pin, world.pin());

    let leaf_only = world.server_sending(Vec::new());
    // The test verifier cannot build a path without the CA, so it is not trusted here.
    assert!(matches!(
        setup.trust().review(&issuer(&leaf_only)).await,
        Review::Untrusted { .. }
    ));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_trusted_server_that_sends_no_ca_cannot_be_pinned() {
    let ca = crate::auth::pinning::test_pki::Ca::root("Direct Root");
    let (leaf, key) = ca.leaf("localhost");
    let server = TlsServer::start(vec![leaf], key);
    let mut roots = rustls::RootCertStore::empty();
    roots.add(ca.cert.clone()).unwrap();
    let base = rustls::client::WebPkiServerVerifier::builder_with_provider(
        Arc::new(roots),
        Arc::new(rustls::crypto::aws_lc_rs::default_provider()),
    )
    .build()
    .unwrap();
    let mut setup = Setup::new(&World::new());
    setup.api = Api::with_base_verifier(base).unwrap();
    assert_eq!(
        setup.trust().review(&issuer(&server)).await,
        Review::NotPinnable
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_confirmed_pin_applies_at_once_and_removing_it_returns_to_system_trust() {
    let world = World::new();
    let server = world.server();
    let origin = issuer(&server);
    let setup = Setup::new(&world);
    let ca = offered(&setup, &origin).await;
    setup.trust().pin(&origin, &ca, 7).unwrap();
    assert!(setup.api.is_pinned(&origin));
    assert_eq!(setup.api.probe(&origin).await, Probe::Available);
    assert!(matches!(
        setup.trust().review(&origin).await,
        Review::Pinned {
            source: PinSource::Person,
            ..
        }
    ));
    // A second confirmation never widens the set.
    assert!(setup.trust().pin(&origin, &ca, 8).is_err());
    let list = setup.trust().list().unwrap();
    assert!(list.available);
    assert_eq!(list.servers.len(), 1);
    assert!(list.servers[0].applied);
    assert_eq!(list.servers[0].pinned_at, Some(7));
    let shown = serde_json::to_string(&list).unwrap();
    assert!(
        !shown.contains("sha256/"),
        "no key hash reaches the WebView"
    );

    assert_eq!(setup.trust().remove(&origin), Ok(true));
    assert!(!setup.api.is_pinned(&origin));
    assert_eq!(setup.trust().remove(&origin), Ok(false));
    assert!(setup.trust().list().unwrap().servers.is_empty());
    assert!(setup
        .lines
        .lock()
        .unwrap()
        .iter()
        .any(|l| l.contains("removed")));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_changed_ca_is_a_mismatch_that_keeps_the_pin() {
    let world = World::new();
    let interceptor = world.interceptor();
    let origin = issuer(&interceptor);
    let setup = Setup::new(&world);
    let other = CertificateFacts {
        subject: "CN=Company Issuing CA".into(),
        issuer: String::new(),
        pin: world.pin(),
        not_before: String::new(),
        not_after: String::new(),
    };
    setup.trust().pin(&origin, &other, 1).unwrap();
    let review = setup.trust().review(&origin).await;
    assert!(
        matches!(
            review,
            Review::Mismatch {
                source: PinSource::Person,
                ..
            }
        ),
        "{review:?}"
    );
    let window = review_window(&review, origin.as_str(), PageLocale::En);
    assert_eq!(window.confirm, None, "the window cannot undo the pin");
    assert!(setup.api.is_pinned(&origin));
    assert_eq!(setup.api.probe(&origin).await, Probe::CertificateChanged);
    assert!(interceptor.requests().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_build_and_the_policy_decide_whether_a_pin_is_offered() {
    let world = World::new();
    let server = world.server();
    let origin = issuer(&server);
    let ca = offered(&Setup::new(&world), &origin).await;

    let mut off = Setup::new(&world);
    off.pinning = false;
    assert_eq!(off.trust().review(&origin).await, Review::NotInThisVersion);
    assert!(off.trust().pin(&origin, &ca, 1).is_err());
    assert!(!off.trust().list().unwrap().available);

    let mut disallowed = Setup::new(&world);
    let elsewhere = Issuer::parse("https://chat.corp.example").unwrap();
    disallowed.managed = organization(&elsewhere, &[], false);
    assert_eq!(disallowed.trust().review(&origin).await, Review::ByPolicy);
    assert!(disallowed.trust().pin(&origin, &ca, 1).is_err());
    assert!(!disallowed.api.is_pinned(&origin));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_organizations_pin_is_listed_and_never_removed_here() {
    let world = World::new();
    let server = world.server();
    let origin = issuer(&server);
    let mut setup = Setup::new(&world);
    setup.managed = organization(&origin, &[world.pin()], true);
    // As the start of the app applies it.
    setup.api.set_pins(&origin, &[world.pin()]);
    assert!(matches!(
        setup.trust().review(&origin).await,
        Review::Pinned {
            source: PinSource::Organization,
            ..
        }
    ));
    let ca = CertificateFacts {
        subject: "CN=x".into(),
        issuer: String::new(),
        pin: world.pin(),
        not_before: String::new(),
        not_after: String::new(),
    };
    assert!(setup.trust().pin(&origin, &ca, 1).is_err());
    assert_eq!(setup.trust().remove(&origin), Ok(false));
    assert!(setup.api.is_pinned(&origin));
    let list = setup.trust().list().unwrap();
    assert_eq!(list.servers[0].source, "organization");
}

#[test]
fn an_unreadable_pin_file_is_an_error_and_not_an_empty_list() {
    let path = test_path();
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, "not json").unwrap();
    let mut setup = Setup::new(&World::new());
    setup.pins = PinStore::new(Some(path));
    assert!(setup.trust().list().is_err());
}

#[test]
fn certificate_text_is_cleaned_before_it_is_shown() {
    let hostile = format!(
        "CN=Bank\n\r\u{202e}\u{2066}\u{200b}\u{0}{}",
        "x".repeat(400)
    );
    let shown = clean(&hostile);
    assert!(shown.starts_with("CN=Bankxxx"));
    assert_eq!(shown.chars().count(), MAX_FIELD);
}

#[test]
fn only_an_offer_and_a_removal_have_a_button_that_changes_anything() {
    for review in [
        Review::NotPinnable,
        Review::NotInThisVersion,
        Review::ByPolicy,
        Review::Unreachable,
        Review::Pinned {
            source: PinSource::Person,
            pins: Vec::new(),
        },
    ] {
        for locale in [PageLocale::En, PageLocale::Vi] {
            assert_eq!(
                review_window(&review, "https://a.example", locale).confirm,
                None
            );
        }
    }
    let en = remove_window("https://a.example", PageLocale::En);
    let vi = remove_window("https://a.example", PageLocale::Vi);
    assert_eq!(en.dismiss, "Keep");
    assert_ne!(en.body, vi.body);
}
