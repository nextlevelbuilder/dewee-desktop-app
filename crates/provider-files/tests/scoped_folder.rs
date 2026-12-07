//! Folder access against a real file system: what a folder grant can reach, and every way
//! out of the folder it must refuse. Each test works in its own temporary directory, with
//! an `outside` directory next to the granted folder standing for the rest of the disk.

use dewee_desktop_control::{
    ActionOutput, EntryKind, FilesAction, FolderProvider, ProviderError, WriteMode,
};
use dewee_device_broker::{FolderId, FolderIdentity, Resolved};
use dewee_device_protocol::{
    ActionName, FailureCode, TargetId, MAX_FILE_BYTES, MAX_FILE_LIST_ENTRIES,
};
use dewee_provider_files::{FileFolders, FolderRoot};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

/// A granted folder `granted/` and a sibling `outside/` holding `secret.txt`.
struct Scene {
    _tmp: tempfile::TempDir,
    granted: PathBuf,
    outside: PathBuf,
}

impl Scene {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let granted = tmp.path().join("granted");
        let outside = tmp.path().join("outside");
        fs::create_dir(&granted).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("secret.txt"), b"outside secret").unwrap();
        fs::create_dir(granted.join("sub")).unwrap();
        fs::write(granted.join("sub/inner.txt"), b"inner").unwrap();
        fs::write(granted.join("notes.txt"), b"hello folder").unwrap();
        Self {
            _tmp: tmp,
            granted,
            outside,
        }
    }

    fn root(&self) -> FolderRoot {
        FolderRoot::open(&self.granted, None).unwrap()
    }

    /// Names in the granted directory `rel` (`""` for the folder), sorted.
    fn names(&self, rel: &str) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(self.granted.join(rel))
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    fn secret_unchanged(&self) {
        assert_eq!(
            fs::read(self.outside.join("secret.txt")).unwrap(),
            b"outside secret"
        );
    }
}

fn names(listing: &dewee_provider_files::Listing) -> Vec<(&str, EntryKind)> {
    listing
        .entries
        .iter()
        .map(|e| (e.name.as_str(), e.kind))
        .collect()
}

fn parse(action: &str, args: Value) -> Result<FilesAction, FailureCode> {
    let Value::Object(map) = args else {
        panic!("an object")
    };
    FilesAction::parse(&ActionName::new(action).unwrap(), &map)
}

// ---- What a grant reaches ----

#[test]
fn lists_the_folder_and_its_subfolders() {
    let s = Scene::new();
    let root = s.root();
    let listing = root.list("").unwrap();
    assert_eq!(
        names(&listing),
        [("notes.txt", EntryKind::File), ("sub", EntryKind::Dir)]
    );
    assert!(!listing.truncated);
    assert_eq!(listing.entries[0].size_bytes, Some(12));
    assert_eq!(listing.entries[1].size_bytes, None);
    assert_eq!(
        names(&root.list("sub").unwrap()),
        [("inner.txt", EntryKind::File)]
    );
}

#[test]
fn a_large_directory_is_listed_up_to_the_limit() {
    let s = Scene::new();
    let big = s.granted.join("big");
    fs::create_dir(&big).unwrap();
    for i in 0..=MAX_FILE_LIST_ENTRIES {
        fs::write(big.join(format!("f{i:04}")), b"").unwrap();
    }
    let listing = s.root().list("big").unwrap();
    assert_eq!(listing.entries.len(), MAX_FILE_LIST_ENTRIES);
    assert!(listing.truncated);
}

#[test]
fn reads_whole_partial_and_bounded() {
    let s = Scene::new();
    let root = s.root();
    let all = root.read("notes.txt", 0, 1024).unwrap();
    assert_eq!(all.content, b"hello folder");
    assert_eq!(all.size_bytes, 12);
    assert!(!all.truncated);
    let part = root.read("notes.txt", 6, 3).unwrap();
    assert_eq!(part.content, b"fol");
    assert!(part.truncated);
    let tail = root.read("notes.txt", 6, 1024).unwrap();
    assert_eq!(tail.content, b"folder");
    assert!(!tail.truncated);
    let past = root.read("notes.txt", 100, 10).unwrap();
    assert!(past.content.is_empty());
    assert!(!past.truncated);
    assert_eq!(root.read("sub/inner.txt", 0, 10).unwrap().content, b"inner");
}

