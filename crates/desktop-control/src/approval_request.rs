//! Per-command approvals. `computer.approval.request`: the Gateway asks the person, through
//! the device's trusted approval prompt, to approve one high-risk command before it is
//! sent. The command then carries the approval, and the broker checks at the effect that
//! this device's prompt granted it, once, for exactly those parameters.
//! `computer.approval.cancelled`: the Gateway withdrew a request the person has not
//! answered, and the prompt closes.

use crate::files::WriteMode;
use crate::grant_request::MAX_AGENT_NAME_CHARS;
use crate::plain_text::is_plain_text;
use dewee_device_protocol::{
    is_folder_resource, strict, validate_file_path, ActionName, AgentId, ApprovalId, DeviceId,
    FailureCode, GrantId, ResourceRef, SessionId, MAX_FILE_BYTES, MAX_MESSAGE_BYTES,
};
use serde::{Deserialize, Serialize};

/// The actions that run only with the person's approval of the exact command.
pub const HIGH_RISK_ACTIONS: [&str; 1] = ["files.write"];

/// The most content a `files.write` preview shows, in bytes.
pub const MAX_PREVIEW_HEAD_BYTES: usize = 2048;

/// True for an action that runs only with the person's approval of the exact command.
pub fn is_high_risk(action: &str) -> bool {
    HIGH_RISK_ACTIONS.contains(&action)
}

/// What a `files.write` approval shows: where, how, how much, and the start of the content
/// when it is text. It serializes in the event's own shape.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ApprovalPreview {
    /// The path below the folder.
    pub path: String,
    /// Create or replace.
    pub mode: WriteMode,
    /// The content's decoded size.
    pub bytes: u64,
    /// True when the preview does not show the whole content.
    pub truncated: bool,
    /// The start of the content when it is UTF-8 without NUL: untrusted text the agent
    /// wrote, at most [`MAX_PREVIEW_HEAD_BYTES`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_head: Option<String>,
    /// True when the content is not text, so none is shown.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub binary: bool,
}

impl ApprovalPreview {
    /// The preview of writing `content` to `path` with `mode`, built by the Gateway's own
    /// rule: the start of the content when the whole content is UTF-8 without NUL (at most
    /// [`MAX_PREVIEW_HEAD_BYTES`], cut at a character boundary), or `binary`. The broker
    /// rebuilds it from the command it runs, so an approval counts only for what the person
    /// saw.
    pub fn of_write(path: &str, mode: WriteMode, content: &[u8]) -> Self {
        let bytes = content.len() as u64;
        match std::str::from_utf8(content) {
            Ok(text) if !text.contains('\0') => {
                let mut cut = text.len().min(MAX_PREVIEW_HEAD_BYTES);
                while !text.is_char_boundary(cut) {
                    cut -= 1;
                }
                Self {
                    path: path.to_owned(),
                    mode,
                    bytes,
                    truncated: cut < text.len(),
                    content_head: Some(text[..cut].to_owned()),
                    binary: false,
                }
            }
            _ => Self {
                path: path.to_owned(),
                mode,
                bytes,
                truncated: bytes > 0,
                content_head: None,
                binary: true,
            },
        }
    }

    /// Exactly one of a text head or `binary`; a head of at most
    /// [`MAX_PREVIEW_HEAD_BYTES`] without NUL, `truncated` false only when it is the whole
    /// content; a binary preview truncated unless the content is empty; at most
    /// [`MAX_FILE_BYTES`]; a path inside the folder.
    fn check(&self) -> bool {
        let shape = match (&self.content_head, self.binary) {
            (Some(head), false) => {
                let len = head.len() as u64;
                head.len() <= MAX_PREVIEW_HEAD_BYTES
                    && !head.contains('\0')
                    && len <= self.bytes
                    && self.truncated == (len < self.bytes)
            }
            (None, true) => self.truncated == (self.bytes > 0),
            _ => false,
        };
        shape
            && self.bytes <= MAX_FILE_BYTES as u64
            && validate_file_path(&self.path, false).is_ok()
    }
}

/// The `computer.approval.request` event as the device receives it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApprovalRequest {
    /// This installation.
    pub device_id: DeviceId,
    /// The approval asked for; the command that uses it names it.
    pub approval_id: ApprovalId,
    /// The asking agent.
    pub agent_id: AgentId,
    /// The agent's name as the Gateway knows it: plain text.
    pub agent_name: String,
    /// The asking agent session.
    pub session_id: SessionId,
    /// The grant the command runs under.
    pub grant_id: GrantId,
    /// The resource the command acts on.
    pub resource: ResourceRef,
    /// The command's action: a high-risk action of the table.
    pub action: ActionName,
    /// The parameters digest of the command's exact arguments.
    pub params_digest: String,
    /// For `files.write`, what it writes.
    pub preview: ApprovalPreview,
    /// The Gateway's answer deadline, in its clock's Unix milliseconds.
    pub expires_at_ms: u64,
}

