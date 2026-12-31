//! The folder actions of the action table (`files.list`, `files.read`, `files.write`), the
//! check of a folder command, and the trait a folder provider implements.
//!
//! A folder grant names `folder:<folder_id>`: a folder the person picked in the consent
//! window, whose path never leaves the device. A command under it targets that folder
//! itself (`target_id` is the resource) and names a path relative to the folder's root.

use crate::action::DesktopAction;
use crate::command::{is_target, resource_names_this_device};
use crate::elements::ElementAction;
use crate::provider::{ActionOutput, ProviderError};
use base64::Engine;
use dewee_device_broker::{FolderId, PickedFolder, Risk, TargetState};
use dewee_device_protocol::{
    is_file_action, is_folder_resource, parse_command, strict, validate_file_path, Access,
    ActionName, CommandEnvelope, FailureCode, ParsedCommand, Presence, ResourceRef, TargetId,
    DEFAULT_FILE_READ_BYTES, FILE_ACTIONS, MAX_FILE_BYTES,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fmt;

/// How `files.write` treats an existing entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WriteMode {
    /// The file must not exist yet (`path_exists` otherwise).
    Create,
    /// The file must exist and be a regular file (`path_not_found` or `not_a_file`
    /// otherwise).
    Replace,
}

/// One folder action, parsed and bounded.
#[derive(Clone, PartialEq, Eq)]
pub enum FilesAction {
    /// `files.list`: the entries of a directory, `""` being the folder's root.
    List {
        /// Relative to the folder's root.
        path: String,
    },
    /// `files.read`: up to `max_bytes` of a regular file, from `offset_bytes`.
    Read {
        /// Relative to the folder's root.
        path: String,
        /// Where to start, in bytes.
        offset_bytes: u64,
        /// The most bytes returned, 1 to [`MAX_FILE_BYTES`].
        max_bytes: u64,
    },
    /// `files.write`: writes a whole regular file atomically.
    Write {
        /// Relative to the folder's root.
        path: String,
        /// The decoded content, at most [`MAX_FILE_BYTES`].
        content: Vec<u8>,
        /// Create or replace.
        mode: WriteMode,
    },
}

