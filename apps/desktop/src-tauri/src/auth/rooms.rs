//! Narrow native boundary. The host supplies the workspace path and bearer token.
use super::session::{workspace_path, ClientError, SessionManager};
use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoomRequest {
    workspace_id: String,
    op: String,
    params: Value,
}

fn valid_params(op: &str, params: &Value) -> bool {
    let allowed: &[&str] = match op {
        "directory" => &[],
        "list" => &["cursor", "limit"],
        "create" => &["name", "topic", "visibility"],
        "dm" => &["user_id"],
        "get" => &["room_id"],
        "add_member" => &["room_id", "user_id", "role", "history"],
        "remove_member" => &["room_id", "user_id"],
        "history" => &["room_id", "user_id", "history"],
        "defaults" => &[
            "room_id",
            "new_member_history",
            "returning_member_history",
            "expected_version",
        ],
        "add_agent" | "remove_agent" => &["room_id", "agent_key"],
        "messages" | "sync" => &["room_id", "cursor", "limit"],
        "send" => &[
            "room_id",
            "body_md",
            "client_message_id",
            "visibility",
            "recipient_user_ids",
            "reply_to_message_id",
        ],
        "accept" => &["room_id", "task_id"],
        "read" => &["room_id", "public_seq"],
        "update" => &["room_id", "expected_version", "name", "topic", "visibility"],
        _ => return false,
    };
    params.as_object().is_some_and(|obj| {
        obj.iter().all(|(k, v)| {
            allowed.contains(&k.as_str())
                && match k.as_str() {
                    "recipient_user_ids" => v
                        .as_array()
                        .is_some_and(|ids| ids.len() <= 100 && ids.iter().all(Value::is_string)),
                    "limit" | "public_seq" | "expected_version" => {
                        v.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991)
                    }
                    _ => v.is_string(),
                }
        })
    })
}

impl SessionManager {
    pub async fn room(&self, request: &RoomRequest) -> Result<Value, ClientError> {
        if !valid_params(&request.op, &request.params)
            || request.params.to_string().len() > 384 * 1024
        {
            return Err(ClientError::invalid("invalid room operation"));
        }
        let path = workspace_path(&request.workspace_id, &format!("rooms/{}", request.op))?;
        self.relay_step(path, request.params.clone()).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn room_relay_refuses_cross_scope_and_unknown_operations() {
        assert!(valid_params(
            "send",
            &json!({"room_id":"r", "body_md":"hi", "client_message_id":"a"})
        ));
        assert!(!valid_params(
            "get",
            &json!({"room_id":"r", "actor_user_id":"other"})
        ));
        assert!(!valid_params("../agents", &json!({})));
        assert!(valid_params(
            "update",
            &json!({"room_id":"r", "expected_version":3, "topic":""})
        ));
        assert!(!valid_params(
            "update",
            &json!({"room_id":"r", "expected_version":"3"})
        ));
        assert!(!valid_params("update", &json!({"status":"closed"})));
        assert!(!valid_params("read", &json!({"public_seq":-1})));
        assert!(!valid_params("send", &json!({"recipient_user_ids":[{}]})));
    }
}
