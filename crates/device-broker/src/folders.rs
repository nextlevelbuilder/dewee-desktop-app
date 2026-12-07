//! The folder registry: the folders the person picked in the consent window on this
//! device, each named by a folder id the broker mints. A folder grant names
//! `folder:<folder_id>`; the folder's path stays on this device and is never sent.

use dewee_device_protocol::{
    is_folder_id, NameError, ResourceRef, FOLDER_ID_CHARS, FOLDER_ID_PREFIX, FOLDER_RESOURCE_PREFIX,
};
use serde::{Deserialize, Serialize};
use std::fmt;

/// The most folders the registry keeps. Picking another drops the oldest one no held grant
/// and no kept consent names.
pub const MAX_FOLDERS: usize = 64;

/// Longest folder label, in characters.
pub const MAX_FOLDER_LABEL_CHARS: usize = 64;

/// Longest folder path the registry keeps, in UTF-8 bytes.
pub const MAX_FOLDER_PATH_BYTES: usize = 4096;

/// A folder id as the broker mints it: `fld-` and 26 characters of the lowercase RFC 4648
/// base32 alphabet, 130 bits from the OS's secure random source.
#[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct FolderId(String);

impl FolderId {
    /// Validates and wraps `s`.
    pub fn new(s: impl Into<String>) -> Result<Self, NameError> {
        let s = s.into();
        if is_folder_id(&s) {
            Ok(Self(s))
        } else {
            Err(NameError::InvalidChar)
        }
    }

    /// The folder named by `resource`, when it is `folder:<folder_id>`.
    pub fn of_resource(resource: &ResourceRef) -> Option<Self> {
        let id = resource.as_str().strip_prefix(FOLDER_RESOURCE_PREFIX)?;
        Self::new(id).ok()
    }

    /// A fresh id, or `None` when the OS's secure random source fails.
    pub(crate) fn mint() -> Option<Self> {
        const ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
        let mut bytes = [0u8; 17];
        getrandom::getrandom(&mut bytes).ok()?;
        let mut id = String::with_capacity(FOLDER_ID_PREFIX.len() + FOLDER_ID_CHARS);
        id.push_str(FOLDER_ID_PREFIX);
        for i in 0..FOLDER_ID_CHARS {
            // Five bits at bit offset 5 * i, most significant first.
            let bit = 5 * i;
            let pair = u16::from(bytes[bit / 8]) << 8 | u16::from(bytes[bit / 8 + 1]);
            let index = (pair >> (11 - bit % 8)) & 0x1f;
            id.push(char::from(ALPHABET[usize::from(index)]));
        }
        Self::new(id).ok()
    }

    /// The id text.
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// The resource naming this folder, `folder:<folder_id>`.
    pub fn resource(&self) -> ResourceRef {
        ResourceRef::new(format!("{FOLDER_RESOURCE_PREFIX}{}", self.0))
            .expect("a folder id makes a valid resource")
    }
}

impl TryFrom<String> for FolderId {
    type Error = NameError;
    fn try_from(s: String) -> Result<Self, NameError> {
        Self::new(s)
    }
}

impl From<FolderId> for String {
    fn from(v: FolderId) -> String {
        v.0
    }
}

impl fmt::Debug for FolderId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "FolderId({})", self.0)
    }
}

impl fmt::Display for FolderId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// A directory's identity on its file system, read from an open handle: the device and
/// inode on Unix, the volume serial number and file index on Windows. A path that names a
/// directory with another identity names another directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FolderIdentity {
    /// The device (Unix) or volume serial number (Windows).
    pub dev: u64,
    /// The inode (Unix) or file index (Windows).
    pub ino: u64,
}

/// A folder the person picked, as the host found it when they picked it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PickedFolder {
    /// The absolute path. It never leaves this device, and `Debug` never prints it.
    pub path: String,
    /// What the person sees: the folder's own name, as plain text.
    pub label: String,
    /// The directory's identity when it was picked.
    pub identity: FolderIdentity,
}

impl PickedFolder {
    /// True when the folder can be kept: a non-empty path of at most
    /// [`MAX_FOLDER_PATH_BYTES`] without control characters, and a label of 1 to
    /// [`MAX_FOLDER_LABEL_CHARS`] characters with no control or invisible format character.
    pub fn is_valid(&self) -> bool {
        let n = self.label.chars().count();
        !self.path.is_empty()
            && self.path.len() <= MAX_FOLDER_PATH_BYTES
            && !self.path.chars().any(char::is_control)
            && (1..=MAX_FOLDER_LABEL_CHARS).contains(&n)
            && self.label.trim() == self.label
            && !self.label.chars().any(|c| c.is_control() || is_format(c))
    }
}

