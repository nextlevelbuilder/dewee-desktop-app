//! PROPOSAL: folder grants. A person picks a folder in the device's native consent
//! dialog; the broker names it `folder:<folder_id>`, and the folder's path never leaves
//! the device. A folder grant lists only the `files.*` actions, and only a folder grant
//! lists them.

use crate::FailureCode;

/// Most bytes of file content one `files.read` returns and one `files.write` writes
/// (1 MiB).
pub const MAX_FILE_BYTES: usize = 1 << 20;

/// What `files.read` returns when `max_bytes` is absent (256 KiB).
pub const DEFAULT_FILE_READ_BYTES: u64 = 256 * 1024;

/// Largest encoded `files.write` command and `files.read` result, which carry up to
/// [`MAX_FILE_BYTES`] of content as base64 (2 MiB). Every other command and non-capture
/// result stays within [`crate::MAX_MESSAGE_BYTES`].
pub const MAX_FILE_MESSAGE_BYTES: usize = 2 * 1024 * 1024;

/// Longest path below a folder root, in UTF-8 bytes.
pub const MAX_FILE_PATH_BYTES: usize = 1024;

/// Longest component of a path below a folder root, in UTF-8 bytes.
pub const MAX_FILE_PATH_COMPONENT_BYTES: usize = 255;

/// Most entries one `files.list` result carries.
pub const MAX_FILE_LIST_ENTRIES: usize = 500;

/// The resource of a grant request that asks the person to pick a folder. A grant always
/// names the folder picked, never this.
pub const FOLDER_PICK: &str = "folder:pick";

/// Every resource naming a folder starts with this.
pub const FOLDER_RESOURCE_PREFIX: &str = "folder:";

/// A folder id starts with this, followed by [`FOLDER_ID_CHARS`] characters of the
/// lowercase RFC 4648 base32 alphabet (`a`-`z`, `2`-`7`).
pub const FOLDER_ID_PREFIX: &str = "fld-";

/// The number of base32 characters after [`FOLDER_ID_PREFIX`] (130 bits).
pub const FOLDER_ID_CHARS: usize = 26;

/// The action names of folder grants, in the contract's table order.
pub const FILE_ACTIONS: [&str; 3] = ["files.list", "files.read", "files.write"];

/// True for an action that runs only under a folder grant.
pub fn is_file_action(action: &str) -> bool {
    FILE_ACTIONS.contains(&action)
}

/// True for a folder id as the broker mints it: `fld-` and 26 characters of `a`-`z` and
/// `2`-`7`.
pub fn is_folder_id(id: &str) -> bool {
    id.strip_prefix(FOLDER_ID_PREFIX).is_some_and(|rest| {
        rest.len() == FOLDER_ID_CHARS
            && rest
                .bytes()
                .all(|b| b.is_ascii_lowercase() || (b'2'..=b'7').contains(&b))
    })
}

/// True when `resource` names a folder: `folder:<folder_id>`, or [`FOLDER_PICK`] when
/// `pick` is true (a grant request).
pub fn is_folder_resource(resource: &str, pick: bool) -> bool {
    (pick && resource == FOLDER_PICK)
        || resource
            .strip_prefix(FOLDER_RESOURCE_PREFIX)
            .is_some_and(is_folder_id)
}

/// Checks a path below a folder root, as the Gateway does: UTF-8 relative to the root
/// with `/` separators; no leading `/`, drive letter or backslash and no `..` component
/// (`wrong_resource`, as it would leave the folder); at most [`MAX_FILE_PATH_BYTES`] bytes
/// and each component at most [`MAX_FILE_PATH_COMPONENT_BYTES`]; no control character and
/// no empty or `.` component (`invalid_command`). `""` is the root, which only
/// `files.list` takes (`root` true).
pub fn validate_file_path(path: &str, root: bool) -> Result<(), FailureCode> {
    let invalid = Err(FailureCode::InvalidCommand);
    let escape = Err(FailureCode::WrongResource);
    if path.is_empty() {
        return if root { Ok(()) } else { invalid };
    }
    let bytes = path.as_bytes();
    let drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    if path.starts_with('/') || path.contains('\\') || drive {
        return escape;
    }
    if path.len() > MAX_FILE_PATH_BYTES {
        return invalid;
    }
    for c in path.split('/') {
        if c == ".." {
            return escape;
        }
        if c.len() > MAX_FILE_PATH_COMPONENT_BYTES {
            return invalid;
        }
    }
    if path.chars().any(char::is_control) {
        return invalid;
    }
    if path.split('/').any(|c| c.is_empty() || c == ".") {
        return invalid;
    }
    Ok(())
}

