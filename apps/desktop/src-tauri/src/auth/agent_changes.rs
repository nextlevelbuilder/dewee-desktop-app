//! Creating an agent (`POST …/agents`) and changing its tool rules (`POST …/agents/{agent}/tools`),
//! under the rule every host applies (`packages/core/src/agent-change-routes.ts`).
//!
//! The body is built again from the fields this app sends. The server answers with the result, or
//! `202 {approval}` while a person has not decided; both are passed on unchanged.

use serde::Deserialize;
use serde_json::{Map, Value};

use super::session::{valid_document_id, workspace_path, ClientError, SessionManager, NOT_SENT};

/// The server's longest name, emoji and description, in characters.
const NAME_MAX: usize = 100;
const EMOJI_MAX: usize = 16;
const DESCRIPTION_MAX: usize = 2000;
/// The server's largest monthly budget, in cents.
const BUDGET_CENTS_MAX: u64 = 100_000_000;
/// The server's most names in one list of a change.
const TOOL_NAMES_MAX: usize = 64;
/// The server's longest tool name, approval id and version.
const TOKEN_MAX: usize = 128;
/// The lists of names a change of tool rules can carry.
const TOOL_LISTS: [&str; 6] = [
    "allow_add",
    "allow_remove",
    "deny_add",
    "deny_remove",
    "also_allow_add",
    "also_allow_remove",
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentChangeRequest {
    pub workspace_id: String,
    /// The agent whose tool rules change; absent to create one.
    #[serde(default)]
    pub agent_id: Option<String>,
    pub body: Value,
    pub idempotency_key: String,
}

/// Whether a server check says the server knows the `agents` scope: it answers
/// `supports.setup_actions`, on or off, only from a version newer than the scope. A server that does
/// not know a scope refuses the whole sign-in naming it.
pub(crate) fn server_knows_agents_scope(meta: &Value) -> bool {
    meta.get("supports")
        .and_then(|s| s.get("setup_actions"))
        .is_some_and(Value::is_boolean)
}

/// An agent as the list names it: its key, or its UUID.
fn agent_ref(s: &str) -> bool {
    let key = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    let bytes = s.as_bytes();
    valid_document_id(s)
        || (bytes.len() <= 64
            && bytes.first().is_some_and(|b| key(*b))
            && bytes.iter().all(|b| key(*b) || matches!(b, b'_' | b'-')))
}

fn tool_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= TOKEN_MAX
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'*' | b'-'))
}

/// A string of `min` to `max` characters with no control character but tab and newline.
fn text(value: &Value, min: usize, max: usize) -> Option<&str> {
    let s = value.as_str()?;
    let count = s.chars().count();
    let clean = !s
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r' | '\u{80}'..='\u{9f}'));
    (count >= min && count <= max && clean).then_some(s)
}

/// A create (`create`) or tool rules body built again from the known fields, or None.
fn body_of(raw: &Value, create: bool) -> Option<Value> {
    let mut out = Map::new();
    for (field, value) in raw.as_object()? {
        let valid = match (create, field.as_str()) {
            (true, "name") => !text(value, 1, NAME_MAX)?.trim().is_empty(),
            (true, "emoji") => text(value, 0, EMOJI_MAX).is_some(),
            (true, "agent_description") => text(value, 0, DESCRIPTION_MAX).is_some(),
            (true, "budget_monthly_cents") => value.as_u64().is_some_and(|n| n <= BUDGET_CENTS_MAX),
            (false, name) if TOOL_LISTS.contains(&name) => {
                let names = value.as_array()?;
                names.len() <= TOOL_NAMES_MAX
                    && names.iter().all(|n| n.as_str().is_some_and(tool_name))
            }
            (false, "expected_version") | (_, "approval_id") => {
                !text(value, 1, TOKEN_MAX)?.trim().is_empty()
            }
            (_, "validate_only") => value.is_boolean(),
            _ => false,
        };
        if !valid {
            return None;
        }
        out.insert(field.clone(), value.clone());
    }
    (!create || out.contains_key("name")).then_some(Value::Object(out))
}

impl SessionManager {
    /// Create an agent or change one's tool rules, under the key of the person's one confirmed
    /// press. Params this host refuses carry the `not_sent` relay code: nothing reached the server.
    /// It is sent once: only a 401 sends it again, with a fresh token, as the same account and under
    /// the same key.
    pub async fn agent_change(&self, request: &AgentChangeRequest) -> Result<Value, ClientError> {
        let not_sent = |message: &str| ClientError::invalid(message).with_relay_code(NOT_SENT);
        if !valid_document_id(&request.idempotency_key) {
            return Err(not_sent("invalid idempotency key"));
        }
        let tail = match request.agent_id.as_deref() {
            None => "agents".to_owned(),
            Some(agent) if agent_ref(agent) => format!("agents/{agent}/tools"),
            Some(_) => return Err(not_sent("invalid agent id")),
        };
        let body = body_of(&request.body, request.agent_id.is_none())
            .ok_or_else(|| not_sent("invalid agent change"))?;
        let path = workspace_path(&request.workspace_id, &tail)
            .map_err(|error| error.with_relay_code(NOT_SENT))?;
        self.relay_keyed(path, body, &request.idempotency_key).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn knows_the_scope_from_a_newer_server_check() {
        for on in [true, false] {
            assert!(server_knows_agents_scope(
                &json!({ "supports": { "setup_actions": on } })
            ));
        }
        for meta in [
            json!(null),
            json!({}),
            json!({ "supports": {} }),
            json!({ "supports": { "setup_actions": "true" } }),
        ] {
            assert!(!server_knows_agents_scope(&meta), "{meta}");
        }
    }

    #[test]
    fn takes_only_the_fields_of_each_change() {
        for (create, ok) in [
            (true, json!({ "name": "Support" })),
            (
                true,
                json!({ "name": "Support", "emoji": "S", "agent_description": "a\nb",
                        "budget_monthly_cents": 0, "validate_only": true }),
            ),
            (false, json!({ "validate_only": true })),
            (
                false,
                json!({ "deny_add": ["group:web"], "expected_version": "v1", "approval_id": "a" }),
            ),
        ] {
            assert_eq!(body_of(&ok, create), Some(ok.clone()));
        }
        for (create, bad) in [
            (true, json!({})),
            (true, json!({ "name": "  " })),
            (true, json!({ "name": "x".repeat(NAME_MAX + 1) })),
            (true, json!({ "name": "a", "provider": "p" })),
            (
                true,
                json!({ "name": "a", "budget_monthly_cents": BUDGET_CENTS_MAX + 1 }),
            ),
            (true, json!({ "name": "a", "budget_monthly_cents": -1 })),
            (false, json!(null)),
            (false, json!({ "profile": "full" })),
            (false, json!({ "name": "a" })),
            (false, json!({ "deny_add": ["a b"] })),
            (false, json!({ "deny_add": "web" })),
            (false, json!({ "allow_add": vec!["a"; TOOL_NAMES_MAX + 1] })),
        ] {
            assert_eq!(body_of(&bad, create), None, "{bad}");
        }
    }

    #[test]
    fn takes_an_agent_by_key_or_uuid_only() {
        for ok in [
            "default",
            "support_2",
            "00000000-0000-4000-8000-0000000000a1",
        ] {
            assert!(agent_ref(ok), "{ok}");
        }
        for bad in ["", "..", "a/b", "A", "-a", "a%2F"] {
            assert!(!agent_ref(bad), "{bad}");
        }
    }
}
