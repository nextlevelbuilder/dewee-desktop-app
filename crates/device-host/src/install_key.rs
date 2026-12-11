//! The install key: an Ed25519 key generated once per build and installation, kept in the
//! OS secure store. The host enrolls its public half; the relay signs each attach with it
//! ([`InstallKey::sign_attach`]), so a leaked relay key alone cannot attach.

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use dewee_device_protocol::{attach_message, DeviceId, KEY_PREFIX};
use ed25519_dalek::{Signer, SigningKey};
#[cfg(test)]
use std::collections::HashMap;
use std::fmt;
#[cfg(test)]
use std::sync::Mutex;
use zeroize::Zeroizing;

/// The secure-store entry that holds the install key's seed.
pub const INSTALL_KEY_ENTRY: &str = "computer-use-install-key";

/// A secure-store failure. Its text names the operation only, never a secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecretStoreError(pub &'static str);

impl fmt::Display for SecretStoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for SecretStoreError {}

/// Where the broker keeps its secrets: the OS secure store ([`KeyringStore`]) in the
/// broker, memory in tests.
pub trait SecretStore {
    /// The secret under `entry`, or `None` when there is none.
    fn get(&self, entry: &str) -> Result<Option<Zeroizing<String>>, SecretStoreError>;
    /// Stores `secret` under `entry`, replacing any.
    fn set(&self, entry: &str, secret: &str) -> Result<(), SecretStoreError>;
}

/// The OS secure store (macOS Keychain, the Secret Service on Linux, the Windows
/// credential manager), under one service name per build.
#[derive(Debug, Clone)]
pub struct KeyringStore {
    service: String,
}

impl KeyringStore {
    /// The store for `service`, this build's name.
    pub fn new(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
        }
    }
}

impl SecretStore for KeyringStore {
    fn get(&self, entry: &str) -> Result<Option<Zeroizing<String>>, SecretStoreError> {
        let item = keyring::Entry::new(&self.service, entry)
            .map_err(|_| SecretStoreError("secure store entry unavailable"))?;
        match item.get_password() {
            Ok(secret) => Ok(Some(Zeroizing::new(secret))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(SecretStoreError("secure store read failed")),
        }
    }

    fn set(&self, entry: &str, secret: &str) -> Result<(), SecretStoreError> {
        keyring::Entry::new(&self.service, entry)
            .and_then(|item| item.set_password(secret))
            .map_err(|_| SecretStoreError("secure store write failed"))
    }
}

/// A secret store in memory, for this crate's unit tests only.
#[cfg(test)]
#[derive(Default)]
pub(crate) struct MemorySecretStore {
    entries: Mutex<HashMap<String, Zeroizing<String>>>,
    fail: Mutex<bool>,
}

#[cfg(test)]
impl MemorySecretStore {
    /// An empty store.
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Makes every later call fail, or succeed again.
    pub(crate) fn fail(&self, fail: bool) {
        *self.fail.lock().unwrap_or_else(|e| e.into_inner()) = fail;
    }

    fn check(&self) -> Result<(), SecretStoreError> {
        if *self.fail.lock().unwrap_or_else(|e| e.into_inner()) {
            return Err(SecretStoreError("secure store unavailable"));
        }
        Ok(())
    }
}

#[cfg(test)]
impl SecretStore for MemorySecretStore {
    fn get(&self, entry: &str) -> Result<Option<Zeroizing<String>>, SecretStoreError> {
        self.check()?;
        let entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        Ok(entries.get(entry).cloned())
    }

    fn set(&self, entry: &str, secret: &str) -> Result<(), SecretStoreError> {
        self.check()?;
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries.insert(entry.to_owned(), Zeroizing::new(secret.to_owned()));
        Ok(())
    }
}

/// Why the install key could not be loaded or made.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InstallKeyError {
    /// The secure store failed. Nothing was generated over an entry that may exist.
    Store(SecretStoreError),
    /// The stored entry is not a key this broker wrote. It is left as it is: replacing it
    /// would orphan the key the Gateway enrolled.
    Unreadable,
    /// The OS's secure random source failed.
    NoRandomness,
}

