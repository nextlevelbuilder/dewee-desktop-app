//! The store's write-ahead journal: the records that let a [`crate::GrantStore`] survive a
//! restart, and the trait a host implements to keep them durably.
//!
//! This module performs no I/O. With the `file-journal` feature, `FileJournal` keeps the
//! records in a local file.

use crate::folders::{FolderId, FolderOwner, PickedFolder};
use crate::grants::ConsentScope;
use dewee_device_protocol::{AgentId, CommandId, GrantId, ResourceRef, SessionId};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// The scope of one stop lane.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LaneScope {
    /// The whole device.
    Device,
    /// One agent session.
    Session(SessionId),
    /// One agent.
    Agent(AgentId),
    /// One resource.
    Resource(ResourceRef),
}

/// Where a persisted lane stands. A running lane is recorded only to undo an earlier
/// pause, stop or reopen.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PersistedLane {
    /// Running again, after a resume or a consented reopen.
    Running,
    /// Paused until a trusted local resume.
    Paused,
    /// Stopped.
    Stopped,
}

/// One journal record. Replaying the records in order rebuilds the store's durable state.
///
/// Encoded externally tagged (`"running"`, `{"revoked": {...}}`), which serde reads
/// without buffering, so an unknown field is refused.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum JournalRecord {
    /// A run opened the journal. Without a later [`JournalRecord::CleanShutdown`], the
    /// run ended without shutting down cleanly, and the next load is unclean.
    Running,
    /// The run shut down cleanly; everything it changed is recorded above.
    CleanShutdown,
    /// The newest stop mark of the process, so marks after a restart are later.
    StopClock {
        /// The newest stop mark.
        mark: u64,
    },
    /// The person consented, on this device, to a grant no broader than `scope`.
    Consent {
        /// The consent id the device's grant creation carries.
        consent_id: String,
        /// What was consented to.
        scope: ConsentScope,
        /// The stop mark when it was minted: a lane stopped after it refuses its grant.
        minted_at: u64,
        /// Broker time after which it can no longer be used.
        expires_at_ms: u64,
    },
    /// A consent was used by a grant, which is the only grant it opens. It is kept until
    /// that grant expires, so the Gateway can send the grant again after a restart, with
    /// the same expiry and never a later one.
    ConsentUsed {
        /// The consent.
        consent_id: String,
        /// The grant it opened.
        grant_id: GrantId,
        /// When that grant expires, as it was first accepted.
        grant_expires_at_ms: u64,
    },
    /// Every approval expiring at or before `at_or_before_ms` is refused, after an unclean
    /// load lost the record of which approvals were used.
    ApprovalsRefusedUntil {
        /// Approvals expiring at or before this broker time are refused.
        at_or_before_ms: u64,
    },
    /// A grant id was revoked. It stays revoked until `keep_until_ms`, after which a grant
    /// with that id has expired anyway.
    Revoked {
        /// The grant id.
        grant_id: GrantId,
        /// Broker time it may be forgotten. `u64::MAX` when the grant was not held, so its
        /// expiry is unknown: the store then keeps it for the longest grant lifetime from
        /// the next time it sees.
        keep_until_ms: u64,
    },
    /// A resource's lease generation.
    Fenced {
        /// The resource.
        resource: ResourceRef,
        /// Its current generation.
        generation: u64,
    },
    /// A lane changed state.
    Lane {
        /// Which lane.
        lane: LaneScope,
        /// Its new state.
        state: PersistedLane,
        /// The mark of its latest stop; 0 if it never stopped.
        mark: u64,
    },
    /// An approval was used for a command.
    ApprovalUsed {
        /// The command it answered.
        command_id: CommandId,
        /// When the approval expires.
        expires_at_ms: u64,
    },
    /// The newest broker time the approval checks have seen, so a clock that steps back
    /// after a restart cannot bring an approval back.
    ApprovalClock {
        /// The newest time seen.
        latest_ms: u64,
    },
    /// The person picked a folder in the consent window, and the broker named it. The path
    /// stays on this device. Since format version 2.
    Folder {
        /// The id the folder's resource names.
        folder_id: FolderId,
        /// The person it was picked for.
        owner: FolderOwner,
        /// The folder.
        folder: PickedFolder,
    },
    /// A folder was dropped from the registry to make room. Since format version 2.
    FolderForgotten {
        /// The folder dropped.
        folder_id: FolderId,
    },
}