impl ApprovalRequest {
    /// Checks the event as the Gateway does: the agent name as plain text, a high-risk
    /// action (a files action only on a folder), a digest of 64 lowercase hex digits and a
    /// preview of that action's shape. Every refusal is `invalid_command`.
    pub fn check(&self) -> Result<(), FailureCode> {
        let digest_ok = self.params_digest.len() == 64
            && self
                .params_digest
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        let action = self.action.as_str();
        let ok = is_plain_text(
            &self.agent_name,
            MAX_AGENT_NAME_CHARS,
            4 * MAX_AGENT_NAME_CHARS,
        ) && digest_ok
            && is_high_risk(action)
            && action.starts_with("files.") == is_folder_resource(self.resource.as_str(), false)
            && self.preview.check();
        if ok {
            Ok(())
        } else {
            Err(FailureCode::InvalidCommand)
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

/// Why the Gateway withdrew an approval request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CancelReason {
    /// The grant ended.
    GrantRevoked,
    /// The installation was revoked or unenrolled.
    DeviceRevoked,
    /// The person paused control.
    Paused,
    /// The person stopped control.
    Stopped,
    /// The lease generation advanced.
    LeaseFenced,
    /// The policy epoch advanced.
    PolicyChanged,
    /// Computer Use was switched off.
    CapabilityOff,
    /// A newer call of the same agent, session, grant and action asked again.
    Superseded,
}

/// The `computer.approval.cancelled` event as the device receives it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApprovalCancelled {
    /// This installation.
    pub device_id: DeviceId,
    /// The withdrawn approval request.
    pub approval_id: ApprovalId,
    /// Why it was withdrawn.
    pub reason: CancelReason,
}

/// Parses an approval cancellation at the boundary; anything malformed is
/// `invalid_command`.
pub fn parse_approval_cancelled(bytes: &[u8]) -> Result<ApprovalCancelled, FailureCode> {
    if bytes.len() > MAX_MESSAGE_BYTES {
        return Err(FailureCode::InvalidCommand);
    }
    strict::from_slice(bytes).map_err(|_| FailureCode::InvalidCommand)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    #[test]
    fn a_write_preview_is_built_by_the_gateways_rule() {
        let text = ApprovalPreview::of_write("a.md", WriteMode::Create, b"hello");
        assert_eq!(text.content_head.as_deref(), Some("hello"));
        assert!(!text.truncated && !text.binary && text.check());
        // Cut at a character boundary within 2048 bytes.
        let long = "é".repeat(1500);
        let cut = ApprovalPreview::of_write("a.md", WriteMode::Replace, long.as_bytes());
        assert_eq!(cut.content_head.as_deref(), Some("é".repeat(1024).as_str()));
        assert!(cut.truncated && cut.check());
        // NUL anywhere, or invalid UTF-8 anywhere, is binary.
        let mut nul = vec![b'a'; 3000];
        nul.push(0);
        for content in [nul, vec![0xff, b'a']] {
            let binary = ApprovalPreview::of_write("a.bin", WriteMode::Create, &content);
            assert!(binary.binary && binary.truncated && binary.content_head.is_none());
            assert!(binary.check());
        }
        let empty = ApprovalPreview::of_write("e", WriteMode::Create, b"");
        assert_eq!(empty.content_head.as_deref(), Some(""));
        assert!(!empty.truncated && empty.check());
    }

    fn base() -> Value {
        json!({
            "device_id": "dev-1",
            "approval_id": "apr-1",
            "agent_id": "agent-1",
            "agent_name": "Research assistant",
            "session_id": "session-1",
            "grant_id": "grant-1",
            "resource": "folder:fld-7c4qamxr5h3kd6vbnw2pzt4ye7",
            "action": "files.write",
            "params_digest": "a".repeat(64),
            "preview": {"path": "notes/draft.md", "mode": "create", "bytes": 5,
                        "content_head": "hello", "truncated": false},
            "expires_at_ms": 1_764_921_900_000u64,
        })
    }

    fn with(key: &str, value: Value) -> Result<ApprovalRequest, FailureCode> {
        let mut v = base();
        v[key] = value;
        parse_approval_request(v.to_string().as_bytes())
    }

    fn preview(p: Value) -> Result<ApprovalRequest, FailureCode> {
        with("preview", p)
    }

    #[test]
    fn a_files_write_approval_parses_with_its_preview() {
        let r = parse_approval_request(base().to_string().as_bytes()).unwrap();
        assert_eq!(r.action.as_str(), "files.write");
        assert_eq!(r.preview.content_head.as_deref(), Some("hello"));
        assert!(!r.preview.binary);
        assert!(
            preview(json!({"path": "a.png", "mode": "replace", "bytes": 9,
                               "binary": true, "truncated": true}))
            .is_ok()
        );
        assert!(preview(json!({"path": "a", "mode": "create", "bytes": 0,
                               "binary": true, "truncated": false}))
        .is_ok());
        assert!(preview(json!({"path": "a", "mode": "create", "bytes": 9,
                               "content_head": "abc", "truncated": true}))
        .is_ok());
    }

    #[test]
    fn malformed_requests_are_invalid() {
        let invalid = Err(FailureCode::InvalidCommand);
        for (key, value) in [
            ("agent_name", json!("")),
            ("agent_name", json!("a\u{202E}b")),
            ("params_digest", json!("A".repeat(64))),
            ("params_digest", json!("a".repeat(63))),
            // Only a high-risk action is approved.
            ("action", json!("files.read")),
            ("action", json!("keyboard.type")),
            ("action", json!("shell.exec")),
            // A files action only on a folder.
            ("resource", json!("desktop:dev-1")),
            ("resource", json!("folder:pick")),
            ("preview", json!({})),
            ("preview", json!(null)),
            ("extra", json!(1)),
        ] {
            assert_eq!(with(key, value.clone()), invalid, "{key} {value}");
        }
        let mut none = base();
        none.as_object_mut().unwrap().remove("expires_at_ms");
        assert_eq!(parse_approval_request(none.to_string().as_bytes()), invalid);
    }

    #[test]
    fn a_preview_must_match_the_content_it_describes() {
        let long = "a".repeat(MAX_PREVIEW_HEAD_BYTES + 1);
        for p in [
            // Neither, or both, of a head and binary.
            json!({"path": "a", "mode": "create", "bytes": 1, "truncated": true}),
            json!({"path": "a", "mode": "create", "bytes": 1, "content_head": "a",
                   "binary": true, "truncated": false}),
            // A whole head is not truncated, a partial one is.
            json!({"path": "a", "mode": "create", "bytes": 1, "content_head": "a",
                   "truncated": true}),
            json!({"path": "a", "mode": "create", "bytes": 2, "content_head": "a",
                   "truncated": false}),
            json!({"path": "a", "mode": "create", "bytes": 1, "content_head": "ab",
                   "truncated": false}),
            json!({"path": "a", "mode": "create", "bytes": 4096, "content_head": long,
                   "truncated": true}),
            json!({"path": "a", "mode": "create", "bytes": 3, "content_head": "a\u{0}b",
                   "truncated": false}),
            json!({"path": "a", "mode": "create", "bytes": 5, "binary": true,
                   "truncated": false}),
            json!({"path": "a", "mode": "create", "bytes": MAX_FILE_BYTES + 1,
                   "binary": true, "truncated": true}),
            json!({"path": "a", "mode": "append", "bytes": 0, "binary": true,
                   "truncated": false}),
            // A path out of the folder, or one a dialog could not show as written.
            json!({"path": "../x", "mode": "create", "bytes": 0, "binary": true,
                   "truncated": false}),
            json!({"path": "a\u{202E}txt", "mode": "create", "bytes": 0, "binary": true,
                   "truncated": false}),
            json!({"path": "a", "mode": "create", "bytes": 1, "content_head": "a",
                   "truncated": false, "content": "a"}),
        ] {
            assert_eq!(preview(p.clone()), Err(FailureCode::InvalidCommand), "{p}");
        }
    }

    #[test]
    fn a_cancellation_names_a_known_reason() {
        let ok = json!({"device_id": "dev-1", "approval_id": "apr-1", "reason": "superseded"});
        let c = parse_approval_cancelled(ok.to_string().as_bytes()).unwrap();
        assert_eq!(c.reason, CancelReason::Superseded);
        for bad in [
            json!({"device_id": "dev-1", "approval_id": "apr-1", "reason": "expired"}),
            json!({"device_id": "dev-1", "reason": "paused"}),
            json!({"device_id": "dev-1", "approval_id": "apr-1", "reason": "paused", "x": 1}),
        ] {
            assert_eq!(
                parse_approval_cancelled(bad.to_string().as_bytes()),
                Err(FailureCode::InvalidCommand)
            );
        }
    }
}
