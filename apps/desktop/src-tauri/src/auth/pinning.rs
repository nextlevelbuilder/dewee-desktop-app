//! Pinning a server to a CA: a narrowing check on top of the operating system's verifier.
//!
//! A pinned origin's chain must be accepted by the base verifier (the operating system's,
//! unchanged) **and** must run through a CA whose key matches one of the origin's pins.
//! Nothing here adds trust: a pin can only refuse a connection the operating system
//! would have accepted. Design: `plans/reports/261203-1530-design-tls-server-pin.md`.
//!
//! The pinned CA is matched only among the certificates the server sends (candidate A):
//! each one whose key matches a pin is made the only trust anchor, and webpki must build
//! a path from the leaf to it for this server name at this time. A pin on the leaf's own
//! key never matches, and a pinned CA appended beside an unrelated chain is refused,
//! because no path from the leaf reaches it. A trust anchor carries no validity, so the
//! pinned CA's own `notBefore` and `notAfter` are checked here against the same `now`.

use std::fmt;
use std::sync::{Arc, Mutex, PoisonError};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, WebPkiSupportedAlgorithms};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, DigitallySignedStruct, OtherError, SignatureScheme};
use sha2::{Digest, Sha256};
use x509_cert::der::{Decode, Encode};
use x509_cert::Certificate;

use super::issuer::Issuer;
use super::managed::CertificatePin;

/// Why a pinned origin's chain was refused, though the base verifier accepted it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PinRefusal {
    /// No certificate the server sent above the leaf has a pinned key.
    NoPinnedCa,
    /// A sent CA has a pinned key, but no valid path from the leaf runs through it.
    NotOnPath,
    /// The pinned CA is outside its validity period.
    PinnedCaNotValidNow,
}

impl fmt::Display for PinRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::NoPinnedCa => "no certificate the server sent matches the pinned CA",
            Self::NotOnPath => "the pinned CA is not on the server's certificate path",
            Self::PinnedCaNotValidNow => "the pinned CA is not valid at this time",
        })
    }
}

impl std::error::Error for PinRefusal {}

/// The pin of a certificate: the SHA-256 of its whole DER `SubjectPublicKeyInfo`, as the
/// `openssl x509 -pubkey | openssl pkey -pubin -outform der | openssl dgst -sha256` recipe
/// makes it. `None` for bytes that are not a certificate.
pub fn pin_of(cert: &[u8]) -> Option<CertificatePin> {
    let cert = Certificate::from_der(cert).ok()?;
    let spki = cert
        .tbs_certificate()
        .subject_public_key_info()
        .to_der()
        .ok()?;
    Some(CertificatePin(Sha256::digest(&spki).into()))
}

/// Whether `cert` is within its validity period at `now`, both ends inclusive.
fn valid_at(cert: &[u8], now: UnixTime) -> bool {
    let Ok(cert) = Certificate::from_der(cert) else {
        return false;
    };
    let validity = cert.tbs_certificate().validity();
    let now = now.as_secs();
    let not_before = validity.not_before.to_unix_duration().as_secs();
    let not_after = validity.not_after.to_unix_duration().as_secs();
    not_before <= now && now <= not_after
}

/// The certificates a server sent, and what they must be valid for.
pub struct Chain<'a> {
    pub end_entity: &'a CertificateDer<'a>,
    pub intermediates: &'a [CertificateDer<'a>],
    pub server_name: &'a ServerName<'a>,
    pub now: UnixTime,
}

impl Chain<'_> {
    /// Whether webpki builds a path from the leaf to `anchor` for this server name at this
    /// time, and how many certificates sit between them.
    fn depth_to(
        &self,
        anchor: &CertificateDer<'_>,
        algorithms: WebPkiSupportedAlgorithms,
    ) -> Option<usize> {
        let leaf = webpki::EndEntityCert::try_from(self.end_entity).ok()?;
        leaf.verify_is_valid_for_subject_name(self.server_name)
            .ok()?;
        let anchor = [webpki::anchor_from_trusted_cert(anchor).ok()?];
        let depth = leaf
            .verify_for_usage(
                algorithms.all,
                &anchor,
                self.intermediates,
                self.now,
                webpki::KeyUsage::server_auth(),
                None,
                None,
            )
            .ok()?
            .intermediate_certificates()
            .count();
        Some(depth)
    }

    /// The CA to offer for pinning: the highest certificate the server sent that is on a
    /// valid path from the leaf, is valid now and is not the leaf's own key.
    pub fn topmost_ca(&self, algorithms: WebPkiSupportedAlgorithms) -> Option<&CertificateDer<'_>> {
        let leaf = pin_of(self.end_entity);
        self.intermediates
            .iter()
            .filter(|c| pin_of(c) != leaf && valid_at(c, self.now))
            .filter_map(|c| self.depth_to(c, algorithms).map(|depth| (depth, c)))
            .max_by_key(|(depth, _)| *depth)
            .map(|(_, c)| c)
    }
}