impl fmt::Display for InstallKeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Store(e) => write!(f, "install key: {e}"),
            Self::Unreadable => f.write_str("install key: stored entry unreadable"),
            Self::NoRandomness => f.write_str("install key: secure random source failed"),
        }
    }
}

impl std::error::Error for InstallKeyError {}

/// The install key. Its `Debug` shows only the public key.
pub struct InstallKey {
    key: SigningKey,
}

impl fmt::Debug for InstallKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("InstallKey")
            .field("public_key", &self.public_key())
            .finish()
    }
}

impl InstallKey {
    /// The key in `store`, or a new one stored there when the store has none. Any other
    /// store failure, or an entry that does not hold a key, is an error: a new key is made
    /// only when there is certainly none.
    pub fn load_or_create(store: &dyn SecretStore) -> Result<Self, InstallKeyError> {
        if let Some(stored) = store
            .get(INSTALL_KEY_ENTRY)
            .map_err(InstallKeyError::Store)?
        {
            return Self::from_stored(&stored);
        }
        let mut seed = Zeroizing::new([0u8; 32]);
        getrandom::getrandom(seed.as_mut()).map_err(|_| InstallKeyError::NoRandomness)?;
        let encoded = Zeroizing::new(STANDARD.encode(seed.as_ref()));
        store
            .set(INSTALL_KEY_ENTRY, &encoded)
            .map_err(InstallKeyError::Store)?;
        // Read it back: when another broker of this build stored its key at the same time,
        // the one kept is the one both use.
        match store
            .get(INSTALL_KEY_ENTRY)
            .map_err(InstallKeyError::Store)?
        {
            Some(stored) => Self::from_stored(&stored),
            None => Err(InstallKeyError::Store(SecretStoreError(
                "secure store did not keep the install key",
            ))),
        }
    }

    fn from_stored(stored: &str) -> Result<Self, InstallKeyError> {
        let bytes = Zeroizing::new(
            STANDARD
                .decode(stored)
                .map_err(|_| InstallKeyError::Unreadable)?,
        );
        let seed: Zeroizing<[u8; 32]> = Zeroizing::new(
            bytes
                .as_slice()
                .try_into()
                .map_err(|_| InstallKeyError::Unreadable)?,
        );
        Ok(Self {
            key: SigningKey::from_bytes(&seed),
        })
    }

    /// The public key as enrolled and sent in `public_key`: `ed25519:` and the standard
    /// padded base64 of its 32 bytes.
    pub fn public_key(&self) -> String {
        format!(
            "{KEY_PREFIX}{}",
            STANDARD.encode(self.key.verifying_key().as_bytes())
        )
    }

