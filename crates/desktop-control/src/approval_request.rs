//! `computer.approval.request`: the Gateway asks the person, through the device's trusted
//! approval prompt, to approve one high-risk command before it is sent. The command then
//! carries the approval, and the broker checks at the effect that this device's prompt
//! granted it, once, for exactly those parameters.

use crate::files::{action_access, WriteMode};
use crate::grant_request::MAX_AGENT_NAME_CHARS;
use crate::plain_text::is_plain_text;
use dewee_device_protocol::{
    is_folder_resource, strict, validate_file_path, ActionName, ApprovalId, DeviceId, FailureCode,
    ResourceRef, MAX_FILE_BYTES, MAX_MESSAGE_BYTES,
};
use serde::Deserialize;

/// What a `files.write` approval shows: where, how, and how much, never the content.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApprovalPreview {
    /// The path below the folder.
    pub path: String,
    /// Create or replace.
    pub mode: WriteMode,
    /// The content's size.
    pub bytes: u64,
}

/// The `computer.approval.request` event as the device receives it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApprovalRequest {
    /// This installation.
    pub device_id: DeviceId,
    /// The approval asked for; the command that uses it names it.
    pub approval_id: ApprovalId,
    /// The agent's name as the Gateway knows it: plain text.
    pub agent_name: String,
    /// The resource the command acts on.
    pub resource: ResourceRef,
    /// The command's action: one of the action table.
    pub action: ActionName,
    /// The parameters digest of the command's exact arguments.
    pub params_digest: String,
    /// For `files.write`, what it writes.
    #[serde(default)]
    pub preview: Option<ApprovalPreview>,
}

impl ApprovalRequest {
    /// Checks the event: the agent name as plain text, an action of the table on a
    /// resource of its kind (a files action only on a folder, and no other on one), a digest of 64 lowercase hex digits, and a preview exactly for
    /// `files.write`, with a path inside the folder and at most [`MAX_FILE_BYTES`].
    pub fn check(&self) -> Result<(), FailureCode> {
        let invalid = Err(FailureCode::InvalidCommand);
        if !is_plain_text(
            &self.agent_name,
            MAX_AGENT_NAME_CHARS,
            4 * MAX_AGENT_NAME_CHARS,
        ) {
            return invalid;
        }
        let digest_ok = self.params_digest.len() == 64
            && self
                .params_digest
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        if !digest_ok || action_access(self.action.as_str()).is_none() {
            return invalid;
        }
        let files = self.action.as_str().starts_with("files.");
        if files != is_folder_resource(self.resource.as_str(), false) {
            return invalid;
        }
        let write = self.action.as_str() == "files.write";
        match (&self.preview, write) {
            (None, false) => Ok(()),
            (Some(p), true) if p.bytes <= MAX_FILE_BYTES as u64 => {
                validate_file_path(&p.path, false)
            }
            _ => invalid,
        }
    }
}

/// Parses and checks an approval request event at the boundary. Repeated or unknown
/// members, a missing field and a message over [`MAX_MESSAGE_BYTES`] are
/// `invalid_command`.
pub fn parse_approval_request(bytes: &[u8]) -> Result<ApprovalRequest, FailureCode> {
    if bytes.len() > MAX_MESSAGE_BYTES {
        return Err(FailureCode::InvalidCommand);
    }
    let r: ApprovalRequest = strict::from_slice(bytes).map_err(|_| FailureCode::InvalidCommand)?;
    r.check()?;
    Ok(r)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn base() -> Value {
        json!({
            "device_id": "dev-1",
            "approval_id": "apr-1",
            "agent_name": "Research assistant",
            "resource": "folder:fld-7c4qamxr5h3kd6vbnw2pzt4ye7",
            "action": "files.write",
            "params_digest": "a".repeat(64),
            "preview": {"path": "notes/draft.md", "mode": "create", "bytes": 12},
        })
    }

    fn with(key: &str, value: Value) -> Result<ApprovalRequest, FailureCode> {
        let mut v = base();
        v[key] = value;
        parse_approval_request(v.to_string().as_bytes())
    }

    #[test]
    fn a_files_write_approval_parses_with_its_preview() {
        let r = parse_approval_request(base().to_string().as_bytes()).unwrap();
        assert_eq!(r.action.as_str(), "files.write");
        assert_eq!(
            r.preview,
            Some(ApprovalPreview {
                path: "notes/draft.md".into(),
                mode: WriteMode::Create,
                bytes: 12
            })
        );
    }

    #[test]
    fn malformed_requests_are_invalid() {
        let invalid = Err(FailureCode::InvalidCommand);
        for (key, value) in [
            ("agent_name", json!("")),
            ("agent_name", json!("a\u{202E}b")),
            ("params_digest", json!("A".repeat(64))),
            ("params_digest", json!("a".repeat(63))),
            // A preview only for a write; an unknown action.
            ("action", json!("files.read")),
            ("action", json!("shell.exec")),
            // A files action only on a folder.
            ("resource", json!("desktop:dev-1")),
            ("resource", json!("folder:pick")),
            ("preview", json!(null)),
            (
                "preview",
                json!({"path": "x", "mode": "append", "bytes": 1}),
            ),
            (
                "preview",
                json!({"path": "x", "mode": "create", "bytes": MAX_FILE_BYTES + 1}),
            ),
            (
                "preview",
                json!({"path": "x", "mode": "create", "bytes": 1, "content": "x"}),
            ),
            ("extra", json!(1)),
        ] {
            assert_eq!(with(key, value.clone()), invalid, "{key} {value}");
        }
        // A path out of the folder is refused as the command would be.
        assert_eq!(
            with(
                "preview",
                json!({"path": "../x", "mode": "create", "bytes": 1})
            ),
            Err(FailureCode::WrongResource)
        );
        let mut none = base();
        none.as_object_mut().unwrap().remove("approval_id");
        assert_eq!(parse_approval_request(none.to_string().as_bytes()), invalid);
    }
}
