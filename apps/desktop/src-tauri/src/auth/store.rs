//! Persistent account storage, all of it in the OS secure store. Refresh tokens and
//! the account list live there; nothing is written to a plaintext file, and there is
//! no fallback when the secure store is unavailable.
//!
//! Each value is its own small entry, because some stores cap an entry's size (Windows
//! Credential Manager keeps at most 2,560 bytes): the list holds short account ids, and
//! each account's record and refresh token are separate entries.

use std::fmt;
use std::fmt::Write as _;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::secret::Secret;

const INDEX_KEY: &str = "accounts";
/// Most accounts one device keeps; the list of their ids stays well under any entry cap.
pub const MAX_ACCOUNTS: usize = 20;
/// Longest display text kept per field, so one account's record fits in one entry.
const MAX_TEXT: usize = 128;
/// Longest console origin kept, room for the longest host name; a longer one is not kept at all.
const MAX_ORIGIN: usize = 272;

#[derive(Debug, PartialEq, Eq)]
pub enum StoreError {
    /// The secure store cannot be used.
    Unavailable,
    /// The device already keeps `MAX_ACCOUNTS` accounts.
    Full,
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            StoreError::Unavailable => "the secure store is unavailable",
            StoreError::Full => "too many accounts on this device",
        })
    }
}

/// A key-value secure store. Implementations must not fall back to plaintext.
pub trait SecretStore: Send + Sync {
    fn get(&self, key: &str) -> Result<Option<String>, StoreError>;
    fn set(&self, key: &str, value: &str) -> Result<(), StoreError>;
    fn delete(&self, key: &str) -> Result<(), StoreError>;
}

/// macOS Keychain, Windows Credential Manager or Linux Secret Service, through `keyring`.
pub struct KeyringStore {
    service: &'static str,
}

impl KeyringStore {
    /// Entries under `service`, the app's identifier, so stable and beta builds never share
    /// a sign-in.
    pub fn new(service: &'static str) -> Self {
        Self { service }
    }

    fn entry(&self, key: &str) -> Result<keyring::Entry, StoreError> {
        keyring::Entry::new(self.service, key).map_err(|_| StoreError::Unavailable)
    }
}

impl SecretStore for KeyringStore {
    fn get(&self, key: &str) -> Result<Option<String>, StoreError> {
        match self.entry(key)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(StoreError::Unavailable),
        }
    }

    fn set(&self, key: &str, value: &str) -> Result<(), StoreError> {
        self.entry(key)?
            .set_password(value)
            .map_err(|_| StoreError::Unavailable)
    }

    fn delete(&self, key: &str) -> Result<(), StoreError> {
        match self.entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(StoreError::Unavailable),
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
    /// A random id for this sign-in, new each time the account signs in. A sign-out
    /// tombstone applies only to the sign-in it names. Empty in records written before
    /// the field existed.
    #[serde(default)]
    pub sign_in: String,
    /// The console origin the server named last (at sign-in, a start or a switch), for links the person opens. None when
    /// it named none, and in records written before the field existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub console_origin: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceRef {
    pub id: String,
    pub name: String,
}

impl AccountRecord {
    /// A record for a person on a server; its id is short and stable for that pair.
    pub fn new(issuer: &str, user_id: &str, name: &str, workspace: Option<WorkspaceRef>) -> Self {
        let mut record = Self {
            id: account_id(issuer, user_id),
            issuer: issuer.to_string(),
            user_id: clip(user_id),
            name: clip(name),
            workspace: None,
            sign_in: String::new(),
            console_origin: None,
        };
        record.set_workspace(workspace);
        record
    }

    /// Keep the workspace the account opens, its texts cut to the record's limits.
    pub fn set_workspace(&mut self, workspace: Option<WorkspaceRef>) {
        self.workspace = workspace.map(|w| WorkspaceRef {
            id: clip(&w.id),
            name: clip(&w.name),
        });
    }

    /// Keep the console origin the server named, unless it is too long for the record's entry.
    pub fn set_console_origin(&mut self, origin: Option<String>) {
        self.console_origin = origin.filter(|o| o.len() <= MAX_ORIGIN);
    }
}

