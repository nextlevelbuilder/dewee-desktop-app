//! The relay socket's side of certificate pinning. The check itself is
//! [`dewee_tls_pin`], which the desktop app's connections use too, so the relay socket
//! refuses the chains the app's own connections refuse. Here: how the pins are read from
//! the host's lines, and the link's TLS configuration.

use rustls::client::danger::ServerCertVerifier;
use rustls::client::Resumption;
use rustls::ClientConfig;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

pub use dewee_tls_pin::{pin_of, CertificatePin, PinRefusal, PinnedVerifier, MAX_PINS};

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
        Arc::new(PinnedVerifier::new(base, pins.to_vec(), &provider).flagging(refused))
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
