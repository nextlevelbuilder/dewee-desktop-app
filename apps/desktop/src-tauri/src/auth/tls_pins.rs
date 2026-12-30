//! Which certificate pins apply to which server, and the person's pins on disk.
//!
//! A pin narrows trust: a pinned origin's chain must pass the operating system's verifier
//! and also run through a pinned CA (`auth::pinning`). Nothing here adds trust.
//!
//! - An administrator's pins come from the managed policy (`auth::managed`), at each start.
//!   They are never written to the file, and nothing in the app removes them.
//! - The person's pins live in `tls-pins.json` in the app data folder, which only the host
//!   writes. Editing that file can remove pins (back to the operating system's trust), or
//!   add a CA the operating system already trusts to an origin's set, which widens that
//!   set; it can never add trust beyond the operating system's. Anything that can edit the
//!   file can also delete it, so it is not kept in the secure store. A file that cannot be
//!   read or is not valid applies none of its pins, and says so in the log.
//! - The build decides first: without the `tls-pinning` feature no pin is applied, and a
//!   managed pin is reported as not enforced by this version.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};

use super::issuer::Issuer;
use super::managed::{certificate_pins, CertificatePin, ManagedConfig, ManagedPolicy};

pub const FILE_NAME: &str = "tls-pins.json";
/// Most origins the file may name.
pub const MAX_ORIGINS: usize = 20;
/// Longest CA subject kept for display.
const MAX_SUBJECT: usize = 512;

/// Whether this build applies pins at all: off until the security review passes.
pub const BUILD_ALLOWS: bool = cfg!(feature = "tls-pinning");

/// One pin the person confirmed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredPin {
    pub pin: CertificatePin,
    /// The CA's subject, as shown when it was confirmed.
    pub subject: String,
    /// When it was confirmed, in ms since the epoch.
    pub pinned_at: u64,
}

/// The person's pins for one origin: 1 to 3.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredOrigin {
    pub origin: Issuer,
    pub pins: Vec<StoredPin>,
}

#[derive(Default, Serialize, Deserialize)]
struct File {
    origins: Vec<FileOrigin>,
    /// Servers whose capability read last said `tls_server_trust = off`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    off: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct FileOrigin {
    origin: String,
    pins: Vec<FilePin>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FilePin {
    pin: String,
    subject: String,
    pinned_at: u64,
}

pub struct PinStore {
    /// `None` when the app data folder is unknown: there are no pins, and none can be removed.
    path: Option<PathBuf>,
    /// One change to the file at a time.
    writing: Mutex<()>,
    /// What this run's capability reads said about each server being off; it stands even
    /// when the file could not be written.
    read_off: Mutex<HashMap<String, bool>>,
}

impl PinStore {
    pub fn new(path: Option<PathBuf>) -> Self {
        Self {
            path,
            writing: Mutex::new(()),
            read_off: Mutex::default(),
        }
    }

    /// Whether `origin` last said it has `tls_server_trust` off: no pin is offered or set
    /// for it until it says otherwise. An organization's pins are not affected.
    pub fn is_server_off(&self, origin: &Issuer) -> bool {
        self.servers_off().iter().any(|off| off == origin.as_str())
    }

    /// Every origin that last said it has `tls_server_trust` off.
    pub fn servers_off(&self) -> Vec<String> {
        let mut off = self.read_file().map(|file| file.off).unwrap_or_default();
        let read = self.read_off.lock().unwrap_or_else(PoisonError::into_inner);
        off.retain(|origin| !read.contains_key(origin));
        off.extend(
            read.iter()
                .filter(|(_, is_off)| **is_off)
                .map(|(origin, _)| origin.clone()),
        );
        off.sort();
        off
    }

    /// Remember what `origin`'s capability read said.
    pub fn set_server_off(&self, origin: &Issuer, is_off: bool) -> Result<(), String> {
        self.read_off
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(origin.as_str().to_string(), is_off);
        let _writing = self.lock();
        let mut file = self.read_file()?;
        if file.off.iter().any(|off| off == origin.as_str()) == is_off {
            return Ok(());
        }
        file.off.retain(|off| off != origin.as_str());
        if is_off {
            file.off.push(origin.as_str().to_string());
            let excess = file.off.len().saturating_sub(MAX_ORIGINS);
            file.off.drain(..excess);
        }
        self.write_file(&file)
            .map_err(|e| format!("{FILE_NAME} could not be written: {e}"))
    }

