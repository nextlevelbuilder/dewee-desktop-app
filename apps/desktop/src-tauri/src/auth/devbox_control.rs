//! Waking, putting to sleep and stopping a DevBox (`POST …/devboxes/{uuid}/wake|sleep|stop`),
//! under the rule every host applies (`packages/core/src/devbox-routes.ts`).
//!
//! An action is sent once. A refused token, a lost connection or an answer that cannot be read
//! never sends it again: the app reads the box again and the person decides.

use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};

use super::search::server_knows_devbox_scope;
use super::session::{valid_document_id, workspace_path, ClientError, SessionManager, NOT_SENT};

/// How long an action may take. The server waits up to 90 seconds and then says the result is
/// not known, so this host gives up later than that.
pub(crate) const ACTION_TIMEOUT: Duration = Duration::from_secs(110);

/// Relay code of an action the server refused because the access token had ended. This host has a
/// new token and did not send the action again.
pub(crate) const NOT_REPEATED: &str = "devbox_not_repeated";

/// Relay code of an action the server refused because the access token had ended, when this host
/// could not get a new token for the same account. The action was not carried out.
pub(crate) const NOT_DONE: &str = "devbox_not_done";

/// The longest revision the server gives.
const REVISION_MAX: usize = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DevboxAction {
    Wake,
    Sleep,
    Stop,
}

impl DevboxAction {
    fn segment(self) -> &'static str {
        match self {
            Self::Wake => "wake",
            Self::Sleep => "sleep",
            Self::Stop => "stop",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DevboxControlRequest {
    pub workspace_id: String,
    pub devbox_id: String,
    pub action: DevboxAction,
    /// The state of the box as the person saw it.
    pub revision: String,
    /// Only what the person confirmed; nothing here sets it.
    #[serde(default)]
    pub interrupt_tasks: Option<bool>,
}

/// Whether a server check says the actions are served and the `devbox_control` sign-in scope is
/// known. The server refuses that scope without `devbox`, so both have to be exactly `true`.
pub(crate) fn server_knows_devbox_control_scope(meta: &Value) -> bool {
    server_knows_devbox_scope(meta)
        && meta.get("supports").and_then(|s| s.get("devbox_control")) == Some(&Value::Bool(true))
}

fn valid_revision(s: &str) -> bool {
    (1..=REVISION_MAX).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

/// The body to send, or None when it is not one: only sleep and stop can interrupt tasks, and
/// only `true` says so. The rule of `devboxActionBody`.
fn body_of(request: &DevboxControlRequest) -> Option<Value> {
    if !valid_revision(&request.revision) {
        return None;
    }
    match (request.interrupt_tasks, request.action) {
        (None, _) => Some(json!({ "revision": request.revision })),
        (Some(true), DevboxAction::Sleep | DevboxAction::Stop) => {
            Some(json!({ "revision": request.revision, "interrupt_tasks": true }))
        }
        _ => None,
    }
}

impl SessionManager {
    /// Wake, put to sleep or stop one DevBox. An action that certainly never left this
    /// host, for its params or for the way to the server, carries the `not_sent` relay code.
    pub async fn devbox_control(
        &self,
        request: &DevboxControlRequest,
    ) -> Result<Value, ClientError> {
        let not_sent = |message: &str| ClientError::invalid(message).with_relay_code(NOT_SENT);
        if !valid_document_id(&request.devbox_id) {
            return Err(not_sent("invalid DevBox id"));
        }
        let body = body_of(request).ok_or_else(|| not_sent("invalid DevBox action"))?;
        let tail = format!(
            "devboxes/{}/{}",
            request.devbox_id,
            request.action.segment()
        );
        let path = workspace_path(&request.workspace_id, &tail)
            .map_err(|error| error.with_relay_code(NOT_SENT))?;
        self.relay_once(&path, &body, ACTION_TIMEOUT, NOT_REPEATED, NOT_DONE)
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(raw: Value) -> Option<DevboxControlRequest> {
        serde_json::from_value(raw).ok()
    }

    fn body(action: &str, revision: &str, interrupt: Option<Value>) -> Option<Value> {
        let mut raw = json!({
            "workspaceId": "ws", "devboxId": "d", "action": action, "revision": revision,
        });
        if let Some(interrupt) = interrupt {
            raw["interruptTasks"] = interrupt;
        }
        request(raw).as_ref().and_then(body_of)
    }

    #[test]
    fn builds_the_body_from_a_revision_and_a_confirmed_interruption() {
        for action in ["wake", "sleep", "stop"] {
            assert_eq!(
                body(action, "r-1_A", None),
                Some(json!({ "revision": "r-1_A" }))
            );
        }
        for action in ["sleep", "stop"] {
            assert_eq!(
                body(action, "r1", Some(json!(true))),
                Some(json!({ "revision": "r1", "interrupt_tasks": true }))
            );
        }
        assert!(body("stop", &"a".repeat(REVISION_MAX), None).is_some());
        assert_eq!(body("wake", "r1", Some(json!(true))), None);
        assert_eq!(body("stop", "r1", Some(json!(false))), None);
        assert_eq!(body("stop", "r1", Some(json!("true"))), None);
        assert_eq!(body("restart", "r1", None), None);
        for revision in ["", "a b", "a/b", "é", &"a".repeat(REVISION_MAX + 1)] {
            assert_eq!(body("stop", revision, None), None, "{revision}");
        }
        let extra = json!({
            "workspaceId": "ws", "devboxId": "d", "action": "stop", "revision": "r", "force": true,
        });
        assert!(request(extra).is_none());
    }

    #[test]
    fn knows_the_scope_only_when_the_reads_and_the_actions_are_exactly_true() {
        let known = |v: Value| server_knows_devbox_control_scope(&json!({ "supports": v }));
        assert!(known(json!({ "devbox": true, "devbox_control": true })));
        for other in [
            json!({ "devbox_control": true }),
            json!({ "devbox": false, "devbox_control": true }),
            json!({ "devbox": true }),
            json!({ "devbox": true, "devbox_control": "true" }),
            json!({ "devbox": true, "devbox_control": false }),
            json!(null),
        ] {
            assert!(!known(other));
        }
    }

    #[test]
    fn waits_longer_than_the_server_does() {
        assert!(ACTION_TIMEOUT > Duration::from_secs(90));
    }
}