/// The journal format version this broker writes. It reads this version and every earlier
/// one, back to 1: each version only adds records. Version 2 added the folder registry
/// ([`JournalRecord::Folder`], [`JournalRecord::FolderForgotten`]), so a broker that knows
/// only version 1 refuses a journal that may hold them, instead of reading them as
/// corruption and setting its stops aside.
pub const JOURNAL_FORMAT_VERSION: u64 = 2;

/// The oldest journal format version this broker reads.
pub const OLDEST_JOURNAL_FORMAT_VERSION: u64 = 1;

/// Why a journal could not be read.
///
/// A host shows [`LoadError::UnsupportedVersion`] apart from the others: the journal is
/// intact but this Dewee cannot read it, so the person is asked to update Dewee rather than
/// told it is damaged, and the journal must not be deleted.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum LoadError {
    /// There is no journal: the first run, or it was deleted.
    Missing,
    /// A record before the last one could not be read: line `line`, counting from 1.
    Corrupt {
        /// The first unreadable line.
        line: usize,
    },
    /// The journal could not be read.
    Io(String),
    /// The journal names a format version other than the one this broker reads: one
    /// written by a newer broker, or a version no broker writes, such as 0. It is neither
    /// read nor written over.
    UnsupportedVersion {
        /// The version the journal names.
        version: u64,
    },
}

impl fmt::Display for LoadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Missing => f.write_str("no journal"),
            Self::Corrupt { line } => write!(f, "journal corrupt at line {line}"),
            Self::Io(e) => write!(f, "journal unreadable: {e}"),
            Self::UnsupportedVersion { version } => {
                write!(
                    f,
                    "journal format version {version} is not supported; this broker reads versions {} to {}",
                    OLDEST_JOURNAL_FORMAT_VERSION, JOURNAL_FORMAT_VERSION
                )
            }
        }
    }
}

impl std::error::Error for LoadError {}

/// A journal write that did not become durable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JournalError(pub String);

impl fmt::Display for JournalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "journal write failed: {}", self.0)
    }
}

impl std::error::Error for JournalError {}

/// Durable storage for the store's records. Every method returns only once its change is
/// durable (for a file, fsynced), or fails.
pub trait StoreJournal: Send + Sync + fmt::Debug {
    /// Every record, in order. A last record cut off by a crash mid-write is dropped, and
    /// the next append writes after the last whole record.
    fn load(&self) -> Result<Vec<JournalRecord>, LoadError>;
    /// Appends one record.
    fn append(&self, record: &JournalRecord) -> Result<(), JournalError>;
    /// Replaces every record with `records` in one step: after a crash, either the old
    /// records or the new ones are there, never a mix.
    fn replace(&self, records: &[JournalRecord]) -> Result<(), JournalError>;
    /// Keeps a journal that [`StoreJournal::load`] found corrupt aside, unread and
    /// unchanged, so it can be inspected, before the store writes a new one in its place.
    /// `now_ms` names the copy. Fails if it could not be kept; the store then does not
    /// open.
    fn set_aside_corrupt(&self, now_ms: u64) -> Result<(), JournalError>;
}

/// How the store's durable state was loaded. The host logs anything but `Clean`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LoadOutcome {
    /// The previous run shut down cleanly and its journal was read whole.
    Clean,
    /// There was no journal. Treated as unclean.
    Missing,
    /// The journal was corrupt. Treated as unclean.
    Corrupt(LoadError),
    /// The previous run did not shut down cleanly; a stop it made may be missing.
    NotShutDownCleanly,
    /// The device was stopped. The device lane runs again in the new store, but, as after
    /// an unclean restart, every consent is forgotten, so only grants the person consents
    /// to again are accepted. Treated as unclean.
    DeviceStopped,
}

impl LoadOutcome {
    /// True unless the load was clean. An unclean load forgets every consent, so no grant
    /// from before it is accepted until the person consents again, and refuses every
    /// approval that could have been used before it.
    pub fn is_unclean(&self) -> bool {
        *self != Self::Clean
    }
}

/// The journal as the store and its lanes share it. A write that fails poisons it: the
/// store then refuses every command with `broker_state_unavailable` until a compaction
/// succeeds.
///
/// Every write runs under one lock, and a record that describes live state is built under
/// it too, so the order of records in the journal is the order of the changes they
/// describe: a record read before a change is never written after that change's record,
/// and a compaction cannot erase a record written while it ran.
#[derive(Debug)]
pub(crate) struct JournalLink {
    journal: Arc<dyn StoreJournal>,
    poisoned: AtomicBool,
    writing: Mutex<()>,
}