/// Unicode format characters that can reorder or hide text.
pub(crate) fn is_format(c: char) -> bool {
    matches!(c,
        '\u{00AD}' | '\u{061C}' | '\u{180E}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}'
        | '\u{2028}' | '\u{2029}' | '\u{2060}'..='\u{206F}' | '\u{FEFF}' | '\u{FFF9}'..='\u{FFFB}')
}

impl fmt::Debug for PickedFolder {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // The path names the person's files; it is never printed.
        f.debug_struct("PickedFolder")
            .field("path", &format_args!("[redacted]"))
            .field("label", &self.label)
            .field("identity", &self.identity)
            .finish()
    }
}

/// The registry, oldest first.
#[derive(Debug, Default)]
pub(crate) struct Folders {
    entries: Vec<(FolderId, PickedFolder)>,
}

impl Folders {
    pub(crate) fn get(&self, id: &FolderId) -> Option<&PickedFolder> {
        self.entries.iter().find(|(i, _)| i == id).map(|(_, f)| f)
    }

    pub(crate) fn contains(&self, id: &FolderId) -> bool {
        self.get(id).is_some()
    }

    /// The id already given to this folder: the same path and the same directory.
    pub(crate) fn find(&self, folder: &PickedFolder) -> Option<&FolderId> {
        self.entries
            .iter()
            .find(|(_, f)| f.path == folder.path && f.identity == folder.identity)
            .map(|(i, _)| i)
    }

    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }

    /// The oldest folder `in_use` does not hold.
    pub(crate) fn oldest_unused(&self, in_use: impl Fn(&FolderId) -> bool) -> Option<FolderId> {
        self.entries
            .iter()
            .map(|(i, _)| i)
            .find(|i| !in_use(i))
            .cloned()
    }

    /// Adds or refreshes a folder; it becomes the newest.
    pub(crate) fn insert(&mut self, id: FolderId, folder: PickedFolder) {
        self.remove(&id);
        self.entries.push((id, folder));
    }

    pub(crate) fn remove(&mut self, id: &FolderId) {
        self.entries.retain(|(i, _)| i != id);
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = &(FolderId, PickedFolder)> {
        self.entries.iter()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minted_ids_are_valid_and_differ() {
        let a = FolderId::mint().unwrap();
        let b = FolderId::mint().unwrap();
        assert_ne!(a, b);
        assert!(is_folder_id(a.as_str()));
        assert_eq!(FolderId::of_resource(&a.resource()), Some(a.clone()));
        assert_eq!(
            FolderId::of_resource(&ResourceRef::new("folder:pick").unwrap()),
            None
        );
        assert!(FolderId::new("fld-x").is_err());
    }

    #[test]
    fn debug_never_prints_the_path() {
        let folder = PickedFolder {
            path: "/home/someone/Private".into(),
            label: "Private".into(),
            identity: FolderIdentity { dev: 1, ino: 2 },
        };
        let shown = format!("{folder:?}");
        assert!(!shown.contains("/home"), "{shown}");
        assert!(shown.contains("Private"));
    }

    #[test]
    fn labels_and_paths_are_bounded_plain_text() {
        let ok = PickedFolder {
            path: "/tmp/Báo cáo".into(),
            label: "Báo cáo".into(),
            identity: FolderIdentity { dev: 1, ino: 2 },
        };
        assert!(ok.is_valid());
        let with = |path: &str, label: &str| PickedFolder {
            path: path.into(),
            label: label.into(),
            ..ok.clone()
        };
        let long = "a".repeat(MAX_FOLDER_LABEL_CHARS + 1);
        for (path, label) in [
            ("", "x"),
            ("/tmp/x", ""),
            ("/tmp/x", " x"),
            ("/tmp/x", "a\u{202E}b"),
            ("/tmp/x", "a\nb"),
            ("/tmp/x", long.as_str()),
            ("/tmp/\u{0}x", "x"),
        ] {
            assert!(!with(path, label).is_valid(), "{path:?} {label:?}");
        }
    }
}
