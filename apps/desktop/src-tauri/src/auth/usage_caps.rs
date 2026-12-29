//! Spend cap writes (`…/usage/caps`), under the rule every host applies
//! (`packages/core/src/usage-cap-routes.ts`). The body is built again from the known fields. The
//! server has no idempotency key for them, so only a 401 sends one again, with a fresh token.

use serde::Deserialize;
use serde_json::{Map, Value};

use super::session::{valid_document_id, workspace_path, ClientError, SessionManager, NOT_SENT};

const LIMIT_MAX: u64 = 9_007_199_254_740_991;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UsageCapRequest {
    pub workspace_id: String,
    /// `create`, `update` or `delete`.
    pub kind: String,
    #[serde(default)]
    pub policy_id: Option<String>,
    #[serde(default)]
    pub policy: Option<Value>,
}

/// Whether a server check says a sign-in may ask for `usage_write`. A server that does not know a
/// scope refuses the whole sign-in naming it.
pub(crate) fn server_knows_usage_write_scope(meta: &Value) -> bool {
    meta.pointer("/supports/usage_write") == Some(&Value::Bool(true))
}

/// A create (`create`) or change body built again from the known fields, or None.
fn body_of(raw: &Value, create: bool) -> Option<Value> {
    let mut out = Map::new();
    for (field, value) in raw.as_object()? {
        // The server takes only a limit above 0.
        let limit = value.as_u64().is_some_and(|n| n > 0 && n <= LIMIT_MAX);
        let valid = match field.as_str() {
            "window" => create && matches!(value.as_str(), Some("hour" | "day" | "week" | "month")),
            "max_tokens" | "max_cost_micros" => limit || (!create && value.is_null()),
            "enabled" => value.is_boolean(),
            _ => false,
        };
        if !valid {
            return None;
        }
        out.insert(field.clone(), value.clone());
    }
    let complete = if create {
        out.contains_key("window")
            && (out.contains_key("max_tokens") || out.contains_key("max_cost_micros"))
    } else {
        !out.is_empty()
    };
    complete.then_some(Value::Object(out))
}

impl SessionManager {
    /// Create, change or delete one spend cap. Params this host refuses carry the `not_sent` relay
    /// code: nothing reached the server.
    pub async fn usage_cap_write(&self, request: &UsageCapRequest) -> Result<Value, ClientError> {
        let not_sent = |message: &str| ClientError::invalid(message).with_relay_code(NOT_SENT);
        let body = |create| {
            request
                .policy
                .as_ref()
                .and_then(|raw| body_of(raw, create))
                .ok_or_else(|| not_sent("invalid spend cap"))
        };
        let path = |tail: &str| {
            workspace_path(&request.workspace_id, tail)
                .map_err(|error| error.with_relay_code(NOT_SENT))
        };
        let one = || match request.policy_id.as_deref() {
            Some(id) if valid_document_id(id) => path(&format!("usage/caps/{id}")),
            _ => Err(not_sent("invalid spend cap id")),
        };
        match request.kind.as_str() {
            "create" => self.relay_step(path("usage/caps")?, body(true)?).await,
            "update" => self.relay_patch(one()?, body(false)?).await,
            "delete" => self.relay_delete(one()?).await,
            _ => Err(not_sent("invalid spend cap write")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn takes_only_the_fields_of_each_write() {
        for (create, ok) in [
            (true, json!({ "window": "month", "max_cost_micros": 1 })),
            (
                true,
                json!({ "window": "day", "max_tokens": 5, "enabled": false }),
            ),
            (false, json!({ "max_tokens": null, "max_cost_micros": 1 })),
        ] {
            assert_eq!(body_of(&ok, create), Some(ok.clone()));
        }
        for (create, bad) in [
            (true, json!({ "window": "month" })),
            (true, json!({ "window": "year", "max_tokens": 1 })),
            (true, json!({ "window": "day", "max_tokens": null })),
            (
                true,
                json!({ "window": "day", "max_tokens": 1, "agent_id": "a" }),
            ),
            (false, json!({})),
            (false, json!({ "window": "day" })),
            (false, json!({ "max_tokens": -1 })),
            (false, json!({ "max_tokens": 0 })),
            (true, json!({ "window": "month", "max_cost_micros": 0 })),
        ] {
            assert_eq!(body_of(&bad, create), None, "{bad}");
        }
    }
}