/// The stored list: which account is active, and the stored accounts in sign-in order.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AccountIndex {
    pub active: Option<String>,
    pub accounts: Vec<AccountRecord>,
}

#[derive(Default, Serialize, Deserialize)]
struct StoredIndex {
    active: Option<String>,
    accounts: Vec<String>,
}

/// Typed access to the account list and each account's refresh token. Every call is
/// synchronous and may block (an OS access prompt, a slow D-Bus call), so async code
/// runs it on a blocking thread; cloning shares the same store.
#[derive(Clone)]
pub struct Accounts {
    store: Arc<dyn SecretStore>,
}

impl Accounts {
    pub fn new(store: Arc<dyn SecretStore>) -> Self {
        Self { store }
    }

    /// Fails before any sign-in starts when the secure store cannot be used at all, or
    /// when the device already keeps `MAX_ACCOUNTS` accounts.
    pub fn check_can_add(&self) -> Result<(), StoreError> {
        if self.stored_index()?.accounts.len() >= MAX_ACCOUNTS {
            return Err(StoreError::Full);
        }
        Ok(())
    }

    fn stored_index(&self) -> Result<StoredIndex, StoreError> {
        match self.store.get(INDEX_KEY)? {
            // A damaged list holds no accounts rather than failing every start.
            Some(raw) => Ok(serde_json::from_str(&raw).unwrap_or_default()),
            None => Ok(StoredIndex::default()),
        }
    }

    fn save_index(&self, index: &StoredIndex) -> Result<(), StoreError> {
        let raw = serde_json::to_string(index).map_err(|_| StoreError::Unavailable)?;
        self.store.set(INDEX_KEY, &raw)
    }

    fn record(&self, id: &str) -> Result<Option<AccountRecord>, StoreError> {
        Ok(self
            .store
            .get(&record_key(id))?
            .and_then(|raw| serde_json::from_str::<AccountRecord>(&raw).ok())
            .filter(|r| r.id == id))
    }

    /// The stored accounts. An account whose record is missing or damaged is left out.
    pub fn index(&self) -> Result<AccountIndex, StoreError> {
        let stored = self.stored_index()?;
        let mut accounts = Vec::with_capacity(stored.accounts.len());
        for id in &stored.accounts {
            accounts.extend(self.record(id)?);
        }
        let active = stored
            .active
            .filter(|id| accounts.iter().any(|a| a.id == *id));
        Ok(AccountIndex { active, accounts })
    }

    /// The active account's record and refresh token, reading only those entries.
    pub fn active(&self) -> Result<Option<(AccountRecord, Secret)>, StoreError> {
        let stored = self.stored_index()?;
        match stored.active.filter(|id| stored.accounts.contains(id)) {
            Some(id) => self.entries(&id),
            None => Ok(None),
        }
    }

    /// A listed account's record and refresh token, reading only those entries.
    pub fn account(&self, account_id: &str) -> Result<Option<(AccountRecord, Secret)>, StoreError> {
        if !self
            .stored_index()?
            .accounts
            .iter()
            .any(|id| id == account_id)
        {
            return Ok(None);
        }
        self.entries(account_id)
    }

    fn entries(&self, id: &str) -> Result<Option<(AccountRecord, Secret)>, StoreError> {
        Ok(self.record(id)?.zip(self.refresh_token(id)?))
    }

    pub fn refresh_token(&self, account_id: &str) -> Result<Option<Secret>, StoreError> {
        Ok(self.store.get(&token_key(account_id))?.map(Secret::new))
    }

    pub fn set_refresh_token(&self, account_id: &str, token: &Secret) -> Result<(), StoreError> {
        self.store.set(&token_key(account_id), token.expose())
    }

    /// Write a stored account's record alone; its token, the list and the active account stay.
    pub fn save_record(&self, record: &AccountRecord) -> Result<(), StoreError> {
        let raw = serde_json::to_string(record).map_err(|_| StoreError::Unavailable)?;
        self.store.set(&record_key(&record.id), &raw)
    }

