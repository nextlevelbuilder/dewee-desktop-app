use super::*;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use rustls::client::WebPkiServerVerifier;
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, RootCertStore};
use sha2::{Digest, Sha256};
use std::sync::atomic::Ordering;
use x509_cert::der::{Decode, Encode};
use x509_cert::Certificate;

#[path = "../../tests/support/pki.rs"]
mod pki;

use pki::Ca;

fn provider() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::aws_lc_rs::default_provider())
}

/// The operating system's decision in a test: a webpki verifier over `roots`.
fn base(roots: &[&CertificateDer<'static>]) -> Arc<dyn ServerCertVerifier> {
    let mut store = RootCertStore::empty();
    for root in roots {
        store.add((*root).clone()).unwrap();
    }
    WebPkiServerVerifier::builder_with_provider(Arc::new(store), provider())
        .build()
        .unwrap()
}

/// A pinned verifier and the flag it sets.
struct Flagged {
    verifier: PinnedVerifier,
    refused: Arc<AtomicBool>,
}

fn verifier(base: Arc<dyn ServerCertVerifier>, pins: &[&CertificateDer<'_>]) -> Flagged {
    let pins = pins.iter().map(|c| pin_of(c).unwrap()).collect();
    let refused = Arc::new(AtomicBool::new(false));
    Flagged {
        verifier: PinnedVerifier::new(base, pins, &provider()).flagging(Arc::clone(&refused)),
        refused,
    }
}

/// Verifies `leaf` with `sent` above it for `host`. The error is the pin's refusal, or
/// `None` when the base verifier refused; the flag agrees with it.
fn verify(
    v: &Flagged,
    leaf: &CertificateDer<'_>,
    sent: &[CertificateDer<'_>],
    host: &str,
) -> Result<(), Option<PinRefusal>> {
    v.refused.store(false, Ordering::SeqCst);
    let name = ServerName::try_from(host.to_owned()).unwrap();
    let result = v
        .verifier
        .verify_server_cert(leaf, sent, &name, &[], UnixTime::now())
        .map(|_| ())
        .map_err(|e| match e {
            rustls::Error::InvalidCertificate(CertificateError::Other(other)) => {
                other.0.downcast_ref::<PinRefusal>().cloned()
            }
            _ => None,
        });
    assert_eq!(
        v.refused.load(Ordering::SeqCst),
        matches!(result, Err(Some(_)))
    );
    result
}

struct Pki {
    root: Ca,
    ca: Ca,
    leaf: CertificateDer<'static>,
}

impl Pki {
    fn new() -> Self {
        let root = Ca::root("Test Root");
        let ca = root.intermediate("Test Issuing CA");
        let (leaf, _) = ca.leaf("gateway.corp.test");
        Self { root, ca, leaf }
    }

    /// Verifies the leaf under its CA, against the system trusting the root and `pins`.
    fn check(&self, pins: &[&CertificateDer<'_>]) -> Result<(), Option<PinRefusal>> {
        verify(
            &verifier(base(&[&self.root.cert]), pins),
            &self.leaf,
            std::slice::from_ref(&self.ca.cert),
            "gateway.corp.test",
        )
    }
}

#[test]
fn a_pin_is_written_sha256_and_the_base64_of_the_spki_hash() {
    let p = Pki::new();
    let pin = pin_of(&p.ca.cert).unwrap();
    let spki = Certificate::from_der(&p.ca.cert)
        .unwrap()
        .tbs_certificate
        .subject_public_key_info
        .to_der()
        .unwrap();
    // A SEQUENCE: the whole `SubjectPublicKeyInfo`, as the openssl recipe hashes it.
    assert_eq!(spki[0], 0x30);
    assert_eq!(pin.0, <[u8; 32]>::from(Sha256::digest(&spki)));
    let text = format!("sha256/{}", STANDARD.encode(pin.0));
    assert_eq!(CertificatePin::parse(&text), Some(pin));
    assert_eq!(pin_of(b"not a certificate"), None);
    let other = format!("sha256/{}", STANDARD.encode([7u8; 32]));
    assert_eq!(
        parse_pins(&[text.clone(), other.clone()]).map(|p| p.len()),
        Some(2)
    );
    assert_eq!(parse_pins(&[]), Some(Vec::new()));
    let four: Vec<String> = (0..4u8)
        .map(|i| format!("sha256/{}", STANDARD.encode([i; 32])))
        .collect();
    for bad in [
        vec![text.clone(), text.clone()],
        vec![other.replacen('/', "//", 1)],
        vec![STANDARD.encode(pin.0)],
        vec![format!("sha256/{}", STANDARD.encode([1u8; 31]))],
        vec!["sha256/".to_owned()],
        four,
    ] {
        assert_eq!(parse_pins(&bad), None, "{bad:?}");
    }
}

#[test]
fn a_sent_pinned_ca_on_the_path_is_accepted() {
    let p = Pki::new();
    assert_eq!(p.check(&[&p.ca.cert]), Ok(()));
    // Any pin of the set is enough.
    let other = Ca::root("Other Root");
    assert_eq!(p.check(&[&other.cert, &p.ca.cert]), Ok(()));
    // A sent root counts too.
    let v = verifier(base(&[&p.root.cert]), &[&p.root.cert]);
    let sent = [p.ca.cert.clone(), p.root.cert.clone()];
    assert_eq!(verify(&v, &p.leaf, &sent, "gateway.corp.test"), Ok(()));
    // So does a renewed leaf under the same CA.
    let v = verifier(base(&[&p.root.cert]), &[&p.ca.cert]);
    let (renewed, _) = p.ca.leaf("gateway.corp.test");
    assert_eq!(
        verify(
            &v,
            &renewed,
            std::slice::from_ref(&p.ca.cert),
            "gateway.corp.test"
        ),
        Ok(())
    );
}

#[test]
fn a_chain_without_the_pinned_ca_is_refused_though_the_system_accepts() {
    let p = Pki::new();
    let other = Ca::root("Other Root");
    let refused = Err(Some(PinRefusal::NoPinnedCa));
    assert_eq!(p.check(&[&other.cert]), refused);
    // A pin on the leaf's own key never matches.
    assert_eq!(p.check(&[&p.leaf]), refused);
    // A root the server does not send cannot be matched.
    assert_eq!(p.check(&[&p.root.cert]), refused);
    // No pins at all refuse rather than pin nothing.
    assert_eq!(p.check(&[]), refused);
}

#[test]
fn a_pinned_ca_beside_an_unrelated_chain_is_refused() {
    let p = Pki::new();
    let interceptor = Ca::root("Interceptor");
    let (fake, _) = interceptor.leaf("gateway.corp.test");
    // The system trusts the interceptor; the server appends the pinned CA beside it.
    let v = verifier(base(&[&p.root.cert, &interceptor.cert]), &[&p.ca.cert]);
    assert_eq!(
        verify(
            &v,
            &fake,
            std::slice::from_ref(&p.ca.cert),
            "gateway.corp.test"
        ),
        Err(Some(PinRefusal::NotOnPath))
    );
}

#[test]
fn the_system_refusing_wins_over_a_matching_pin() {
    let p = Pki::new();
    let unrelated = Ca::root("Unrelated");
    let v = verifier(base(&[&unrelated.cert]), &[&p.ca.cert]);
    let sent = std::slice::from_ref(&p.ca.cert);
    assert_eq!(verify(&v, &p.leaf, sent, "gateway.corp.test"), Err(None));
    // Another server name is refused too, by the system and by the pin check alone.
    let v = verifier(base(&[&p.root.cert]), &[&p.ca.cert]);
    assert_eq!(verify(&v, &p.leaf, sent, "other.corp.test"), Err(None));
    let name = ServerName::try_from("other.corp.test").unwrap();
    assert_eq!(
        v.verifier.check_pins(&p.leaf, sent, &name, UnixTime::now()),
        Err(PinRefusal::NotOnPath)
    );
}

#[test]
fn a_pinned_ca_outside_its_dates_is_refused_though_the_system_accepts() {
    let p = Pki::new();
    // The system holds a current copy of the CA (same name and key) as a root, so it
    // accepts the chain; the server sends an expired, or not yet valid, copy.
    let current = p.ca.reissued(&p.root, (2020, 1, 1), (2090, 1, 1));
    let expired = p.ca.reissued(&p.root, (2001, 1, 1), (2002, 1, 1));
    let early = p.ca.reissued(&p.root, (2089, 1, 1), (2090, 1, 1));
    let v = verifier(base(&[&current]), &[&p.ca.cert]);
    let host = "gateway.corp.test";
    assert_eq!(
        verify(&v, &p.leaf, std::slice::from_ref(&current), host),
        Ok(())
    );
    for copy in [expired, early] {
        assert_eq!(
            verify(&v, &p.leaf, &[copy], host),
            Err(Some(PinRefusal::PinnedCaNotValidNow))
        );
    }
}