    fn lock(&self) -> MutexGuard<'_, ()> {
        self.writing.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Store the person's pin for an origin that has none. An origin keeps the pin it has
    /// until the person removes it, so nothing can widen a set behind them.
    pub fn add(&self, origin: &Issuer, pin: StoredPin) -> Result<(), String> {
        let _writing = self.lock();
        let mut origins = self.load()?;
        if origins.iter().any(|entry| entry.origin == *origin) {
            return Err(format!("{} is already pinned", origin.as_str()));
        }
        if origins.len() >= MAX_ORIGINS {
            return Err(format!("{MAX_ORIGINS} servers are pinned already"));
        }
        origins.push(StoredOrigin {
            origin: origin.clone(),
            pins: vec![pin],
        });
        self.save(&origins)
            .map_err(|e| format!("{FILE_NAME} could not be written: {e}"))
    }

    /// The person's pins. No file means none; a file that cannot be read or is not valid
    /// is an error, and the caller applies none of it.
    pub fn load(&self) -> Result<Vec<StoredOrigin>, String> {
        parse(self.read_file()?)
            .map_err(|problem| format!("{FILE_NAME} is not a valid pin list: {problem}"))
    }

    fn read_file(&self) -> Result<File, String> {
        let Some(path) = &self.path else {
            return Ok(File::default());
        };
        let raw = match fs::read(path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(File::default()),
            Err(e) => return Err(format!("{FILE_NAME} could not be read: {e}")),
        };
        serde_json::from_slice(&raw)
            .map_err(|e| format!("{FILE_NAME} is not a valid pin list: {e}"))
    }

    /// Remove every pin the person set for `origin`. Returns whether it had any.
    pub fn remove(&self, origin: &Issuer) -> Result<bool, String> {
        let _writing = self.lock();
        let mut origins = self.load()?;
        let before = origins.len();
        origins.retain(|entry| entry.origin != *origin);
        if origins.len() == before {
            return Ok(false);
        }
        self.save(&origins)
            .map_err(|e| format!("{FILE_NAME} could not be written: {e}"))?;
        Ok(true)
    }

    /// Write `origins`, keeping what else the file holds.
    fn save(&self, origins: &[StoredOrigin]) -> io::Result<()> {
        let off = self.read_file().map(|file| file.off).unwrap_or_default();
        self.write_file(&File {
            off,
            origins: origins
                .iter()
                .map(|entry| FileOrigin {
                    origin: entry.origin.as_str().to_string(),
                    pins: entry
                        .pins
                        .iter()
                        .map(|pin| FilePin {
                            pin: pin.pin.to_string(),
                            subject: pin.subject.clone(),
                            pinned_at: pin.pinned_at,
                        })
                        .collect(),
                })
                .collect(),
        })
    }

    /// Write `file`, through a temporary file renamed into place; an empty one is removed.
    fn write_file(&self, file: &File) -> io::Result<()> {
        let path = self
            .path
            .as_ref()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no app data directory"))?;
        if file.origins.is_empty() && file.off.is_empty() {
            return match fs::remove_file(path) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
                _ => Ok(()),
            };
        }
        let raw = serde_json::to_vec_pretty(file)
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

fn parse(file: File) -> Result<Vec<StoredOrigin>, String> {
    if file.origins.len() > MAX_ORIGINS {
        return Err(format!(
            "names {} servers; at most {MAX_ORIGINS}",
            file.origins.len()
        ));
    }
    let mut out: Vec<StoredOrigin> = Vec::new();
    for entry in file.origins {
        // Keyed as requests name the origin, so a pin can never miss its own requests.
        let origin = Issuer::parse(&entry.origin).map_err(|e| format!("a server address: {e}"))?;
        if out.iter().any(|seen| seen.origin == origin) {
            return Err(format!("names {} twice", origin.as_str()));
        }
        if entry.pins.is_empty() {
            return Err(format!("{} has no pin", origin.as_str()));
        }
        // One rule for pin sets: 1 to 3 distinct `sha256/` values, as the managed policy.
        let joined = entry
            .pins
            .iter()
            .map(|p| p.pin.as_str())
            .collect::<Vec<_>>()
            .join(";");
        let pins = certificate_pins(&joined).map_err(|e| format!("{}: {e}", origin.as_str()))?;
        let mut stored = Vec::new();
        for (pin, file_pin) in pins.into_iter().zip(entry.pins) {
            if file_pin.subject.chars().count() > MAX_SUBJECT {
                return Err(format!("{}: a CA subject is too long", origin.as_str()));
            }
            stored.push(StoredPin {
                pin,
                subject: file_pin.subject,
                pinned_at: file_pin.pinned_at,
            });
        }
        out.push(StoredOrigin {
            origin,
            pins: stored,
        });
    }
    Ok(out)
}

/// Who set an origin's pins.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PinSource {
    Organization,
    Person,
}

/// Pins to apply to one origin.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Applied {
    pub origin: Issuer,
    pub pins: Vec<CertificatePin>,
    pub source: PinSource,
}

