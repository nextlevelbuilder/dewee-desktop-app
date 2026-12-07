//! One folder the person picked, reached only through a directory handle opened once.
//!
//! Every operation starts from that handle and opens one path component at a time
//! without following links (`O_NOFOLLOW` on Unix, `FILE_FLAG_OPEN_REPARSE_POINT` on
//! Windows, through cap-std), and works on the handles it opened, never on a path string
//! resolved again. A link or reparse point at any component is refused as outside the
//! folder, never followed, even when it points inside. Before every operation the
//! folder's own path is checked to still name the directory the handle holds, so a folder
//! replaced or moved after the grant is refused too.

use cap_fs_ext::{DirExt, FollowSymlinks, MetadataExt, OpenOptionsFollowExt};
use cap_std::ambient_authority;
use cap_std::fs::{Dir, File, Metadata, OpenOptions};
use dewee_desktop_control::{EntryKind, FolderEntry, Permission, ProviderError, WriteMode};
use dewee_device_broker::FolderIdentity;
use dewee_device_protocol::{
    is_disguising_char, is_file_entry_name, validate_file_path, MAX_FILE_BYTES,
    MAX_FILE_LIST_ENTRIES,
};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// What `files.list` found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Listing {
    /// The entries, sorted by name.
    pub entries: Vec<FolderEntry>,
    /// True when the directory has entries not listed: more than
    /// [`MAX_FILE_LIST_ENTRIES`], or names a path cannot carry (not UTF-8, or not one valid
    /// path component).
    pub truncated: bool,
}

/// What `files.read` found.
#[derive(Clone, PartialEq, Eq)]
pub struct FileRead {
    /// The bytes read.
    pub content: Vec<u8>,
    /// The file's size when it was opened.
    pub size_bytes: u64,
    /// True when the file continues after `content`.
    pub truncated: bool,
}

/// An open folder.
#[derive(Debug)]
pub struct FolderRoot {
    dir: Dir,
    /// The folder's own path, kept only to check that it still names `dir`.
    path: PathBuf,
    identity: FolderIdentity,
}

/// The longest label shown for a folder, in characters.
const MAX_LABEL_CHARS: usize = dewee_device_broker::MAX_FOLDER_LABEL_CHARS;

fn identity(meta: &Metadata) -> FolderIdentity {
    let created_ns = meta
        .created()
        .ok()
        .and_then(|t| t.into_std().duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| u64::try_from(d.as_nanos()).unwrap_or(u64::MAX));
    FolderIdentity {
        dev: MetadataExt::dev(meta),
        ino: MetadataExt::ino(meta),
        created_ns,
    }
}

/// OS error numbers for content the volume cannot hold: no space left, the quota spent,
/// or a file larger than the file system allows. `io::ErrorKind::StorageFull` and
/// `FileTooLarge` are newer than the workspace's minimum Rust, so the numbers are matched.
#[cfg(target_os = "linux")]
const NO_ROOM: [i32; 3] = [28, 27, 122]; // ENOSPC, EFBIG, EDQUOT
#[cfg(all(unix, not(target_os = "linux")))]
const NO_ROOM: [i32; 3] = [28, 27, 69]; // ENOSPC, EFBIG, EDQUOT (BSD and macOS)
#[cfg(windows)]
const NO_ROOM: [i32; 3] = [112, 39, 223]; // DISK_FULL, HANDLE_DISK_FULL, FILE_TOO_LARGE
#[cfg(not(any(unix, windows)))]
const NO_ROOM: [i32; 0] = [];

/// An I/O error as a provider error that changed nothing.
fn io_refusal(e: &io::Error) -> ProviderError {
    if e.raw_os_error().is_some_and(|n| NO_ROOM.contains(&n)) {
        return ProviderError::FileTooLarge;
    }
    match e.kind() {
        io::ErrorKind::NotFound => ProviderError::PathNotFound,
        io::ErrorKind::PermissionDenied => {
            ProviderError::OsPermissionMissing(Permission::FileAccess)
        }
        _ => ProviderError::FileFailed,
    }
}

