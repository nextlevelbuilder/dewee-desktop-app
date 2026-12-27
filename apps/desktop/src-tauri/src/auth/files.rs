//! Files an agent linked in chat, opened on this device (`client_chat_file_open`). The
//! rules a path, an answer and a saved name keep, and where a file is saved: under the app's
//! cache, in a folder of the signed-in account's own, cleared when that account signs out or
//! another takes its place. Nothing here opens a file; the host decides what to do with a saved
//! one (`disposition`), and only ever opens a passive type with the system's viewer.
//!
//! The path rule is the one `packages/core/src/chat-file.ts` applies, against the same vectors
//! (`contracts/chat-file/path-vectors.json`).

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use sha2::{Digest, Sha256};

/// Largest file opened: 50 MiB, as on the web.
pub const MAX_FILE_BYTES: usize = 50 * 1024 * 1024;
/// Largest image handed to the conversation to show there: 10 MiB, as on the web.
pub const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
/// Longest path sent.
pub const MAX_FILE_PATH: usize = 1024;
/// The folder under the app's cache that holds opened files, one folder per account inside.
pub const FOLDER: &str = "opened-files";

const FILE_ROUTE: &str = "/v1/files/";

/// Extensions opened with the system's viewer; anything else is shown in its folder.
pub const PASSIVE_EXTENSIONS: [&str; 9] = [
    "png", "jpg", "jpeg", "gif", "webp", "pdf", "txt", "md", "csv",
];

/// Media types served as passive, matched on the type alone, in lower case.
const PASSIVE_TYPES: [&str; 8] = [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "application/pdf",
    "text/plain",
    "text/markdown",
    "text/csv",
];

/// Longest saved name, in characters, with its extension kept.
const MAX_NAME: usize = 200;

/// Names Windows keeps for devices, whatever their extension.
const RESERVED: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// No `..`, no empty segment, and nothing `unsafe` refuses.
fn plain_path(s: &str, unsafe_char: impl Fn(char) -> bool) -> bool {
    !s.contains("..") && !s.contains("//") && !s.chars().any(unsafe_char)
}

/// What a path as written never holds: controls, a space, a backslash, a query or fragment mark.
fn unsafe_raw(c: char) -> bool {
    c <= ' ' || ('\u{7f}'..='\u{9f}').contains(&c) || matches!(c, '\\' | '?' | '#')
}

/// The same once decoded, where an encoded space is a file name's own.
fn unsafe_decoded(c: char) -> bool {
    c < ' ' || ('\u{7f}'..='\u{9f}').contains(&c) || matches!(c, '\\' | '?' | '#')
}

/// `s` with its percent escapes decoded, or none when one is malformed or the result is not UTF-8.
fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(
                u8::from_str_radix(hex, 16)
                    .ok()
                    .filter(|_| hex.bytes().all(|b| b.is_ascii_hexdigit()))?,
            );
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Whether `path` is an agent file path sent as written: on exactly the file route, at most
/// `MAX_FILE_PATH` characters, with no `..`, empty segment, backslash, query, fragment, space or
/// control character, and well-formed escapes that decode to UTF-8 keeping those rules and adding
/// no `/`.
pub fn is_agent_file_path(path: &str) -> bool {
    let length = path.encode_utf16().count();
    if length > MAX_FILE_PATH || length <= FILE_ROUTE.len() || !path.starts_with(FILE_ROUTE) {
        return false;
    }
    if !plain_path(path, unsafe_raw) {
        return false;
    }
    let Some(decoded) = percent_decode(path) else {
        return false;
    };
    plain_path(&decoded, unsafe_decoded)
        && decoded.matches('/').count() == path.matches('/').count()
}

/// Whether a served type is a passive one (`PASSIVE_TYPES`).
pub fn is_passive_type(content_type: Option<&str>) -> bool {
    PASSIVE_TYPES.contains(&type_essence(content_type).as_str())
}

