//! Per-command approvals. `computer.approval.request`: the Gateway asks the person, through
//! the device's trusted approval prompt, to approve one command before it is sent: a
//! high-risk command, or one the workspace policy asks about (`required_by: "policy"`). The
//! command then carries the approval, and the broker checks at the effect that this
//! device's prompt granted it, once, for exactly those parameters.
//! `computer.approval.cancelled`: the Gateway withdrew a request the person has not
//! answered, and the prompt closes.

use crate::action::{DesktopAction, MAX_APP_ID_LEN, MAX_KEYS};
use crate::elements::ElementAction;
use crate::files::{FilesAction, WriteMode};
use crate::grant_request::MAX_AGENT_NAME_CHARS;
use crate::plain_text::is_plain_text;
use dewee_device_protocol::{
    is_folder_resource, strict, validate_file_path, ActionName, AgentId, ApprovalId,
    CommandEnvelope, DeviceId, FailureCode, GrantId, ResourceRef, SessionId, MAX_FILE_BYTES,
    MAX_MESSAGE_BYTES,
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

/// What an approval shows besides the trusted agent name, action and resource. Each action
/// has its own members, all written by the agent and so untrusted:
///
/// - `files.write`: `path`, `mode`, `bytes`, `truncated` and either `content_head` or
///   `binary`.
/// - `keyboard.type` and `clipboard.write`: `text_head` and `truncated`.
/// - `keyboard.key`: `keys`. `apps.open` and `apps.focus`: `app_id`.
/// - `elements.press`: `element_id`. `elements.set_value`: `element_id`, `text_head` and
///   `truncated`.
/// - `files.read` and `files.list`: `path`, absent for the folder itself.
/// - Any other action: nothing.
///
/// It serializes in the event's own shape.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ApprovalPreview {
    /// The path below the folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Create or replace.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<WriteMode>,
    /// A write's decoded size.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    /// True when the preview does not show the whole content or text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    /// The start of a write's content when it is UTF-8 without NUL, at most
    /// [`MAX_PREVIEW_HEAD_BYTES`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_head: Option<String>,
    /// True when a write's content is not text, so none is shown.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub binary: bool,
    /// The start of the text typed or put on the clipboard, at most
    /// [`MAX_PREVIEW_HEAD_BYTES`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_head: Option<String>,
    /// The keys pressed together.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keys: Option<Vec<String>>,
    /// The application opened or switched to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_id: Option<String>,
    /// The element pressed or written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub element_id: Option<String>,
}

/// The start of `text` within [`MAX_PREVIEW_HEAD_BYTES`], cut at a character boundary.
fn head(text: &str) -> &str {
    let mut cut = text.len().min(MAX_PREVIEW_HEAD_BYTES);
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    &text[..cut]
}

