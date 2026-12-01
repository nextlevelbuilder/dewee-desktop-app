//! Accounts signed out while the secure store refused to delete them, kept in a small
//! file in the app data directory so a restart never signs them back in.
//!
//! The file holds no secret and no personal data: per account, only its id (already a
//! SHA-256 prefix of server and user id, see `store::AccountRecord::new`) and when it
//! was signed out. It is written to a temporary file and renamed into place, so a
//! crash leaves either the old list or the new one.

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
    /// When it was signed out, in ms since the epoch.
    since: u64,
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

    /// Account id to sign-out time. A missing file is an empty list; a file that
    /// cannot be read or parsed is an error, and the caller restores nothing.
    pub fn load(&self) -> io::Result<HashMap<String, u64>> {
        let Some(path) = &self.path else {
            return Ok(HashMap::new());
        };
        let raw = match fs::read(path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(HashMap::new()),
            Err(e) => return Err(e),
        };
        let stored: Stored = serde_json::from_slice(&raw)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        Ok(stored
            .accounts
            .into_iter()
            .map(|e| (e.account, e.since))
            .collect())
    }

    /// Replace the list. An empty list removes the file.
    pub fn save(&self, accounts: &HashMap<String, u64>) -> io::Result<()> {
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
            .map(|(account, since)| Entry {
                account: account.clone(),
                since: *since,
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
    std::env::temp_dir()
        .join("dewee-desktop-tests")
        .join(format!(
            "{}-{}-{FILE_NAME}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_removes_the_file_when_empty() {
        let path = test_path();
        let tombstones = Tombstones::new(Some(path.clone()));
        assert!(tombstones.load().unwrap().is_empty());
        let list = HashMap::from([("a1b2c3".to_string(), 42)]);
        tombstones.save(&list).unwrap();
        assert_eq!(tombstones.load().unwrap(), list);
        assert!(!path.with_extension("json.tmp").exists());
        let raw = fs::read_to_string(&path).unwrap();
        assert_eq!(raw, r#"{"accounts":[{"account":"a1b2c3","since":42}]}"#);
        tombstones.save(&HashMap::new()).unwrap();
        assert!(!path.exists());
    }

    #[test]
    fn a_damaged_list_is_an_error_not_an_empty_one() {
        let path = test_path();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "not json").unwrap();
        assert!(Tombstones::new(Some(path.clone())).load().is_err());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn fails_when_it_cannot_write() {
        let blocker = test_path();
        fs::create_dir_all(blocker.parent().unwrap()).unwrap();
        fs::write(&blocker, "a file, not a directory").unwrap();
        let tombstones = Tombstones::new(Some(blocker.join(FILE_NAME)));
        assert!(tombstones.save(&HashMap::from([("x".into(), 1)])).is_err());
        assert!(Tombstones::new(None)
            .save(&HashMap::from([("x".into(), 1)]))
            .is_err());
        fs::remove_file(blocker).unwrap();
    }
}