/// A served type alone, in lower case, without its parameters.
fn type_essence(content_type: Option<&str>) -> String {
    content_type
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

/// The raster image type `bytes` begin as (PNG, JPEG, GIF or WebP, by signature), or none. The
/// same signatures as `rasterImageType` in `packages/core/src/chat-file.ts`.
fn raster_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

/// Whether an answer may be shown as an image in the conversation: it was served as a raster type
/// and its bytes begin as that same type. SVG, HTML and a mislabelled file never are.
pub fn is_shown_image(content_type: Option<&str>, bytes: &[u8]) -> bool {
    raster_type(bytes).is_some_and(|is| is == type_essence(content_type))
}

/// Characters a saved name never holds: controls, invisible and direction marks, path
/// separators and what Windows refuses in a name.
fn unsafe_in_name(c: char) -> bool {
    c.is_control()
        || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        || matches!(
            c,
            '\u{ad}' | '\u{61c}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}'
                | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}'
                | '\u{e0001}' | '\u{e0020}'..='\u{e007f}'
        )
}

/// A name safe to save a file under on every platform: the last part of `name` with every
/// unsafe character removed, no leading or trailing dots or spaces, a device name Windows
/// keeps prefixed with `_`, and at most `MAX_NAME` characters with its extension kept. `file`
/// when nothing usable is left. The extension that decides how it is opened is this name's.
pub fn safe_file_name(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let clean: String = last.chars().filter(|&c| !unsafe_in_name(c)).collect();
    let mut clean = clean
        .trim_matches(|c: char| c == '.' || c.is_whitespace())
        .to_owned();
    if clean.is_empty() {
        return "file".to_owned();
    }
    let stem = clean
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if RESERVED.contains(&stem.as_str()) {
        clean.insert(0, '_');
    }
    if clean.chars().count() <= MAX_NAME {
        return clean;
    }
    let ext = clean
        .rfind('.')
        .filter(|&dot| dot > 0 && clean.len() - dot <= 16)
        .map(|dot| clean[dot..].to_owned())
        .unwrap_or_default();
    let keep = MAX_NAME - ext.chars().count();
    let stem: String = clean
        .chars()
        .take(clean.chars().count() - ext.chars().count())
        .take(keep)
        .collect();
    format!("{}{ext}", stem.trim_end())
}

/// The name an answer's `Content-Disposition` gives (`filename*=UTF-8''…` before
/// `filename="…"`), or `fallback`; either way made safe (`safe_file_name`).
pub fn disposition_file_name(disposition: Option<&str>, fallback: &str) -> String {
    let value = disposition.unwrap_or_default();
    let param = |key: &str| {
        value.split(';').find_map(|part| {
            let (k, v) = part.split_once('=')?;
            (k.trim().eq_ignore_ascii_case(key)).then(|| v.trim().to_owned())
        })
    };
    if let Some(star) = param("filename*") {
        let encoded = star
            .get(..7)
            .filter(|p| p.eq_ignore_ascii_case("UTF-8''"))
            .map(|_| &star[7..]);
        if let Some(name) = encoded.and_then(percent_decode) {
            return safe_file_name(&name);
        }
    }
    match param("filename") {
        Some(plain) => safe_file_name(plain.trim_matches('"')),
        None => safe_file_name(fallback),
    }
}

/// The file name a path ends in, decoded.
pub fn path_base_name(path: &str) -> String {
    let last = path.rsplit('/').next().unwrap_or_default();
    percent_decode(last).unwrap_or_else(|| last.to_owned())
}

/// What the host does with a saved file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Disposition {
    /// A passive type, by both its served type and its name: open it with the system's viewer.
    Open,
    /// Anything else: show it in its folder, never open or run it.
    Reveal,
}

/// Open a file only when the server served a passive type and its saved name ends in a passive
/// extension; show anything else in its folder.
pub fn disposition(saved: &Path, passive_type: bool) -> Disposition {
    let ext = saved
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if passive_type && PASSIVE_EXTENSIONS.contains(&ext.as_str()) {
        Disposition::Open
    } else {
        Disposition::Reveal
    }
}

/// The folder of one account's opened files: named by a hash of its id, never the id itself.
pub fn account_folder(cache_root: &Path, account_id: &str) -> PathBuf {
    let digest = Sha256::digest(account_id.as_bytes());
    let name: String = digest[..12].iter().map(|b| format!("{b:02x}")).collect();
    cache_root.join(FOLDER).join(name)
}