    /// Store a new or refreshed account and make it the active one.
    pub fn save_active(&self, record: &AccountRecord, token: &Secret) -> Result<(), StoreError> {
        let mut index = self.stored_index()?;
        let known = index.accounts.contains(&record.id);
        if !known && index.accounts.len() >= MAX_ACCOUNTS {
            return Err(StoreError::Full);
        }
        self.set_refresh_token(&record.id, token)?;
        self.save_record(record)?;
        if !known {
            index.accounts.push(record.id.clone());
        }
        index.active = Some(record.id.clone());
        self.save_index(&index)
    }

    pub fn set_active(&self, account_id: Option<&str>) -> Result<(), StoreError> {
        let mut index = self.stored_index()?;
        index.active = account_id.map(str::to_string);
        self.save_index(&index)
    }

    /// Delete an account's token, its record and its entry in the list.
    pub fn remove(&self, account_id: &str) -> Result<(), StoreError> {
        self.store.delete(&token_key(account_id))?;
        self.store.delete(&record_key(account_id))?;
        let mut index = self.stored_index()?;
        index.accounts.retain(|id| id != account_id);
        if index.active.as_deref() == Some(account_id) {
            index.active = None;
        }
        self.save_index(&index)
    }
}

/// 24 hex characters of SHA-256 over the issuer and the user id.
fn account_id(issuer: &str, user_id: &str) -> String {
    let digest = Sha256::digest(format!("{issuer}\n{user_id}").as_bytes());
    let mut id = String::with_capacity(24);
    for b in &digest[..12] {
        // Writing to a String cannot fail.
        let _ = write!(id, "{b:02x}");
    }
    id
}

fn clip(text: &str) -> String {
    text.chars().take(MAX_TEXT).collect()
}

fn token_key(account_id: &str) -> String {
    format!("refresh:{account_id}")
}

fn record_key(account_id: &str) -> String {
    format!("account:{account_id}")
}

/// In-memory store for tests.
#[cfg(test)]
pub mod memory {
    use std::collections::{HashMap, VecDeque};
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use super::{SecretStore, StoreError};

    /// Test store. `broken` makes every call fail; `delay_ms` makes every call block
    /// the calling thread first, as an OS prompt or a slow store would. `script` decides
    /// the next calls one by one (`false` fails that call) before `broken` applies, for
    /// a store that fails only briefly. `refuse_delete` fails only deletions, as a store
    /// that reads but will not delete does.
    #[derive(Clone, Default)]
    pub struct MemoryStore {
        pub values: Arc<Mutex<HashMap<String, String>>>,
        pub broken: Arc<AtomicBool>,
        pub refuse_delete: Arc<AtomicBool>,
        pub delay_ms: Arc<AtomicU64>,
        pub script: Arc<Mutex<VecDeque<bool>>>,
    }