    /// The attach proof for `nonce`: `ed25519:` and the standard padded base64 of the
    /// signature over the protocol's attach message. `None` for a nonce without the
    /// Gateway's shape, which is never signed.
    pub fn sign_attach(&self, device_id: &DeviceId, nonce: &str) -> Option<String> {
        let message = attach_message(device_id, nonce)?;
        let signature = self.key.sign(&message);
        Some(format!(
            "{KEY_PREFIX}{}",
            STANDARD.encode(signature.to_bytes())
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};
    use serde_json::Value;

    fn decode(text: &str) -> Vec<u8> {
        STANDARD
            .decode(text.strip_prefix(KEY_PREFIX).unwrap())
            .unwrap()
    }

    #[test]
    fn the_key_is_made_once_and_kept() {
        let store = MemorySecretStore::new();
        let first = InstallKey::load_or_create(&store).unwrap();
        let again = InstallKey::load_or_create(&store).unwrap();
        assert_eq!(first.public_key(), again.public_key());
        let other = InstallKey::load_or_create(&MemorySecretStore::new()).unwrap();
        assert_ne!(first.public_key(), other.public_key());

        let key = first.public_key();
        assert!(key.starts_with("ed25519:"));
        // 32 bytes as standard padded base64.
        assert_eq!(key.len(), "ed25519:".len() + 44);
        assert!(key.ends_with('='));
        assert_eq!(decode(&key).len(), 32);
    }

    #[test]
    fn a_store_failure_or_a_foreign_entry_never_makes_a_new_key() {
        let store = MemorySecretStore::new();
        store.fail(true);
        assert!(matches!(
            InstallKey::load_or_create(&store),
            Err(InstallKeyError::Store(_))
        ));
        store.fail(false);
        for foreign in ["not base64!", "AAAA", ""] {
            store.set(INSTALL_KEY_ENTRY, foreign).unwrap();
            assert_eq!(
                InstallKey::load_or_create(&store).map(|_| ()),
                Err(InstallKeyError::Unreadable)
            );
            assert_eq!(
                store.get(INSTALL_KEY_ENTRY).unwrap().unwrap().as_str(),
                foreign
            );
        }
    }

    /// A store where another broker stores its own key between this one's write and its
    /// read-back.
    struct Raced {
        other: String,
        writes: Mutex<usize>,
    }

    impl SecretStore for Raced {
        fn get(&self, _: &str) -> Result<Option<Zeroizing<String>>, SecretStoreError> {
            let written = *self.writes.lock().unwrap() > 0;
            Ok(written.then(|| Zeroizing::new(self.other.clone())))
        }

        fn set(&self, _: &str, _: &str) -> Result<(), SecretStoreError> {
            *self.writes.lock().unwrap() += 1;
            Ok(())
        }
    }

    #[test]
    fn the_key_kept_by_the_store_wins_a_race() {
        let other = InstallKey::load_or_create(&MemorySecretStore::new()).unwrap();
        let other_seed = STANDARD.encode(other.key.to_bytes());
        let store = Raced {
            other: other_seed,
            writes: Mutex::new(0),
        };
        let key = InstallKey::load_or_create(&store).unwrap();
        assert_eq!(key.public_key(), other.public_key());
        assert_eq!(*store.writes.lock().unwrap(), 1);
    }

    #[test]
    fn debug_shows_only_the_public_key() {
        let store = MemorySecretStore::new();
        let key = InstallKey::load_or_create(&store).unwrap();
        let seed = store.get(INSTALL_KEY_ENTRY).unwrap().unwrap();
        let shown = format!("{key:?}");
        assert!(shown.contains(&key.public_key()));
        assert!(!shown.contains(seed.as_str()));
    }

    #[test]
    fn the_attach_signature_verifies_over_the_protocol_message() {
        let key = InstallKey::load_or_create(&MemorySecretStore::new()).unwrap();
        let device = DeviceId::new("dev-1").unwrap();
        let nonce = "n-0123456789ab";
        let signature = key.sign_attach(&device, nonce).unwrap();
        assert!(signature.starts_with("ed25519:"));
        let public =
            VerifyingKey::from_bytes(&decode(&key.public_key()).try_into().unwrap()).unwrap();
        let signature = Signature::from_slice(&decode(&signature)).unwrap();
        let message = attach_message(&device, nonce).unwrap();
        assert!(public.verify(&message, &signature).is_ok());
        let other = attach_message(&DeviceId::new("dev-2").unwrap(), nonce).unwrap();
        assert!(public.verify(&other, &signature).is_err());
        assert_eq!(key.sign_attach(&device, "not-a-nonce"), None);
    }

    /// The protocol's attach-proof vector: the bytes this key signs for the vector's
    /// device and nonce are exactly the bytes the vector's signature covers.
    #[test]
    fn the_signed_bytes_match_the_attach_vector() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../protocol/fixtures/v1/proof.computer.device.attach.json"
        );
        let v: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let s = |k: &str| v[k].as_str().unwrap().to_owned();
        let device = DeviceId::new(s("device_id")).unwrap();
        let message = attach_message(&device, &s("nonce")).unwrap();
        assert_eq!(STANDARD.encode(&message), s("message_base64"));
        let vector_key =
            VerifyingKey::from_bytes(&decode(&s("public_key")).try_into().unwrap()).unwrap();
        let vector_signature = Signature::from_slice(&decode(&s("signature"))).unwrap();
        assert!(vector_key.verify(&message, &vector_signature).is_ok());

        let key = InstallKey::load_or_create(&MemorySecretStore::new()).unwrap();
        let ours = key.sign_attach(&device, &s("nonce")).unwrap();
        let public =
            VerifyingKey::from_bytes(&decode(&key.public_key()).try_into().unwrap()).unwrap();
        let ours = Signature::from_slice(&decode(&ours)).unwrap();
        assert!(public.verify(&message, &ours).is_ok());
    }
}
