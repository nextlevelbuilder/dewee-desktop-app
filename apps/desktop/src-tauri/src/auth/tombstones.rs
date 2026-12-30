//! Sign-ins ended while the secure store refused to delete them, kept in a small file
//! in the app data directory so a restart never signs them back in.
//!
//! The file holds no secret and no personal data: per account, only its id (already a
//! SHA-256 prefix of server and user id, see `store::AccountRecord::new`), the random id
//! of the exact sign-in that was ended, and when. The time is for people reading the
//! file; no decision compares it, so a clock that moves never changes an outcome. The
//! file is written to a temporary file and renamed into place, so a crash leaves either
//! the old list or the new one.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

/// The file name inside the app data directory.
pub const FILE_NAME: &str = "signed-out-accounts.json";

#[derive(Default, Serialize, Deserialize)]
struct Stored {
    accounts: Vec<Entry>,
}

#[derive(Serialize, Deserialize)]
struct Entry {
    account: String,
    /// The sign-in this entry ends. Empty in files written before the field existed;
    /// it then matches only a record without a sign-in id either.
    #[serde(default)]
    sign_in: String,
    /// When it was signed out, in ms since the epoch. Informational only.
    since: u64,
}

/// A signed-out sign-in: it applies to an account only while the account's stored
/// sign-in has exactly this id.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mark {
    pub sign_in: String,
    pub since: u64,
}

/// Why the list could not be loaded.
#[derive(Debug)]
pub enum LoadError {
    /// The file was read but is not a valid list: what it held is lost.
    Damaged,
    /// The file could not be opened or read just now (held open by another program,
    /// permission denied): what it holds is unknown but may still be read later.
    Unavailable,
}

pub struct Tombstones {
    /// `None` when the app data directory is unknown: every write fails, so sign-out
    /// reports that the device may still hold the sign-in.
    path: Option<PathBuf>,
}

impl Tombstones {
    pub fn new(path: Option<PathBuf>) -> Self {
        Self { path }
    }

    /// Account id to its signed-out sign-in. A missing file is an empty list.
    pub fn load(&self) -> Result<HashMap<String, Mark>, LoadError> {
        let Some(path) = &self.path else {
            return Ok(HashMap::new());
        };
        let raw = match fs::read(path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(HashMap::new()),
            Err(_) => return Err(LoadError::Unavailable),
        };
        let stored: Stored = serde_json::from_slice(&raw).map_err(|_| LoadError::Damaged)?;
        Ok(stored
            .accounts
            .into_iter()
            .map(|e| {
                let mark = Mark {
                    sign_in: e.sign_in,
                    since: e.since,
                };
                (e.account, mark)
            })
            .collect())
    }

    /// Replace the list. An empty list removes the file.
    pub fn save(&self, accounts: &HashMap<String, Mark>) -> io::Result<()> {
        let path = self
            .path
            .as_ref()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no app data directory"))?;
        if accounts.is_empty() {
            return match fs::remove_file(path) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
                _ => Ok(()),
            };
        }
        let mut entries: Vec<Entry> = accounts
            .iter()
            .map(|(account, mark)| Entry {
                account: account.clone(),
                sign_in: mark.sign_in.clone(),
                since: mark.since,
            })
            .collect();
        entries.sort_by(|a, b| a.account.cmp(&b.account));
        let raw = serde_json::to_vec(&Stored { accounts: entries })
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let temporary = path.with_extension("json.tmp");
        fs::write(&temporary, raw)?;
        fs::rename(&temporary, path).inspect_err(|_| {
            let _ = fs::remove_file(&temporary);
        })
    }
}

#[cfg(test)]
pub fn test_path() -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    super::unused(
        std::env::temp_dir()
            .join("dewee-desktop-tests")
            .join(format!(
                "{}-{}-{FILE_NAME}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::SeqCst)
            )),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mark(sign_in: &str, since: u64) -> Mark {
        Mark {
            sign_in: sign_in.into(),
            since,
        }
    }

    #[test]
    fn round_trips_and_removes_the_file_when_empty() {
        let path = test_path();
        let tombstones = Tombstones::new(Some(path.clone()));
        assert!(tombstones.load().unwrap().is_empty());
        let list = HashMap::from([("a1b2c3".to_string(), mark("s1", 42))]);
        tombstones.save(&list).unwrap();
        assert_eq!(tombstones.load().unwrap(), list);
        assert!(!path.with_extension("json.tmp").exists());
        let raw = fs::read_to_string(&path).unwrap();
        assert_eq!(
            raw,
            r#"{"accounts":[{"account":"a1b2c3","sign_in":"s1","since":42}]}"#
        );
        tombstones.save(&HashMap::new()).unwrap();
        assert!(!path.exists());
    }

    #[test]
    fn a_damaged_list_is_told_apart_from_one_that_cannot_be_opened() {
        let path = test_path();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "not json").unwrap();
        let tombstones = Tombstones::new(Some(path.clone()));
        assert!(matches!(tombstones.load(), Err(LoadError::Damaged)));
        fs::remove_file(&path).unwrap();
        // A directory in its place cannot be read as a file, on every platform.
        fs::create_dir_all(&path).unwrap();
        assert!(matches!(tombstones.load(), Err(LoadError::Unavailable)));
        fs::remove_dir(&path).unwrap();
    }

    #[test]
    fn an_entry_written_before_sign_in_ids_still_reads() {
        let path = test_path();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, r#"{"accounts":[{"account":"a1","since":7}]}"#).unwrap();
        let list = Tombstones::new(Some(path.clone())).load().unwrap();
        assert_eq!(list, HashMap::from([("a1".to_string(), mark("", 7))]));
        fs::remove_file(path).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn a_file_held_open_by_another_program_is_unavailable_not_damaged() {
        use std::os::windows::fs::OpenOptionsExt;
        let path = test_path();
        let tombstones = Tombstones::new(Some(path.clone()));
        tombstones
            .save(&HashMap::from([("a1".to_string(), mark("s1", 1))]))
            .unwrap();
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&path)
            .unwrap();
        assert!(matches!(tombstones.load(), Err(LoadError::Unavailable)));
        drop(held);
        assert_eq!(tombstones.load().unwrap().len(), 1);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn fails_when_it_cannot_write() {
        let blocker = test_path();
        fs::create_dir_all(blocker.parent().unwrap()).unwrap();
        fs::write(&blocker, "a file, not a directory").unwrap();
        let tombstones = Tombstones::new(Some(blocker.join(FILE_NAME)));
        let list = HashMap::from([("x".to_string(), mark("s", 1))]);
        assert!(tombstones.save(&list).is_err());
        assert!(Tombstones::new(None).save(&list).is_err());
        fs::remove_file(blocker).unwrap();
    }
}
