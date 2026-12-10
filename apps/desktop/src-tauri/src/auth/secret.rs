//! Credentials held by the native host. They are never serialised for the WebView,
//! never formatted into logs, and never compared by content outside this module.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use sha2::{Digest, Sha256};

/// A token or other secret. It has no `Debug`, `Display` or `Serialize`, so it cannot
/// end up in an IPC payload, an event or a log line by accident.
#[derive(Clone)]
pub struct Secret(String);

impl Secret {
    pub fn new(value: String) -> Self {
        Self(value)
    }

    /// The raw value, for the one place that sends it: a request to the issuer.
    pub fn expose(&self) -> &str {
        &self.0
    }

    /// Same secret, compared without an early exit on the first differing byte.
    pub fn same_as(&self, other: &Secret) -> bool {
        constant_time_eq(self.0.as_bytes(), other.0.as_bytes())
    }
}

/// Byte comparison whose time does not depend on where the inputs differ.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// `bytes` random bytes as unpadded base64url: only `[A-Za-z0-9_-]`.
pub fn random_token(bytes: usize) -> Result<String, getrandom::Error> {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf)?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}

/// PKCE (RFC 7636) with the S256 method.
pub struct Pkce {
    pub verifier: Secret,
    pub challenge: String,
}

impl Pkce {
    pub fn generate() -> Result<Self, getrandom::Error> {
        // 32 bytes give a 43-character verifier, the minimum length RFC 7636 allows.
        let verifier = random_token(32)?;
        let challenge = s256(&verifier);
        Ok(Self {
            verifier: Secret::new(verifier),
            challenge,
        })
    }
}

/// `BASE64URL(SHA256(verifier))` without padding.
pub fn s256(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn s256_matches_rfc7636_appendix_b() {
        assert_eq!(
            s256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn verifier_and_state_use_the_allowed_alphabet_and_length() {
        let pkce = Pkce::generate().unwrap();
        let verifier = pkce.verifier.expose();
        assert_eq!(verifier.len(), 43);
        assert_eq!(pkce.challenge.len(), 43);
        let state = random_token(32).unwrap();
        for value in [verifier, state.as_str()] {
            assert!(value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
        }
        assert_ne!(Pkce::generate().unwrap().challenge, pkce.challenge);
    }

    #[test]
    fn compares_without_shortcuts() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
    }
}