#[test]
fn reading_beyond_the_limit_truncates() {
    let s = Scene::new();
    fs::write(s.granted.join("big.bin"), vec![1u8; MAX_FILE_BYTES + 10]).unwrap();
    let read = s
        .root()
        .read("big.bin", 0, MAX_FILE_BYTES as u64 + 100)
        .unwrap();
    assert_eq!(read.content.len(), MAX_FILE_BYTES);
    assert_eq!(read.size_bytes, MAX_FILE_BYTES as u64 + 10);
    assert!(read.truncated);
}

#[test]
fn missing_entries_and_wrong_kinds_are_reported() {
    let s = Scene::new();
    let root = s.root();
    assert_eq!(
        root.read("nope.txt", 0, 1).err(),
        Some(ProviderError::PathNotFound)
    );
    assert_eq!(
        root.read("nope/x", 0, 1).err(),
        Some(ProviderError::PathNotFound)
    );
    // A file where a directory is expected.
    assert_eq!(
        root.read("notes.txt/x", 0, 1).err(),
        Some(ProviderError::PathNotFound)
    );
    assert_eq!(root.read("sub", 0, 1).err(), Some(ProviderError::NotAFile));
    assert_eq!(root.list("notes.txt").err(), Some(ProviderError::NotAFile));
    assert_eq!(root.list("nope").err(), Some(ProviderError::PathNotFound));
}

// ---- Writing ----

#[test]
fn create_makes_a_new_file_and_refuses_an_existing_one() {
    let s = Scene::new();
    let root = s.root();
    assert_eq!(root.write("new.txt", b"fresh", WriteMode::Create), Ok(5));
    assert_eq!(fs::read(s.granted.join("new.txt")).unwrap(), b"fresh");
    assert_eq!(
        root.write("new.txt", b"again", WriteMode::Create),
        Err(ProviderError::PathExists)
    );
    assert_eq!(fs::read(s.granted.join("new.txt")).unwrap(), b"fresh");
    assert_eq!(
        root.write("sub", b"x", WriteMode::Create),
        Err(ProviderError::PathExists)
    );
    // An empty file is a file.
    assert_eq!(root.write("empty.txt", b"", WriteMode::Create), Ok(0));
    assert_eq!(s.names(""), ["empty.txt", "new.txt", "notes.txt", "sub"]);
}

#[test]
fn replace_needs_an_existing_regular_file() {
    let s = Scene::new();
    let root = s.root();
    assert_eq!(
        root.write("notes.txt", b"new body", WriteMode::Replace),
        Ok(8)
    );
    assert_eq!(fs::read(s.granted.join("notes.txt")).unwrap(), b"new body");
    assert_eq!(
        root.write("absent.txt", b"x", WriteMode::Replace),
        Err(ProviderError::PathNotFound)
    );
    assert_eq!(
        root.write("sub", b"x", WriteMode::Replace),
        Err(ProviderError::NotAFile)
    );
    assert_eq!(s.names(""), ["notes.txt", "sub"]);
}

#[test]
fn parent_directories_are_not_created() {
    let s = Scene::new();
    assert_eq!(
        s.root().write("made/up/file.txt", b"x", WriteMode::Create),
        Err(ProviderError::PathNotFound)
    );
    assert_eq!(s.names(""), ["notes.txt", "sub"]);
}

#[test]
fn writes_leave_no_temporary_file() {
    let s = Scene::new();
    let root = s.root();
    root.write("sub/a.txt", b"a", WriteMode::Create).unwrap();
    root.write("sub/a.txt", b"b", WriteMode::Replace).unwrap();
    let _ = root.write("sub/a.txt", b"c", WriteMode::Create);
    let _ = root.write("sub/none.txt", b"c", WriteMode::Replace);
    assert_eq!(s.names("sub"), ["a.txt", "inner.txt"]);
    assert_eq!(fs::read(s.granted.join("sub/a.txt")).unwrap(), b"b");
}