/// What one handshake showed. Nothing was sent over it.
#[derive(Clone, Debug)]
pub struct Observation {
    pub end_entity: CertificateDer<'static>,
    pub intermediates: Vec<CertificateDer<'static>>,
    pub server_name: ServerName<'static>,
    pub now: UnixTime,
    /// Whether the base verifier (the operating system's) accepted the chain.
    pub trusted: bool,
}

impl Observation {
    /// Whether the handshake was with `issuer`'s own name. Through an `https://` proxy the
    /// first handshake is the proxy's, so what was recorded is not the server's certificate.
    pub fn is_for(&self, issuer: &Issuer) -> bool {
        let url = issuer.url("/");
        let host = url.host_str().unwrap_or_default();
        let host = host.trim_start_matches('[').trim_end_matches(']');
        self.server_name.to_str().eq_ignore_ascii_case(host)
    }

    pub fn chain(&self) -> Chain<'_> {
        Chain {
            end_entity: &self.end_entity,
            intermediates: &self.intermediates,
            server_name: &self.server_name,
            now: self.now,
        }
    }
}

/// Records what a server presents and what the base verifier says about it, then refuses
/// the handshake **always**, so no request byte can ever leave on the connection.
#[derive(Debug)]
pub struct RecordingVerifier {
    base: Arc<dyn ServerCertVerifier>,
    seen: Arc<Mutex<Option<Observation>>>,
}

impl RecordingVerifier {
    pub fn new(base: Arc<dyn ServerCertVerifier>, seen: Arc<Mutex<Option<Observation>>>) -> Self {
        Self { base, seen }
    }
}

impl ServerCertVerifier for RecordingVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let trusted = self
            .base
            .verify_server_cert(end_entity, intermediates, server_name, ocsp_response, now)
            .is_ok();
        *self.seen.lock().unwrap_or_else(PoisonError::into_inner) = Some(Observation {
            end_entity: end_entity.clone().into_owned(),
            intermediates: intermediates
                .iter()
                .map(|c| c.clone().into_owned())
                .collect(),
            server_name: server_name.to_owned(),
            now,
            trusted,
        });
        Err(rustls::Error::General(
            "certificate recorded; the handshake ends here".into(),
        ))
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.base.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.base.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.base.supported_verify_schemes()
    }
}

/// The base verifier's decision, narrowed to chains that run through a pinned CA.
#[derive(Debug)]
pub struct PinnedVerifier {
    base: Arc<dyn ServerCertVerifier>,
    pins: Vec<CertificatePin>,
    algorithms: WebPkiSupportedAlgorithms,
}

impl PinnedVerifier {
    /// `pins` holds 1 to 3 pins; an empty set refuses every chain rather than pinning nothing.
    pub fn new(
        base: Arc<dyn ServerCertVerifier>,
        pins: Vec<CertificatePin>,
        provider: &CryptoProvider,
    ) -> Self {
        Self {
            base,
            pins,
            algorithms: provider.signature_verification_algorithms,
        }
    }

    /// The pin check alone, after the base verifier accepted the chain.
    pub fn check_pins(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        now: UnixTime,
    ) -> Result<(), PinRefusal> {
        let mut refusal = PinRefusal::NoPinnedCa;
        for candidate in intermediates {
            if !pin_of(candidate).is_some_and(|pin| self.pins.contains(&pin)) {
                continue;
            }
            let chain = Chain {
                end_entity,
                intermediates,
                server_name,
                now,
            };
            if chain.depth_to(candidate, self.algorithms).is_none() {
                refusal = PinRefusal::NotOnPath;
                continue;
            }
            if !valid_at(candidate, now) {
                refusal = PinRefusal::PinnedCaNotValidNow;
                continue;
            }
            return Ok(());
        }
        Err(refusal)
    }
}

