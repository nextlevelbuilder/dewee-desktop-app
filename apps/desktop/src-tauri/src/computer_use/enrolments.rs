//! What this computer is enrolled as, kept so it can be unenrolled for good when the person
//! turns the opt-in off, signs out or removes this computer (ADR-039).
//!
//! One entry per account and workspace, in this build's app data folder. It holds ids only,
//! no key and no token. An entry marked for removal stays until the server says the
//! installation is gone, so a removal that could not be made (offline, signed out) is made
//! later, when that account is signed in again.

use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};

use crate::auth::session::Installation;

/// The record's name in the app data folder.
pub const FILE_NAME: &str = "computer-use-devices.json";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Entry {
    account: String,
    workspace: String,
    device: String,
    /// To be unenrolled.
    #[serde(default)]
    remove: bool,
}

impl Entry {
    fn installation(&self) -> Installation {
        Installation {
            workspace_id: self.workspace.clone(),
            device_id: self.device.clone(),
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
struct Stored {
    #[serde(default)]
    devices: Vec<Entry>,
}

#[derive(Default)]
struct State {
    stored: Stored,
    /// Devices the person is removing in the app right now.
    removing: HashSet<String>,
}

/// The record. With no data folder it lasts only as long as the app.
pub struct Enrolments {
    path: Option<PathBuf>,
    state: Mutex<State>,
}

impl Enrolments {
    /// Reads the record; a missing or unreadable one starts empty.
    pub fn load(path: Option<PathBuf>) -> Self {
        let stored = path
            .as_ref()
            .and_then(|p| fs::read(p).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            path,
            state: Mutex::new(State {
                stored,
                removing: HashSet::new(),
            }),
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn save(&self, state: &State) {
        let Some(path) = &self.path else {
            return;
        };
        let write = || -> std::io::Result<()> {
            if let Some(dir) = path.parent() {
                fs::create_dir_all(dir)?;
            }
            let tmp = path.with_extension("json.tmp");
            let mut file = fs::File::create(&tmp)?;
            file.write_all(&serde_json::to_vec(&state.stored)?)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&tmp, path)
        };
        if let Err(error) = write() {
            eprintln!("Computer Use: the record of enrolments could not be saved: {error}");
        }
    }

    fn change(&self, change: impl FnOnce(&mut Vec<Entry>)) {
        let mut state = self.state();
        let before = state.stored.devices.clone();
        change(&mut state.stored.devices);
        if state.stored.devices != before {
            self.save(&state);
        }
    }

    /// The server enrolled this computer for `account` in `workspace` as `device`. Not
    /// `wanted` (the opt-in went off while the enrolment ran) marks it for removal at once.
    /// An earlier installation of the same account and workspace under another id is marked
    /// for removal: this computer no longer uses it.
    pub fn record(&self, account: &str, workspace: &str, device: &str, wanted: bool) {
        self.change(|devices| {
            for entry in devices.iter_mut() {
                if entry.account == account && entry.workspace == workspace {
                    entry.remove = true;
                }
            }
            devices.retain(|e| !(e.account == account && e.device == device));
            devices.push(Entry {
                account: account.to_owned(),
                workspace: workspace.to_owned(),
                device: device.to_owned(),
                remove: !wanted,
            });
        });
    }

    /// The opt-in went off: every installation is to be removed.
    pub fn remove_all(&self) {
        self.change(|devices| devices.iter_mut().for_each(|e| e.remove = true));
    }

    /// The account is signing out: its installations are to be removed.
    pub fn signing_out(&self, account: &str) -> Vec<Installation> {
        self.change(|devices| {
            devices
                .iter_mut()
                .filter(|e| e.account == account)
                .for_each(|e| e.remove = true);
        });
        self.to_remove(account, None)
    }

    /// The installations of `account` still to be removed. Where the person is using
    /// Computer Use again (`in_use`, a workspace), its newest installation is left alone,
    /// since enrolling answers that one again; an older one there still goes.
    pub fn to_remove(&self, account: &str, in_use: Option<&str>) -> Vec<Installation> {
        let state = self.state();
        let devices = &state.stored.devices;
        devices
            .iter()
            .enumerate()
            .filter(|(at, e)| {
                let newest = || {
                    !devices[at + 1..]
                        .iter()
                        .any(|l| l.account == e.account && l.workspace == e.workspace)
                };
                e.account == account
                    && e.remove
                    && !(in_use == Some(e.workspace.as_str()) && newest())
            })
            .map(|(_, e)| e.installation())
            .collect()
    }

    /// The server no longer has this installation.
    pub fn unenrolled(&self, account: &str, device: &str) {
        self.change(|devices| devices.retain(|e| !(e.account == account && e.device == device)));
    }

    /// The person is removing `device` in the app. True when it is this computer.
    pub fn removing(&self, device: &str) -> bool {
        let mut state = self.state();
        let ours = state.stored.devices.iter().any(|e| e.device == device);
        if ours {
            state.removing.insert(device.to_owned());
        }
        ours
    }

    /// Whether the person is removing `device` now.
    pub fn is_removing(&self, device: &str) -> bool {
        self.state().removing.contains(device)
    }

    /// The removal of `device` in the app is settled; `removed` when the server no longer
    /// has it.
    pub fn removal_settled(&self, device: &str, removed: bool) {
        self.state().removing.remove(device);
        if removed {
            self.change(|devices| devices.retain(|e| e.device != device));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn path(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("dewee-cu-devices-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir.join(FILE_NAME)
    }

    fn ids(list: &[Installation]) -> Vec<(&str, &str)> {
        list.iter()
            .map(|i| (i.workspace_id.as_str(), i.device_id.as_str()))
            .collect()
    }

    #[test]
    fn keeps_what_is_to_be_removed_across_starts_until_the_server_says_it_is_gone() {
        let path = path("kept");
        let record = Enrolments::load(Some(path.clone()));
        record.record("lan", "ws_a", "d1", true);
        record.record("lan", "ws_b", "d2", true);
        record.record("minh", "ws_a", "d3", true);
        assert!(record.to_remove("lan", None).is_empty());
        assert_eq!(
            ids(&record.signing_out("lan")),
            [("ws_a", "d1"), ("ws_b", "d2")]
        );
        assert!(record.to_remove("minh", None).is_empty());

        let again = Enrolments::load(Some(path.clone()));
        assert_eq!(
            ids(&again.to_remove("lan", None)),
            [("ws_a", "d1"), ("ws_b", "d2")]
        );
        again.unenrolled("lan", "d1");
        // Enrolled again as the same device: it is wanted, and no longer removed.
        again.record("lan", "ws_b", "d2", true);
        assert!(again.to_remove("lan", None).is_empty());
        again.remove_all();
        assert_eq!(ids(&again.to_remove("lan", None)), [("ws_b", "d2")]);
        assert_eq!(ids(&again.to_remove("minh", None)), [("ws_a", "d3")]);
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_new_installation_in_a_workspace_marks_the_old_one_for_removal() {
        let record = Enrolments::load(None);
        record.record("lan", "ws_a", "old", true);
        record.record("lan", "ws_a", "new", true);
        assert_eq!(ids(&record.to_remove("lan", None)), [("ws_a", "old")]);
        // Using the workspace keeps its newest installation only.
        assert_eq!(
            ids(&record.to_remove("lan", Some("ws_a"))),
            [("ws_a", "old")]
        );
        record.record("lan", "ws_a", "new", false);
        assert_eq!(
            ids(&record.to_remove("lan", None)),
            [("ws_a", "old"), ("ws_a", "new")]
        );
        assert_eq!(
            ids(&record.to_remove("lan", Some("ws_a"))),
            [("ws_a", "old")]
        );
    }

    #[test]
    fn only_this_computer_counts_as_being_removed() {
        let record = Enrolments::load(None);
        record.record("lan", "ws_a", "mine", true);
        assert!(!record.removing("another"));
        assert!(!record.is_removing("another"));
        assert!(record.removing("mine"));
        assert!(record.is_removing("mine"));
        record.removal_settled("mine", false);
        assert!(!record.is_removing("mine"));
        assert!(record.removing("mine"));
        record.removal_settled("mine", true);
        assert!(!record.removing("mine"), "it is forgotten");
    }

    #[test]
    fn an_unreadable_record_starts_empty() {
        let path = path("unreadable");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "not json").unwrap();
        let record = Enrolments::load(Some(path.clone()));
        assert!(record.signing_out("lan").is_empty());
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }
}