impl fmt::Debug for FilesAction {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Paths and content are the person's; only their sizes are shown.
        match self {
            Self::List { path } => write!(f, "List([path; {} bytes])", path.len()),
            Self::Read {
                path,
                offset_bytes,
                max_bytes,
            } => write!(
                f,
                "Read([path; {} bytes], offset {offset_bytes}, max {max_bytes})",
                path.len()
            ),
            Self::Write {
                path,
                content,
                mode,
            } => write!(
                f,
                "Write([path; {} bytes], [content; {} bytes], {mode:?})",
                path.len(),
                content.len()
            ),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListArgs {
    path: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadArgs {
    path: String,
    #[serde(default)]
    offset_bytes: Option<u64>,
    #[serde(default)]
    max_bytes: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WriteArgs {
    path: String,
    content_base64: String,
    mode: WriteMode,
}

/// Reads the arguments into their shape: `invalid_command` for an unknown, missing,
/// repeated or `null` argument, or one of the wrong type.
fn args<T: for<'de> Deserialize<'de>>(map: &Map<String, Value>) -> Result<T, FailureCode> {
    if map.values().any(Value::is_null) {
        return Err(FailureCode::InvalidCommand);
    }
    strict::from_value(Value::Object(map.clone())).map_err(|_| FailureCode::InvalidCommand)
}

impl FilesAction {
    /// Every wire name, in the contract's table order.
    pub const NAMES: &'static [&'static str] = &FILE_ACTIONS;

    /// Parses `action` with `args`, checking every bound as the Gateway does: a path that
    /// would leave the folder is `wrong_resource`, every other refusal `invalid_command`.
    pub fn parse(action: &ActionName, map: &Map<String, Value>) -> Result<Self, FailureCode> {
        Ok(match action.as_str() {
            "files.list" => {
                let a: ListArgs = args(map)?;
                validate_file_path(&a.path, true)?;
                Self::List { path: a.path }
            }
            "files.read" => {
                let a: ReadArgs = args(map)?;
                validate_file_path(&a.path, false)?;
                let offset_bytes = a.offset_bytes.unwrap_or(0);
                if offset_bytes > i64::MAX as u64 {
                    return Err(FailureCode::InvalidCommand);
                }
                let max_bytes = a.max_bytes.unwrap_or(DEFAULT_FILE_READ_BYTES);
                if !(1..=MAX_FILE_BYTES as u64).contains(&max_bytes) {
                    return Err(FailureCode::InvalidCommand);
                }
                Self::Read {
                    path: a.path,
                    offset_bytes,
                    max_bytes,
                }
            }
            "files.write" => {
                let a: WriteArgs = args(map)?;
                validate_file_path(&a.path, false)?;
                // Bound the encoded length first, so an oversized argument is never decoded.
                if a.content_base64.len() > MAX_FILE_BYTES.div_ceil(3) * 4 {
                    return Err(FailureCode::InvalidCommand);
                }
                let content = base64::engine::general_purpose::STANDARD
                    .decode(a.content_base64.as_bytes())
                    .map_err(|_| FailureCode::InvalidCommand)?;
                if content.len() > MAX_FILE_BYTES {
                    return Err(FailureCode::InvalidCommand);
                }
                Self::Write {
                    path: a.path,
                    content,
                    mode: a.mode,
                }
            }
            _ => return Err(FailureCode::InvalidCommand),
        })
    }

    /// The wire name.
    pub fn name(&self) -> &'static str {
        match self {
            Self::List { .. } => "files.list",
            Self::Read { .. } => "files.read",
            Self::Write { .. } => "files.write",
        }
    }

    /// The access the table gives the action named `name`, or `None` for a name not in
    /// this table.
    pub fn access_of(name: &str) -> Option<Access> {
        match name {
            "files.list" | "files.read" => Some(Access::Observe),
            "files.write" => Some(Access::Control),
            _ => None,
        }
    }

    /// Whether the action only observes or changes state.
    pub fn access(&self) -> Access {
        Self::access_of(self.name()).unwrap_or(Access::Control)
    }

    /// The path the action names, relative to the folder's root.
    pub fn path(&self) -> &str {
        match self {
            Self::List { path } | Self::Read { path, .. } | Self::Write { path, .. } => path,
        }
    }

    /// The local risk floor: listing and reading a folder the person picked are low, and
    /// writing is high, so the adaptive mode asks before every write. The broker uses the
    /// stricter of this and the Gateway's risk.
    pub fn risk_floor(&self) -> Risk {
        match self {
            Self::Write { .. } => Risk::High,
            Self::List { .. } | Self::Read { .. } => Risk::Low,
        }
    }
}

/// The access the action table gives the action named `name`, desktop, folder or
/// background element, or `None` for a name in none of them.
pub fn action_access(name: &str) -> Option<Access> {
    DesktopAction::access_of(name)
        .or_else(|| FilesAction::access_of(name))
        .or_else(|| ElementAction::access_of(name))
}

/// True when `cmd` belongs to folder access: its resource or target names a folder, or its
/// action is a folder action. Such a command is checked only by [`check_files_command`].
pub fn is_files_command(cmd: &CommandEnvelope) -> bool {
    is_folder_resource(cmd.resource.as_str(), true)
        || is_folder_resource(cmd.target_id.as_str(), true)
        || is_file_action(cmd.action.as_str())
}

/// Checks a folder command against the action table and its mode, in the Gateway's order:
///
/// - a `target_id` that is neither a desktop target nor a folder resource, a resource
///   that is neither a desktop, an app nor `folder:<folder_id>`, or a presence other than
///   foreground, is `invalid_command`;
/// - an unknown action is `invalid_command`, and a control action under observe access
///   `wrong_mode`;
/// - a folder action under a desktop or app resource, a desktop action under a folder,
///   or a `target_id` other than the folder resource itself, is `invalid_command`;
/// - then the arguments (see [`FilesAction::parse`]).
pub fn check_files_command(cmd: &CommandEnvelope) -> Result<FilesAction, FailureCode> {
    let invalid = Err(FailureCode::InvalidCommand);
    let resource = cmd.resource.as_str();
    let folder = is_folder_resource(resource, false);
    let target_ok = is_target(&cmd.target_id) || is_folder_resource(cmd.target_id.as_str(), false);
    if !target_ok
        || !(folder || resource_names_this_device(&cmd.resource, cmd.device_id.as_str()))
        || cmd.mode.presence != Presence::Foreground
    {
        return invalid;
    }
    match action_access(cmd.action.as_str()) {
        None => return invalid,
        Some(Access::Control) if cmd.mode.access != Access::Control => {
            return Err(FailureCode::WrongMode)
        }
        Some(_) => {}
    }
    if !folder || !is_file_action(cmd.action.as_str()) || cmd.target_id.as_str() != resource {
        return invalid;
    }
    FilesAction::parse(&cmd.action, &cmd.args)
}

/// Parses a folder command from the wire and checks it with [`check_files_command`].
/// Envelope refusals keep their own codes, as in [`crate::parse_desktop_command`].
pub fn parse_files_command(bytes: &[u8]) -> Result<(ParsedCommand, FilesAction), FailureCode> {
    let cmd = parse_command(bytes).map_err(|e| e.code)?;
    let action = check_files_command(&cmd)?;
    Ok((cmd, action))
}

/// Folder access as the control session uses it. The broker owns every authority, scope
/// and stop check; a folder provider only carries out an action it is handed, beneath the
/// folder's root, never following a link and never leaving the folder.
pub trait FolderProvider {
    /// The folder the person picked at `path`, as it is now: refused when it is not a
    /// directory that can be opened, or names a link.
    fn inspect(&self, path: &str) -> Result<PickedFolder, ProviderError>;

    /// Opens the folder `id` names and keeps the open handle until [`Self::close`].
    /// Refused with [`ProviderError::OutsideFolder`] when the directory at its path is no
    /// longer the one the person picked.
    fn open(&mut self, id: &FolderId, folder: &PickedFolder) -> Result<(), ProviderError>;

    /// Drops the open handle of folder `id`, if any, so nothing keeps the folder open
    /// between commands.
    fn close(&mut self, id: &FolderId);

    /// What `target` names now: [`dewee_device_broker::Resolved::Folder`] when it is an
    /// open folder whose path still names the directory the person picked, else
    /// [`dewee_device_broker::Resolved::Missing`].
    fn resolve(&self, target: &TargetId) -> TargetState;

    /// Carries out `action` in the folder `resource` names.
    fn perform(
        &self,
        resource: &ResourceRef,
        action: &FilesAction,
    ) -> Result<ActionOutput, ProviderError>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(name: &str, args: Value) -> Result<FilesAction, FailureCode> {
        let Value::Object(map) = args else {
            panic!("an object")
        };
        FilesAction::parse(&ActionName::new(name).unwrap(), &map)
    }

    fn b64(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    #[test]
    fn every_action_parses_with_valid_args() {
        assert_eq!(
            parse("files.list", json!({"path": ""})),
            Ok(FilesAction::List { path: "".into() })
        );
        assert_eq!(
            parse("files.read", json!({"path": "a/b.txt"})),
            Ok(FilesAction::Read {
                path: "a/b.txt".into(),
                offset_bytes: 0,
                max_bytes: DEFAULT_FILE_READ_BYTES
            })
        );
        assert_eq!(
            parse(
                "files.read",
                json!({"path": "a", "offset_bytes": 5, "max_bytes": MAX_FILE_BYTES})
            ),
            Ok(FilesAction::Read {
                path: "a".into(),
                offset_bytes: 5,
                max_bytes: MAX_FILE_BYTES as u64
            })
        );
        assert_eq!(
            parse(
                "files.write",
                json!({"path": "n.txt", "content_base64": b64(b"hi"), "mode": "create"})
            ),
            Ok(FilesAction::Write {
                path: "n.txt".into(),
                content: b"hi".to_vec(),
                mode: WriteMode::Create
            })
        );
        let full = vec![7u8; MAX_FILE_BYTES];
        assert!(parse(
            "files.write",
            json!({"path": "n", "content_base64": b64(&full), "mode": "replace"})
        )
        .is_ok());
        for name in FilesAction::NAMES {
            assert!(action_access(name).is_some());
        }
    }

    #[test]
    fn paths_leaving_the_folder_are_wrong_resource() {
        for path in [
            "..",
            "../x",
            "a/../../b",
            "/etc/passwd",
            "C:/x",
            "c:",
            "a\\b",
            "a:b",
            "CON",
            "notes/nul.txt",
        ] {
            for action in ["files.list", "files.read"] {
                assert_eq!(
                    parse(action, json!({"path": path})),
                    Err(FailureCode::WrongResource),
                    "{action} {path}"
                );
            }
            assert_eq!(
                parse(
                    "files.write",
                    json!({"path": path, "content_base64": "", "mode": "create"})
                ),
                Err(FailureCode::WrongResource),
                "{path}"
            );
        }
    }

    #[test]
    fn malformed_arguments_are_invalid() {
        let invalid = Err(FailureCode::InvalidCommand);
        let long = "a/".repeat(600);
        for (name, args) in [
            ("files.read", json!({"path": ""})),
            (
                "files.write",
                json!({"path": "", "content_base64": "", "mode": "create"}),
            ),
            ("files.read", json!({"path": "a\u{0}b"})),
            ("files.read", json!({"path": long})),
            ("files.read", json!({"path": "a//b"})),
            ("files.read", json!({"path": "./a"})),
            ("files.list", json!({})),
            ("files.list", json!({"path": "a", "offset_bytes": 1})),
            ("files.list", json!({"path": null})),
            ("files.read", json!({"path": "a", "max_bytes": 0})),
            (
                "files.read",
                json!({"path": "a", "max_bytes": MAX_FILE_BYTES + 1}),
            ),
            ("files.read", json!({"path": "a", "max_bytes": 1.5})),
            ("files.read", json!({"path": "a", "offset_bytes": -1})),
            ("files.read", json!({"path": "a", "offset_bytes": u64::MAX})),
            ("files.read", json!({"path": "a", "max_bytes": null})),
            (
                "files.write",
                json!({"path": "a", "content_base64": "", "mode": "append"}),
            ),
            (
                "files.write",
                json!({"path": "a", "content_base64": "a b", "mode": "create"}),
            ),
            (
                "files.write",
                json!({"path": "a", "content_base64": "aGk", "mode": "create"}),
            ),
            // Line breaks inside or after the content.
            (
                "files.write",
                json!({"path": "a", "content_base64": "aGk=\naGk=", "mode": "create"}),
            ),
            (
                "files.write",
                json!({"path": "a", "content_base64": "aGk=\r\n", "mode": "create"}),
            ),
            // A name Windows would open as another, or a character a dialog would hide.
            ("files.read", json!({"path": "notes/draft."})),
            ("files.read", json!({"path": "notes/a\u{202E}txt.cmd"})),
            // Non-zero bits after the last byte: not the strict encoding.
            (
                "files.write",
                json!({"path": "a", "content_base64": "aGl=", "mode": "create"}),
            ),
            ("files.write", json!({"path": "a", "mode": "create"})),
            ("files.delete", json!({"path": "a"})),
        ] {
            assert_eq!(parse(name, args.clone()), invalid, "{name} {args}");
        }
        let over = vec![0u8; MAX_FILE_BYTES + 1];
        assert_eq!(
            parse(
                "files.write",
                json!({"path": "a", "content_base64": b64(&over), "mode": "create"})
            ),
            invalid
        );
    }

    #[test]
    fn access_risk_and_debug() {
        let write = parse(
            "files.write",
            json!({"path": "secret-name", "content_base64": b64(b"secret-body"), "mode": "create"}),
        )
        .unwrap();
        assert_eq!(write.access(), Access::Control);
        assert_eq!(write.risk_floor(), Risk::High);
        let shown = format!("{write:?}");
        assert!(!shown.contains("secret"), "{shown}");
        let read = parse("files.read", json!({"path": "a"})).unwrap();
        assert_eq!(read.access(), Access::Observe);
        assert_eq!(read.risk_floor(), Risk::Low);
        assert_eq!(action_access("screen.capture"), Some(Access::Observe));
        assert_eq!(action_access("files.write"), Some(Access::Control));
        assert_eq!(action_access("shell.exec"), None);
    }
}