/// True for a key name of the contract.
fn is_key_name(k: &str) -> bool {
    let function =
        |n: &str| !n.starts_with('0') && n.parse::<u8>().is_ok_and(|n| (1..=24).contains(&n));
    matches!(
        k,
        "cmd"
            | "ctrl"
            | "alt"
            | "shift"
            | "super"
            | "fn"
            | "enter"
            | "tab"
            | "escape"
            | "backspace"
            | "delete"
            | "space"
            | "up"
            | "down"
            | "left"
            | "right"
            | "home"
            | "end"
            | "pageup"
            | "pagedown"
    ) || (k.len() == 1
        && k.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
        || k.strip_prefix('f').is_some_and(function)
}

/// True for an element id the contract accepts.
fn is_element_id(id: &str) -> bool {
    crate::action::WindowId::new(id).is_ok()
}

/// True for an application id the contract accepts.
fn is_app_id(id: &str) -> bool {
    (1..=MAX_APP_ID_LEN).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

impl ApprovalPreview {
    /// The preview of writing `content` to `path` with `mode`, built by the Gateway's own
    /// rule: the start of the content when the whole content is UTF-8 without NUL (at most
    /// [`MAX_PREVIEW_HEAD_BYTES`], cut at a character boundary), or `binary`.
    pub fn of_write(path: &str, mode: WriteMode, content: &[u8]) -> Self {
        let bytes = content.len() as u64;
        let write = Self {
            path: Some(path.to_owned()),
            mode: Some(mode),
            bytes: Some(bytes),
            ..Self::default()
        };
        match std::str::from_utf8(content) {
            Ok(text) if !text.contains('\0') => {
                let shown = head(text);
                Self {
                    truncated: Some(shown.len() < text.len()),
                    content_head: Some(shown.to_owned()),
                    ..write
                }
            }
            _ => Self {
                truncated: Some(bytes > 0),
                binary: true,
                ..write
            },
        }
    }

    /// The preview of `cmd`, built from its own arguments by the Gateway's rule, so an
    /// approval counts only for what the person saw. `None` for arguments the action table
    /// refuses.
    pub fn of_command(cmd: &CommandEnvelope) -> Option<Self> {
        let action = cmd.action.as_str();
        if FilesAction::NAMES.contains(&action) {
            return Some(match FilesAction::parse(&cmd.action, &cmd.args).ok()? {
                FilesAction::Write {
                    path,
                    content,
                    mode,
                } => Self::of_write(&path, mode, &content),
                _ => Self {
                    path: cmd
                        .args
                        .get("path")
                        .and_then(|p| p.as_str())
                        .filter(|p| !p.is_empty())
                        .map(str::to_owned),
                    ..Self::default()
                },
            });
        }
        let text = |name: &str| cmd.args.get(name).and_then(|v| v.as_str());
        if ElementAction::NAMES.contains(&action) {
            return Some(match ElementAction::parse(&cmd.action, &cmd.args).ok()? {
                ElementAction::Press { element, .. } => Self {
                    element_id: Some(element),
                    ..Self::default()
                },
                ElementAction::SetValue { element, value, .. } => {
                    let shown = head(&value);
                    Self {
                        element_id: Some(element),
                        text_head: Some(shown.to_owned()),
                        truncated: Some(shown.len() < value.len()),
                        ..Self::default()
                    }
                }
                ElementAction::Find { .. }
                | ElementAction::Read { .. }
                | ElementAction::Capture { .. } => Self::default(),
            });
        }
        DesktopAction::parse(&cmd.action, &cmd.args).ok()?;
        Some(match action {
            "keyboard.type" | "clipboard.write" => {
                let whole = text("text")?;
                let shown = head(whole);
                Self {
                    text_head: Some(shown.to_owned()),
                    truncated: Some(shown.len() < whole.len()),
                    ..Self::default()
                }
            }
            "keyboard.key" => Self {
                keys: Some(
                    cmd.args
                        .get("keys")?
                        .as_array()?
                        .iter()
                        .map(|k| k.as_str().map(str::to_owned))
                        .collect::<Option<_>>()?,
                ),
                ..Self::default()
            },
            "apps.open" | "apps.focus" => Self {
                app_id: Some(text("app_id")?.to_owned()),
                ..Self::default()
            },
            _ => Self::default(),
        })
    }

    /// The members `action`'s preview has, with their bounds, and no other.
    fn check(&self, action: &str) -> bool {
        match action {
            "files.write" => self.check_write(),
            "keyboard.type" | "clipboard.write" => {
                self.text_head
                    .as_ref()
                    .is_some_and(|t| t.len() <= MAX_PREVIEW_HEAD_BYTES)
                    && self.truncated.is_some()
                    && *self
                        == Self {
                            text_head: self.text_head.clone(),
                            truncated: self.truncated,
                            ..Self::default()
                        }
            }
            "keyboard.key" => {
                self.keys.as_ref().is_some_and(|keys| {
                    (1..=MAX_KEYS).contains(&keys.len()) && keys.iter().all(|k| is_key_name(k))
                }) && *self
                    == Self {
                        keys: self.keys.clone(),
                        ..Self::default()
                    }
            }
            "apps.open" | "apps.focus" => {
                self.app_id.as_deref().is_some_and(is_app_id)
                    && *self
                        == Self {
                            app_id: self.app_id.clone(),
                            ..Self::default()
                        }
            }
            "elements.press" => {
                self.element_id.as_deref().is_some_and(is_element_id)
                    && *self
                        == Self {
                            element_id: self.element_id.clone(),
                            ..Self::default()
                        }
            }
            "elements.set_value" => {
                self.element_id.as_deref().is_some_and(is_element_id)
                    && self
                        .text_head
                        .as_ref()
                        .is_some_and(|t| t.len() <= MAX_PREVIEW_HEAD_BYTES)
                    && self.truncated.is_some()
                    && *self
                        == Self {
                            element_id: self.element_id.clone(),
                            text_head: self.text_head.clone(),
                            truncated: self.truncated,
                            ..Self::default()
                        }
            }
            "files.read" | "files.list" => {
                let path_ok = match &self.path {
                    Some(path) => validate_file_path(path, false).is_ok(),
                    None => action == "files.list",
                };
                path_ok
                    && *self
                        == Self {
                            path: self.path.clone(),
                            ..Self::default()
                        }
            }
            _ => *self == Self::default(),
        }
    }

    /// Exactly one of a text head or `binary`; a head of at most
    /// [`MAX_PREVIEW_HEAD_BYTES`] without NUL, `truncated` false only when it is the whole
    /// content; a binary preview truncated unless the content is empty; at most
    /// [`MAX_FILE_BYTES`]; a path inside the folder.
    fn check_write(&self) -> bool {
        let (Some(path), Some(_), Some(bytes), Some(truncated)) =
            (&self.path, self.mode, self.bytes, self.truncated)
        else {
            return false;
        };
        let shape = match (&self.content_head, self.binary) {
            (Some(head), false) => {
                let len = head.len() as u64;
                head.len() <= MAX_PREVIEW_HEAD_BYTES
                    && !head.contains('\0')
                    && len <= bytes
                    && truncated == (len < bytes)
            }
            (None, true) => truncated == (bytes > 0),
            _ => false,
        };
        shape
            && self.text_head.is_none()
            && self.keys.is_none()
            && self.app_id.is_none()
            && self.element_id.is_none()
            && bytes <= MAX_FILE_BYTES as u64
            && validate_file_path(path, false).is_ok()
    }
}

/// Why a command that is not high risk needs an approval.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RequiredBy {
    /// The workspace policy asks the person before each such command.
    Policy,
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
    /// The command's action: a high-risk action of the table, or with `required_by` any
    /// other action of it.
    pub action: ActionName,
    /// The parameters digest of the command's exact arguments.
    pub params_digest: String,
    /// What the command would do.
    pub preview: ApprovalPreview,
    /// The Gateway's answer deadline, in its clock's Unix milliseconds.
    pub expires_at_ms: u64,
    /// Present for a command that is not high risk.
    #[serde(default)]
    pub required_by: Option<RequiredBy>,
}

impl ApprovalRequest {
    /// Checks the event as the Gateway does: the agent name as plain text, a high-risk
    /// action without `required_by` or another action of the table with it (a files action
    /// only on a folder), a digest of 64 lowercase hex digits and a preview of that
    /// action's shape. Every refusal is `invalid_command`.
    pub fn check(&self) -> Result<(), FailureCode> {
        let digest_ok = self.params_digest.len() == 64
            && self
                .params_digest
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        let action = self.action.as_str();
        let element = ElementAction::NAMES.contains(&action);
        let known = element
            || DesktopAction::NAMES.contains(&action)
            || FilesAction::NAMES.contains(&action);
        let ok = is_plain_text(
            &self.agent_name,
            MAX_AGENT_NAME_CHARS,
            4 * MAX_AGENT_NAME_CHARS,
        ) && digest_ok
            && known
            && is_high_risk(action) == self.required_by.is_none()
            && action.starts_with("files.") == is_folder_resource(self.resource.as_str(), false)
            // An element is one application's.
            && (!element || self.resource.as_str().starts_with("app:"))
            && self.preview.check(action);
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
        assert!(text.truncated == Some(false) && !text.binary && text.check("files.write"));
        // Cut at a character boundary within 2048 bytes.
        let long = "é".repeat(1500);
        let cut = ApprovalPreview::of_write("a.md", WriteMode::Replace, long.as_bytes());
        assert_eq!(cut.content_head.as_deref(), Some("é".repeat(1024).as_str()));
        assert!(cut.truncated == Some(true) && cut.check("files.write"));
        // NUL anywhere, or invalid UTF-8 anywhere, is binary.
        let mut nul = vec![b'a'; 3000];
        nul.push(0);
        for content in [nul, vec![0xff, b'a']] {
            let binary = ApprovalPreview::of_write("a.bin", WriteMode::Create, &content);
            assert!(binary.binary && binary.truncated == Some(true));
            assert!(binary.content_head.is_none() && binary.check("files.write"));
        }
        let empty = ApprovalPreview::of_write("e", WriteMode::Create, b"");
        assert_eq!(empty.content_head.as_deref(), Some(""));
        assert!(empty.truncated == Some(false) && empty.check("files.write"));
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

    /// An approval the workspace policy asks for, of `action` with `preview`.
    fn by_policy(action: &str, preview: Value) -> Result<ApprovalRequest, FailureCode> {
        let mut v = base();
        v["action"] = json!(action);
        v["preview"] = preview;
        v["required_by"] = json!("policy");
        if !action.starts_with("files.") {
            v["resource"] = json!("desktop:dev-1");
        }
        parse_approval_request(v.to_string().as_bytes())
    }

    #[test]
    fn a_policy_approval_shows_only_its_actions_members() {
        for (action, preview) in [
            (
                "keyboard.type",
                json!({"text_head": "hi", "truncated": false}),
            ),
            (
                "clipboard.write",
                json!({"text_head": "", "truncated": false}),
            ),
            ("keyboard.key", json!({"keys": ["cmd", "f12", "a"]})),
            ("apps.open", json!({"app_id": "com.example.Fixture"})),
            ("files.read", json!({"path": "a.md"})),
            ("files.list", json!({})),
            ("pointer.click", json!({})),
            ("clipboard.read", json!({})),
            ("screen.capture", json!({})),
        ] {
            let r = by_policy(action, preview.clone());
            assert!(r.is_ok(), "{action} {preview}: {r:?}");
        }
        let long = "a".repeat(MAX_PREVIEW_HEAD_BYTES + 1);
        for (action, preview) in [
            ("keyboard.type", json!({"text_head": "hi"})),
            (
                "keyboard.type",
                json!({"text_head": long, "truncated": true}),
            ),
            (
                "keyboard.type",
                json!({"text_head": "a", "truncated": false, "app_id": "x"}),
            ),
            ("keyboard.key", json!({"keys": []})),
            ("keyboard.key", json!({"keys": ["f25"]})),
            ("keyboard.key", json!({"keys": ["f05"]})),
            ("keyboard.key", json!({"keys": ["A"]})),
            ("apps.open", json!({"app_id": "a b"})),
            ("files.read", json!({})),
            ("files.read", json!({"path": "../x"})),
            (
                "pointer.click",
                json!({"text_head": "hello", "truncated": false}),
            ),
            ("shell.exec", json!({})),
            // High risk is asked without `required_by`.
            (
                "files.write",
                json!({"path": "a", "mode": "create", "bytes": 0,
                                   "content_head": "", "truncated": false}),
            ),
        ] {
            assert_eq!(
                by_policy(action, preview.clone()),
                Err(FailureCode::InvalidCommand),
                "{action} {preview}"
            );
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