#[test]
fn a_file_with_another_name_is_neither_read_nor_written() {
    let s = Scene::new();
    // A hard link inside the folder to a file outside it.
    let linked = s.granted.join("linked.txt");
    fs::hard_link(s.outside.join("secret.txt"), &linked).unwrap();
    let root = s.root();
    // It may be reached from outside the folder, so it is not the folder's.
    assert_eq!(
        root.read("linked.txt", 0, 100).err(),
        Some(ProviderError::OutsideFolder)
    );
    assert_eq!(
        root.write("linked.txt", b"replaced", WriteMode::Replace),
        Err(ProviderError::OutsideFolder)
    );
    assert_eq!(fs::read(&linked).unwrap(), b"outside secret");
    s.secret_unchanged();
    assert_eq!(s.names(""), ["linked.txt", "notes.txt", "sub"]);
    // With its other name gone, it is an ordinary file again.
    fs::remove_file(s.outside.join("secret.txt")).unwrap();
    assert_eq!(
        root.read("linked.txt", 0, 100).unwrap().content,
        b"outside secret"
    );
}

/// A temporary file named as a write names its own, last modified `age_s` seconds ago.
fn leftover(dir: &Path, hex_digit: char, age_s: u64) -> PathBuf {
    let path = dir.join(format!(
        ".dewee-write-{}.tmp",
        hex_digit.to_string().repeat(24)
    ));
    fs::write(&path, b"partial").unwrap();
    let file = fs::File::options().write(true).open(&path).unwrap();
    let when = std::time::SystemTime::now() - std::time::Duration::from_secs(age_s);
    file.set_modified(when).unwrap();
    path
}

#[test]
fn a_writes_temporary_files_are_hidden_and_old_ones_removed() {
    let s = Scene::new();
    let stale = leftover(&s.granted, 'a', 2 * 3600);
    let fresh = leftover(&s.granted, 'b', 60);
    let nested = leftover(&s.granted.join("sub"), 'c', 2 * 3600);
    // A name like it, but not one a write makes, is the person's.
    fs::write(s.granted.join(".dewee-write-mine.tmp"), b"mine").unwrap();
    let root = s.root();
    let listed = |rel: &str| -> Vec<String> {
        root.list(rel)
            .unwrap()
            .entries
            .into_iter()
            .map(|e| e.name)
            .collect()
    };
    assert_eq!(listed(""), [".dewee-write-mine.tmp", "notes.txt", "sub"]);
    assert_eq!(listed("sub"), ["inner.txt"]);
    // Opening the folder removes the old one in it, not a write that may be running.
    let mut folders = FileFolders::new();
    let picked = folders.inspect(s.granted.to_str().unwrap()).unwrap();
    folders.open(&folder_id(), &picked).unwrap();
    assert!(!stale.exists());
    assert!(fresh.exists());
    assert!(s.granted.join(".dewee-write-mine.tmp").exists());
    // A write sweeps the directory it writes in.
    assert!(nested.exists());
    root.write("sub/new.txt", b"x", WriteMode::Create).unwrap();
    assert!(!nested.exists());
    assert_eq!(s.names("sub"), ["inner.txt", "new.txt"]);
}

#[cfg(unix)]
#[test]
fn replace_keeps_the_file_permissions() {
    use std::os::unix::fs::PermissionsExt;
    let s = Scene::new();
    let path = s.granted.join("notes.txt");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
    s.root()
        .write("notes.txt", b"x", WriteMode::Replace)
        .unwrap();
    assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o640
    );
}

#[cfg(unix)]
#[test]
fn a_write_the_os_refuses_leaves_nothing_behind() {
    use std::os::unix::fs::PermissionsExt;
    let s = Scene::new();
    let locked = s.granted.join("locked");
    fs::create_dir(&locked).unwrap();
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o555)).unwrap();
    let result = s.root().write("locked/new.txt", b"x", WriteMode::Create);
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
    // Root ignores permissions; everywhere else the OS refuses the temporary file.
    if !is_root() {
        assert_eq!(
            result,
            Err(ProviderError::OsPermissionMissing(
                dewee_desktop_control::Permission::FileAccess
            ))
        );
        assert!(s.names("locked").is_empty());
    }
}

