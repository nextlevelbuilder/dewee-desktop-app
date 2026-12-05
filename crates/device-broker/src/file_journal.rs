//! A [`StoreJournal`] in one local file: one JSON record per line, fsynced on every write.

use crate::journal::{JournalError, JournalRecord, LoadError, StoreJournal};
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

/// The store's journal in a local file. The host puts it where only the broker's user can
/// write, such as the app's data directory.
///
/// - **Append**: one line per record, then `fsync`. A crash mid-write leaves at most a cut
///   off last line; [`StoreJournal::load`] drops it and truncates the file to the last
///   whole record, so the next append starts on a clean line.
/// - **Corruption**: a whole line that is not a record, anywhere but a cut-off end, fails
///   the load as [`LoadError::Corrupt`]; nothing is read from that file.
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
}

#[derive(Debug, Default)]
struct State {
    /// The handle appends go through, opened on first use.
    append: Option<File>,
    /// A write failed; appends are refused until a replace succeeds.
    broken: bool,
}

impl FileJournal {
    /// The journal at `path`. Creates nothing until the first write; removes a temporary
    /// file a crash left behind.
    pub fn open(path: impl Into<PathBuf>) -> io::Result<Self> {
        let path = path.into();
        let mut temp = path.clone().into_os_string();
        temp.push(".tmp");
        let temp = PathBuf::from(temp);
        match std::fs::remove_file(&temp) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
        Ok(Self {
            path,
            temp,
            state: Mutex::new(State::default()),
        })
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        // The state stays valid when a writer panicked: `broken` is set before any write.
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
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
            let record = serde_json::from_slice(&chunk[..chunk.len() - 1])
                .map_err(|_| LoadError::Corrupt { line: index + 1 })?;
            records.push(record);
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
            let file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.path)
                .map_err(io_error)?;
            state.append = Some(file);
        }
        let Some(file) = state.append.as_mut() else {
            return Err(JournalError("no append handle".into()));
        };
        let written = file.write_all(&bytes).and_then(|()| file.sync_data());
        if let Err(e) = written {
            state.broken = true;
            state.append = None;
            return Err(io_error(e));
        }
        Ok(())
    }

    fn replace(&self, records: &[JournalRecord]) -> Result<(), JournalError> {
        let mut bytes = Vec::new();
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
            match self.path.parent() {
                Some(dir) if !dir.as_os_str().is_empty() => sync_dir(dir),
                _ => sync_dir(Path::new(".")),
            }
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
            keep_until_ms: None,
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

        let j = FileJournal::open(dir.journal()).unwrap();
        assert_eq!(j.load().unwrap(), [JournalRecord::Running, revoked("g-1")]);
        j.append(&stopped()).unwrap();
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
            b"\"running\"\n{\"revoked\":{\"grant_id\":\"bad id\",\"keep_until_ms\":9}}\n\"clean_shutdown\"\n",
        )
        .unwrap();
        let j = FileJournal::open(dir.journal()).unwrap();
        assert_eq!(j.load(), Err(LoadError::Corrupt { line: 2 }));
        // A whole last line that is not a record is corruption too, not a cut-off write.
        std::fs::write(dir.journal(), b"\"running\"\n{\"nope\":1}\n").unwrap();
        assert_eq!(j.load(), Err(LoadError::Corrupt { line: 2 }));
    }

    #[test]
    fn a_replace_swaps_the_whole_journal_and_appends_follow_it() {
        let dir = Dir::new("replace");
        let j = FileJournal::open(dir.journal()).unwrap();
        j.append(&JournalRecord::Running).unwrap();
        j.append(&revoked("g-1")).unwrap();
        j.replace(&[JournalRecord::Running, stopped()]).unwrap();
        j.append(&revoked("g-2")).unwrap();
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
        s.insert(grant(), &context()).unwrap();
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