impl JournalLink {
    pub(crate) fn new(journal: Arc<dyn StoreJournal>) -> Self {
        Self {
            journal,
            poisoned: AtomicBool::new(false),
            writing: Mutex::new(()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
        // The lock guards no data; a panic while holding it leaves nothing half written.
        self.writing.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Appends the record `build` returns, built under the write lock, and poisons the
    /// link if it does not become durable.
    pub(crate) fn append_with(
        &self,
        build: impl FnOnce() -> JournalRecord,
    ) -> Result<(), JournalError> {
        let _writing = self.lock();
        let result = self.journal.append(&build());
        if result.is_err() {
            self.poisoned.store(true, Ordering::SeqCst);
        }
        result
    }

    /// Appends `record`, poisoning the link if it does not become durable.
    pub(crate) fn append(&self, record: &JournalRecord) -> Result<(), JournalError> {
        self.append_with(|| record.clone())
    }

    /// Replaces every record with the ones `build` returns, built under the write lock.
    /// Success clears the poison; failure sets it.
    pub(crate) fn replace_with(
        &self,
        build: impl FnOnce() -> Vec<JournalRecord>,
    ) -> Result<(), JournalError> {
        let _writing = self.lock();
        let result = self.journal.replace(&build());
        self.poisoned.store(result.is_err(), Ordering::SeqCst);
        result
    }

    /// Appends `record` only if no write has failed since the last successful replace, so
    /// a journal with a hole is never marked as shut down cleanly.
    pub(crate) fn append_if_whole(&self, record: &JournalRecord) -> Result<(), JournalError> {
        let _writing = self.lock();
        if self.poisoned() {
            return Err(JournalError("an earlier write failed".into()));
        }
        let result = self.journal.append(record);
        if result.is_err() {
            self.poisoned.store(true, Ordering::SeqCst);
        }
        result
    }

    pub(crate) fn load(&self) -> Result<Vec<JournalRecord>, LoadError> {
        self.journal.load()
    }

    pub(crate) fn set_aside_corrupt(&self, now_ms: u64) -> Result<(), JournalError> {
        let _writing = self.lock();
        self.journal.set_aside_corrupt(now_ms)
    }

    pub(crate) fn poisoned(&self) -> bool {
        self.poisoned.load(Ordering::SeqCst)
    }
}

/// A journal in memory, for tests and for a host's own tests. It can be told to fail
/// writes, and to drop the records written after a point to model a crash.
#[derive(Debug, Default)]
pub struct MemoryJournal {
    state: Mutex<MemoryState>,
}

#[derive(Debug, Default)]
struct MemoryState {
    records: Option<Vec<JournalRecord>>,
    fail_writes: bool,
    fail_loads: bool,
    corrupt_at: Option<usize>,
    set_aside: Vec<(u64, Vec<JournalRecord>)>,
}

impl MemoryJournal {
    /// An empty journal: loading it reports [`LoadError::Missing`] until a write.
    pub fn new() -> Self {
        Self::default()
    }

    /// Makes every later write fail (`true`) or succeed again (`false`).
    pub fn fail_writes(&self, fail: bool) {
        self.lock().fail_writes = fail;
    }

    /// Makes the next loads report line `line` corrupt, until a replace.
    pub fn corrupt_at(&self, line: usize) {
        self.lock().corrupt_at = Some(line);
    }

    /// Makes every later load fail to read (`true`), as a transient I/O error would, or
    /// read again (`false`).
    pub fn fail_loads(&self, fail: bool) {
        self.lock().fail_loads = fail;
    }

    /// The corrupt journals set aside so far, each with the time that names it.
    pub fn set_aside(&self) -> Vec<(u64, Vec<JournalRecord>)> {
        self.lock().set_aside.clone()
    }

    /// The records written so far.
    pub fn records(&self) -> Vec<JournalRecord> {
        self.lock().records.clone().unwrap_or_default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, MemoryState> {
        // A test that panicked while holding the lock leaves valid data behind.
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl StoreJournal for MemoryJournal {
    fn load(&self) -> Result<Vec<JournalRecord>, LoadError> {
        let s = self.lock();
        if s.fail_loads {
            return Err(LoadError::Io("injected failure".into()));
        }
        if let Some(line) = s.corrupt_at {
            return Err(LoadError::Corrupt { line });
        }
        s.records.clone().ok_or(LoadError::Missing)
    }

    fn append(&self, record: &JournalRecord) -> Result<(), JournalError> {
        let mut s = self.lock();
        if s.fail_writes {
            return Err(JournalError("injected failure".into()));
        }
        s.records.get_or_insert_with(Vec::new).push(record.clone());
        Ok(())
    }

    fn replace(&self, records: &[JournalRecord]) -> Result<(), JournalError> {
        let mut s = self.lock();
        if s.fail_writes {
            return Err(JournalError("injected failure".into()));
        }
        s.records = Some(records.to_vec());
        s.corrupt_at = None;
        Ok(())
    }

    fn set_aside_corrupt(&self, now_ms: u64) -> Result<(), JournalError> {
        let mut s = self.lock();
        if s.fail_writes {
            return Err(JournalError("injected failure".into()));
        }
        let records = s.records.take().unwrap_or_default();
        s.set_aside.push((now_ms, records));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_round_trip_as_tagged_json() {
        let records = [
            JournalRecord::Running,
            JournalRecord::Revoked {
                grant_id: GrantId::new("grant-1").unwrap(),
                keep_until_ms: 9,
            },
            JournalRecord::Lane {
                lane: LaneScope::Session(SessionId::new("sess-1").unwrap()),
                state: PersistedLane::Stopped,
                mark: 3,
            },
            JournalRecord::Lane {
                lane: LaneScope::Device,
                state: PersistedLane::Paused,
                mark: 0,
            },
            JournalRecord::ApprovalUsed {
                command_id: CommandId::new("cmd-1").unwrap(),
                expires_at_ms: 7,
            },
        ];
        for r in records {
            let line = serde_json::to_string(&r).unwrap();
            assert!(!line.contains('\n'), "{line}");
            assert_eq!(serde_json::from_str::<JournalRecord>(&line).unwrap(), r);
        }
        let revoked = serde_json::to_string(&JournalRecord::Revoked {
            grant_id: GrantId::new("grant-1").unwrap(),
            keep_until_ms: 9,
        })
        .unwrap();
        assert_eq!(
            revoked,
            r#"{"revoked":{"grant_id":"grant-1","keep_until_ms":9}}"#
        );
    }

    #[test]
    fn a_record_with_an_invalid_id_or_an_unknown_field_is_unreadable() {
        for bad in [
            r#"{"revoked":{"grant_id":"bad id","keep_until_ms":9}}"#,
            r#"{"revoked":{"grant_id":"grant-1","keep_until_ms":9,"extra":1}}"#,
            r#"{"running":1}"#,
            r#""unknown""#,
            r#"{"lane":{"lane":{"session":"sess-1"},"state":"stopped","mark":[3]}}"#,
        ] {
            assert!(serde_json::from_str::<JournalRecord>(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_failed_write_poisons_the_link_until_a_replace_succeeds() {
        let journal = Arc::new(MemoryJournal::new());
        let link = JournalLink::new(journal.clone());
        assert!(link.append(&JournalRecord::Running).is_ok());
        journal.fail_writes(true);
        assert!(link.append(&JournalRecord::Running).is_err());
        assert!(link.poisoned());
        assert!(link.replace_with(Vec::new).is_err());
        assert!(link.poisoned());
        journal.fail_writes(false);
        assert!(link.replace_with(|| vec![JournalRecord::Running]).is_ok());
        assert!(!link.poisoned());
        assert_eq!(journal.records(), [JournalRecord::Running]);
    }

    #[test]
    fn a_clean_shutdown_is_never_marked_on_a_journal_with_a_hole() {
        let journal = Arc::new(MemoryJournal::new());
        let link = JournalLink::new(journal.clone());
        journal.fail_writes(true);
        assert!(link.append(&JournalRecord::Running).is_err());
        journal.fail_writes(false);
        assert!(link.append_if_whole(&JournalRecord::CleanShutdown).is_err());
        assert!(journal.records().is_empty());
        link.replace_with(|| vec![JournalRecord::Running]).unwrap();
        link.append_if_whole(&JournalRecord::CleanShutdown).unwrap();
        assert_eq!(
            journal.records(),
            [JournalRecord::Running, JournalRecord::CleanShutdown]
        );
    }
}