#[cfg(unix)]
fn is_root() -> bool {
    std::process::Command::new("id")
        .arg("-u")
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim() == "0")
        .unwrap_or(false)
}

// ---- Paths that leave the folder ----

#[test]
fn paths_that_leave_the_folder_are_refused_before_any_file_system_call() {
    let long = vec!["a"; 600].join("/");
    let long_component = "a".repeat(256);
    for (path, want) in [
        ("..", FailureCode::WrongResource),
        ("../outside/secret.txt", FailureCode::WrongResource),
        ("sub/../../outside/secret.txt", FailureCode::WrongResource),
        ("/etc/passwd", FailureCode::WrongResource),
        ("C:/Windows/win.ini", FailureCode::WrongResource),
        ("c:secret", FailureCode::WrongResource),
        ("sub\\..\\..\\outside", FailureCode::WrongResource),
        ("a\u{0}b", FailureCode::InvalidCommand),
        (long.as_str(), FailureCode::InvalidCommand),
        (long_component.as_str(), FailureCode::InvalidCommand),
    ] {
        assert_eq!(
            parse("files.read", json!({"path": path})),
            Err(want),
            "{path:?}"
        );
    }
}

#[test]
fn the_provider_refuses_an_escaping_path_even_without_the_table() {
    let s = Scene::new();
    let root = s.root();
    for path in [
        "..",
        "../outside/secret.txt",
        "sub/../../outside/secret.txt",
        "/etc/passwd",
        "C:/x",
        "sub\\..\\..",
        "a\u{0}b",
        // Names Windows would open as a stream, a device or another name, refused on
        // every platform.
        "notes.txt:hidden",
        "CON",
        "sub/nul.txt",
        "notes.txt.",
        "notes.txt ",
        "...",
    ] {
        assert_eq!(
            root.read(path, 0, 100).err(),
            Some(ProviderError::OutsideFolder),
            "{path:?}"
        );
        assert_eq!(
            root.write(path, b"x", WriteMode::Create),
            Err(ProviderError::OutsideFolder),
            "{path:?}"
        );
    }
    assert_eq!(root.list("..").err(), Some(ProviderError::OutsideFolder));
    s.secret_unchanged();
}

// ---- The folder itself ----

/// Windows does not move or delete a directory while a handle holds it open, so there the
/// folder cannot be replaced while a grant holds it; it can only be replaced once closed,
/// and then it is refused on reopening.
#[cfg(windows)]
#[test]
fn a_folder_cannot_be_moved_while_open_and_is_refused_on_reopening_once_replaced() {
    let s = Scene::new();
    let root = s.root();
    let picked = root.identity();
    let moved = s.granted.with_file_name("moved");
    assert!(fs::rename(&s.granted, &moved).is_err());
    assert!(root.list("").is_ok());
    drop(root);
    fs::rename(&s.granted, &moved).unwrap();
    fs::create_dir(&s.granted).unwrap();
    assert_eq!(
        FolderRoot::open(&s.granted, Some(picked)).err(),
        Some(ProviderError::OutsideFolder)
    );
}

#[cfg(unix)]
#[test]
fn a_folder_moved_or_replaced_after_it_was_opened_is_refused() {
    let s = Scene::new();
    let root = s.root();
    let picked = root.identity();
    let moved = s.granted.with_file_name("moved");
    fs::rename(&s.granted, &moved).unwrap();
    assert_eq!(root.list("").err(), Some(ProviderError::OutsideFolder));
    // Another directory at the same path is not the folder the person picked.
    fs::create_dir(&s.granted).unwrap();
    fs::write(s.granted.join("notes.txt"), b"impostor").unwrap();
    assert_eq!(
        root.read("notes.txt", 0, 10).err(),
        Some(ProviderError::OutsideFolder)
    );
    assert_eq!(
        root.write("x.txt", b"x", WriteMode::Create),
        Err(ProviderError::OutsideFolder)
    );
    assert_eq!(
        FolderRoot::open(&s.granted, Some(picked)).err(),
        Some(ProviderError::OutsideFolder)
    );
    assert!(!s.granted.join("x.txt").exists());
    assert!(!moved.join("x.txt").exists());
}