    impl MemoryStore {
        fn check(&self) -> Result<(), StoreError> {
            let delay = self.delay_ms.load(Ordering::SeqCst);
            if delay > 0 {
                std::thread::sleep(Duration::from_millis(delay));
            }
            if let Some(answers) = self.script.lock().unwrap().pop_front() {
                return if answers {
                    Ok(())
                } else {
                    Err(StoreError::Unavailable)
                };
            }
            if self.broken.load(Ordering::SeqCst) {
                Err(StoreError::Unavailable)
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
            if self.refuse_delete.load(Ordering::SeqCst) {
                return Err(StoreError::Unavailable);
            }
            self.values.lock().unwrap().remove(key);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::memory::MemoryStore;
    use super::*;

    fn record(n: usize) -> AccountRecord {
        let workspace = Some(WorkspaceRef {
            id: format!("ws_{n:040}"),
            name: "W".repeat(500),
        });
        let mut record = AccountRecord::new(
            "https://dewee.acme.example:8443",
            &format!("user_{n:040}"),
            &"N".repeat(500),
            workspace,
        );
        record.sign_in = "0".repeat(24);
        record.set_console_origin(Some(format!(
            "https://{}",
            "c".repeat(MAX_ORIGIN - "https://".len())
        )));
        assert!(record.console_origin.is_some());
        record
    }

    fn largest_entry(store: &MemoryStore) -> usize {
        let values = store.values.lock().unwrap();
        values
            .values()
            .map(|v| v.encode_utf16().count())
            .max()
            .unwrap_or(0)
    }

    #[test]
    fn keeps_every_entry_within_the_smallest_store_cap() {
        let store = MemoryStore::default();
        let accounts = Accounts::new(Arc::new(store.clone()));
        for n in 0..MAX_ACCOUNTS {
            let token = Secret::new(format!("dfr_{n:043}"));
            accounts.save_active(&record(n), &token).unwrap();
        }
        // Windows Credential Manager: 2,560 bytes of UTF-16, so 1,280 characters.
        assert!(largest_entry(&store) <= 1280, "{}", largest_entry(&store));
        assert_eq!(accounts.index().unwrap().accounts.len(), MAX_ACCOUNTS);
        let extra = accounts.save_active(&record(MAX_ACCOUNTS), &Secret::new("dfr_x".into()));
        assert_eq!(extra.unwrap_err(), StoreError::Full);
        // A new sign-in is refused before it starts.
        assert_eq!(accounts.check_can_add().unwrap_err(), StoreError::Full);
        // Signing in again to a stored account is not a new account.
        accounts
            .save_active(&record(0), &Secret::new("dfr_again".into()))
            .unwrap();
        assert_eq!(accounts.index().unwrap().active, Some(record(0).id));
    }

    #[test]
    fn reads_a_record_without_a_console_origin_and_keeps_no_oversized_one() {
        let mut record = record(1);
        record.set_console_origin(Some(format!("https://{}", "c".repeat(MAX_ORIGIN))));
        assert_eq!(record.console_origin, None);
        // As an earlier version of the app wrote it: without the field.
        let raw = serde_json::to_string(&record).unwrap();
        assert!(!raw.contains("console_origin"));
        assert_eq!(serde_json::from_str::<AccountRecord>(&raw).unwrap(), record);
    }

    #[test]
    fn removes_every_entry_of_an_account() {
        let store = MemoryStore::default();
        let accounts = Accounts::new(Arc::new(store.clone()));
        let (a, b) = (record(1), record(2));
        accounts
            .save_active(&a, &Secret::new("dfr_a".into()))
            .unwrap();
        accounts
            .save_active(&b, &Secret::new("dfr_b".into()))
            .unwrap();
        let (active, token) = accounts.active().unwrap().unwrap();
        assert_eq!((active, token.expose()), (b.clone(), "dfr_b"));
        accounts.remove(&b.id).unwrap();
        assert!(accounts.active().unwrap().is_none());
        assert_eq!(accounts.check_can_add(), Ok(()));
        let index = accounts.index().unwrap();
        assert_eq!((index.active, index.accounts), (None, vec![a.clone()]));
        assert!(!store.dump().contains(&b.id));
        assert_eq!(a.id.len(), 24);
    }

    /// Round trip through the real OS store under a separate service name. Run it on
    /// each platform with `cargo test -- --ignored`; it removes what it writes.
    #[test]
    #[ignore = "writes to the OS secure store"]
    fn round_trips_through_the_os_secure_store() {
        const TEST_SERVICE: &str = "sh.dewee.desktop.test";
        let accounts = Accounts::new(Arc::new(KeyringStore {
            service: TEST_SERVICE,
        }));
        let records: Vec<AccountRecord> = (0..5).map(record).collect();
        for (n, r) in records.iter().enumerate() {
            accounts
                .save_active(r, &Secret::new(format!("test-token-{n}")))
                .unwrap();
        }
        let listed = accounts.index().unwrap().accounts;
        let token = accounts.refresh_token(&records[4].id).unwrap();
        let token = token.map(|s| s.expose().to_string());
        for r in &records {
            accounts.remove(&r.id).unwrap();
        }
        let left = accounts.index().unwrap().accounts.len();
        KeyringStore {
            service: TEST_SERVICE,
        }
        .delete(INDEX_KEY)
        .unwrap();
        assert_eq!(listed, records);
        assert_eq!(token.as_deref(), Some("test-token-4"));
        assert_eq!(left, 0);
    }
}