/// What applies at start, and one log line per decision (origins and pin hashes only).
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Plan {
    pub applied: Vec<Applied>,
    pub log: Vec<String>,
    /// The organization set pins that this build does not enforce.
    pub organization_pin_not_enforced: bool,
}

fn pin_list(pins: &[CertificatePin]) -> String {
    pins.iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(", ")
}

/// The organization's pinned origin (as `Issuer::as_str` writes it) and pins, when its
/// policy sets any.
pub fn organization_pins(managed: &ManagedConfig) -> Option<(&str, &[CertificatePin])> {
    match managed {
        ManagedConfig::Set {
            policy:
                ManagedPolicy {
                    server: Some(server),
                    certificate_pins,
                    ..
                },
            ..
        } if !certificate_pins.is_empty() => Some((server.as_str(), certificate_pins.as_slice())),
        _ => None,
    }
}

/// Whether the organization's pins cover `origin`: the capability's `off` never lifts them.
pub fn organization_pins_origin(managed: &ManagedConfig, origin: &Issuer) -> bool {
    organization_pins(managed).is_some_and(|(pinned, _)| pinned == origin.as_str())
}

/// Whether the organization's policy lets the person set a pin. A policy that cannot be
/// used does not.
pub fn person_allowed(managed: &ManagedConfig) -> bool {
    match managed {
        ManagedConfig::Absent => true,
        ManagedConfig::Set { policy, .. } => policy.allow_user_certificate_trust,
        ManagedConfig::Invalid { .. } => false,
    }
}

/// The pins to apply. The build decides first; an administrator's pins for the managed
/// server win over the person's for that server; `AllowUserCertificateTrust = false` (or
/// a policy that cannot be used) applies none of the person's.
pub fn plan(
    build_allows: bool,
    managed: &ManagedConfig,
    stored: Result<Vec<StoredOrigin>, String>,
) -> Plan {
    let mut plan = Plan::default();
    let organization = organization_pins(managed);
    if let Some((origin, pins)) = organization {
        if build_allows {
            plan.log.push(format!(
                "TLS pins: {origin} pinned by the organization to {}",
                pin_list(pins)
            ));
            // The policy's origin was read through `Issuer::parse`, so it parses again.
            if let Ok(issuer) = Issuer::parse(origin) {
                plan.applied.push(Applied {
                    origin: issuer,
                    pins: pins.to_vec(),
                    source: PinSource::Organization,
                });
            }
        } else {
            plan.organization_pin_not_enforced = true;
            plan.log.push(format!(
                "TLS pins: the organization's pins for {origin} are not enforced: this version is built without certificate pinning"
            ));
        }
    }
    let stored = match stored {
        Ok(stored) => stored,
        Err(problem) => {
            plan.log.push(format!(
                "TLS pins: none of the person's pins applied: {problem}"
            ));
            return plan;
        }
    };
    if stored.is_empty() {
        return plan;
    }
    let person_allowed = person_allowed(managed);
    if !build_allows {
        plan.log.push(
            "TLS pins: the person's pins are not applied: this version is built without certificate pinning".into(),
        );
        return plan;
    }
    if !person_allowed {
        plan.log.push(
            "TLS pins: the person's pins are not applied: the organization's policy does not allow them".into(),
        );
        return plan;
    }
    for entry in stored {
        if organization.is_some_and(|(origin, _)| origin == entry.origin.as_str()) {
            plan.log.push(format!(
                "TLS pins: the person's pins for {} are not applied: the organization pins it",
                entry.origin.as_str()
            ));
            continue;
        }
        let pins: Vec<CertificatePin> = entry.pins.into_iter().map(|p| p.pin).collect();
        plan.log.push(format!(
            "TLS pins: {} pinned by the person to {}",
            entry.origin.as_str(),
            pin_list(&pins)
        ));
        plan.applied.push(Applied {
            origin: entry.origin,
            pins,
            source: PinSource::Person,
        });
    }
    plan
}

