//! `computer.grant.create`: the grant request the device sends after the person consents
//! in the trusted native window. Only the attached device creates grants; this is the
//! exact shape it sends and the Gateway checks.

use crate::action::DesktopAction;
use crate::command::resource_names_this_device;
use crate::elements::ElementAction;
use crate::files::{action_access, FilesAction};
use dewee_device_protocol::{
    is_element_action, is_file_action, is_folder_resource, strict, Access, ActionName, AgentId,
    DeviceId, FailureCode, Mode, Presence, ResourceRef, SessionId, MAX_MESSAGE_BYTES,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

/// Shortest grant lifetime, in seconds.
pub const MIN_GRANT_TTL_SECONDS: u64 = 60;
/// Longest observe grant lifetime, in seconds (8 hours).
pub const MAX_GRANT_TTL_SECONDS: u64 = 8 * 60 * 60;
/// Longest foreground control grant lifetime, in seconds (1 hour).
pub const MAX_CONTROL_GRANT_TTL_SECONDS: u64 = 60 * 60;
/// Longest `consent_id`.
pub const MAX_CONSENT_ID_LEN: usize = 64;

/// The body of `computer.grant.create`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GrantCreate {
    /// This installation.
    pub device_id: DeviceId,
    /// The agent the grant is for.
    pub agent_id: AgentId,
    /// The agent session the grant is bound to.
    pub session_id: SessionId,
    /// Access and presence.
    pub mode: Mode,
    /// `desktop:<device_id>`, `app:<app id>` or `folder:<folder_id>`, never `folder:pick`.
    pub resource: ResourceRef,
    /// The action names granted; a clipboard grant lists nothing else, and a folder grant
    /// lists only the `files.*` actions, which no other grant lists.
    pub actions: Vec<ActionName>,
    /// Lifetime in seconds.
    pub ttl_seconds: u64,
    /// Minted by the trusted consent window when the person approved: 1 to
    /// [`MAX_CONSENT_ID_LEN`] printable ASCII characters without spaces. Ties the grant to
    /// that one consent.
    pub consent_id: String,
}

impl GrantCreate {
    /// Checks the request exactly as the Gateway does, in its order: mode, resource, the
    /// action list, the lifetime and the consent id. A control action under an observe
    /// mode is `wrong_mode`; everything else is `invalid_command`. A grant names the folder
    /// the person picked, never `folder:pick`.
    pub fn check(&self) -> Result<(), FailureCode> {
        self.check_with(false)
    }

    /// [`GrantCreate::check`], also accepting `folder:pick` as the resource when `pick` is
    /// true: what an agent's grant request may name.
    pub(crate) fn check_with(&self, pick: bool) -> Result<(), FailureCode> {
        let invalid = Err(FailureCode::InvalidCommand);
        let folder = is_folder_resource(self.resource.as_str(), pick);
        // A background grant covers one application's elements and nothing else.
        let background = self.mode.presence == Presence::Background;
        if !(folder || resource_names_this_device(&self.resource, self.device_id.as_str()))
            || (background && !self.resource.as_str().starts_with("app:"))
            || self.actions.is_empty()
            || self.actions.len()
                > DesktopAction::NAMES.len() + FilesAction::NAMES.len() + ElementAction::NAMES.len()
        {
            return invalid;
        }
        let mut seen = BTreeSet::new();
        let mut clipboard = 0;
        for action in &self.actions {
            let Some(access) = action_access(action.as_str()) else {
                return invalid;
            };
            if !seen.insert(action.as_str()) {
                return invalid;
            }
            if access == Access::Control && self.mode.access != Access::Control {
                return Err(FailureCode::WrongMode);
            }
            if matches!(action.as_str(), "clipboard.read" | "clipboard.write") {
                clipboard += 1;
            }
        }
        if clipboard > 0 && clipboard != self.actions.len() {
            return invalid;
        }
        if self.actions.iter().any(|a| {
            is_file_action(a.as_str()) != folder || is_element_action(a.as_str()) != background
        }) {
            return invalid;
        }
        let limit = match self.mode.access {
            Access::Control => MAX_CONTROL_GRANT_TTL_SECONDS,
            Access::Observe => MAX_GRANT_TTL_SECONDS,
        };
        if !(MIN_GRANT_TTL_SECONDS..=limit).contains(&self.ttl_seconds) {
            return invalid;
        }
        let consent = &self.consent_id;
        if consent.is_empty()
            || consent.len() > MAX_CONSENT_ID_LEN
            || !consent.bytes().all(|b| b.is_ascii_graphic())
        {
            return invalid;
        }
        Ok(())
    }
}

