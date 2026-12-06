//! The install-key proof a broker gives when it attaches (contract v1, proof of
//! possession). The installation enrols the public half of an Ed25519 key that never
//! leaves the device; to attach, the broker signs a single-use Gateway nonce with it, so a
//! leaked relay key alone cannot attach. Signing belongs to the host that holds the key;
//! this module fixes the exact bytes it signs.

use crate::ids::DeviceId;

/// Marks an Ed25519 public key or signature on the wire: `ed25519:` followed by the
/// standard base64, with padding, of the 32-byte key or the 64-byte signature.
pub const KEY_PREFIX: &str = "ed25519:";

/// Separates the attach signature from any other use of the install key.
pub const ATTACH_DOMAIN: &str = "dewee.computer.attach.v1";

/// How long a nonce from `computer.device.challenge` may be used, once.
pub const CHALLENGE_TTL_MS: u64 = 60_000;

/// True for a Gateway nonce: `n-` followed by 12 to 64 lowercase hex digits.
pub fn is_valid_nonce(nonce: &str) -> bool {
    nonce.strip_prefix("n-").is_some_and(|hex| {
        (12..=64).contains(&hex.len())
            && hex
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

/// The exact bytes an attach signature covers: the domain, the installation id and the
/// nonce, joined by `\n`. `None` for a nonce that does not have the Gateway's shape, which
/// must never be signed.
pub fn attach_message(device_id: &DeviceId, nonce: &str) -> Option<Vec<u8>> {
    is_valid_nonce(nonce)
        .then(|| format!("{ATTACH_DOMAIN}\n{}\n{nonce}", device_id.as_str()).into_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nonces_have_the_gateway_shape() {
        assert!(is_valid_nonce("n-0123456789ab"));
        assert!(is_valid_nonce(&format!("n-{}", "f".repeat(64))));
        for bad in [
            "",
            "n-",
            "n-0123456789a",
            "n-0123456789AB",
            "x-0123456789ab",
            "n-0123456789ag",
            &format!("n-{}", "f".repeat(65)),
        ] {
            assert!(!is_valid_nonce(bad), "{bad}");
        }
    }

    #[test]
    fn the_message_is_domain_device_and_nonce() {
        let device = DeviceId::new("dev-1").unwrap();
        assert_eq!(
            attach_message(&device, "n-0123456789ab").unwrap(),
            b"dewee.computer.attach.v1\ndev-1\nn-0123456789ab"
        );
        assert_eq!(attach_message(&device, "nonce"), None);
    }
}
