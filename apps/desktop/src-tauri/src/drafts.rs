//! Composer drafts kept across restarts: one encrypted file per signed-in account.
//!
//! The WebView decides which drafts to keep (never one that looks like it holds a secret) and
//! hands the host opaque strings. The host encrypts them with AES-256-GCM under a key that only
//! the OS secure store holds, one key per account, and there is no plaintext fallback: without
//! the store nothing is written. A file is read and written only for the account signed in here
//! (`open` sees it signed in first), and signing that account out deletes its file and key.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime};

use aws_lc_rs::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::auth::session::SessionView;
use crate::auth::store::{KeyringStore, SecretStore};
use crate::auth_commands::Session;

/// Most bytes of drafts one account's file holds; the WebView keeps a million characters.
const MAX_BYTES: usize = 8 * 1024 * 1024;
/// Longest draft key, a short JSON list of ids.
const MAX_KEY: usize = 2048;
const FOLDER: &str = "drafts";
const KEY_BYTES: usize = 32;
/// How long an untouched file is kept, as long as the WebView restores a draft.
const MAX_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Draft {
    pub key: String,
    pub value: String,
}

/// Why drafts were not read or written. Carries no draft and no key.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DraftError {
    /// The secure store or the disk cannot be used.
    Unavailable,
    /// The account is not the one signed in here.
    Denied,
    TooLarge,
}

type Kept = BTreeMap<String, String>;

struct Opened {
    key: [u8; KEY_BYTES],
    drafts: Kept,
}

pub struct Drafts {
    folder: Option<PathBuf>,
    keys: Box<dyn SecretStore>,
    /// Accounts read while they were signed in here; only these can be written.
    opened: Mutex<HashMap<String, Opened>>,
}

/// An account id as `auth::store` makes it: 24 hex digits, so it names no other path.
fn valid_account(id: &str) -> bool {
    id.len() == 24 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn key_entry(account: &str) -> String {
    format!("drafts-key.{account}")
}

fn cipher(key: &[u8]) -> Result<LessSafeKey, DraftError> {
    UnboundKey::new(&AES_256_GCM, key)
        .map(LessSafeKey::new)
        .map_err(|_| DraftError::Unavailable)
}

fn seal(account: &str, key: &[u8], drafts: &Kept) -> Result<Vec<u8>, DraftError> {
    let mut data = serde_json::to_vec(drafts).map_err(|_| DraftError::Unavailable)?;
    if data.len() > MAX_BYTES {
        return Err(DraftError::TooLarge);
    }
    let mut nonce = [0u8; NONCE_LEN];
    getrandom::fill(&mut nonce).map_err(|_| DraftError::Unavailable)?;
    cipher(key)?
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(account.as_bytes()),
            &mut data,
        )
        .map_err(|_| DraftError::Unavailable)?;
    let mut sealed = nonce.to_vec();
    sealed.append(&mut data);
    Ok(sealed)
}

/// `None` for a file this key did not write, or a damaged one.
fn unseal(account: &str, key: &[u8], sealed: &[u8]) -> Option<Kept> {
    if sealed.len() < NONCE_LEN {
        return None;
    }
    let (nonce, data) = sealed.split_at(NONCE_LEN);
    let mut data = data.to_vec();
    let plain = cipher(key)
        .ok()?
        .open_in_place(
            Nonce::try_assume_unique_for_key(nonce).ok()?,
            Aad::from(account.as_bytes()),
            &mut data,
        )
        .ok()?;
    serde_json::from_slice(plain).ok()
}

/// Replaces `path` in one step, so a crash leaves the old file or the new one.
fn write_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let folder = path.parent().ok_or(std::io::ErrorKind::NotFound)?;
    fs::create_dir_all(folder)?;
    let part = path.with_extension("part");
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&part)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    fs::rename(&part, path)
}

fn remove_file(path: &Path) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

