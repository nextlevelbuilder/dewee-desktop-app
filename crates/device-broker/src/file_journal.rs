//! A [`StoreJournal`] in one local file: one JSON record per line, fsynced on every write.

use crate::journal::{
    JournalError, JournalRecord, LoadError, StoreJournal, JOURNAL_FORMAT_VERSION,
    OLDEST_JOURNAL_FORMAT_VERSION,
};
use fs4::fs_std::FileExt as _;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

/// The store's journal in a local file. The host puts it where only the broker's user can
/// write, such as the app's data directory.
///
/// - **Format**: a first line naming the format version, `{"v":2}`, then one JSON record
///   per line. A journal naming another version fails the load as
///   [`LoadError::UnsupportedVersion`] (a newer broker's, or a version none writes, such as
///   0), and it is neither read nor written over. A first line that is not a version line is corruption.
/// - **Append**: one line per record, then `fsync`. A crash mid-write leaves at most a cut
///   off last line; [`StoreJournal::load`] drops it and truncates the file to the last
///   whole record, so the next append starts on a clean line.
/// - **Corruption**: a whole line that is not a record, anywhere but a cut-off end, fails
///   the load as [`LoadError::Corrupt`]; nothing is read from that file. Records are read
///   strictly: an unknown field, a repeated key or an array in place of a record's fields
///   is corruption. [`StoreJournal::set_aside_corrupt`] renames a corrupt file to
///   `<name>.corrupt-<time>`, keeping it for inspection.
/// - **One process at a time**: opening takes an exclusive OS lock on `<name>.lock`, held
///   until the journal is dropped. A second open of the same journal, from this process or
///   another, fails instead of writing over the first one's records. The lock file is
///   never removed, so it cannot be swapped under a holder.
/// - **Creation**: the first append creates the file and fsyncs its directory on Unix, so
///   the new file itself survives a crash.
/// - **Replace**: the records go to a temporary file next to the journal, which is fsynced
///   and renamed over it; on Unix the directory is fsynced too. A crash leaves either the
///   old journal or the new one. A temporary file left by a crash is removed when the
///   journal is opened.
/// - **After a failed write** the file may end in a partial line, so every later append
///   fails until a replace succeeds.
#[derive(Debug)]
pub struct FileJournal {
    path: PathBuf,
    temp: PathBuf,
    state: Mutex<State>,
    /// Holds the exclusive lock while the journal is open; closing it releases the lock.
    _lock: File,
}

#[derive(Debug, Default)]
struct State {
    /// The handle appends go through, opened on first use.
    append: Option<File>,
    /// A write failed; appends are refused until a replace succeeds.
    broken: bool,
}

