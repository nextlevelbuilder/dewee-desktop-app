//! The workspace Computer Use policy (`GET` and `PUT …/computer/policy`), under the rule every
//! host applies (`packages/core/src/computer-policy.ts`). A change is built again from the known
//! fields; only a 401 sends it again, with a fresh token. The server checks the owner or admin.

use serde::Deserialize;
use serde_json::{Map, Value};

use super::session::{workspace_path, ClientError, SessionManager, NOT_SENT};

/// The check says the server takes `computer_policy`, the scope of changing the policy. It is
/// consented on its own, and only beside `workspace_controls`, which the server requires.
pub(crate) fn server_knows_computer_policy_scope(meta: &Value) -> bool {
    meta.pointer("/supports/computer_policy") == Some(&Value::Bool(true))
}

/// The most rules a workspace policy holds.
const RULES_MAX: usize = 50;
const TEXT_MAX: usize = 300;
const CAPABILITIES: [&str; 6] = [
    "screen",
    "input",
    "clipboard_read",
    "clipboard_write",
    "files_read",
    "files_write",
];
const SELECTORS: [&str; 6] = [
    "agent_id",
    "device_id",
    "resource",
    "capability",
    "action",
    "risk",
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ComputerPolicyRequest {
    pub workspace_id: String,
    pub change: Value,
}

fn text(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| !s.is_empty() && s.chars().count() <= TEXT_MAX)
}

/// A new rule: it asks or denies, and holds only known selectors.
fn rule_is_valid(rule: &Value) -> bool {
    rule.as_object().is_some_and(|fields| {
        matches!(
            fields.get("effect").and_then(Value::as_str),
            Some("ask" | "deny")
        ) && fields
            .iter()
            .all(|(k, v)| k == "effect" || (SELECTORS.contains(&k.as_str()) && text(v)))
    })
}

fn list_of(value: &Value, item: fn(&Value) -> bool) -> bool {
    value
        .as_array()
        .is_some_and(|list| list.len() <= RULES_MAX && list.iter().all(item))
}

/// The change built again from the known fields, with at least one of them, or None.
fn body_of(raw: &Value) -> Option<Value> {
    let mut out = Map::new();
    for (field, value) in raw.as_object()? {
        let valid = match field.as_str() {
            "preset" => matches!(value.as_str(), Some("adaptive" | "strict" | "session")),
            "capabilities" => value.as_object().is_some_and(|effects| {
                effects.iter().all(|(name, effect)| {
                    CAPABILITIES.contains(&name.as_str())
                        && matches!(effect.as_str(), Some("allow" | "ask" | "deny" | "default"))
                })
            }),
            "add_rules" => list_of(value, rule_is_valid),
            "remove_rules" => list_of(value, text),
            _ => false,
        };
        if !valid {
            return None;
        }
        out.insert(field.clone(), value.clone());
    }
    (!out.is_empty()).then_some(Value::Object(out))
}

impl SessionManager {
    /// One change to the workspace's Computer Use policy. Params this host refuses carry the
    /// `not_sent` relay code: nothing reached the server.
    pub async fn computer_policy_write(
        &self,
        request: &ComputerPolicyRequest,
    ) -> Result<Value, ClientError> {
        let body = body_of(&request.change).ok_or_else(|| {
            ClientError::invalid("invalid computer policy change").with_relay_code(NOT_SENT)
        })?;
        let path = workspace_path(&request.workspace_id, "computer/policy")
            .map_err(|error| error.with_relay_code(NOT_SENT))?;
        self.relay_put(path, body).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn takes_only_the_fields_of_a_change() {
        let ok = json!({
            "preset": "strict",
            "capabilities": { "input": "default", "screen": "deny" },
            "add_rules": [{ "effect": "ask", "agent_id": "a1", "risk": "medium" }],
            "remove_rules": ["r1"],
        });
        assert_eq!(body_of(&ok), Some(ok.clone()));
        for bad in [
            json!({}),
            json!({ "preset": "open" }),
            json!({ "preset": "strict", "workspace": "other" }),
            json!({ "capabilities": { "shell": "allow" } }),
            json!({ "add_rules": [{ "effect": "allow", "risk": "low" }] }),
            json!({ "add_rules": [{ "effect": "deny", "id": "mine" }] }),
            json!({ "add_rules": vec![json!({ "effect": "deny", "risk": "low" }); 51] }),
            json!({ "remove_rules": [1] }),
        ] {
            assert_eq!(body_of(&bad), None, "{bad}");
        }
    }
}
