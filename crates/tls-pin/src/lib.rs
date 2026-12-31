//! Pinning a server to a CA: a narrowing check on top of the operating system's verifier.
//! The desktop app's connections and the Device Broker's relay socket both check with
//! this, so they refuse the same chains.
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
//!
//! Which server has which pins, and whether a build applies them, is the caller's to say.
//! The callers' tests cover the verifier over real TLS: the desktop app's
//! `auth/pinning*.rs` and the Device Broker's `relay/pin_tests.rs` and
//! `tests/relay_gateway.rs`.

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, WebPkiSupportedAlgorithms};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, DigitallySignedStruct, OtherError, SignatureScheme};
use sha2::{Digest, Sha256};
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use x509_cert::der::{Decode, Encode};
use x509_cert::Certificate;

/// The most pins one server has: the current CA key and the keys it rotates to.
pub const MAX_PINS: usize = 3;

/// The pin of a CA: the SHA-256 of its whole DER `SubjectPublicKeyInfo`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CertificatePin(pub [u8; 32]);

impl CertificatePin {
    /// The pin `text` writes, or `None` when it is not `sha256/` and the standard base64
    /// of 32 bytes.
    pub fn parse(text: &str) -> Option<Self> {
        let hash = STANDARD.decode(text.strip_prefix("sha256/")?).ok()?;
        <[u8; 32]>::try_from(hash).ok().map(Self)
    }
}

impl fmt::Display for CertificatePin {
    /// The pin as policies, the pin file and the broker's lines write it: `sha256/` and
    /// the base64 hash.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "sha256/{}", STANDARD.encode(self.0))
    }
}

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
    let spki = cert.tbs_certificate.subject_public_key_info.to_der().ok()?;
    Some(CertificatePin(Sha256::digest(&spki).into()))
}

/// Whether `cert` is within its validity period at `now`, both ends inclusive.
fn valid_at(cert: &[u8], now: UnixTime) -> bool {
    let Ok(cert) = Certificate::from_der(cert) else {
        return false;
    };
    let validity = cert.tbs_certificate.validity;
    let now = now.as_secs();
    let not_before = validity.not_before.to_unix_duration().as_secs();
    let not_after = validity.not_after.to_unix_duration().as_secs();
    not_before <= now && now <= not_after
}

/// The certificates a server sent, and what they must be valid for.
pub struct Chain<'a> {
    /// The server's own certificate.
    pub end_entity: &'a CertificateDer<'a>,
    /// The certificates the server sent above it.
    pub intermediates: &'a [CertificateDer<'a>],
    /// The name the leaf must be valid for.
    pub server_name: &'a ServerName<'a>,
    /// The time the path and the pinned CA must be valid at.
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

/// The base verifier's decision, narrowed to chains that run through a pinned CA.
#[derive(Debug)]
pub struct PinnedVerifier {
    base: Arc<dyn ServerCertVerifier>,
    pins: Vec<CertificatePin>,
    algorithms: WebPkiSupportedAlgorithms,
    /// Set when a chain the base verifier accepted was refused here.
    refused: Option<Arc<AtomicBool>>,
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
            refused: None,
        }
    }

    /// Also set `refused` when the pins refuse a chain the base verifier accepted, for a
    /// caller that sees only that the handshake failed.
    #[must_use]
    pub fn flagging(mut self, refused: Arc<AtomicBool>) -> Self {
        self.refused = Some(refused);
        self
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
                if let Some(refused) = &self.refused {
                    refused.store(true, Ordering::SeqCst);
                }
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
