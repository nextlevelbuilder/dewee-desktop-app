//! Persistent account storage, all of it in the OS secure store. Refresh tokens and
//! the account list live there; nothing is written to a plaintext file, and there is
//! no fallback when the secure store is unavailable.

use std::fmt;

use serde::{Deserialize, Serialize};

use super::secret::Secret;

/// The keychain service name, shared by every entry this app writes.
pub const SERVICE: &str = "sh.dewee.desktop";
const INDEX_KEY: &str = "accounts";

#[derive(Debug)]
pub struct StoreError;

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("the secure store is unavailable")
    }
}

/// A key-value secure store. Implementations must not fall back to plaintext.
pub trait SecretStore: Send + Sync {
    fn get(&self, key: &str) -> Result<Option<String>, StoreError>;
    fn set(&self, key: &str, value: &str) -> Result<(), StoreError>;
    fn delete(&self, key: &str) -> Result<(), StoreError>;
}

/// macOS Keychain, Windows Credential Manager or Linux Secret Service, through `keyring`.
pub struct KeyringStore;

impl KeyringStore {
    fn entry(key: &str) -> Result<keyring::Entry, StoreError> {
        keyring::Entry::new(SERVICE, key).map_err(|_| StoreError)
    }
}

impl SecretStore for KeyringStore {
    fn get(&self, key: &str) -> Result<Option<String>, StoreError> {
        match Self::entry(key)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(StoreError),
        }
    }

    fn set(&self, key: &str, value: &str) -> Result<(), StoreError> {
        Self::entry(key)?
            .set_password(value)
            .map_err(|_| StoreError)
    }

    fn delete(&self, key: &str) -> Result<(), StoreError> {
        match Self::entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(StoreError),
        }
    }
}

/// Display identity and server of a stored account. Not a secret.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct AccountRecord {
    pub id: String,
    pub issuer: String,
    pub user_id: String,
    pub name: String,
    pub workspace: Option<WorkspaceRef>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceRef {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct AccountIndex {
    pub active: Option<String>,
    pub accounts: Vec<AccountRecord>,
}

/// Typed access to the account list and each account's refresh token.
pub struct Accounts {
    store: Box<dyn SecretStore>,
}

impl Accounts {
    pub fn new(store: Box<dyn SecretStore>) -> Self {
        Self { store }
    }

    /// Fails when the secure store cannot be used at all, before any sign-in starts.
    pub fn check_available(&self) -> Result<(), StoreError> {
        self.store.get(INDEX_KEY).map(|_| ())
    }

    pub fn index(&self) -> Result<AccountIndex, StoreError> {
        match self.store.get(INDEX_KEY)? {
            // A damaged index lists no accounts rather than failing every start.
            Some(raw) => Ok(serde_json::from_str(&raw).unwrap_or_default()),
            None => Ok(AccountIndex::default()),
        }
    }

    fn save_index(&self, index: &AccountIndex) -> Result<(), StoreError> {
        let raw = serde_json::to_string(index).map_err(|_| StoreError)?;
        self.store.set(INDEX_KEY, &raw)
    }

    pub fn refresh_token(&self, account_id: &str) -> Result<Option<Secret>, StoreError> {
        Ok(self.store.get(&secret_key(account_id))?.map(Secret::new))
    }

    pub fn set_refresh_token(&self, account_id: &str, token: &Secret) -> Result<(), StoreError> {
        self.store.set(&secret_key(account_id), token.expose())
    }

    /// Store a new or refreshed account and make it the active one.
    pub fn save_active(&self, record: &AccountRecord, token: &Secret) -> Result<(), StoreError> {
        self.set_refresh_token(&record.id, token)?;
        let mut index = self.index()?;
        index.accounts.retain(|a| a.id != record.id);
        index.accounts.push(record.clone());
        index.active = Some(record.id.clone());
        self.save_index(&index)
    }

    pub fn set_active(&self, account_id: Option<&str>) -> Result<(), StoreError> {
        let mut index = self.index()?;
        index.active = account_id.map(str::to_string);
        self.save_index(&index)
    }

    /// Delete an account's token and its entry in the list.
    pub fn remove(&self, account_id: &str) -> Result<(), StoreError> {
        self.store.delete(&secret_key(account_id))?;
        let mut index = self.index()?;
        index.accounts.retain(|a| a.id != account_id);
        if index.active.as_deref() == Some(account_id) {
            index.active = None;
        }
        self.save_index(&index)
    }
}

fn secret_key(account_id: &str) -> String {
    format!("refresh:{account_id}")
}

/// In-memory store for tests, with a switch that makes every call fail.
#[cfg(test)]
pub mod memory {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    use super::{SecretStore, StoreError};

    #[derive(Clone, Default)]
    pub struct MemoryStore {
        pub values: Arc<Mutex<HashMap<String, String>>>,
        pub broken: Arc<AtomicBool>,
    }

    impl MemoryStore {
        fn check(&self) -> Result<(), StoreError> {
            if self.broken.load(Ordering::SeqCst) {
                Err(StoreError)
            } else {
                Ok(())
            }
        }

        pub fn dump(&self) -> String {
            format!("{:?}", self.values.lock().unwrap())
        }
    }

    impl SecretStore for MemoryStore {
        fn get(&self, key: &str) -> Result<Option<String>, StoreError> {
            self.check()?;
            Ok(self.values.lock().unwrap().get(key).cloned())
        }
        fn set(&self, key: &str, value: &str) -> Result<(), StoreError> {
            self.check()?;
            self.values.lock().unwrap().insert(key.into(), value.into());
            Ok(())
        }
        fn delete(&self, key: &str) -> Result<(), StoreError> {
            self.check()?;
            self.values.lock().unwrap().remove(key);
            Ok(())
        }
    }
}