/// True for a name Windows cannot hold as an ordinary entry of a folder: a device name
/// (`CON`, `NUL`, `COM1`, with or without an extension), a name ending in a dot or a space,
/// and a name with `:` (an alternate data stream) or a character Windows reserves.
#[cfg(windows)]
fn refused_here(name: &str) -> bool {
    const DEVICES: [&str; 4] = ["CON", "PRN", "AUX", "NUL"];
    let stem = name.split('.').next().unwrap_or("").trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    let numbered = |prefix: &str| {
        upper
            .strip_prefix(prefix)
            .is_some_and(|n| n.len() == 1 && n.as_bytes()[0].is_ascii_digit())
            || upper
                .strip_prefix(prefix)
                .is_some_and(|n| matches!(n, "¹" | "²" | "³"))
    };
    DEVICES.contains(&upper.as_str())
        || numbered("COM")
        || numbered("LPT")
        || name.ends_with('.')
        || name.ends_with(' ')
        || name.contains([':', '*', '?', '"', '<', '>', '|'])
}

#[cfg(not(windows))]
fn refused_here(_name: &str) -> bool {
    false
}

/// The label of a folder: its own name as one line of plain text, at most
/// [`MAX_LABEL_CHARS`] characters.
pub fn folder_label(path: &Path) -> String {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let cleaned: String = name
        .chars()
        .map(|c| if c.is_whitespace() { ' ' } else { c })
        .filter(|c| !is_disguising_char(*c))
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut label: String = collapsed.chars().take(MAX_LABEL_CHARS).collect();
    if collapsed.chars().count() > MAX_LABEL_CHARS {
        label = label.chars().take(MAX_LABEL_CHARS - 1).collect();
        label = label.trim_end().to_string();
        label.push('…');
    }
    if label.is_empty() {
        "Folder".to_string()
    } else {
        label
    }
}

/// Checks `path` again, as the action table did, so a path that would leave the folder
/// never reaches a file system call even if a caller skipped the table. Any refusal is
/// [`ProviderError::OutsideFolder`].
fn checked(path: &str, root: bool) -> Result<&str, ProviderError> {
    validate_file_path(path, root)
        .map(|()| path)
        .map_err(|_| ProviderError::OutsideFolder)
}

/// Splits a validated relative path into its components; `""` is the root.
fn components(path: &str) -> Vec<&str> {
    if path.is_empty() {
        Vec::new()
    } else {
        path.split('/').collect()
    }
}

/// Opens the directory `name` directly inside `dir`, never following a link. A link or
/// reparse point there is outside the folder; a missing entry is `path_not_found`; an
/// entry that is not a directory is reported as [`ProviderError::NotAFile`] for the
/// caller to reword.
fn open_child_dir(dir: &Dir, name: &str) -> Result<Dir, ProviderError> {
    if refused_here(name) {
        return Err(ProviderError::OutsideFolder);
    }
    match dir.open_dir_nofollow(name) {
        Ok(child) => Ok(child),
        Err(e) => Err(classify(dir, name, &e)),
    }
}

/// Why opening `name` in `dir` failed, from what is there now, without following it.
fn classify(dir: &Dir, name: &str, e: &io::Error) -> ProviderError {
    match dir.symlink_metadata(name) {
        Ok(meta) if meta.file_type().is_symlink() => ProviderError::OutsideFolder,
        Ok(meta) if !meta.is_dir() => ProviderError::NotAFile,
        Ok(_) => io_refusal(e),
        Err(lookup) => io_refusal(&lookup),
    }
}