impl Drafts {
    /// `folder`: where the files go; `None` when the app has no data directory.
    pub fn new(folder: Option<PathBuf>, keys: Box<dyn SecretStore>) -> Self {
        Self {
            folder,
            keys,
            opened: Mutex::new(HashMap::new()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Opened>> {
        self.opened.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn path(&self, account: &str) -> Result<PathBuf, DraftError> {
        if !valid_account(account) {
            return Err(DraftError::Denied);
        }
        let folder = self.folder.as_ref().ok_or(DraftError::Unavailable)?;
        Ok(folder.join(format!("{account}.bin")))
    }

    /// The stored key of `account`, or a new one. A new one means an earlier file is unreadable.
    fn key(&self, account: &str) -> Result<[u8; KEY_BYTES], DraftError> {
        let entry = key_entry(account);
        let stored = self.keys.get(&entry).map_err(|_| DraftError::Unavailable)?;
        let decoded = stored.and_then(|text| STANDARD.decode(text).ok());
        if let Some(key) = decoded.and_then(|bytes| <[u8; KEY_BYTES]>::try_from(bytes).ok()) {
            return Ok(key);
        }
        let mut key = [0u8; KEY_BYTES];
        getrandom::fill(&mut key).map_err(|_| DraftError::Unavailable)?;
        self.keys
            .set(&entry, &STANDARD.encode(key))
            .map_err(|_| DraftError::Unavailable)?;
        Ok(key)
    }

    /// The saved drafts of `account`, which the caller has checked is signed in here.
    pub fn open(&self, account: &str) -> Result<Vec<Draft>, DraftError> {
        let path = self.path(account)?;
        let mut opened = self.lock();
        let key = self.key(account)?;
        let drafts = match fs::read(&path) {
            Ok(sealed) => unseal(account, &key, &sealed).unwrap_or_default(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Kept::new(),
            Err(_) => return Err(DraftError::Unavailable),
        };
        let list = drafts
            .iter()
            .map(|(key, value)| Draft {
                key: key.clone(),
                value: value.clone(),
            })
            .collect();
        opened.insert(account.to_string(), Opened { key, drafts });
        Ok(list)
    }

    /// Writes and removes drafts of an opened account; one signed out meanwhile is refused.
    pub fn apply(
        &self,
        account: &str,
        put: Vec<Draft>,
        remove: Vec<String>,
    ) -> Result<(), DraftError> {
        let path = self.path(account)?;
        let mut opened = self.lock();
        let current = opened.get_mut(account).ok_or(DraftError::Denied)?;
        let mut drafts = current.drafts.clone();
        for key in &remove {
            drafts.remove(key);
        }
        for draft in put {
            if draft.key.len() > MAX_KEY {
                return Err(DraftError::TooLarge);
            }
            drafts.insert(draft.key, draft.value);
        }
        if drafts.is_empty() {
            remove_file(&path).map_err(|_| DraftError::Unavailable)?;
        } else {
            let sealed = seal(account, &current.key, &drafts)?;
            write_file(&path, &sealed).map_err(|_| DraftError::Unavailable)?;
        }
        current.drafts = drafts;
        Ok(())
    }

    /// Deletes what is kept for `account` and its key, so nothing of it can be read again.
    pub fn purge(&self, account: &str) -> Result<(), DraftError> {
        let path = self.path(account)?;
        self.purge_locked(&mut self.lock(), account, &path)
    }

    fn purge_locked(
        &self,
        opened: &mut HashMap<String, Opened>,
        account: &str,
        path: &Path,
    ) -> Result<(), DraftError> {
        opened.remove(account);
        let file = remove_file(path)
            .and_then(|()| remove_file(&path.with_extension("part")))
            .map_err(|_| DraftError::Unavailable);
        // The key goes even when the file could not: without it the file cannot be read.
        let key = self
            .keys
            .delete(&key_entry(account))
            .map_err(|_| DraftError::Unavailable);
        file.and(key)
    }

    /// Deletes what any account left untouched for longer than drafts are kept, so an account
    /// that never comes back (its sign-in revoked, say) leaves nothing behind. An account read
    /// in this run is left to its own writes.
    pub fn sweep(&self, now: SystemTime) {
        let Some(files) = self.folder.as_ref().and_then(|dir| fs::read_dir(dir).ok()) else {
            return;
        };
        for file in files.flatten() {
            let name = file.file_name();
            let Some((account, "bin" | "part")) =
                name.to_str().and_then(|name| name.split_once('.'))
            else {
                continue;
            };
            let old = file
                .metadata()
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|at| now.duration_since(at).ok())
                .is_some_and(|age| age > MAX_AGE);
            let Ok(path) = self.path(account) else {
                continue;
            };
            // Held from the check to the delete, so no read of this account lands between.
            let mut opened = self.lock();
            if !old || opened.contains_key(account) {
                continue;
            }
            if let Err(error) = self.purge_locked(&mut opened, account, &path) {
                eprintln!("Drafts: old saved drafts were not deleted: {error:?}");
            }
        }
    }
}

/// Entries under the app's identifier, as the sign-in's are.
pub fn for_app(app: &AppHandle) -> Arc<Drafts> {
    // Leaked once, at start, for the `'static` name the store keeps.
    let service: &'static str = Box::leak(app.config().identifier.clone().into_boxed_str());
    let folder = app.path().app_data_dir().ok().map(|dir| dir.join(FOLDER));
    let drafts = Arc::new(Drafts::new(folder, Box::new(KeyringStore::new(service))));
    let old = Arc::clone(&drafts);
    tauri::async_runtime::spawn_blocking(move || old.sweep(SystemTime::now()));
    drafts
}

/// Runs disk and secure store work away from the main thread.
async fn blocking<T: Send + 'static>(
    drafts: &State<'_, Arc<Drafts>>,
    work: impl FnOnce(&Drafts) -> Result<T, DraftError> + Send + 'static,
) -> Result<T, DraftError> {
    let drafts = Arc::clone(drafts);
    tauri::async_runtime::spawn_blocking(move || work(&drafts))
        .await
        .map_err(|_| DraftError::Unavailable)?
}

fn signed_in(session: &State<'_, Session>, account: &str) -> bool {
    matches!(
        session.view(),
        Some(SessionView::SignedIn { account: now }) if now.id == account
    )
}

#[tauri::command]
pub async fn drafts_load(
    session: State<'_, Session>,
    drafts: State<'_, Arc<Drafts>>,
    account_id: String,
) -> Result<Vec<Draft>, DraftError> {
    if !signed_in(&session, &account_id) {
        return Err(DraftError::Denied);
    }
    blocking(&drafts, move |d| d.open(&account_id)).await
}

/// Also for an account opened earlier in this run and switched away from: its last words are
/// still its own to save. Never for one signed out.
#[tauri::command]
pub async fn drafts_apply(
    drafts: State<'_, Arc<Drafts>>,
    account_id: String,
    put: Vec<Draft>,
    remove: Vec<String>,
) -> Result<(), DraftError> {
    blocking(&drafts, move |d| d.apply(&account_id, put, remove)).await
}

/// Deleting is allowed for any account id: it gives nothing away, and sign-out must not fail.
#[tauri::command]
pub async fn drafts_purge(
    drafts: State<'_, Arc<Drafts>>,
    account_id: String,
) -> Result<(), DraftError> {
    blocking(&drafts, move |d| d.purge(&account_id)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::store::StoreError;

    #[derive(Default, Clone)]
    struct Memory {
        entries: Arc<Mutex<HashMap<String, String>>>,
        broken: bool,
    }

    impl SecretStore for Memory {
        fn get(&self, key: &str) -> Result<Option<String>, StoreError> {
            if self.broken {
                return Err(StoreError::Unavailable);
            }
            Ok(self.entries.lock().unwrap().get(key).cloned())
        }
        fn set(&self, key: &str, value: &str) -> Result<(), StoreError> {
            self.entries
                .lock()
                .unwrap()
                .insert(key.into(), value.into());
            Ok(())
        }
        fn delete(&self, key: &str) -> Result<(), StoreError> {
            self.entries.lock().unwrap().remove(key);
            Ok(())
        }
    }

    const A: &str = "0123456789abcdef01234567";
    const B: &str = "abcdef0123456789abcdef01";

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("dewee-drafts-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn draft(key: &str, value: &str) -> Draft {
        Draft {
            key: key.into(),
            value: value.into(),
        }
    }

    #[test]
    fn drafts_survive_a_restart_and_are_not_readable_on_disk() {
        let dir = folder("restart");
        let keys = Memory::default();
        let first = Drafts::new(Some(dir.clone()), Box::new(keys.clone()));
        assert_eq!(first.open(A), Ok(vec![]));
        first
            .apply(A, vec![draft("k1", "quarterly plan")], vec![])
            .unwrap();
        let sealed = fs::read(dir.join(format!("{A}.bin"))).unwrap();
        assert!(!sealed.windows(9).any(|w| w == b"quarterly"));

        let again = Drafts::new(Some(dir.clone()), Box::new(keys));
        assert_eq!(again.open(A), Ok(vec![draft("k1", "quarterly plan")]));
        again.apply(A, vec![], vec!["k1".into()]).unwrap();
        assert!(!dir.join(format!("{A}.bin")).exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_purge_deletes_file_and_key_and_refuses_later_writes() {
        let dir = folder("purge");
        let keys = Memory::default();
        let drafts = Drafts::new(Some(dir.clone()), Box::new(keys.clone()));
        for account in [A, B] {
            drafts.open(account).unwrap();
            drafts
                .apply(account, vec![draft("k", "words")], vec![])
                .unwrap();
        }
        drafts.purge(A).unwrap();
        assert!(!dir.join(format!("{A}.bin")).exists());
        assert!(!keys.entries.lock().unwrap().contains_key(&key_entry(A)));
        assert_eq!(
            drafts.apply(A, vec![draft("k", "late")], vec![]),
            Err(DraftError::Denied)
        );
        assert_eq!(drafts.open(B), Ok(vec![draft("k", "words")]));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_file_left_past_its_age_goes_with_its_key_unless_it_is_in_use() {
        let dir = folder("sweep");
        let keys = Memory::default();
        let first = Drafts::new(Some(dir.clone()), Box::new(keys.clone()));
        first.open(A).unwrap();
        first.apply(A, vec![draft("k", "words")], vec![]).unwrap();
        let later = SystemTime::now() + MAX_AGE + Duration::from_secs(60);
        first.sweep(later);
        assert!(dir.join(format!("{A}.bin")).exists());

        let again = Drafts::new(Some(dir.clone()), Box::new(keys.clone()));
        again.sweep(SystemTime::now());
        assert!(dir.join(format!("{A}.bin")).exists());
        again.sweep(later);
        assert!(!dir.join(format!("{A}.bin")).exists());
        assert!(!keys.entries.lock().unwrap().contains_key(&key_entry(A)));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_file_moved_to_another_account_does_not_open() {
        let dir = folder("moved");
        let drafts = Drafts::new(Some(dir.clone()), Box::new(Memory::default()));
        drafts.open(A).unwrap();
        drafts.apply(A, vec![draft("k", "words")], vec![]).unwrap();
        fs::copy(dir.join(format!("{A}.bin")), dir.join(format!("{B}.bin"))).unwrap();
        assert_eq!(drafts.open(B), Ok(vec![]));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn nothing_is_written_without_the_secure_store_or_for_an_odd_account() {
        let dir = folder("broken");
        let drafts = Drafts::new(
            Some(dir.clone()),
            Box::new(Memory {
                broken: true,
                ..Memory::default()
            }),
        );
        assert_eq!(drafts.open(A), Err(DraftError::Unavailable));
        assert_eq!(
            drafts.apply(A, vec![draft("k", "words")], vec![]),
            Err(DraftError::Denied)
        );
        assert_eq!(drafts.open("../../etc"), Err(DraftError::Denied));
        assert_eq!(drafts.purge("../x"), Err(DraftError::Denied));
        assert!(!dir.exists());
    }
}
