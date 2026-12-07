//! `computer.grant.request`: an agent asked for access, and the device shows its trusted
//! consent dialog. Only the device may then create the grant ([`crate::GrantCreate`]).

use crate::grant_create::{GrantCreate, MIN_GRANT_TTL_SECONDS};
use crate::plain_text::is_plain_text;
use dewee_device_protocol::{
    strict, ActionName, AgentId, DeviceId, FailureCode, Mode, RequestId, ResourceRef, SessionId,
    MAX_MESSAGE_BYTES,
};
use serde::Deserialize;

/// Longest reason, in code points.
pub const MAX_GRANT_REASON_CHARS: usize = 500;
/// Longest reason, in UTF-8 bytes.
pub const MAX_GRANT_REASON_BYTES: usize = 2000;
/// Longest agent name, in code points.
pub const MAX_AGENT_NAME_CHARS: usize = 128;

/// The `computer.grant.request` event as the device receives it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GrantRequest {
    /// This installation.
    pub device_id: DeviceId,
    /// The pending request.
    pub request_id: RequestId,
    /// The requesting agent.
    pub agent_id: AgentId,
    /// The agent's name as the Gateway knows it: plain text of 1 to
    /// [`MAX_AGENT_NAME_CHARS`] code points.
    pub agent_name: String,
    /// The agent session the grant would be bound to.
    pub session_id: SessionId,
    /// Requested access and presence.
    pub mode: Mode,
    /// Requested resource: as a grant names it, or `folder:pick` when the person is to pick
    /// a folder in the consent dialog.
    pub resource: ResourceRef,
    /// Requested actions.
    pub actions: Vec<ActionName>,
    /// The agent's own explanation, written by the model and untrusted. `None` when it gave
    /// none; an empty one reads as none. Otherwise plain text of 1 to
    /// [`MAX_GRANT_REASON_CHARS`] code points and at most [`MAX_GRANT_REASON_BYTES`] bytes.
    /// The consent dialog shows it as plain text, labelled as the agent's words and apart
    /// from the trusted fields; never as markup, and never as Dewee's or system text.
    #[serde(default)]
    pub reason: Option<String>,
}

impl GrantRequest {
    /// Checks the event exactly as the Gateway does: the ids, the agent name and reason as
    /// plain text, and the requested access as the grant it asks for would be checked.
    pub fn check(&self) -> Result<(), FailureCode> {
        let invalid = Err(FailureCode::InvalidCommand);
        if !is_plain_text(
            &self.agent_name,
            MAX_AGENT_NAME_CHARS,
            4 * MAX_AGENT_NAME_CHARS,
        ) {
            return invalid;
        }
        if let Some(reason) = &self.reason {
            if !reason.is_empty()
                && !is_plain_text(reason, MAX_GRANT_REASON_CHARS, MAX_GRANT_REASON_BYTES)
            {
                return invalid;
            }
        }
        GrantCreate {
            device_id: self.device_id.clone(),
            agent_id: self.agent_id.clone(),
            session_id: self.session_id.clone(),
            mode: self.mode,
            resource: self.resource.clone(),
            actions: self.actions.clone(),
            ttl_seconds: MIN_GRANT_TTL_SECONDS,
            consent_id: "request".to_string(),
        }
        .check_with(true)
    }
}

/// Parses and checks a grant request event at the boundary. An empty `reason` becomes
/// `None`. Repeated or unknown members, a missing field and a message over
/// [`MAX_MESSAGE_BYTES`] are `invalid_command`.
pub fn parse_grant_request(bytes: &[u8]) -> Result<GrantRequest, FailureCode> {
    if bytes.len() > MAX_MESSAGE_BYTES {
        return Err(FailureCode::InvalidCommand);
    }
    let mut r: GrantRequest = strict::from_slice(bytes).map_err(|_| FailureCode::InvalidCommand)?;
    r.check()?;
    if r.reason.as_deref() == Some("") {
        r.reason = None;
    }
    Ok(r)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn base() -> Value {
        json!({
            "device_id": "dev-1",
            "request_id": "req-1",
            "agent_id": "agent-1",
            "agent_name": "Research assistant",
            "session_id": "sess-1",
            "mode": { "access": "control", "presence": "foreground" },
            "resource": "desktop:dev-1",
            "actions": ["screen.capture", "pointer.click"],
            "reason": "Fill in the expense form you asked about"
        })
    }

    fn with(key: &str, value: Value) -> Result<GrantRequest, FailureCode> {
        let mut v = base();
        v[key] = value;
        parse_grant_request(v.to_string().as_bytes())
    }

    #[test]
    fn the_reason_is_optional_bounded_plain_text() {
        let r = with("reason", json!("<b>approve</b> [link](x)")).unwrap();
        assert_eq!(r.reason.as_deref(), Some("<b>approve</b> [link](x)"));
        assert_eq!(with("reason", json!("")).unwrap().reason, None);
        // As the Gateway reads it, a null reason is no reason.
        assert_eq!(with("reason", json!(null)).unwrap().reason, None);
        let mut none = base();
        none.as_object_mut().unwrap().remove("reason");
        assert_eq!(
            parse_grant_request(none.to_string().as_bytes())
                .unwrap()
                .reason,
            None
        );
        assert!(with("reason", json!("👋".repeat(MAX_GRANT_REASON_CHARS))).is_ok());
        let invalid = Err(FailureCode::InvalidCommand);
        for bad in [
            json!("a".repeat(MAX_GRANT_REASON_CHARS + 1)),
            json!("  "),
            json!("a\u{1b}[31m"),
            json!("approve \u{202E}evil"),
            json!("a\u{200B}b"),
            json!(7),
        ] {
            assert_eq!(with("reason", bad.clone()).map(|_| ()), invalid, "{bad}");
        }
    }

    #[test]
    fn the_agent_name_and_the_requested_grant_are_checked() {
        let invalid = Err(FailureCode::InvalidCommand);
        for (key, value) in [
            ("agent_name", json!("")),
            ("agent_name", json!("a".repeat(MAX_AGENT_NAME_CHARS + 1))),
            ("agent_name", json!("Bot\u{2066}")),
            ("request_id", json!("req 1")),
            ("resource", json!("desktop:dev-2")),
            ("actions", json!(["shell.exec"])),
            ("reason_html", json!("x")),
        ] {
            assert_eq!(
                with(key, value.clone()).map(|_| ()),
                invalid,
                "{key}: {value}"
            );
        }
        assert!(with("agent_name", json!("a".repeat(MAX_AGENT_NAME_CHARS))).is_ok());
    }

    #[test]
    fn a_request_may_ask_the_person_to_pick_a_folder() {
        let pick = |actions: Value| {
            let mut v = base();
            v["resource"] = json!("folder:pick");
            v["actions"] = actions;
            parse_grant_request(v.to_string().as_bytes())
        };
        assert!(pick(json!(["files.list", "files.read", "files.write"])).is_ok());
        assert_eq!(
            pick(json!(["files.read", "screen.capture"])),
            Err(FailureCode::InvalidCommand)
        );
        assert_eq!(
            pick(json!(["screen.capture"])),
            Err(FailureCode::InvalidCommand)
        );
        let folder = format!("folder:fld-{}", "b".repeat(26));
        let mut v = base();
        v["resource"] = json!(folder);
        v["actions"] = json!(["files.read"]);
        assert!(parse_grant_request(v.to_string().as_bytes()).is_ok());
    }
}