#[test]
fn only_an_absolute_directory_that_is_not_a_file_system_root_opens() {
    let s = Scene::new();
    assert_eq!(
        FolderRoot::open(Path::new("granted"), None).err(),
        Some(ProviderError::OutsideFolder)
    );
    assert_eq!(
        FolderRoot::open(&s.granted.join("notes.txt"), None).err(),
        Some(ProviderError::NotAFile)
    );
    assert_eq!(
        FolderRoot::open(&s.granted.join("missing"), None).err(),
        Some(ProviderError::PathNotFound)
    );
    let fs_root: PathBuf = s.granted.ancestors().last().unwrap().to_path_buf();
    assert_eq!(
        FolderRoot::open(&fs_root, None).err(),
        Some(ProviderError::OutsideFolder)
    );
}

// ---- Through the provider trait ----

fn folder_id() -> FolderId {
    FolderId::new(format!("fld-{}", "c".repeat(26))).unwrap()
}

#[test]
fn the_provider_opens_a_folder_as_picked_and_resolves_it_only_while_intact() {
    let s = Scene::new();
    let mut folders = FileFolders::new();
    let picked = folders.inspect(s.granted.to_str().unwrap()).unwrap();
    assert_eq!(picked.label, "granted");
    let id = folder_id();
    let target = TargetId::new(id.resource().as_str()).unwrap();
    // Not open yet.
    assert_eq!(folders.resolve(&target).resolved, Resolved::Missing);
    folders.open(&id, &picked).unwrap();
    assert_eq!(folders.resolve(&target).resolved, Resolved::Folder);
    // Opening it again as picked keeps it open.
    folders.open(&id, &picked).unwrap();
    let out = folders
        .perform(
            &id.resource(),
            &parse("files.read", json!({"path": "notes.txt"})).unwrap(),
        )
        .unwrap();
    assert!(matches!(
        out,
        ActionOutput::FileContent { ref content, size_bytes: 12, truncated: false }
            if content == b"hello folder"
    ));
    // Another folder id is not open.
    let other = FolderId::new(format!("fld-{}", "d".repeat(26))).unwrap();
    assert_eq!(
        folders
            .perform(
                &other.resource(),
                &parse("files.list", json!({"path": ""})).unwrap()
            )
            .err(),
        Some(ProviderError::OutsideFolder)
    );
    // Replaced after the grant: no longer resolves, and opening it again is refused.
    // Windows keeps an open directory in place, so this needs Unix.
    #[cfg(unix)]
    {
        fs::rename(&s.granted, s.granted.with_file_name("gone")).unwrap();
        fs::create_dir(&s.granted).unwrap();
        assert_eq!(folders.resolve(&target).resolved, Resolved::Missing);
        assert_eq!(
            folders.open(&id, &picked).err(),
            Some(ProviderError::OutsideFolder)
        );
        assert_eq!(folders.resolve(&target).resolved, Resolved::Missing);
    }
    #[cfg(windows)]
    assert!(fs::rename(&s.granted, s.granted.with_file_name("gone")).is_err());
}

#[test]
fn a_recorded_identity_that_differs_is_refused_on_open() {
    let s = Scene::new();
    let mut folders = FileFolders::new();
    let mut picked = folders.inspect(s.granted.to_str().unwrap()).unwrap();
    picked.identity = FolderIdentity {
        ino: picked.identity.ino ^ 1,
        ..picked.identity
    };
    assert_eq!(
        folders.open(&folder_id(), &picked).err(),
        Some(ProviderError::OutsideFolder)
    );
}