impl FileJournal {
    /// The journal at `path`, locked against every other open of it. Creates only its
    /// lock file until the first write; removes a temporary file a crash left behind.
    ///
    /// Fails with [`io::ErrorKind::WouldBlock`] when the journal is already open, here or
    /// in another process, and with the OS error when the lock cannot be taken at all:
    /// the broker then does not run.
    pub fn open(path: impl Into<PathBuf>) -> io::Result<Self> {
        let path = path.into();
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(sibling(&path, ".lock"))?;
        if !lock.try_lock_exclusive()? {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "the journal is open in another process",
            ));
        }
        // Only under the lock: another holder may be replacing through it.
        let temp = sibling(&path, ".tmp");
        match std::fs::remove_file(&temp) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
        Ok(Self {
            path,
            temp,
            state: Mutex::new(State::default()),
            _lock: lock,
        })
    }

    fn sync_parent(&self) -> io::Result<()> {
        match self.path.parent() {
            Some(dir) if !dir.as_os_str().is_empty() => sync_dir(dir),
            _ => sync_dir(Path::new(".")),
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        // The state stays valid when a writer panicked: `broken` is set before any write.
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The format version this journal writes. It also reads every older one.
const VERSION: u64 = JOURNAL_FORMAT_VERSION;

/// The journal's first line.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Header {
    v: u64,
}

fn header() -> Vec<u8> {
    format!("{{\"v\":{VERSION}}}\n").into_bytes()
}

/// `path` with `suffix` added to its file name.
fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

fn line(record: &JournalRecord) -> Result<Vec<u8>, JournalError> {
    let mut bytes = serde_json::to_vec(record).map_err(|e| JournalError(e.to_string()))?;
    bytes.push(b'\n');
    Ok(bytes)
}

fn io_error(e: io::Error) -> JournalError {
    JournalError(e.to_string())
}

/// Makes a rename in `dir` durable.
#[cfg(unix)]
fn sync_dir(dir: &Path) -> io::Result<()> {
    File::open(dir)?.sync_all()
}

/// Windows has no directory handle to sync; the rename is durable once it returns.
#[cfg(not(unix))]
fn sync_dir(_dir: &Path) -> io::Result<()> {
    Ok(())
}

impl StoreJournal for FileJournal {
    fn load(&self) -> Result<Vec<JournalRecord>, LoadError> {
        let mut state = self.lock();
        let mut file = match OpenOptions::new().read(true).write(true).open(&self.path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(LoadError::Missing),
            Err(e) => return Err(LoadError::Io(e.to_string())),
        };
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)
            .map_err(|e| LoadError::Io(e.to_string()))?;
        let mut records = Vec::new();
        let mut whole = 0;
        for (index, chunk) in bytes.split_inclusive(|b| *b == b'\n').enumerate() {
            if chunk.last() != Some(&b'\n') {
                // The last line, cut off by a crash mid-write.
                break;
            }
            let body = &chunk[..chunk.len() - 1];
            let corrupt = LoadError::Corrupt { line: index + 1 };
            if index == 0 {
                let Header { v } =
                    dewee_device_protocol::strict::from_slice(body).map_err(|_| corrupt)?;
                // An older version holds only records this version also has. The store
                // rewrites the journal as soon as it opens it, in this version.
                if !(OLDEST_JOURNAL_FORMAT_VERSION..=VERSION).contains(&v) {
                    return Err(LoadError::UnsupportedVersion { version: v });
                }
            } else {
                records.push(dewee_device_protocol::strict::from_slice(body).map_err(|_| corrupt)?);
            }
            whole += chunk.len();
        }
        if whole < bytes.len() {
            // Drop the cut-off line, so the next append starts on a clean line.
            let whole = u64::try_from(whole).map_err(|e| LoadError::Io(e.to_string()))?;
            file.set_len(whole)
                .and_then(|()| file.sync_all())
                .map_err(|e| LoadError::Io(e.to_string()))?;
            state.append = None;
        }
        Ok(records)
    }

    fn append(&self, record: &JournalRecord) -> Result<(), JournalError> {
        let bytes = line(record)?;
        let mut state = self.lock();
        if state.broken {
            return Err(JournalError(
                "an earlier write failed; waiting for a replace".into(),
            ));
        }
        if state.append.is_none() {
            let file = match OpenOptions::new().append(true).open(&self.path) {
                Ok(file) => file,
                Err(e) if e.kind() == io::ErrorKind::NotFound => {
                    // The first write creates the file; its directory entry must be durable
                    // too.
                    let file = OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(&self.path)
                        .map_err(io_error)?;
                    self.sync_parent().map_err(io_error)?;
                    file
                }
                Err(e) => return Err(io_error(e)),
            };
            state.append = Some(file);
        }
        let Some(file) = state.append.as_mut() else {
            return Err(JournalError("no append handle".into()));
        };
        // A new or emptied file starts with its version line, in the same write.
        let written = file
            .metadata()
            .and_then(|m| {
                let bytes = if m.len() == 0 {
                    [header(), bytes].concat()
                } else {
                    bytes
                };
                file.write_all(&bytes)
            })
            .and_then(|()| file.sync_data());
        if let Err(e) = written {
            state.broken = true;
            state.append = None;
            return Err(io_error(e));
        }
        Ok(())
    }

    fn replace(&self, records: &[JournalRecord]) -> Result<(), JournalError> {
        let mut bytes = header();
        for record in records {
            bytes.extend(line(record)?);
        }
        let mut state = self.lock();
        // Windows cannot always rename over a file that is open.
        state.append = None;
        let written = (|| {
            let mut temp = File::create(&self.temp)?;
            temp.write_all(&bytes)?;
            temp.sync_all()?;
            drop(temp);
            std::fs::rename(&self.temp, &self.path)?;
            self.sync_parent()
        })();
        match written {
            Ok(()) => {
                state.broken = false;
                Ok(())
            }
            Err(e) => {
                // The old journal is intact unless the rename happened; either way it is
                // whole, but this run's state is not all in it.
                let _ = std::fs::remove_file(&self.temp);
                Err(io_error(e))
            }
        }
    }

    fn set_aside_corrupt(&self, now_ms: u64) -> Result<(), JournalError> {
        let mut state = self.lock();
        // Windows cannot always rename a file that is open.
        state.append = None;
        let base = format!(".corrupt-{now_ms}");
        let mut target = sibling(&self.path, &base);
        let mut n = 0u32;
        while target.exists() {
            n += 1;
            target = sibling(&self.path, &format!("{base}-{n}"));
        }
        match std::fs::rename(&self.path, &target) {
            Ok(()) => self.sync_parent().map_err(io_error),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(io_error(e)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::{LaneScope, PersistedLane};
    use dewee_device_protocol::{GrantId, SessionId};

    /// A fresh directory for one test, removed when it ends.
    struct Dir(PathBuf);

    impl Dir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("dewee-file-journal-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn journal(&self) -> PathBuf {
            self.0.join("store.journal")
        }
    }

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn revoked(id: &str) -> JournalRecord {
        JournalRecord::Revoked {
            grant_id: GrantId::new(id).unwrap(),
            keep_until_ms: 9,
        }
    }

    fn stopped() -> JournalRecord {
        JournalRecord::Lane {
            lane: LaneScope::Session(SessionId::new("sess-1").unwrap()),
            state: PersistedLane::Stopped,
            mark: 3,
        }
    }

    #[test]
    fn records_written_are_read_back_in_order() {
        let dir = Dir::new("order");
        let j = FileJournal::open(dir.journal()).unwrap();
        assert_eq!(j.load(), Err(LoadError::Missing));
        for r in [JournalRecord::Running, revoked("g-1"), stopped()] {
            j.append(&r).unwrap();
        }
        drop(j);
        let again = FileJournal::open(dir.journal()).unwrap();
        assert_eq!(
            again.load().unwrap(),
            [JournalRecord::Running, revoked("g-1"), stopped()]
        );
    }

    #[test]
    fn a_cut_off_last_line_is_dropped_and_the_next_append_follows_the_last_whole_record() {
        let dir = Dir::new("torn");
        let j = FileJournal::open(dir.journal()).unwrap();
        j.append(&JournalRecord::Running).unwrap();
        j.append(&revoked("g-1")).unwrap();
        // A crash in the middle of the next write.
        let mut file = OpenOptions::new().append(true).open(dir.journal()).unwrap();
        file.write_all(br#"{"revoked":{"grant_id":"g-"#).unwrap();
        drop(file);
        drop(j);

        let j = FileJournal::open(dir.journal()).unwrap();
        assert_eq!(j.load().unwrap(), [JournalRecord::Running, revoked("g-1")]);
        j.append(&stopped()).unwrap();
        drop(j);
        assert_eq!(
            FileJournal::open(dir.journal()).unwrap().load().unwrap(),
            [JournalRecord::Running, revoked("g-1"), stopped()]
        );
    }

    #[test]
    fn a_broken_line_before_the_end_fails_the_load() {
        let dir = Dir::new("corrupt");
        std::fs::write(
            dir.journal(),
            b"{\"v\":1}\n\"running\"\n{\"revoked\":{\"grant_id\":\"bad id\",\"keep_until_ms\":9}}\n\"clean_shutdown\"\n",
        )
        .unwrap();
        let j = FileJournal::open(dir.journal()).unwrap();
        assert_eq!(j.load(), Err(LoadError::Corrupt { line: 3 }));
        // A whole last line that is not a record is corruption too, not a cut-off write.
        std::fs::write(dir.journal(), b"{\"v\":1}\n\"running\"\n{\"nope\":1}\n").unwrap();
        assert_eq!(j.load(), Err(LoadError::Corrupt { line: 3 }));
    }

    #[test]
    fn records_are_read_strictly() {
        let dir = Dir::new("strict");
        let j = FileJournal::open(dir.journal()).unwrap();
        let bad: [&[u8]; 3] = [
            // An unknown field.
            br#"{"fenced":{"resource":"app:x","generation":1,"extra":0}}"#,
            // A repeated key.
            br#"{"fenced":{"resource":"app:x","generation":1,"generation":2}}"#,
            // An array in place of the record's fields.
            br#"{"fenced":["app:x",1]}"#,
        ];
        for line in bad {
            let mut bytes = b"{\"v\":1}\n\"running\"\n".to_vec();
            bytes.extend_from_slice(line);
            bytes.push(b'\n');
            std::fs::write(dir.journal(), &bytes).unwrap();
            assert_eq!(
                j.load(),
                Err(LoadError::Corrupt { line: 3 }),
                "{}",
                String::from_utf8_lossy(line)
            );
        }
    }

    #[test]
    fn the_journal_starts_with_its_format_version() {
        let dir = Dir::new("version");
        let j = FileJournal::open(dir.journal()).unwrap();
        j.append(&JournalRecord::Running).unwrap();
        j.append(&stopped()).unwrap();
        let bytes = std::fs::read(dir.journal()).unwrap();
        assert!(bytes.starts_with(b"{\"v\":2}\n\"running\"\n"));
        assert_eq!(bytes.iter().filter(|b| **b == b'\n').count(), 3);
        j.replace(&[JournalRecord::Running]).unwrap();
        assert_eq!(
            std::fs::read(dir.journal()).unwrap(),
            b"{\"v\":2}\n\"running\"\n"
        );
        // A journal an older broker wrote is read as it is.
        std::fs::write(dir.journal(), b"{\"v\":1}\n\"running\"\n").unwrap();
        assert_eq!(j.load().unwrap(), [JournalRecord::Running]);
        // A version line cut off by a crash is dropped, and the next write starts over.
        std::fs::write(dir.journal(), b"{\"v\"").unwrap();
        assert_eq!(j.load().unwrap(), []);
        j.append(&JournalRecord::Running).unwrap();
        assert_eq!(j.load().unwrap(), [JournalRecord::Running]);
    }

    #[test]
    fn a_journal_without_a_known_version_line_is_not_read() {
        let dir = Dir::new("unversioned");
        let j = FileJournal::open(dir.journal()).unwrap();
        // No version line: corruption at its first line.
        for first in [
            &b"\"running\"\n"[..],
            b"{\"v\":\"1\"}\n",
            b"{\"v\":1,\"w\":2}\n",
        ] {
            std::fs::write(dir.journal(), first).unwrap();
            assert_eq!(j.load(), Err(LoadError::Corrupt { line: 1 }));
        }
        // Another version: a newer broker's journal, or one no broker writes.
        for v in [3u64, 0] {
            std::fs::write(dir.journal(), format!("{{\"v\":{v}}}\n\"running\"\n")).unwrap();
            let e = j.load().unwrap_err();
            assert_eq!(e, LoadError::UnsupportedVersion { version: v });
            assert_eq!(
                e.to_string(),
                format!(
                    "journal format version {v} is not supported; this broker reads versions 1 to 2"
                )
            );
        }
    }

    #[test]
    fn a_store_does_not_open_or_write_over_a_newer_journal() {
        use crate::GrantStore;
        use std::sync::Arc;

        let dir = Dir::new("newer");
        let newer = b"{\"v\":3}\n{\"anything\":true}\n";
        std::fs::write(dir.journal(), newer).unwrap();
        let journal = Arc::new(FileJournal::open(dir.journal()).unwrap());
        assert!(GrantStore::open(journal, 42).is_err());
        assert_eq!(std::fs::read(dir.journal()).unwrap(), newer);
        assert!(!dir.0.join("store.journal.corrupt-42").exists());
    }

    #[test]
    fn a_journal_open_elsewhere_cannot_be_opened_again_until_it_is_closed() {
        let dir = Dir::new("lock");
        let first = FileJournal::open(dir.journal()).unwrap();
        first.append(&JournalRecord::Running).unwrap();
        let second = FileJournal::open(dir.journal()).unwrap_err();
        assert_eq!(second.kind(), io::ErrorKind::WouldBlock);
        // The refused open left the holder's journal alone.
        assert_eq!(first.load().unwrap(), [JournalRecord::Running]);
        drop(first);
        let again = FileJournal::open(dir.journal()).unwrap();
        assert_eq!(again.load().unwrap(), [JournalRecord::Running]);
    }

    #[test]
    fn a_corrupt_journal_is_kept_aside_unchanged() {
        let dir = Dir::new("aside");
        let corrupt = b"{\"v\":1}\n\"running\"\n{\"nope\":1}\n\"clean_shutdown\"\n";
        std::fs::write(dir.journal(), corrupt).unwrap();
        let j = FileJournal::open(dir.journal()).unwrap();
        assert_eq!(j.load(), Err(LoadError::Corrupt { line: 3 }));
        j.set_aside_corrupt(42).unwrap();
        let aside = dir.0.join("store.journal.corrupt-42");
        assert_eq!(std::fs::read(&aside).unwrap(), corrupt);
        assert_eq!(j.load(), Err(LoadError::Missing));
        // A second one at the same time does not overwrite the first.
        std::fs::write(dir.journal(), b"x\n").unwrap();
        j.set_aside_corrupt(42).unwrap();
        assert_eq!(std::fs::read(&aside).unwrap(), corrupt);
        assert_eq!(
            std::fs::read(dir.0.join("store.journal.corrupt-42-1")).unwrap(),
            b"x\n"
        );
    }

    #[test]
    fn a_replace_swaps_the_whole_journal_and_appends_follow_it() {
        let dir = Dir::new("replace");
        let j = FileJournal::open(dir.journal()).unwrap();
        j.append(&JournalRecord::Running).unwrap();
        j.append(&revoked("g-1")).unwrap();
        j.replace(&[JournalRecord::Running, stopped()]).unwrap();
        j.append(&revoked("g-2")).unwrap();
        drop(j);
        assert_eq!(
            FileJournal::open(dir.journal()).unwrap().load().unwrap(),
            [JournalRecord::Running, stopped(), revoked("g-2")]
        );
        assert!(!dir.journal().with_extension("journal.tmp").exists());
    }

    #[test]
    fn a_temporary_file_left_by_a_crash_is_removed_and_the_old_journal_kept() {
        let dir = Dir::new("stale");
        let j = FileJournal::open(dir.journal()).unwrap();
        j.append(&JournalRecord::Running).unwrap();
        let temp = dir.0.join("store.journal.tmp");
        std::fs::write(&temp, b"\"clean_shutdown\"\n").unwrap();
        drop(j);
        let j = FileJournal::open(dir.journal()).unwrap();
        assert!(!temp.exists());
        assert_eq!(j.load().unwrap(), [JournalRecord::Running]);
    }

    #[test]
    fn appends_after_a_failed_write_are_refused_until_a_replace() {
        let dir = Dir::new("broken");
        let j = FileJournal::open(dir.journal()).unwrap();
        j.append(&JournalRecord::Running).unwrap();
        j.lock().broken = true;
        assert!(j.append(&revoked("g-1")).is_err());
        j.replace(&[JournalRecord::Running]).unwrap();
        j.append(&revoked("g-2")).unwrap();
        assert_eq!(j.load().unwrap(), [JournalRecord::Running, revoked("g-2")]);
    }

    #[test]
    fn a_store_survives_a_restart_on_a_file() {
        use crate::fixtures::{command, context, grant, NOW};
        use crate::{GrantStore, LaneState, LoadOutcome};
        use std::sync::Arc;

        let dir = Dir::new("store");
        let clean = FileJournal::open(dir.journal()).unwrap();
        clean
            .replace(&[JournalRecord::Running, JournalRecord::CleanShutdown])
            .unwrap();
        let (mut s, outcome) = GrantStore::open(Arc::new(clean), NOW).unwrap();
        assert_eq!(outcome, LoadOutcome::Clean);
        s.insert_fresh(grant(), &context()).unwrap();
        s.session_lane(&command().session_id).unwrap().stop();
        s.revoke(&GrantId::new("g-gone").unwrap());
        s.shutdown(NOW).unwrap();
        drop(s);

        let journal = Arc::new(FileJournal::open(dir.journal()).unwrap());
        let (s, outcome) = GrantStore::open(journal, NOW).unwrap();
        assert_eq!(outcome, LoadOutcome::Clean);
        assert_eq!(
            s.session_lane(&command().session_id).unwrap().state(),
            LaneState::Stopped
        );
    }
}
