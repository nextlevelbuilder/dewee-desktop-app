//! The folder registry: the folders the person picked in the consent window on this
//! device, each named by a folder id the broker mints. A folder grant names
//! `folder:<folder_id>`; the folder's path stays on this device and is never sent.

use dewee_device_protocol::{
    is_disguising_char, is_folder_id, NameError, PrincipalId, ResourceRef, TenantId,
    FOLDER_ID_CHARS, FOLDER_ID_PREFIX, FOLDER_RESOURCE_PREFIX,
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
/// inode on Unix, the volume serial number and file index on Windows, and its creation
/// time. A path that names a directory with another identity names another directory: a
/// folder deleted and made again, even at the same path and under a reused inode, is
/// another folder, so the old one's id never reaches it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FolderIdentity {
    /// The device (Unix) or volume serial number (Windows).
    pub dev: u64,
    /// The inode (Unix) or file index (Windows).
    pub ino: u64,
    /// When the directory was created, in nanoseconds since the Unix epoch, where the file
    /// system records it; 0 where it does not, and then only `dev` and `ino` tell folders
    /// apart.
    #[serde(default)]
    pub created_ns: u64,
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
            && !self.label.chars().any(is_disguising_char)
    }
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

/// The person a folder was picked for: the signed-in tenant and principal when they picked
/// it. Only that person's grants may name it.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FolderOwner {
    /// The tenant.
    pub tenant_id: TenantId,
    /// The person.
    pub principal_id: PrincipalId,
}

/// One kept folder.
#[derive(Debug)]
pub(crate) struct Entry {
    pub(crate) id: FolderId,
    pub(crate) owner: FolderOwner,
    pub(crate) folder: PickedFolder,
}

/// The registry, oldest first.
#[derive(Debug, Default)]
pub(crate) struct Folders {
    entries: Vec<Entry>,
}

impl Folders {
    pub(crate) fn get(&self, id: &FolderId) -> Option<&Entry> {
        self.entries.iter().find(|e| e.id == *id)
    }

    /// True when `id` names a kept folder picked for `owner`.
    pub(crate) fn owned_by(&self, id: &FolderId, owner: &FolderOwner) -> bool {
        self.get(id).is_some_and(|e| e.owner == *owner)
    }

    /// The id already given to this folder for `owner`: the same directory, by its file
    /// system identity, whatever path spelling or location it was picked under.
    pub(crate) fn find(&self, folder: &PickedFolder, owner: &FolderOwner) -> Option<&FolderId> {
        self.entries
            .iter()
            .find(|e| e.owner == *owner && e.folder.identity == folder.identity)
            .map(|e| &e.id)
    }

    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }

    /// The oldest folder `in_use` does not hold.
    pub(crate) fn oldest_unused(&self, in_use: impl Fn(&FolderId) -> bool) -> Option<FolderId> {
        self.entries
            .iter()
            .map(|e| &e.id)
            .find(|i| !in_use(i))
            .cloned()
    }

    /// Adds or refreshes a folder; it becomes the newest.
    pub(crate) fn insert(&mut self, id: FolderId, owner: FolderOwner, folder: PickedFolder) {
        self.remove(&id);
        self.entries.push(Entry { id, owner, folder });
    }

    pub(crate) fn remove(&mut self, id: &FolderId) {
        self.entries.retain(|e| e.id != *id);
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = &Entry> {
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
            identity: FolderIdentity {
                dev: 1,
                ino: 2,
                created_ns: 0,
            },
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
            identity: FolderIdentity {
                dev: 1,
                ino: 2,
                created_ns: 0,
            },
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
            // Every format character of the protocol's list, not only bidi ones.
            ("/tmp/x", "a\u{0600}b"),
            ("/tmp/x", "a\u{1D173}b"),
            ("/tmp/x", "a\u{2028}b"),
            ("/tmp/x", "a\nb"),
            ("/tmp/x", long.as_str()),
            ("/tmp/\u{0}x", "x"),
        ] {
            assert!(!with(path, label).is_valid(), "{path:?} {label:?}");
        }
    }
}