/// True for a name a `files.list` entry may carry: one valid path component.
pub fn is_file_entry_name(name: &str) -> bool {
    !name.contains('/') && validate_file_path(name, false).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folder_ids_and_resources() {
        let id = format!("fld-{}", "a2".repeat(13));
        assert!(is_folder_id(&id));
        assert!(is_folder_resource(&format!("folder:{id}"), false));
        assert!(!is_folder_resource(FOLDER_PICK, false));
        assert!(is_folder_resource(FOLDER_PICK, true));
        for bad in [
            "fld-",
            "fld-aaaaaaaaaaaaaaaaaaaaaaaaa",
            "fld-aaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "fld-AAAAAAAAAAAAAAAAAAAAAAAAAA",
            "fld-aaaaaaaaaaaaaaaaaaaaaaaaa1",
            "fld-aaaaaaaaaaaaaaaaaaaaaaaaa8",
            "dir-aaaaaaaaaaaaaaaaaaaaaaaaaa",
        ] {
            assert!(!is_folder_id(bad), "{bad}");
        }
        assert!(!is_folder_resource("folder:reports", false));
        assert!(!is_folder_resource("desktop:dev-1", true));
    }

    #[test]
    fn paths_that_leave_the_folder_are_wrong_resource() {
        for p in [
            "/etc/passwd",
            "/",
            "..",
            "../x",
            "a/../b",
            "a/..",
            "C:",
            "c:/Windows",
            "C:x",
            "a:b",
            "a\\b",
            "\\\\server\\share",
        ] {
            assert_eq!(
                validate_file_path(p, true),
                Err(FailureCode::WrongResource),
                "{p}"
            );
        }
    }

    #[test]
    fn malformed_paths_are_invalid() {
        let long_component = "a".repeat(MAX_FILE_PATH_COMPONENT_BYTES + 1);
        let long_path = vec!["a".repeat(100); 11].join("/");
        assert!(long_path.len() > MAX_FILE_PATH_BYTES);
        for p in [
            "a//b",
            "a/",
            "./a",
            "a/./b",
            ".",
            "a\u{0}b",
            "a\nb",
            "a\u{7f}",
            "a\u{85}",
            long_component.as_str(),
            long_path.as_str(),
        ] {
            assert_eq!(
                validate_file_path(p, true),
                Err(FailureCode::InvalidCommand),
                "{p:?}"
            );
        }
        // Only a list takes the root.
        assert_eq!(validate_file_path("", true), Ok(()));
        assert_eq!(
            validate_file_path("", false),
            Err(FailureCode::InvalidCommand)
        );
    }

    #[test]
    fn ordinary_paths_pass() {
        let at_limit = "é".repeat(MAX_FILE_PATH_COMPONENT_BYTES / 2);
        for p in [
            "a",
            "Báo cáo/2026/q4.xlsx",
            ".hidden",
            "a..b",
            "...",
            "ab:c",
            "1:x",
            at_limit.as_str(),
        ] {
            assert_eq!(validate_file_path(p, false), Ok(()), "{p}");
        }
        assert!(is_file_entry_name("notes.txt"));
        assert!(!is_file_entry_name("a/b"));
        assert!(!is_file_entry_name(".."));
        assert!(!is_file_entry_name("a\\b"));
    }
}
