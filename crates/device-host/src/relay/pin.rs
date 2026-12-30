//! Pinning the Gateway to a CA: a narrowing check on top of the operating system's
//! verifier. The rule is the desktop app's (`apps/desktop/src-tauri/src/auth/pinning.rs`),
//! so the relay socket refuses the chains the app's own connections refuse.
//!
//! A pinned server's chain must be accepted by the base verifier (the operating system's,
//! unchanged) **and** must run through a CA whose key matches one of the pins. Nothing
//! here adds trust: a pin can only refuse a connection the operating system would have
//! accepted.
//!
//! The pinned CA is matched only among the certificates the server sends: each one whose
//! key matches a pin is made the only trust anchor, and webpki must build a path from the
//! leaf to it for this server name at this time. A pin on the leaf's own key never
//! matches, and a pinned CA appended beside an unrelated chain is refused, because no
//! path from the leaf reaches it. A trust anchor carries no validity, so the pinned CA's
//! own `notBefore` and `notAfter` are checked here against the same `now`.

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::Resumption;
use rustls::crypto::{CryptoProvider, WebPkiSupportedAlgorithms};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, ClientConfig, DigitallySignedStruct, OtherError, SignatureScheme};
use sha2::{Digest, Sha256};
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use x509_cert::der::{Decode, Encode};
use x509_cert::Certificate;

/// The most pins one server has.
pub const MAX_PINS: usize = 3;

/// The pin of a CA: the SHA-256 of its whole DER `SubjectPublicKeyInfo`, written
/// `sha256/<base64>`.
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

/// The pins `texts` write: at most [`MAX_PINS`], all different. `None` otherwise. An
/// empty list pins nothing.
pub fn parse_pins(texts: &[String]) -> Option<Vec<CertificatePin>> {
    if texts.len() > MAX_PINS {
        return None;
    }
    let mut pins = Vec::new();
    for text in texts {
        let pin = CertificatePin::parse(text)?;
        if pins.contains(&pin) {
            return None;
        }
        pins.push(pin);
    }
    Some(pins)
}

/// Why a pinned server's chain was refused, though the base verifier accepted it.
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

/// The pin of a certificate, or `None` for bytes that are not one.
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

/// Whether webpki builds a path from the leaf to `anchor` for this server name at this
/// time.
fn reaches(
    end_entity: &CertificateDer<'_>,
    intermediates: &[CertificateDer<'_>],
    server_name: &ServerName<'_>,
    now: UnixTime,
    anchor: &CertificateDer<'_>,
    algorithms: WebPkiSupportedAlgorithms,
) -> bool {
    let Ok(leaf) = webpki::EndEntityCert::try_from(end_entity) else {
        return false;
    };
    if leaf.verify_is_valid_for_subject_name(server_name).is_err() {
        return false;
    }
    let Ok(anchor) = webpki::anchor_from_trusted_cert(anchor) else {
        return false;
    };
    leaf.verify_for_usage(
        algorithms.all,
        &[anchor],
        intermediates,
        now,
        webpki::KeyUsage::server_auth(),
        None,
        None,
    )
    .is_ok()
}

/// The base verifier's decision, narrowed to chains that run through a pinned CA.
#[derive(Debug)]
pub(crate) struct PinnedVerifier {
    base: Arc<dyn ServerCertVerifier>,
    pins: Vec<CertificatePin>,
    algorithms: WebPkiSupportedAlgorithms,
    /// Set when a chain the base accepted was refused here, so the link can say why it
    /// is not connected.
    refused: Arc<AtomicBool>,
}

impl PinnedVerifier {
    /// An empty `pins` refuses every chain rather than pinning nothing.
    pub(crate) fn new(
        base: Arc<dyn ServerCertVerifier>,
        pins: Vec<CertificatePin>,
        provider: &CryptoProvider,
        refused: Arc<AtomicBool>,
    ) -> Self {
        Self {
            base,
            pins,
            algorithms: provider.signature_verification_algorithms,
            refused,
        }
    }

    /// The pin check alone, after the base verifier accepted the chain.
    fn check_pins(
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
            if !reaches(
                end_entity,
                intermediates,
                server_name,
                now,
                candidate,
                self.algorithms,
            ) {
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
        // The base verifier decides first, unchanged; the pin can only narrow it.
        let verified = self.base.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        )?;
        self.check_pins(end_entity, intermediates, server_name, now)
            .map_err(|refusal| {
                self.refused.store(true, Ordering::SeqCst);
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

/// The TLS client configuration of one link: the operating system's verifier (`base`
/// replaces it in tests), narrowed to `pins` when there are any. `refused` is set when the
/// pins refuse a chain the base accepted.
pub(crate) fn client_config(
    base: Option<Arc<dyn ServerCertVerifier>>,
    pins: &[CertificatePin],
    refused: Arc<AtomicBool>,
) -> Result<ClientConfig, rustls::Error> {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let base = match base {
        Some(base) => base,
        None => Arc::new(rustls_platform_verifier::Verifier::new(Arc::clone(
            &provider,
        ))?),
    };
    let verifier: Arc<dyn ServerCertVerifier> = if pins.is_empty() {
        base
    } else {
        Arc::new(PinnedVerifier::new(base, pins.to_vec(), &provider, refused))
    };
    let mut config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    // A resumed session skips the verifier; a pinned one is checked on every connection.
    if !pins.is_empty() {
        config.resumption = Resumption::disabled();
    }
    Ok(config)
}

#[cfg(test)]
#[path = "pin_tests.rs"]
mod tests;