#[test]
fn a_folder_deleted_and_made_again_is_another_folder() {
    let s = Scene::new();
    let mut folders = FileFolders::new();
    let picked = folders.inspect(s.granted.to_str().unwrap()).unwrap();
    // Where the file system records a creation time, it is part of the identity: the
    // same device and inode with another creation time is another directory.
    if picked.identity.created_ns != 0 {
        let mut other = picked.clone();
        other.identity.created_ns ^= 1;
        assert_eq!(
            folders.open(&folder_id(), &other).err(),
            Some(ProviderError::OutsideFolder)
        );
    }
    // Deleted and made again at the same path, it is never the picked folder.
    fs::remove_dir_all(&s.granted).unwrap();
    fs::create_dir(&s.granted).unwrap();
    let again = folders.inspect(s.granted.to_str().unwrap()).unwrap();
    if again.identity == picked.identity {
        // Only a file system with no creation time and an inode reused at once.
        assert_eq!(picked.identity.created_ns, 0);
    } else {
        assert_eq!(
            folders.open(&folder_id(), &picked).err(),
            Some(ProviderError::OutsideFolder)
        );
    }
}

#[test]
fn inspect_refuses_what_is_not_a_folder() {
    let s = Scene::new();
    let folders = FileFolders::new();
    assert_eq!(
        folders
            .inspect(s.granted.join("notes.txt").to_str().unwrap())
            .err(),
        Some(ProviderError::NotAFile)
    );
    assert_eq!(
        folders.inspect("relative/path").err(),
        Some(ProviderError::OutsideFolder)
    );
}

// ---- Links (Unix): never followed, at any component ----

#[cfg(unix)]
mod unix_links {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn a_link_to_a_file_outside_is_refused_at_the_final_component() {
        let s = Scene::new();
        symlink(s.outside.join("secret.txt"), s.granted.join("leak.txt")).unwrap();
        let root = s.root();
        assert_eq!(
            root.read("leak.txt", 0, 100).err(),
            Some(ProviderError::OutsideFolder)
        );
        assert_eq!(
            root.write("leak.txt", b"pwned", WriteMode::Replace),
            Err(ProviderError::OutsideFolder)
        );
        assert_eq!(
            root.write("leak.txt", b"pwned", WriteMode::Create),
            Err(ProviderError::OutsideFolder)
        );
        // Listed as other, never followed.
        let listing = root.list("").unwrap();
        let leak = listing
            .entries
            .iter()
            .find(|e| e.name == "leak.txt")
            .unwrap();
        assert_eq!(leak.kind, EntryKind::Other);
        assert_eq!(leak.size_bytes, None);
        s.secret_unchanged();
    }

    #[test]
    fn a_link_to_a_directory_outside_is_refused_at_the_final_and_an_inner_component() {
        let s = Scene::new();
        symlink(&s.outside, s.granted.join("door")).unwrap();
        let root = s.root();
        assert_eq!(root.list("door").err(), Some(ProviderError::OutsideFolder));
        assert_eq!(
            root.read("door/secret.txt", 0, 100).err(),
            Some(ProviderError::OutsideFolder)
        );
        assert_eq!(
            root.write("door/new.txt", b"x", WriteMode::Create),
            Err(ProviderError::OutsideFolder)
        );
        assert_eq!(
            root.write("door/secret.txt", b"x", WriteMode::Replace),
            Err(ProviderError::OutsideFolder)
        );
        assert!(!s.outside.join("new.txt").exists());
        s.secret_unchanged();
    }

    #[test]
    fn a_link_deeper_in_the_tree_is_refused_too() {
        let s = Scene::new();
        symlink(&s.outside, s.granted.join("sub/door")).unwrap();
        assert_eq!(
            s.root().read("sub/door/secret.txt", 0, 100).err(),
            Some(ProviderError::OutsideFolder)
        );
    }

    #[test]
    fn a_link_that_stays_inside_is_still_not_followed() {
        let s = Scene::new();
        symlink("notes.txt", s.granted.join("alias.txt")).unwrap();
        symlink("sub", s.granted.join("alias")).unwrap();
        let root = s.root();
        assert_eq!(
            root.read("alias.txt", 0, 100).err(),
            Some(ProviderError::OutsideFolder)
        );
        assert_eq!(
            root.read("alias/inner.txt", 0, 100).err(),
            Some(ProviderError::OutsideFolder)
        );
    }