impl FolderRoot {
    /// Opens the folder at the absolute `path`. The folder itself must not be a link and
    /// must be a directory; the root of a file system is refused, as it has no folder of
    /// its own to check. When `expected` is given, the directory must be that one, else
    /// [`ProviderError::OutsideFolder`].
    pub fn open(path: &Path, expected: Option<FolderIdentity>) -> Result<Self, ProviderError> {
        if !path.is_absolute() {
            return Err(ProviderError::OutsideFolder);
        }
        let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
            return Err(ProviderError::OutsideFolder);
        };
        let parent =
            Dir::open_ambient_dir(parent, ambient_authority()).map_err(|e| io_refusal(&e))?;
        let dir = match parent.open_dir_nofollow(name) {
            Ok(dir) => dir,
            Err(e) => {
                return Err(match parent.symlink_metadata(name) {
                    Ok(meta) if meta.file_type().is_symlink() => ProviderError::OutsideFolder,
                    Ok(meta) if !meta.is_dir() => ProviderError::NotAFile,
                    Ok(_) => io_refusal(&e),
                    Err(lookup) => io_refusal(&lookup),
                })
            }
        };
        let identity = identity(&dir.dir_metadata().map_err(|e| io_refusal(&e))?);
        if expected.is_some_and(|want| want != identity) {
            return Err(ProviderError::OutsideFolder);
        }
        Ok(Self {
            dir,
            path: path.to_path_buf(),
            identity,
        })
    }

    /// Removes the temporary files a broker that ended mid-write left in the folder's own
    /// directory, once they are over an hour old. A write sweeps the directory it writes
    /// in the same way.
    pub fn sweep_stale_temps(&self) {
        sweep_temps(&self.dir);
    }

    /// The directory's identity.
    pub fn identity(&self) -> FolderIdentity {
        self.identity
    }

    /// Checks that the folder's path still names, without following a link, the
    /// directory this handle holds. A folder moved, deleted, or replaced by a link or
    /// another directory after it was opened is [`ProviderError::OutsideFolder`].
    pub fn check_intact(&self) -> Result<(), ProviderError> {
        match Self::open(&self.path, Some(self.identity)) {
            Ok(_) => Ok(()),
            Err(ProviderError::OsPermissionMissing(p)) => {
                Err(ProviderError::OsPermissionMissing(p))
            }
            Err(_) => Err(ProviderError::OutsideFolder),
        }
    }

    /// The directory at `components`, opened from the root one component at a time.
    fn walk(&self, components: &[&str]) -> Result<Dir, ProviderError> {
        let mut dir = self.dir.try_clone().map_err(|e| io_refusal(&e))?;
        for name in components {
            dir = open_child_dir(&dir, name).map_err(|e| match e {
                // A file where a directory was expected: the path does not exist.
                ProviderError::NotAFile => ProviderError::PathNotFound,
                other => other,
            })?;
        }
        Ok(dir)
    }

    /// The directory holding the last component of `path`, and that component.
    fn parent_of<'p>(&self, path: &'p str) -> Result<(Dir, &'p str), ProviderError> {
        let parts = components(path);
        let Some((name, parents)) = parts.split_last() else {
            return Err(ProviderError::NotAFile);
        };
        if refused_here(name) {
            return Err(ProviderError::OutsideFolder);
        }
        Ok((self.walk(parents)?, name))
    }

    /// Lists the directory at `path` (`""` for the folder itself): at most
    /// [`MAX_FILE_LIST_ENTRIES`] entries, links reported as `other` and never followed.
    pub fn list(&self, path: &str) -> Result<Listing, ProviderError> {
        let path = checked(path, true)?;
        self.check_intact()?;
        let parts = components(path);
        let dir = match parts.split_last() {
            None => self.dir.try_clone().map_err(|e| io_refusal(&e))?,
            Some((name, parents)) => open_child_dir(&self.walk(parents)?, name)?,
        };
        let mut entries = Vec::new();
        let mut truncated = false;
        for entry in dir.entries().map_err(|e| io_refusal(&e))? {
            let entry = entry.map_err(|e| io_refusal(&e))?;
            let name = entry.file_name();
            let Some(name) = name.to_str().filter(|n| is_file_entry_name(n)) else {
                // A name no path could name is left out, as the contract says; the list is
                // still whole for every entry it can name.
                continue;
            };
            if is_temp_name(name) {
                // A write's temporary file is the broker's own, not the person's.
                continue;
            }
            if entries.len() == MAX_FILE_LIST_ENTRIES {
                truncated = true;
                break;
            }
            let file_type = entry.file_type().map_err(|e| io_refusal(&e))?;
            let (kind, size_bytes) = if file_type.is_symlink() {
                (EntryKind::Other, None)
            } else if file_type.is_dir() {
                (EntryKind::Dir, None)
            } else if file_type.is_file() {
                // The entry's own metadata, not its target's.
                let size = entry.metadata().ok().map(|m| m.len());
                (EntryKind::File, size)
            } else {
                (EntryKind::Other, None)
            };
            entries.push(FolderEntry {
                name: name.to_string(),
                kind,
                size_bytes,
            });
        }
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(Listing { entries, truncated })
    }

    /// Opens the regular file at `path` for reading, never following a link, and checks
    /// its type on the opened handle.
    fn open_file(&self, path: &str) -> Result<(File, Metadata), ProviderError> {
        let (dir, name) = self.parent_of(path)?;
        let meta = dir.symlink_metadata(name).map_err(|e| io_refusal(&e))?;
        if meta.file_type().is_symlink() {
            return Err(ProviderError::OutsideFolder);
        }
        if !meta.is_file() {
            return Err(ProviderError::NotAFile);
        }
        let mut options = OpenOptions::new();
        options.read(true).follow(FollowSymlinks::No);
        // A pipe swapped in after the check must not block the open.
        #[cfg(unix)]
        cap_fs_ext::OpenOptionsSyncExt::nonblock(&mut options, true);
        let file = dir
            .open_with(name, &options)
            .map_err(|e| classify_file(&dir, name, &e))?;
        let opened = file.metadata().map_err(|e| io_refusal(&e))?;
        if !opened.is_file() {
            return Err(ProviderError::NotAFile);
        }
        if has_other_names(&opened) {
            return Err(ProviderError::OutsideFolder);
        }
        Ok((file, opened))
    }

    /// Reads up to `max_bytes` of the regular file at `path` from `offset_bytes`.
    pub fn read(
        &self,
        path: &str,
        offset_bytes: u64,
        max_bytes: u64,
    ) -> Result<FileRead, ProviderError> {
        let path = checked(path, false)?;
        self.check_intact()?;
        let (mut file, meta) = self.open_file(path)?;
        let size_bytes = meta.len();
        let max = max_bytes.min(MAX_FILE_BYTES as u64);
        let mut content = Vec::new();
        if offset_bytes < size_bytes {
            file.seek(SeekFrom::Start(offset_bytes))
                .map_err(|e| io_refusal(&e))?;
            file.take(max)
                .read_to_end(&mut content)
                .map_err(|e| io_refusal(&e))?;
        }
        let end = offset_bytes.saturating_add(content.len() as u64);
        Ok(FileRead {
            truncated: end < size_bytes,
            content,
            size_bytes,
        })
    }

    /// Writes `content` as the whole file at `path`, atomically: into a new temporary file
    /// in the same directory, synced, then renamed into place relative to the directory
    /// handle. `create` refuses an existing entry; `replace` needs an existing regular
    /// file and keeps its permissions. Parent directories are not created. Nothing is
    /// followed: a link at the path is refused, and the rename replaces a directory
    /// entry, never a link's target.
    ///
    /// Before the rename nothing visible has changed, and the temporary file is removed on
    /// any failure. Only when that removal fails is the outcome
    /// [`ProviderError::FailedAfterStart`].
    pub fn write(&self, path: &str, content: &[u8], mode: WriteMode) -> Result<u64, ProviderError> {
        let path = checked(path, false)?;
        if content.len() > MAX_FILE_BYTES {
            return Err(ProviderError::FileTooLarge);
        }
        self.check_intact()?;
        let (dir, name) = self.parent_of(path)?;
        let existing = match dir.symlink_metadata(name) {
            Ok(meta) => Some(meta),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(io_refusal(&e)),
        };
        match (&existing, mode) {
            (Some(meta), _) if meta.file_type().is_symlink() => {
                return Err(ProviderError::OutsideFolder)
            }
            (Some(_), WriteMode::Create) => return Err(ProviderError::PathExists),
            (Some(meta), WriteMode::Replace) if !meta.is_file() => {
                return Err(ProviderError::NotAFile)
            }
            (None, WriteMode::Replace) => return Err(ProviderError::PathNotFound),
            _ => {}
        }
        if existing.is_some() {
            // A file with another name too (a hard link) may be reached from outside the
            // folder: it is not this folder's alone to change.
            self.open_file(path)?;
        }
        sweep_temps(&dir);
        let temp = temp_name().ok_or(ProviderError::FileFailed)?;
        let mut options = OpenOptions::new();
        options
            .write(true)
            .create_new(true)
            .follow(FollowSymlinks::No);
        let mut file = dir.open_with(&temp, &options).map_err(|e| io_refusal(&e))?;
        let prepared = (|| {
            if let (Some(meta), WriteMode::Replace) = (&existing, mode) {
                file.set_permissions(meta.permissions())?;
            }
            file.write_all(content)?;
            file.sync_all()
        })();
        drop(file);
        if let Err(e) = prepared {
            return Err(discard(&dir, &temp, io_refusal(&e)));
        }
        let placed = match mode {
            WriteMode::Replace => dir.rename(&temp, &dir, name).map_err(|e| io_refusal(&e)),
            WriteMode::Create => self.place_new(&dir, &temp, name),
        };
        if let Err(e) = placed {
            return Err(discard(&dir, &temp, e));
        }
        sync_dir(&dir);
        Ok(content.len() as u64)
    }

    /// Puts the synced temporary file `temp` in place as the new entry `name`, which must
    /// not exist: a hard link, which fails if `name` exists, then the temporary name is
    /// removed. On a file system without hard links, `name` is first created empty and
    /// exclusively, so it still cannot already exist, and `temp` is renamed over it.
    fn place_new(&self, dir: &Dir, temp: &str, name: &str) -> Result<(), ProviderError> {
        match dir.hard_link(temp, dir, name) {
            Ok(()) => {
                // The new file is in place; the extra name only remains if this fails.
                if dir.remove_file(temp).is_err() {
                    return Err(ProviderError::FailedAfterStart);
                }
                Ok(())
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Err(ProviderError::PathExists),
            Err(_) => {
                let mut options = OpenOptions::new();
                options
                    .write(true)
                    .create_new(true)
                    .follow(FollowSymlinks::No);
                match dir.open_with(name, &options) {
                    Ok(reserved) => drop(reserved),
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                        return Err(ProviderError::PathExists)
                    }
                    Err(e) => return Err(io_refusal(&e)),
                }
                if dir.rename(temp, dir, name).is_err() {
                    // The empty reservation is ours; without it nothing changed.
                    return Err(match dir.remove_file(name) {
                        Ok(()) => ProviderError::FileFailed,
                        Err(_) => ProviderError::FailedAfterStart,
                    });
                }
                Ok(())
            }
        }
    }
}