/// Parses and checks a grant request at the boundary. Repeated or unknown members, a
/// missing field (including `ttl_seconds` and `consent_id`), and a message over
/// [`MAX_MESSAGE_BYTES`] are `invalid_command`.
pub fn parse_grant_create(bytes: &[u8]) -> Result<GrantCreate, FailureCode> {
    if bytes.len() > MAX_MESSAGE_BYTES {
        return Err(FailureCode::InvalidCommand);
    }
    let g: GrantCreate = strict::from_slice(bytes).map_err(|_| FailureCode::InvalidCommand)?;
    g.check()?;
    Ok(g)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn base() -> Value {
        json!({
            "device_id": "dev-1",
            "agent_id": "agent-1",
            "session_id": "sess-1",
            "mode": { "access": "control", "presence": "foreground" },
            "resource": "desktop:dev-1",
            "actions": ["screen.capture", "pointer.click"],
            "ttl_seconds": 3600,
            "consent_id": "cns-1"
        })
    }

    fn parse(v: &Value) -> Result<GrantCreate, FailureCode> {
        parse_grant_create(v.to_string().as_bytes())
    }

    fn with(key: &str, value: Value) -> Value {
        let mut v = base();
        v[key] = value;
        v
    }

    #[test]
    fn a_consented_request_parses() {
        assert!(parse(&base()).is_ok());
        assert!(parse(&with("resource", json!("app:com.apple.Safari"))).is_ok());
        assert!(parse(&with("consent_id", json!("!".repeat(MAX_CONSENT_ID_LEN)))).is_ok());
        let mut observe = with("actions", json!(["screen.capture"]));
        observe["mode"]["access"] = json!("observe");
        observe["ttl_seconds"] = json!(MAX_GRANT_TTL_SECONDS);
        assert!(parse(&observe).is_ok());
    }

    #[test]
    fn a_folder_grant_lists_only_files_actions_and_names_the_picked_folder() {
        let folder = format!("folder:fld-{}", "a".repeat(26));
        let mut v = with("resource", json!(folder));
        v["actions"] = json!(["files.list", "files.read", "files.write"]);
        assert!(parse(&v).is_ok());
        let invalid = Err(FailureCode::InvalidCommand);
        for (resource, actions) in [
            (folder.as_str(), json!(["files.read", "screen.capture"])),
            (folder.as_str(), json!(["clipboard.read"])),
            ("desktop:dev-1", json!(["files.read"])),
            ("folder:pick", json!(["files.read"])),
            ("folder:fld-short", json!(["files.read"])),
        ] {
            let mut v = with("resource", json!(resource));
            v["actions"] = actions.clone();
            assert_eq!(parse(&v), invalid, "{resource} {actions}");
        }
        // Writing is control: an observe grant cannot list it.
        let mut observe = with("resource", json!(folder));
        observe["actions"] = json!(["files.write"]);
        observe["mode"]["access"] = json!("observe");
        assert_eq!(parse(&observe), Err(FailureCode::WrongMode));
    }

    #[test]
    fn every_bound_is_checked() {
        let invalid = Err(FailureCode::InvalidCommand);
        let mut missing = base();
        missing.as_object_mut().unwrap().remove("consent_id");
        assert_eq!(parse(&missing), invalid);
        let mut missing = base();
        missing.as_object_mut().unwrap().remove("ttl_seconds");
        assert_eq!(parse(&missing), invalid);
        for (key, value) in [
            ("consent_id", json!("")),
            ("consent_id", json!("a b")),
            ("consent_id", json!("é")),
            ("consent_id", json!("a".repeat(MAX_CONSENT_ID_LEN + 1))),
            ("ttl_seconds", json!(MIN_GRANT_TTL_SECONDS - 1)),
            ("ttl_seconds", json!(MAX_CONTROL_GRANT_TTL_SECONDS + 1)),
            ("ttl_seconds", json!(60.5)),
            ("ttl_seconds", json!(-60)),
            ("resource", json!("desktop:dev-2")),
            ("resource", json!("folder:reports")),
            ("resource", json!("app:a b")),
            ("actions", json!([])),
            ("actions", json!(["shell.exec"])),
            ("actions", json!(["screen.capture", "screen.capture"])),
            ("actions", json!(["clipboard.read", "screen.capture"])),
            (
                "mode",
                json!({ "access": "control", "presence": "background" }),
            ),
            ("extra", json!(1)),
        ] {
            assert_eq!(parse(&with(key, value.clone())), invalid, "{key}: {value}");
        }
        let mut observe = base();
        observe["mode"]["access"] = json!("observe");
        assert_eq!(parse(&observe), Err(FailureCode::WrongMode));
        let repeated = br#"{"device_id":"dev-1","device_id":"dev-2"}"#;
        assert_eq!(parse_grant_create(repeated), invalid);
    }
}
