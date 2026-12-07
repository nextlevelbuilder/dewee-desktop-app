//! Scoped native folder access for the Dewee control session (ADR 0007): the folders the
//! person picked in the consent dialog, each reached only through a directory handle the
//! broker opened when a grant named it.
//!
//! [`FileFolders`] implements [`FolderProvider`], so it is reachable only through the
//! control session's policy path, under the same lanes, enablement, policy and grant
//! checks as every other provider. It holds no authority of its own. [`FolderRoot`] does
//! the file work: component by component from the held handle, never following a link or
//! reparse point, refusing a folder whose path no longer names the directory the person
//! picked, writing atomically through a temporary file in the same directory.
//!
//! A file with more than one name (a hard link) may be reached from outside the folder,
//! so it is neither read nor replaced: [`ProviderError::OutsideFolder`]
//! (`wrong_resource`). A write never changes a file through another of its names anyway:
//! it renames a new file into place.
//!
//! A write's temporary file, `.dewee-write-<24 hex digits>.tmp`, is left only when the
//! broker ends mid-write. `files.list` never shows one, and one over an hour old is
//! removed when the folder is opened or a write goes to its directory.

mod root;

pub use root::{folder_label, FileRead, FolderRoot, Listing};

use dewee_desktop_control::{ActionOutput, FilesAction, FolderProvider, ProviderError};
use dewee_device_broker::{FolderId, PickedFolder, Resolved, TargetState};
use dewee_device_protocol::{ResourceRef, TargetId};
use std::collections::HashMap;
use std::path::Path;

/// The folders open on this device, by id.
#[derive(Debug, Default)]
pub struct FileFolders {
    open: HashMap<FolderId, FolderRoot>,
}

impl FileFolders {
    /// No folder open.
    pub fn new() -> Self {
        Self::default()
    }

    /// The open folder `resource` names.
    fn root(&self, resource: &ResourceRef) -> Result<&FolderRoot, ProviderError> {
        FolderId::of_resource(resource)
            .and_then(|id| self.open.get(&id))
            .ok_or(ProviderError::OutsideFolder)
    }
}

impl FolderProvider for FileFolders {
    fn inspect(&self, path: &str) -> Result<PickedFolder, ProviderError> {
        let path = Path::new(path);
        let root = FolderRoot::open(path, None)?;
        Ok(PickedFolder {
            path: path
                .to_str()
                .ok_or(ProviderError::OutsideFolder)?
                .to_string(),
            label: folder_label(path),
            identity: root.identity(),
        })
    }

    fn open(&mut self, id: &FolderId, folder: &PickedFolder) -> Result<(), ProviderError> {
        if let Some(root) = self.open.get(id) {
            if root.identity() == folder.identity && root.check_intact().is_ok() {
                return Ok(());
            }
        }
        let root = FolderRoot::open(Path::new(&folder.path), Some(folder.identity));
        match root {
            Ok(root) => {
                root.sweep_stale_temps();
                self.open.insert(id.clone(), root);
                Ok(())
            }
            Err(e) => {
                // A folder that cannot be opened as picked stays closed.
                self.open.remove(id);
                Err(e)
            }
        }
    }

    fn close(&mut self, id: &FolderId) {
        self.open.remove(id);
    }

    fn resolve(&self, target: &TargetId) -> TargetState {
        let intact = ResourceRef::new(target.as_str())
            .ok()
            .and_then(|r| self.root(&r).ok().map(FolderRoot::check_intact))
            .is_some_and(|r| r.is_ok());
        TargetState {
            target_id: target.clone(),
            resolved: if intact {
                Resolved::Folder
            } else {
                Resolved::Missing
            },
        }
    }

    fn perform(
        &self,
        resource: &ResourceRef,
        action: &FilesAction,
    ) -> Result<ActionOutput, ProviderError> {
        let root = self.root(resource)?;
        Ok(match action {
            FilesAction::List { path } => {
                let listing = root.list(path)?;
                ActionOutput::FolderEntries {
                    entries: listing.entries,
                    truncated: listing.truncated,
                }
            }
            FilesAction::Read {
                path,
                offset_bytes,
                max_bytes,
            } => {
                let read = root.read(path, *offset_bytes, *max_bytes)?;
                ActionOutput::FileContent {
                    content: read.content,
                    size_bytes: read.size_bytes,
                    truncated: read.truncated,
                }
            }
            FilesAction::Write {
                path,
                content,
                mode,
            } => ActionOutput::Written {
                bytes_written: root.write(path, content, *mode)?,
            },
        })
    }
}