/// Removes the temporary file after a failure and returns `error`, or
/// [`ProviderError::FailedAfterStart`] if it is still there.
fn discard(dir: &Dir, temp: &str, error: ProviderError) -> ProviderError {
    match dir.remove_file(temp) {
        Ok(()) => error,
        Err(e) if e.kind() == io::ErrorKind::NotFound => error,
        Err(_) => ProviderError::FailedAfterStart,
    }
}

/// The start of a write's temporary file name.
const TEMP_PREFIX: &str = ".dewee-write-";

/// A temporary file older than this was left by a broker that ended mid-write; a write in
/// progress is never this old.
const STALE_TEMP: Duration = Duration::from_secs(3600);

/// A fresh temporary name: hidden, recognisable, and random, so it never names an
/// existing entry by accident.
fn temp_name() -> Option<String> {
    let mut bits = [0u8; 12];
    getrandom::getrandom(&mut bits).ok()?;
    let hex: String = bits.iter().map(|b| format!("{b:02x}")).collect();
    Some(format!("{TEMP_PREFIX}{hex}.tmp"))
}

/// True for a name [`temp_name`] makes: the prefix, 24 lowercase hex digits and `.tmp`.
fn is_temp_name(name: &str) -> bool {
    name.strip_prefix(TEMP_PREFIX)
        .and_then(|rest| rest.strip_suffix(".tmp"))
        .is_some_and(|hex| {
            hex.len() == 24 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        })
}