    #[test]
    fn a_link_loop_is_refused() {
        let s = Scene::new();
        symlink("loop-b", s.granted.join("loop-a")).unwrap();
        symlink("loop-a", s.granted.join("loop-b")).unwrap();
        let root = s.root();
        assert_eq!(
            root.read("loop-a", 0, 1).err(),
            Some(ProviderError::OutsideFolder)
        );
        assert_eq!(
            root.list("loop-a").err(),
            Some(ProviderError::OutsideFolder)
        );
        assert_eq!(
            root.read("loop-a/x", 0, 1).err(),
            Some(ProviderError::OutsideFolder)
        );
    }

    #[test]
    fn a_dangling_link_cannot_be_written_through() {
        let s = Scene::new();
        let target = s.outside.join("planted.txt");
        symlink(&target, s.granted.join("dangling.txt")).unwrap();
        assert_eq!(
            s.root().write("dangling.txt", b"x", WriteMode::Create),
            Err(ProviderError::OutsideFolder)
        );
        assert!(!target.exists());
    }

    #[test]
    fn the_folder_replaced_by_a_link_after_the_grant_is_refused() {
        let s = Scene::new();
        let root = s.root();
        // The picked directory moves away and a link to it takes its place: the same
        // directory, but no longer at the path the person picked without a link.
        let moved = s.granted.with_file_name("moved");
        fs::rename(&s.granted, &moved).unwrap();
        symlink(&moved, &s.granted).unwrap();
        assert_eq!(root.list("").err(), Some(ProviderError::OutsideFolder));
        // And a link to somewhere else entirely.
        fs::remove_file(&s.granted).unwrap();
        symlink(&s.outside, &s.granted).unwrap();
        assert_eq!(
            root.read("secret.txt", 0, 100).err(),
            Some(ProviderError::OutsideFolder)
        );
        // A link is never accepted as a folder to pick or reopen.
        assert_eq!(
            FolderRoot::open(&s.granted, None).err(),
            Some(ProviderError::OutsideFolder)
        );
        s.secret_unchanged();
    }

    #[test]
    fn a_directory_swapped_for_a_link_between_list_and_read_is_refused() {
        let s = Scene::new();
        fs::write(s.outside.join("inner.txt"), b"outside inner").unwrap();
        let root = s.root();
        assert_eq!(
            names(&root.list("sub").unwrap()),
            [("inner.txt", EntryKind::File)]
        );
        // Between the list and the read, the directory becomes a link outside.
        fs::rename(s.granted.join("sub"), s.granted.join("sub-old")).unwrap();
        symlink(&s.outside, s.granted.join("sub")).unwrap();
        assert_eq!(
            root.read("sub/inner.txt", 0, 100).err(),
            Some(ProviderError::OutsideFolder)
        );
        assert_eq!(
            root.write("sub/inner.txt", b"x", WriteMode::Replace),
            Err(ProviderError::OutsideFolder)
        );
        assert_eq!(
            fs::read(s.outside.join("inner.txt")).unwrap(),
            b"outside inner"
        );
    }

    #[test]
    fn a_pipe_is_not_a_file_and_never_blocks_a_read() {
        let s = Scene::new();
        let status = std::process::Command::new("mkfifo")
            .arg(s.granted.join("pipe"))
            .status()
            .unwrap();
        assert!(status.success());
        let root = s.root();
        assert_eq!(
            root.read("pipe", 0, 10).err(),
            Some(ProviderError::NotAFile)
        );
        let listing = root.list("").unwrap();
        let pipe = listing.entries.iter().find(|e| e.name == "pipe").unwrap();
        assert_eq!(pipe.kind, EntryKind::Other);
        assert_eq!(
            root.write("pipe", b"x", WriteMode::Replace),
            Err(ProviderError::NotAFile)
        );
    }

