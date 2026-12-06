//! The person's Computer Use opt-in on this device. Off by default. It is kept in this
//! build's own app data folder (stable and beta have their own), so it is per device and
//! per build, and never synced.

use std::fs;
use std::io::Write;
use std::path::PathBuf;

/// The opt-in file's name in the app data folder.
pub const FILE_NAME: &str = "computer-use-opt-in.json";

/// Where the opt-in is kept; none when the app has no data folder, which keeps it off.
pub struct OptInStore {
    path: Option<PathBuf>,
}

impl OptInStore {
    pub fn new(path: Option<PathBuf>) -> Self {
        Self { path }
    }

    /// Whether the person opted in. Anything but a readable `{"on": true}` is off.
    pub fn load(&self) -> bool {
        let Some(path) = &self.path else {
            return false;
        };
        fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            .is_some_and(|v| v.get("on") == Some(&serde_json::Value::Bool(true)))
    }

    /// Keeps the opt-in, replacing the file in one step.
    pub fn save(&self, on: bool) -> Result<(), String> {
        let path = self
            .path
            .as_ref()
            .ok_or_else(|| "this app has no data folder".to_string())?;
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let tmp = path.with_extension("json.tmp");
        let body = serde_json::json!({ "on": on }).to_string();
        let mut file = fs::File::create(&tmp).map_err(|e| e.to_string())?;
        file.write_all(body.as_bytes())
            .and_then(|()| file.sync_all())
            .map_err(|e| e.to_string())?;
        drop(file);
        fs::rename(&tmp, path).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dewee-cu-opt-in-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn is_off_until_the_person_turns_it_on_and_is_kept() {
        let dir = dir("kept");
        let store = OptInStore::new(Some(dir.join(FILE_NAME)));
        assert!(!store.load(), "off by default");
        store.save(true).unwrap();
        assert!(OptInStore::new(Some(dir.join(FILE_NAME))).load());
        store.save(false).unwrap();
        assert!(!store.load());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn anything_unreadable_is_off() {
        let dir = dir("unreadable");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(FILE_NAME);
        for body in ["", "on", "{\"on\":\"true\"}", "{\"on\":1}", "[true]"] {
            fs::write(&path, body).unwrap();
            assert!(!OptInStore::new(Some(path.clone())).load(), "{body}");
        }
        let none = OptInStore::new(None);
        assert!(!none.load());
        assert!(none.save(true).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