/// Numbers the partial files of one process, so two opens at once never share one.
static PARTIAL: AtomicU64 = AtomicU64::new(0);

/// A file saved by `save`.
#[derive(Debug)]
pub struct Saved {
    pub path: PathBuf,
    /// Why the file could not be marked as downloaded (`mark_downloaded`), if it could not:
    /// for the log, as the file is still given to the person.
    pub unmarked: Option<io::Error>,
}

/// Saves `bytes` in `dir` under `name`, or `name (2)`, `name (3)`… when that is taken: never
/// over another file. Written whole and synced to a partial file first (a dot name no saved
/// name has, as `safe_file_name` trims leading dots), marked as downloaded from the internet
/// (`mark_downloaded`, best effort), then linked under its name and the partial removed: the
/// mark is on the file before it has a name anyone can open, and a crash midway leaves no
/// truncated file under a real name, only a partial cleared with the account's other files.
/// A volume without hard links (FAT, exFAT) gets the name claimed as an empty file first and the
/// partial renamed over it, which keeps all of that: the name holds an empty file only for that
/// moment, and the claim is removed again if the rename fails.
pub fn save(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<Saved> {
    fs::create_dir_all(dir)?;
    let partial = dir.join(format!(
        ".partial-{}-{}",
        std::process::id(),
        PARTIAL.fetch_add(1, Ordering::Relaxed)
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&partial)?;
    let written = file.write_all(bytes).and_then(|()| file.sync_all());
    drop(file);
    let saved = written.and_then(|()| {
        let unmarked = mark_downloaded(&partial).err();
        place_free_name(dir, name, &partial, |from, to| fs::hard_link(from, to))
            .map(|path| Saved { path, unmarked })
    });
    let _ = fs::remove_file(&partial);
    saved
}

/// What Windows reads as a file downloaded from the internet: zone 3, the Internet zone.
#[cfg(windows)]
const ZONE_IDENTIFIER: &[u8] = b"[ZoneTransfer]\r\nZoneId=3\r\n";

/// Marks a file an agent supplied as downloaded from the internet, as a browser marks a
/// download, so the system checks it before it runs and opens a document in its protected
/// mode. On Windows the mark of the web: a `Zone.Identifier` stream naming the Internet zone
/// (SmartScreen, Office Protected View). On macOS the `com.apple.quarantine` attribute with the
/// download flag alone (Gatekeeper). Other
/// systems have no such mark; nothing is written there. Both marks belong to the file, not its
/// name, so they hold under every link to it.
#[cfg(windows)]
pub fn mark_downloaded(path: &Path) -> io::Result<()> {
    let mut stream = path.as_os_str().to_owned();
    stream.push(":Zone.Identifier");
    fs::write(stream, ZONE_IDENTIFIER)
}

/// See the Windows `mark_downloaded`.
#[cfg(target_os = "macos")]
pub fn mark_downloaded(path: &Path) -> io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let path = CString::new(path.as_os_str().as_bytes())?;
    let value = quarantine_value(std::time::SystemTime::now());
    // SAFETY: both strings are NUL-terminated and live across the call; `value` is read for
    // exactly its length.
    let done = unsafe {
        libc::setxattr(
            path.as_ptr(),
            QUARANTINE.as_ptr().cast(),
            value.as_ptr().cast(),
            value.len(),
            0,
            0,
        )
    };
    if done == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// See the Windows `mark_downloaded`.
#[cfg(not(any(windows, target_os = "macos")))]
pub fn mark_downloaded(_path: &Path) -> io::Result<()> {
    Ok(())
}

/// The quarantine attribute's name, NUL-terminated.
#[cfg(target_os = "macos")]
const QUARANTINE: &[u8] = b"com.apple.quarantine\0";

/// The quarantine value: the download flag alone (`0x0001`, `QTN_FLAG_DOWNLOAD`), no flag a
/// later approval or assessment would add, then the time in hex seconds and the agent that
/// saved it.
#[cfg(target_os = "macos")]
fn quarantine_value(now: std::time::SystemTime) -> String {
    let seconds = now
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default();
    format!("0001;{seconds:08x};Dewee;")
}

/// Places `partial` under `name` in `dir`, or the first free `name (n)`, never over an existing
/// file: a name taken meanwhile is skipped, not replaced. It is linked there (`link`, a hard link
/// outside tests). A volume that makes no hard links (FAT, exFAT, some redirected folders) fails
/// the link with an error that differs by system, so any failure but a name taken switches to
/// claiming the name as a new empty file (`create_new`, which a taken name fails as well) and
/// renaming the partial over that claim: the file, and the mark on it, move whole.
fn place_free_name(
    dir: &Path,
    name: &str,
    partial: &Path,
    link: impl Fn(&Path, &Path) -> io::Result<()>,
) -> io::Result<PathBuf> {
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
        _ => (name, ""),
    };
    let mut linking = true;
    for n in 1..=1000u32 {
        let candidate = if n == 1 {
            dir.join(name)
        } else {
            dir.join(format!("{stem} ({n}){ext}"))
        };
        if linking {
            match link(partial, &candidate) {
                Ok(()) => return Ok(candidate),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                // No hard links here: claim and rename, for this name and every later one.
                Err(_) => linking = false,
            }
        }
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(claim) => drop(claim),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
        return match fs::rename(partial, &candidate) {
            Ok(()) => Ok(candidate),
            Err(error) => {
                let _ = fs::remove_file(&candidate);
                Err(error)
            }
        };
    }
    Err(io::Error::new(io::ErrorKind::AlreadyExists, "no free name"))
}

/// Removes every opened file of every account. A missing folder is already clear.
pub fn clear(cache_root: &Path) -> io::Result<()> {
    match fs::remove_dir_all(cache_root.join(FOLDER)) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// Removes every opened file except those of the account `keep` (none when signed out).
fn clear_others(cache_root: &Path, keep: Option<&str>) -> io::Result<()> {
    let folder = cache_root.join(FOLDER);
    let entries = match fs::read_dir(&folder) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        other => other?,
    };
    let keep = keep.map(|id| account_folder(cache_root, id));
    let mut result = Ok(());
    for entry in entries {
        let path = entry?.path();
        if keep.as_ref() == Some(&path) {
            continue;
        }
        let removed = if path.is_dir() {
            fs::remove_dir_all(&path)
        } else {
            fs::remove_file(&path)
        };
        if let Err(error) = removed {
            result = Err(error);
        }
    }
    result
}

/// Which account's opened files the cache holds, and whether a clear left some behind.
#[derive(Debug, Default)]
pub struct AccountFiles {
    seen: Option<Option<String>>,
    stale: bool,
}

/// Clears the opened files whenever the signed-in account is not the one last seen: on sign-out,
/// on a switch to another account, and at the first session the app announces. `now` is the
/// account signed in now, if any. A clear that could not finish (a viewer still holding a file,
/// say) is tried again at every later announcement, sparing only the current account's files.
pub fn clear_on_account_change(watch: &Mutex<AccountFiles>, now: Option<&str>, cache_root: &Path) {
    let mut watch = watch
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let now = now.map(str::to_owned);
    if watch.seen.as_ref() != Some(&now) {
        watch.seen = Some(now);
        watch.stale = clear(cache_root).is_err();
    } else if watch.stale {
        watch.stale = clear_others(cache_root, now.as_deref()).is_err();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("dewee-files-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn paths_follow_the_shared_vectors() {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../../../contracts/chat-file/path-vectors.json"
        ))
        .unwrap();
        for path in vectors["accept"].as_array().unwrap() {
            assert!(is_agent_file_path(path.as_str().unwrap()), "accept {path}");
        }
        for case in vectors["refuse"].as_array().unwrap() {
            assert!(
                !is_agent_file_path(case["path"].as_str().unwrap()),
                "refuse {}",
                case["why"]
            );
        }
        assert_eq!(vectors["maxLength"], MAX_FILE_PATH);
        let long = format!(
            "{FILE_ROUTE}{}",
            "a".repeat(MAX_FILE_PATH - FILE_ROUTE.len())
        );
        assert!(is_agent_file_path(&long));
        assert!(!is_agent_file_path(&format!("{long}a")));
    }

    #[test]
    fn saved_names_are_safe_on_every_platform() {
        assert_eq!(safe_file_name("report.pdf"), "report.pdf");
        assert_eq!(safe_file_name("../../etc/passwd"), "passwd");
        assert_eq!(safe_file_name("C:\\Windows\\evil.exe"), "evil.exe");
        assert_eq!(safe_file_name("a:b*c?.txt"), "abc.txt");
        assert_eq!(safe_file_name("CON.txt"), "_CON.txt");
        assert_eq!(safe_file_name("lpt1"), "_lpt1");
        assert_eq!(safe_file_name("notes.txt. . "), "notes.txt");
        assert_eq!(safe_file_name("\u{202e}gnp.exe"), "gnp.exe");
        assert_eq!(safe_file_name("..."), "file");
        assert_eq!(safe_file_name(""), "file");
        let long = safe_file_name(&format!("{}.pdf", "á".repeat(400)));
        assert_eq!(long.chars().count(), MAX_NAME);
        assert!(long.ends_with(".pdf"));
    }

    #[test]
    fn the_answer_names_the_file_or_the_path_does() {
        let both = "attachment; filename=\"r.pdf\"; filename*=UTF-8''b%C3%A1o.pdf";
        assert_eq!(disposition_file_name(Some(both), "x"), "báo.pdf");
        assert_eq!(
            disposition_file_name(Some("attachment; filename=\"../a.txt\""), "x"),
            "a.txt"
        );
        assert_eq!(
            disposition_file_name(None, &path_base_name("/v1/files/a/q3%20final.pdf")),
            "q3 final.pdf"
        );
    }

    #[test]
    fn only_a_passive_type_with_a_passive_name_opens() {
        for name in [
            "a.png", "a.JPG", "a.jpeg", "a.gif", "a.webp", "a.pdf", "a.txt", "a.md", "a.csv",
        ] {
            assert_eq!(
                disposition(Path::new(name), true),
                Disposition::Open,
                "{name}"
            );
        }
        for name in [
            "a.html",
            "a.exe",
            "a.svg",
            "a.pdf.exe",
            "a.bat",
            "a.lnk",
            "noext",
        ] {
            assert_eq!(
                disposition(Path::new(name), true),
                Disposition::Reveal,
                "{name}"
            );
        }
        // A passive name the server did not serve as a passive type is never opened.
        assert_eq!(disposition(Path::new("a.pdf"), false), Disposition::Reveal);
        assert!(is_passive_type(Some("Application/PDF; x=1")));
        assert!(!is_passive_type(Some("text/html")));
        assert!(!is_passive_type(Some("image/svg+xml")));
        assert!(!is_passive_type(None));
    }

    #[test]
    fn a_save_never_overwrites_and_lands_in_the_accounts_own_folder() {
        let root = scratch("save");
        let dir = account_folder(&root, "account-1");
        assert!(dir.starts_with(root.join(FOLDER)));
        assert!(!dir.to_string_lossy().contains("account-1"));
        assert_ne!(dir, account_folder(&root, "account-2"));
        let first = save(&dir, "q3.pdf", b"one").unwrap().path;
        let second = save(&dir, "q3.pdf", b"two").unwrap().path;
        assert_eq!(first, dir.join("q3.pdf"));
        assert_eq!(second, dir.join("q3 (2).pdf"));
        assert_eq!(fs::read(&first).unwrap(), b"one");
        assert_eq!(fs::read(&second).unwrap(), b"two");
        // Each was written to a partial file first; none is left behind.
        let mut names: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, ["q3 (2).pdf", "q3.pdf"]);
        clear(&root).unwrap();
        assert!(!root.join(FOLDER).exists());
        clear(&root).unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn opened_files_are_cleared_on_sign_out_and_account_switch_only() {
        let root = scratch("clear");
        let last = Mutex::new(AccountFiles::default());
        let file = |account: &str| {
            save(&account_folder(&root, account), "a.txt", b"x")
                .unwrap()
                .path
        };
        // The first session announced clears what an earlier run left.
        let left = file("a");
        clear_on_account_change(&last, Some("a"), &root);
        assert!(!left.exists());
        // The same account again (a workspace switch, a refresh) keeps its files.
        let kept = file("a");
        clear_on_account_change(&last, Some("a"), &root);
        assert!(kept.exists());
        // Another account, then signing out, each clear them.
        clear_on_account_change(&last, Some("b"), &root);
        assert!(!kept.exists());
        let again = file("b");
        clear_on_account_change(&last, None, &root);
        assert!(!again.exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_clear_that_could_not_finish_is_tried_again_sparing_the_current_accounts_files() {
        let root = scratch("retry");
        let last = Mutex::new(AccountFiles::default());
        clear_on_account_change(&last, Some("a"), &root);
        // Something in the way: the clear on the switch to "b" fails.
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join(FOLDER), b"in the way").unwrap();
        clear_on_account_change(&last, Some("b"), &root);
        assert!(root.join(FOLDER).is_file());
        // Once it is out of the way, the next announcement removes what "a" left, not what "b" opened.
        fs::remove_file(root.join(FOLDER)).unwrap();
        let left = save(&account_folder(&root, "a"), "a.txt", b"x")
            .unwrap()
            .path;
        let opened = save(&account_folder(&root, "b"), "b.txt", b"x")
            .unwrap()
            .path;
        clear_on_account_change(&last, Some("b"), &root);
        assert!(!left.exists());
        assert!(opened.exists());
        // Done: later announcements of the same account keep its files.
        let other = save(&account_folder(&root, "a"), "c.txt", b"x")
            .unwrap()
            .path;
        clear_on_account_change(&last, Some("b"), &root);
        assert!(other.exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_saved_file_is_marked_as_downloaded_from_the_internet() {
        let root = scratch("mark");
        let saved = save(&root, "setup.exe", b"MZ").unwrap();
        assert_eq!(fs::read(&saved.path).unwrap(), b"MZ");
        #[cfg(windows)]
        {
            assert!(saved.unmarked.is_none(), "{:?}", saved.unmarked);
            let mut stream = saved.path.as_os_str().to_owned();
            stream.push(":Zone.Identifier");
            assert_eq!(fs::read(stream).unwrap(), ZONE_IDENTIFIER);
        }
        #[cfg(target_os = "macos")]
        {
            use std::ffi::CString;
            use std::os::unix::ffi::OsStrExt;
            assert!(saved.unmarked.is_none(), "{:?}", saved.unmarked);
            let path = CString::new(saved.path.as_os_str().as_bytes()).unwrap();
            let mut value = [0u8; 128];
            // SAFETY: NUL-terminated names and a buffer of the length given.
            let len = unsafe {
                libc::getxattr(
                    path.as_ptr(),
                    QUARANTINE.as_ptr().cast(),
                    value.as_mut_ptr().cast(),
                    value.len(),
                    0,
                    0,
                )
            };
            assert!(len > 0, "{}", io::Error::last_os_error());
            let value = std::str::from_utf8(&value[..len as usize]).unwrap();
            assert!(value.starts_with("0001;"), "{value}");
            assert!(value.ends_with(";Dewee;"), "{value}");
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        assert!(saved.unmarked.is_none());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_volume_without_hard_links_still_saves_under_a_free_name_never_over_a_file() {
        let root = scratch("nolink");
        let dir = root.join("files");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a.zip"), b"theirs").unwrap();
        let no_links = |_: &Path, _: &Path| -> io::Result<()> {
            Err(io::Error::new(io::ErrorKind::Unsupported, "no hard links"))
        };
        for (n, (bytes, want)) in [(b"one".as_slice(), "a (2).zip"), (b"two", "a (3).zip")]
            .into_iter()
            .enumerate()
        {
            let partial = dir.join(format!(".partial-test-{n}"));
            fs::write(&partial, bytes).unwrap();
            let placed = place_free_name(&dir, "a.zip", &partial, no_links).unwrap();
            assert_eq!(placed, dir.join(want));
            // The whole file moved: its bytes under the name, no partial left behind.
            assert_eq!(fs::read(&placed).unwrap(), bytes);
            assert!(!partial.exists());
        }
        assert_eq!(fs::read(dir.join("a.zip")).unwrap(), b"theirs");
        // A partial that cannot be moved leaves no empty claim under the name.
        let missing = dir.join(".partial-missing");
        assert!(place_free_name(&dir, "b.zip", &missing, no_links).is_err());
        assert!(!dir.join("b.zip").exists());
        let _ = fs::remove_dir_all(&root);
    }
}