/// Whether a capability read says the server turned `tls_server_trust` off. Only the
/// literal `off` counts; a missing entry, another state or another shape changes nothing.
pub fn capability_off(read: &serde_json::Value) -> bool {
    read.pointer("/features/tls_server_trust/state")
        .and_then(serde_json::Value::as_str)
        == Some("off")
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
    use crate::auth::managed::ManagedPolicy;
    use serde_json::json;

    fn pin(n: u8) -> CertificatePin {
        CertificatePin([n; 32])
    }

    fn issuer(origin: &str) -> Issuer {
        Issuer::parse(origin).unwrap()
    }

    fn stored(origin: &str, pins: &[u8]) -> StoredOrigin {
        StoredOrigin {
            origin: issuer(origin),
            pins: pins
                .iter()
                .map(|n| StoredPin {
                    pin: pin(*n),
                    subject: format!("CN=CA {n}"),
                    pinned_at: 1_700_000_000_000,
                })
                .collect(),
        }
    }

    fn managed(server: Option<&str>, pins: &[u8], allow_user: bool) -> ManagedConfig {
        ManagedConfig::Set {
            source: "test",
            policy: ManagedPolicy {
                server: server.map(|s| issuer(s).as_str().to_string()),
                certificate_pins: pins.iter().map(|n| pin(*n)).collect(),
                allow_user_certificate_trust: allow_user,
                lock_server: false,
            },
        }
    }

    fn applied(plan: &Plan) -> Vec<(String, Vec<CertificatePin>, PinSource)> {
        plan.applied
            .iter()
            .map(|a| (a.origin.as_str().to_string(), a.pins.clone(), a.source))
            .collect()
    }

    const CORP: &str = "https://chat.corp.example";
    const OTHER: &str = "https://other.example:8443";

    #[test]
    fn the_file_round_trips_and_removing_the_last_origin_removes_it() {
        let store = PinStore::new(Some(test_path()));
        assert_eq!(store.load(), Ok(Vec::new()));
        let origins = vec![stored(CORP, &[1, 2]), stored(OTHER, &[3])];
        store.save(&origins).unwrap();
        assert_eq!(store.load(), Ok(origins));
        assert_eq!(store.remove(&issuer(CORP)), Ok(true));
        assert_eq!(store.remove(&issuer(CORP)), Ok(false));
        assert_eq!(store.load(), Ok(vec![stored(OTHER, &[3])]));
        assert_eq!(store.remove(&issuer(OTHER)), Ok(true));
        assert!(!store.path.as_ref().unwrap().exists());
    }

    #[test]
    fn a_stored_origin_is_keyed_as_requests_name_it() {
        let path = test_path();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let raw = json!({ "origins": [{
            "origin": "https://Chat.Corp.Example:443/",
            "pins": [{ "pin": pin(1).to_string(), "subject": "CN=CA", "pinnedAt": 1 }]
        }] });
        fs::write(&path, raw.to_string()).unwrap();
        let loaded = PinStore::new(Some(path)).load().unwrap();
        assert_eq!(loaded[0].origin.as_str(), CORP);
    }

    #[test]
    fn a_file_that_is_not_a_valid_pin_list_is_refused() {
        let entry = |origin: &str, pins: Vec<String>| {
            json!({ "origin": origin, "pins": pins.into_iter()
                .map(|p| json!({ "pin": p, "subject": "CN=CA", "pinnedAt": 1 }))
                .collect::<Vec<_>>() })
        };
        let p = |n: u8| pin(n).to_string();
        let too_many: Vec<_> = (0..=MAX_ORIGINS)
            .map(|n| entry(&format!("https://s{n}.example"), vec![p(1)]))
            .collect();
        let long = json!({ "origin": CORP, "pins": [{ "pin": p(1), "subject": "x".repeat(MAX_SUBJECT + 1), "pinnedAt": 1 }] });
        for (why, file) in [
            ("not json", json!("pins")),
            ("no pin", json!({ "origins": [entry(CORP, vec![])] })),
            (
                "four pins",
                json!({ "origins": [entry(CORP, vec![p(1), p(2), p(3), p(4)])] }),
            ),
            (
                "a duplicate pin",
                json!({ "origins": [entry(CORP, vec![p(1), p(1)])] }),
            ),
            (
                "curl's form",
                json!({ "origins": [entry(CORP, vec![format!("sha256//{}", &p(1)[7..])])] }),
            ),
            (
                "an http origin",
                json!({ "origins": [entry("http://chat.corp.example", vec![p(1)])] }),
            ),
            (
                "an origin twice",
                json!({ "origins": [entry(CORP, vec![p(1)]), entry("https://CHAT.corp.example", vec![p(2)])] }),
            ),
            ("too many origins", json!({ "origins": too_many })),
            ("a long subject", json!({ "origins": [long] })),
        ] {
            let path = test_path();
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, file.to_string()).unwrap();
            let store = PinStore::new(Some(path));
            assert!(store.load().is_err(), "{why}");
            assert!(
                store.remove(&issuer(CORP)).is_err(),
                "{why}: nothing is rewritten"
            );
        }
    }

    #[test]
    fn without_a_policy_the_persons_pins_apply() {
        let plan = plan(
            true,
            &ManagedConfig::Absent,
            Ok(vec![stored(CORP, &[1, 2])]),
        );
        assert_eq!(
            applied(&plan),
            vec![(CORP.into(), vec![pin(1), pin(2)], PinSource::Person)]
        );
        assert!(!plan.organization_pin_not_enforced);
        assert!(
            plan.log.iter().all(|line| !line.contains("CN=")),
            "no certificate text"
        );
    }

    #[test]
    fn the_organizations_pins_win_for_its_server_and_others_keep_the_persons() {
        let policy = managed(Some(CORP), &[9], true);
        let plan = plan(
            true,
            &policy,
            Ok(vec![stored(CORP, &[1]), stored(OTHER, &[2])]),
        );
        assert_eq!(
            applied(&plan),
            vec![
                (CORP.into(), vec![pin(9)], PinSource::Organization),
                (OTHER.into(), vec![pin(2)], PinSource::Person),
            ]
        );
        assert!(organization_pins_origin(&policy, &issuer(CORP)));
        assert!(!organization_pins_origin(&policy, &issuer(OTHER)));
    }

    #[test]
    fn a_policy_that_disallows_the_persons_pins_applies_none_of_them() {
        let plan_off = plan(false, &ManagedConfig::Absent, Ok(vec![stored(CORP, &[1])]));
        assert!(plan_off.applied.is_empty());
        let policy = managed(Some(CORP), &[9], false);
        let plan = plan(true, &policy, Ok(vec![stored(OTHER, &[2])]));
        assert_eq!(
            applied(&plan),
            vec![(CORP.into(), vec![pin(9)], PinSource::Organization)]
        );
        let invalid = ManagedConfig::Invalid {
            source: "test",
            problems: vec!["x".into()],
        };
        assert!(plan_for(&invalid).applied.is_empty());
        // A policy without pins still lets the person's apply when it allows them.
        assert_eq!(plan_for(&managed(Some(CORP), &[], true)).applied.len(), 1);
    }

    fn plan_for(managed: &ManagedConfig) -> Plan {
        plan(true, managed, Ok(vec![stored(OTHER, &[2])]))
    }

    #[test]
    fn a_build_without_pinning_applies_nothing_and_says_the_organizations_pin_is_not_enforced() {
        let policy = managed(Some(CORP), &[9], true);
        let plan = plan(false, &policy, Ok(vec![stored(OTHER, &[2])]));
        assert!(plan.applied.is_empty());
        assert!(plan.organization_pin_not_enforced);
        assert!(plan.log.iter().any(|line| line.contains("not enforced")));
        let without = super::plan(false, &managed(Some(CORP), &[], true), Ok(Vec::new()));
        assert!(!without.organization_pin_not_enforced);
    }

    #[test]
    fn an_unreadable_file_applies_none_of_the_persons_pins_but_keeps_the_organizations() {
        let policy = managed(Some(CORP), &[9], true);
        let plan = plan(
            true,
            &policy,
            Err("tls-pins.json is not a valid pin list".into()),
        );
        assert_eq!(
            applied(&plan),
            vec![(CORP.into(), vec![pin(9)], PinSource::Organization)]
        );
        assert!(plan
            .log
            .iter()
            .any(|line| line.contains("none of the person's")));
    }

    #[test]
    fn only_the_literal_off_turns_the_capability_off() {
        assert!(capability_off(
            &json!({ "features": { "tls_server_trust": { "state": "off" } } })
        ));
        for read in [
            json!({ "features": { "tls_server_trust": { "state": "on" } } }),
            json!({ "features": { "tls_server_trust": { "state": "unsupported" } } }),
            json!({ "features": { "tls_server_trust": "off" } }),
            json!({ "features": {} }),
            json!({}),
        ] {
            assert!(!capability_off(&read), "{read}");
        }
    }
}
