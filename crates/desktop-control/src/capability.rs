//! The capabilities a workspace policy rules on. The Gateway states one effect per
//! capability (`computer.device.policy`), and the broker applies it to each action of the
//! capability.

use crate::action::DesktopAction;
use crate::elements::ElementAction;
use crate::files::{action_access, FilesAction};
use dewee_device_protocol::Access;

/// One capability of the workspace policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Capability {
    /// Seeing the screen and which displays, apps and windows there are.
    Screen,
    /// The pointer, the keyboard, opening apps and switching windows.
    Input,
    /// Reading the clipboard.
    ClipboardRead,
    /// Writing the clipboard.
    ClipboardWrite,
    /// Listing and reading the files of a folder.
    FilesRead,
    /// Writing files in a folder. Never allowed without asking.
    FilesWrite,
}

impl Capability {
    /// The capability that rules `action`. `None` for `observe.wait`, which reads nothing
    /// and changes nothing, and for a name outside the action table.
    pub fn of(action: &str) -> Option<Self> {
        match action {
            "observe.wait" => None,
            "clipboard.read" => Some(Self::ClipboardRead),
            "clipboard.write" => Some(Self::ClipboardWrite),
            "files.write" => Some(Self::FilesWrite),
            _ if FilesAction::NAMES.contains(&action) => Some(Self::FilesRead),
            _ if DesktopAction::NAMES.contains(&action)
                || ElementAction::NAMES.contains(&action) =>
            {
                match action_access(action)? {
                    Access::Control => Some(Self::Input),
                    Access::Observe => Some(Self::Screen),
                }
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::collections::BTreeMap;

    /// The pinned table names each action's capability, `""` for none.
    #[test]
    fn every_action_has_the_pinned_capability() {
        let path = format!(
            "{}/../protocol/fixtures/v1/policy.capabilities.json",
            env!("CARGO_MANIFEST_DIR")
        );
        let pinned: BTreeMap<String, Value> =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let ours: BTreeMap<String, Value> = DesktopAction::NAMES
            .iter()
            .chain(FilesAction::NAMES)
            .chain(ElementAction::NAMES)
            .map(|name| {
                let capability = match Capability::of(name) {
                    None => "",
                    Some(Capability::Screen) => "screen",
                    Some(Capability::Input) => "input",
                    Some(Capability::ClipboardRead) => "clipboard_read",
                    Some(Capability::ClipboardWrite) => "clipboard_write",
                    Some(Capability::FilesRead) => "files_read",
                    Some(Capability::FilesWrite) => "files_write",
                };
                ((*name).to_owned(), Value::from(capability))
            })
            .collect();
        assert_eq!(ours, pinned);
        assert_eq!(Capability::of("shell.exec"), None);
    }
}