impl ServerCertVerifier for PinnedVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        // The operating system decides first, unchanged; the pin can only narrow it.
        let verified = self.base.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        )?;
        self.check_pins(end_entity, intermediates, server_name, now)
            .map_err(|refusal| {
                rustls::Error::InvalidCertificate(CertificateError::Other(OtherError(Arc::new(
                    refusal,
                ))))
            })?;
        Ok(verified)
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.base.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.base.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.base.supported_verify_schemes()
    }
}

/// The pin refusal behind a failed request, if that is why it failed. It walks the error's
/// sources, through the I/O error a TLS failure arrives in.
pub fn pin_refusal(error: &(dyn std::error::Error + 'static)) -> Option<PinRefusal> {
    let mut next = Some(error);
    while let Some(error) = next {
        if let Some(rustls::Error::InvalidCertificate(CertificateError::Other(other))) =
            error.downcast_ref::<rustls::Error>()
        {
            if let Some(refusal) = other.0.downcast_ref::<PinRefusal>() {
                return Some(refusal.clone());
            }
        }
        if let Some(io) = error.downcast_ref::<std::io::Error>() {
            if let Some(inner) = io.get_ref() {
                if let Some(refusal) = pin_refusal(inner) {
                    return Some(refusal);
                }
            }
        }
        next = error.source();
    }
    None
}

#[cfg(test)]
pub(crate) mod test_pki {
    //! Certificates and keys made while the tests run; nothing secret is committed.

    use rcgen::{
        date_time_ymd, BasicConstraints, CertificateParams, DnType, IsCa, Issuer, KeyPair,
        KeyUsagePurpose,
    };
    use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};

    /// A CA: its certificate, and what signs with it.
    pub struct Ca {
        pub cert: CertificateDer<'static>,
        pub issuer: Issuer<'static, KeyPair>,
        params: CertificateParams,
        key_der: Vec<u8>,
    }

    fn ca_params(name: &str) -> CertificateParams {
        let mut params = CertificateParams::new(Vec::<String>::new()).unwrap();
        params.distinguished_name.push(DnType::CommonName, name);
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
        params
    }

    impl Ca {
        /// A self-signed root.
        pub fn root(name: &str) -> Self {
            let key = KeyPair::generate().unwrap();
            let params = ca_params(name);
            let cert = params.self_signed(&key).unwrap().der().clone();
            let key_der = key.serialize_der();
            Self {
                cert,
                issuer: Issuer::new(params.clone(), key),
                params,
                key_der,
            }
        }

        /// An intermediate CA signed by `self`.
        pub fn intermediate(&self, name: &str) -> Self {
            let key = KeyPair::generate().unwrap();
            let params = ca_params(name);
            let cert = params.signed_by(&key, &self.issuer).unwrap().der().clone();
            let key_der = key.serialize_der();
            Self {
                cert,
                issuer: Issuer::new(params.clone(), key),
                params,
                key_der,
            }
        }

        /// The same CA, with the same name and key, signed again by `parent` for other dates.
        pub fn reissued(
            &self,
            parent: &Ca,
            from: (i32, u8, u8),
            to: (i32, u8, u8),
        ) -> CertificateDer<'static> {
            let mut params = self.params.clone();
            params.not_before = date_time_ymd(from.0, from.1, from.2);
            params.not_after = date_time_ymd(to.0, to.1, to.2);
            let key = KeyPair::try_from(self.key_der.as_slice()).unwrap();
            params
                .signed_by(&key, &parent.issuer)
                .unwrap()
                .der()
                .clone()
        }

        /// A server certificate for `name` signed by `self`, with its private key.
        pub fn leaf(&self, name: &str) -> (CertificateDer<'static>, PrivateKeyDer<'static>) {
            let key = KeyPair::generate().unwrap();
            let params = CertificateParams::new(vec![name.to_string()]).unwrap();
            let cert = params.signed_by(&key, &self.issuer).unwrap().der().clone();
            let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key.serialize_der()));
            (cert, key)
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use rustls::client::WebPkiServerVerifier;
    use rustls::RootCertStore;

    use super::test_pki::Ca;
    use super::*;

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

    fn verifier(base: Arc<dyn ServerCertVerifier>, pins: &[&CertificateDer<'_>]) -> PinnedVerifier {
        let pins = pins.iter().map(|c| pin_of(c).unwrap()).collect();
        PinnedVerifier::new(base, pins, &provider())
    }

    fn name(host: &str) -> ServerName<'static> {
        ServerName::try_from(host.to_string()).unwrap()
    }

    fn verify(
        v: &PinnedVerifier,
        leaf: &CertificateDer<'_>,
        sent: &[CertificateDer<'_>],
        host: &str,
    ) -> Result<(), Option<PinRefusal>> {
        v.verify_server_cert(leaf, sent, &name(host), &[], UnixTime::now())
            .map(|_| ())
            .map_err(|e| match e {
                rustls::Error::InvalidCertificate(CertificateError::Other(other)) => {
                    other.0.downcast_ref::<PinRefusal>().cloned()
                }
                _ => None,
            })
    }

    struct Pki {
        root: Ca,
        ca: Ca,
        leaf: CertificateDer<'static>,
    }

    fn pki() -> Pki {
        let root = Ca::root("Test Root");
        let ca = root.intermediate("Test Issuing CA");
        let (leaf, _) = ca.leaf("chat.corp.test");
        Pki { root, ca, leaf }
    }

    #[test]
    fn a_pin_is_the_sha256_of_the_whole_der_spki() {
        // The openssl recipe hashes the DER SubjectPublicKeyInfo, outer SEQUENCE included.
        let p = pki();
        let cert = Certificate::from_der(&p.ca.cert).unwrap();
        let spki = cert
            .tbs_certificate()
            .subject_public_key_info()
            .to_der()
            .unwrap();
        assert_eq!(spki[0], 0x30, "a SEQUENCE");
        let expected: [u8; 32] = Sha256::digest(&spki).into();
        assert_eq!(pin_of(&p.ca.cert), Some(CertificatePin(expected)));
        assert_eq!(pin_of(b"not a certificate"), None);
    }

    #[test]
    fn a_sent_pinned_ca_on_the_path_is_accepted() {
        let p = pki();
        let v = verifier(base(&[&p.root.cert]), &[&p.ca.cert]);
        assert_eq!(
            verify(
                &v,
                &p.leaf,
                std::slice::from_ref(&p.ca.cert),
                "chat.corp.test"
            ),
            Ok(())
        );
        // A sent root counts too.
        let v = verifier(base(&[&p.root.cert]), &[&p.root.cert]);
        let sent = [p.ca.cert.clone(), p.root.cert.clone()];
        assert_eq!(verify(&v, &p.leaf, &sent, "chat.corp.test"), Ok(()));
    }

    #[test]
    fn a_wrong_pin_is_refused_though_the_system_accepts() {
        let p = pki();
        let other = Ca::root("Other Root");
        let v = verifier(base(&[&p.root.cert]), &[&other.cert]);
        assert_eq!(
            verify(
                &v,
                &p.leaf,
                std::slice::from_ref(&p.ca.cert),
                "chat.corp.test"
            ),
            Err(Some(PinRefusal::NoPinnedCa))
        );
    }

    #[test]
    fn any_pin_of_a_set_is_enough_and_none_is_refused() {
        let p = pki();
        let (a, b) = (Ca::root("A"), Ca::root("B"));
        let v = verifier(base(&[&p.root.cert]), &[&a.cert, &p.ca.cert, &b.cert]);
        assert_eq!(
            verify(
                &v,
                &p.leaf,
                std::slice::from_ref(&p.ca.cert),
                "chat.corp.test"
            ),
            Ok(())
        );
        let v = verifier(base(&[&p.root.cert]), &[&a.cert, &b.cert]);
        assert!(verify(
            &v,
            &p.leaf,
            std::slice::from_ref(&p.ca.cert),
            "chat.corp.test"
        )
        .is_err());
        let v = PinnedVerifier::new(base(&[&p.root.cert]), Vec::new(), &provider());
        assert!(verify(
            &v,
            &p.leaf,
            std::slice::from_ref(&p.ca.cert),
            "chat.corp.test"
        )
        .is_err());
    }

    #[test]
    fn a_pin_on_the_leaf_never_matches() {
        let p = pki();
        let v = verifier(base(&[&p.root.cert]), &[&p.leaf]);
        assert_eq!(
            verify(
                &v,
                &p.leaf,
                std::slice::from_ref(&p.ca.cert),
                "chat.corp.test"
            ),
            Err(Some(PinRefusal::NoPinnedCa))
        );
    }

    #[test]
    fn a_root_the_server_does_not_send_cannot_be_matched() {
        // Candidate A: only sent certificates are candidates, so every connection is refused.
        let p = pki();
        let v = verifier(base(&[&p.root.cert]), &[&p.root.cert]);
        assert_eq!(
            verify(
                &v,
                &p.leaf,
                std::slice::from_ref(&p.ca.cert),
                "chat.corp.test"
            ),
            Err(Some(PinRefusal::NoPinnedCa))
        );
    }

    #[test]
    fn a_leaf_only_chain_cannot_be_pinned() {
        let root = Ca::root("Direct Root");
        let (leaf, _) = root.leaf("chat.corp.test");
        let v = verifier(base(&[&root.cert]), &[&root.cert]);
        assert_eq!(
            verify(&v, &leaf, &[], "chat.corp.test"),
            Err(Some(PinRefusal::NoPinnedCa))
        );
    }

    #[test]
    fn a_pinned_ca_beside_an_unrelated_chain_is_refused() {
        let p = pki();
        let interceptor = Ca::root("Interceptor");
        let (fake, _) = interceptor.leaf("chat.corp.test");
        // The system trusts the interceptor; the server appends the pinned CA beside it.
        let v = verifier(base(&[&p.root.cert, &interceptor.cert]), &[&p.ca.cert]);
        assert_eq!(
            verify(
                &v,
                &fake,
                std::slice::from_ref(&p.ca.cert),
                "chat.corp.test"
            ),
            Err(Some(PinRefusal::NotOnPath))
        );
    }

    #[test]
    fn the_system_refusing_wins_over_a_matching_pin() {
        let p = pki();
        let v = verifier(base(&[&Ca::root("Unrelated").cert]), &[&p.ca.cert]);
        assert_eq!(
            verify(
                &v,
                &p.leaf,
                std::slice::from_ref(&p.ca.cert),
                "chat.corp.test"
            ),
            Err(None)
        );
    }

    #[test]
    fn a_host_name_mismatch_under_the_pinned_ca_is_refused() {
        let p = pki();
        let v = verifier(base(&[&p.root.cert]), &[&p.ca.cert]);
        assert!(verify(
            &v,
            &p.leaf,
            std::slice::from_ref(&p.ca.cert),
            "other.corp.test"
        )
        .is_err());
        // The pin check refuses it on its own too.
        let leaf = p.leaf.clone();
        assert_eq!(
            v.check_pins(
                &leaf,
                std::slice::from_ref(&p.ca.cert),
                &name("other.corp.test"),
                UnixTime::now()
            ),
            Err(PinRefusal::NotOnPath)
        );
    }

    #[test]
    fn a_renewed_leaf_under_the_same_ca_is_accepted() {
        let p = pki();
        let v = verifier(base(&[&p.root.cert]), &[&p.ca.cert]);
        let (renewed, _) = p.ca.leaf("chat.corp.test");
        assert_ne!(renewed, p.leaf);
        assert_eq!(
            verify(
                &v,
                &renewed,
                std::slice::from_ref(&p.ca.cert),
                "chat.corp.test"
            ),
            Ok(())
        );
    }

    #[test]
    fn a_pinned_ca_outside_its_dates_is_refused_though_the_system_accepts() {
        let p = pki();
        // The system holds a current copy of the CA (same name and key) as a root, so it
        // accepts the chain; the server sends an expired, or not yet valid, copy.
        let current = p.ca.reissued(&p.root, (2020, 1, 1), (2090, 1, 1));
        let expired = p.ca.reissued(&p.root, (2001, 1, 1), (2002, 1, 1));
        let early = p.ca.reissued(&p.root, (2089, 1, 1), (2090, 1, 1));
        let v = verifier(base(&[&current]), &[&p.ca.cert]);
        assert_eq!(
            verify(
                &v,
                &p.leaf,
                std::slice::from_ref(&current),
                "chat.corp.test"
            ),
            Ok(())
        );
        for copy in [expired, early] {
            assert_eq!(
                verify(&v, &p.leaf, &[copy], "chat.corp.test"),
                Err(Some(PinRefusal::PinnedCaNotValidNow))
            );
        }
    }

    #[test]
    fn a_refusal_is_found_behind_the_errors_it_arrives_in() {
        let refusal = rustls::Error::InvalidCertificate(CertificateError::Other(OtherError(
            Arc::new(PinRefusal::NotOnPath),
        )));
        let io = std::io::Error::new(std::io::ErrorKind::InvalidData, refusal);
        assert_eq!(pin_refusal(&io), Some(PinRefusal::NotOnPath));
        let other = std::io::Error::other("connection reset");
        assert_eq!(pin_refusal(&other), None);
    }
}