    #[test]
    fn names_a_path_cannot_carry_are_left_out() {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;
        let s = Scene::new();
        fs::write(s.granted.join("back\\slash"), b"").unwrap();
        // Not UTF-8: macOS file systems refuse such a name, so only where it can be made.
        let _ = fs::write(s.granted.join(OsStr::from_bytes(b"bad\xff")), b"");
        let listing = s.root().list("").unwrap();
        // Left out, not cut: every entry a path can name is listed.
        assert!(!listing.truncated);
        assert_eq!(
            names(&listing),
            [("notes.txt", EntryKind::File), ("sub", EntryKind::Dir)]
        );
    }
}

// ---- Junctions (Windows): the reparse point every user can make ----

#[cfg(windows)]
mod windows_junctions {
    use super::*;

    /// Makes a directory junction, which needs no privilege.
    fn junction(link: &Path, target: &Path) {
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .stdout(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(status.success(), "mklink /J failed");
    }

    #[test]
    fn a_junction_outside_is_refused_at_the_final_and_an_inner_component() {
        let s = Scene::new();
        junction(&s.granted.join("door"), &s.outside);
        let root = s.root();
        assert_eq!(root.list("door").err(), Some(ProviderError::OutsideFolder));
        assert_eq!(
            root.read("door/secret.txt", 0, 100).err(),
            Some(ProviderError::OutsideFolder)
        );
        assert_eq!(
            root.write("door/new.txt", b"x", WriteMode::Create),
            Err(ProviderError::OutsideFolder)
        );
        assert_eq!(
            root.write("door", b"x", WriteMode::Replace),
            Err(ProviderError::OutsideFolder)
        );
        let listing = root.list("").unwrap();
        let door = listing.entries.iter().find(|e| e.name == "door").unwrap();
        assert_eq!(door.kind, EntryKind::Other);
        assert!(!s.outside.join("new.txt").exists());
        s.secret_unchanged();
    }

    #[test]
    fn a_junction_inside_is_still_not_followed() {
        let s = Scene::new();
        junction(&s.granted.join("alias"), &s.granted.join("sub"));
        assert_eq!(
            s.root().read("alias/inner.txt", 0, 100).err(),
            Some(ProviderError::OutsideFolder)
        );
    }

    #[test]
    fn the_folder_replaced_by_a_junction_is_refused_on_reopening() {
        let s = Scene::new();
        let picked = s.root().identity();
        let moved = s.granted.with_file_name("moved");
        fs::rename(&s.granted, &moved).unwrap();
        junction(&s.granted, &moved);
        // The same directory behind a junction is still not the path the person picked.
        assert_eq!(
            FolderRoot::open(&s.granted, Some(picked)).err(),
            Some(ProviderError::OutsideFolder)
        );
        assert_eq!(
            FolderRoot::open(&s.granted, None).err(),
            Some(ProviderError::OutsideFolder)
        );
    }

    #[test]
    fn a_directory_swapped_for_a_junction_between_list_and_read_is_refused() {
        let s = Scene::new();
        fs::write(s.outside.join("inner.txt"), b"outside inner").unwrap();
        let root = s.root();
        assert!(root.list("sub").is_ok());
        fs::rename(s.granted.join("sub"), s.granted.join("sub-old")).unwrap();
        junction(&s.granted.join("sub"), &s.outside);
        assert_eq!(
            root.read("sub/inner.txt", 0, 100).err(),
            Some(ProviderError::OutsideFolder)
        );
        assert_eq!(
            fs::read(s.outside.join("inner.txt")).unwrap(),
            b"outside inner"
        );
    }

    #[test]
    fn device_names_and_streams_are_refused() {
        let s = Scene::new();
        let root = s.root();
        for path in ["CON", "sub/nul.txt", "notes.txt:hidden", "trailing."] {
            assert_eq!(
                root.read(path, 0, 10).err(),
                Some(ProviderError::OutsideFolder),
                "{path}"
            );
            assert_eq!(
                root.write(path, b"x", WriteMode::Create),
                Err(ProviderError::OutsideFolder),
                "{path}"
            );
        }
    }
}