/// Removes the temporary files in `dir` older than [`STALE_TEMP`], which a broker that
/// ended mid-write left behind. Only regular files with a temporary name; best effort.
fn sweep_temps(dir: &Dir) {
    let Ok(entries) = dir.entries() else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str().filter(|n| is_temp_name(n)) else {
            continue;
        };
        let stale = entry
            .metadata()
            .ok()
            .filter(Metadata::is_file)
            .and_then(|m| m.modified().ok())
            .and_then(|t| now.duration_since(t.into_std()).ok())
            .is_some_and(|age| age > STALE_TEMP);
        if stale {
            let _ = dir.remove_file(name);
        }
    }
}

/// True when the regular file `meta` (read from an open handle) has another name too, a
/// hard link that may be outside the folder.
fn has_other_names(meta: &Metadata) -> bool {
    MetadataExt::nlink(meta) > 1
}

/// Makes a rename in `dir` durable where the OS allows syncing a directory. The rename has
/// already taken effect, so a failure here changes nothing the caller can report.
#[cfg(unix)]
fn sync_dir(dir: &Dir) {
    if let Ok(handle) = dir.open(".") {
        let _ = handle.sync_all();
    }
}

#[cfg(not(unix))]
fn sync_dir(_dir: &Dir) {}

/// Why opening the file `name` in `dir` failed, from what is there now.
fn classify_file(dir: &Dir, name: &str, e: &io::Error) -> ProviderError {
    match dir.symlink_metadata(name) {
        Ok(meta) if meta.file_type().is_symlink() => ProviderError::OutsideFolder,
        Ok(meta) if !meta.is_file() => ProviderError::NotAFile,
        Ok(_) => io_refusal(e),
        Err(lookup) => io_refusal(&lookup),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_are_short_plain_text() {
        assert_eq!(folder_label(Path::new("/home/a/Báo cáo")), "Báo cáo");
        assert_eq!(folder_label(Path::new("/x/a\u{202E}b\n c")), "ab c");
        assert_eq!(folder_label(Path::new("/x/a\u{06DD}b\u{13430}c")), "abc");
        let long = format!("/x/{}", "y".repeat(100));
        let label = folder_label(Path::new(&long));
        assert_eq!(label.chars().count(), MAX_LABEL_CHARS);
        assert!(label.ends_with('…'));
        assert_eq!(folder_label(Path::new("/x/\u{200B}")), "Folder");
    }

    #[test]
    fn a_volume_without_room_is_file_too_large() {
        for n in NO_ROOM {
            assert_eq!(
                io_refusal(&io::Error::from_raw_os_error(n)),
                ProviderError::FileTooLarge
            );
        }
        assert_eq!(
            io_refusal(&io::Error::from(io::ErrorKind::NotFound)),
            ProviderError::PathNotFound
        );
    }

    /// A create that loses a race with another writer: the name appeared after the check.
    /// The temporary file goes, the other writer's file stays, and nothing else changed.
    #[test]
    fn a_create_that_loses_a_race_leaves_no_temporary_file() {
        let tmp = tempfile::tempdir().unwrap();
        let root = FolderRoot::open(tmp.path(), None).unwrap();
        let dir = root.walk(&[]).unwrap();
        let temp = temp_name().unwrap();
        let mut options = OpenOptions::new();
        options
            .write(true)
            .create_new(true)
            .follow(FollowSymlinks::No);
        dir.open_with(&temp, &options)
            .unwrap()
            .write_all(b"mine")
            .unwrap();
        std::fs::write(tmp.path().join("race.txt"), b"theirs").unwrap();
        let e = root.place_new(&dir, &temp, "race.txt").unwrap_err();
        assert_eq!(discard(&dir, &temp, e), ProviderError::PathExists);
        let names: Vec<String> = std::fs::read_dir(tmp.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        assert_eq!(names, ["race.txt"]);
        assert_eq!(
            std::fs::read(tmp.path().join("race.txt")).unwrap(),
            b"theirs"
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_device_and_stream_names_are_refused() {
        for name in [
            "CON", "con.txt", "NUL", "aux.log", "COM1", "lpt9.x", "a.", "a ", "a:b", "x?",
        ] {
            assert!(refused_here(name), "{name}");
        }
        for name in ["console", "COM10", "a.b", "notes.txt"] {
            assert!(!refused_here(name), "{name}");
        }
    }
}
