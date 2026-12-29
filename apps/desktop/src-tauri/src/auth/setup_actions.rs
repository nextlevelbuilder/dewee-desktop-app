//! The setup action cards of one conversation (`GET …/actions`) and answering one of them
//! (`POST …/actions/{uuid}/respond`), under the rule every host applies
//! (`packages/core/src/setup-action-routes.ts`).
//!
//! An answer is built again from the fields a card's answer can have, so a secret has no field to
//! travel in: a card that needs one is finished in the Dewee console.

use std::collections::HashSet;

use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::session::{
    check_session_key, ecma_space, valid_document_id, workspace_path, ClientError, SessionManager,
    NOT_SENT,
};

/// The server's longest session key in the list's query, in UTF-16 units (as JavaScript counts).
const SESSION_KEY_MAX: usize = 256;
/// The server's largest answer, in bytes of `response`.
const RESPONSE_MAX: usize = 8 * 1024;
/// The server's longest typed answer, in characters.
const FREE_TEXT_MAX: usize = 2000;
/// The server's most options on a question.
const OPTIONS_MAX: usize = 12;
/// The server's most files in one answer.
const FILES_MAX: usize = 10;
/// The server's longest file reference, in UTF-16 units.
const FILE_REF_MAX: usize = 500;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetupActionsRequest {
    pub workspace_id: String,
    pub session_key: String,
    /// `pending`, `resolved`, or the newest cards of the conversation when absent.
    #[serde(default)]
    pub status: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetupActionRespondRequest {
    pub workspace_id: String,
    pub action_id: String,
    pub response: Value,
}

/// Whether a server check says the server has setup action cards and so knows the `actions`
/// sign-in scope: exactly `true`. A server that does not know a scope refuses the whole sign-in
/// naming it.
pub(crate) fn server_knows_actions_scope(meta: &Value) -> bool {
    meta.get("supports").and_then(|s| s.get("setup_actions")) == Some(&Value::Bool(true))
}

/// An option id: a machine code, as the server checks it.
fn option_id(s: &str) -> bool {
    let code = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    let bytes = s.as_bytes();
    bytes.len() <= 64
        && bytes.first().is_some_and(|b| code(*b))
        && bytes
            .iter()
            .all(|b| code(*b) || matches!(b, b'_' | b'.' | b':' | b'-'))
}

fn file_ref(s: &str) -> bool {
    !s.is_empty()
        && s.encode_utf16().count() <= FILE_REF_MAX
        && !s.chars().any(|c| matches!(c, '\0'..='\u{1f}' | '\u{7f}'))
}

/// A list of 1 to `max` distinct strings that each pass `valid`.
fn distinct(value: &Value, max: usize, valid: fn(&str) -> bool) -> Option<Value> {
    let items = value.as_array()?;
    if items.is_empty() || items.len() > max {
        return None;
    }
    let mut seen = HashSet::new();
    for item in items {
        let s = item.as_str()?;
        if !valid(s) || !seen.insert(s) {
            return None;
        }
    }
    Some(value.clone())
}

/// An answer built again from the known fields, or None when it is not one the app sends: an
/// unknown field, one out of its bounds, the fields of two kinds at once, or more than 8 KiB.
/// The rule of `setupResponseOf`.
fn response_of(raw: &Value) -> Option<Value> {
    let mut out = Map::new();
    let mut kinds = HashSet::new();
    for (field, value) in raw.as_object()? {
        let (kind, checked) = match field.as_str() {
            "selected" => ("choice", distinct(value, OPTIONS_MAX, option_id)?),
            "free_text" => {
                let text = value.as_str()?;
                if text.trim_matches(ecma_space).is_empty() || text.chars().count() > FREE_TEXT_MAX
                {
                    return None;
                }
                ("choice", json!(text))
            }
            "decision" => {
                if !matches!(value.as_str()?, "confirm" | "cancel") {
                    return None;
                }
                ("decision", value.clone())
            }
            "files" => ("files", distinct(value, FILES_MAX, file_ref)?),
            _ => return None,
        };
        kinds.insert(kind);
        out.insert(field.clone(), checked);
    }
    let out = Value::Object(out);
    let size = serde_json::to_vec(&out).map_or(usize::MAX, |bytes| bytes.len());
    (kinds.len() <= 1 && size <= RESPONSE_MAX).then_some(out)
}

impl SessionManager {
    /// The setup cards of one conversation, cancellable under `id`.
    pub async fn setup_actions(
        &self,
        request: &SetupActionsRequest,
        id: Option<&str>,
    ) -> Result<Value, ClientError> {
        check_session_key(&request.session_key)?;
        if request.session_key.encode_utf16().count() > SESSION_KEY_MAX {
            return Err(ClientError::invalid("invalid session key"));
        }
        let mut query = vec![("session_key", request.session_key.clone())];
        match request.status.as_deref() {
            None => {}
            Some(status @ ("pending" | "resolved")) => {
                query.push(("status", status.to_owned()));
            }
            Some(_) => return Err(ClientError::invalid("invalid card status")),
        }
        let path = workspace_path(&request.workspace_id, "actions")?;
        self.relay_get(path, query, id).await
    }

    /// Answer one card: a side effect with no key, since the server answers the same answer with
    /// its stored outcome. Params this host refuses carry the `not_sent` relay code: nothing
    /// reached the server. It is sent once: only a 401 sends it again, with a fresh token, as the
    /// same account. No answer is an unknown outcome, which the app reconciles by reading the
    /// cards again.
    pub async fn setup_action_respond(
        &self,
        request: &SetupActionRespondRequest,
    ) -> Result<Value, ClientError> {
        let not_sent = |message: &str| ClientError::invalid(message).with_relay_code(NOT_SENT);
        if !valid_document_id(&request.action_id) {
            return Err(not_sent("invalid card id"));
        }
        let response = response_of(&request.response).ok_or_else(|| not_sent("invalid answer"))?;
        let tail = format!("actions/{}/respond", request.action_id);
        let path = workspace_path(&request.workspace_id, &tail)
            .map_err(|error| error.with_relay_code(NOT_SENT))?;
        self.relay_step(path, json!({ "response": response })).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_only_the_fields_an_answer_can_have() {
        for ok in [
            json!({}),
            json!({ "selected": ["friendly"] }),
            json!({ "selected": ["a", "b"], "free_text": "Both, please." }),
            json!({ "free_text": "x".repeat(FREE_TEXT_MAX) }),
            json!({ "decision": "confirm" }),
            json!({ "files": ["sealed:abc"] }),
        ] {
            assert_eq!(response_of(&ok), Some(ok.clone()));
        }
        let ids = |count: usize| (0..count).map(|i| format!("o{i}")).collect::<Vec<_>>();
        assert!(response_of(&json!({ "selected": ids(OPTIONS_MAX) })).is_some());
        assert!(response_of(&json!({ "files": ids(FILES_MAX) })).is_some());
        assert!(response_of(&json!({ "files": ["x".repeat(FILE_REF_MAX)] })).is_some());
        // Within every other bound, but more than the server reads.
        let wide = |i: usize| format!("{i}{}", "\u{1ea1}".repeat(FILE_REF_MAX - 1));
        let large = (0..FILES_MAX).map(wide).collect::<Vec<_>>();
        for bad in [
            json!({ "selected": ids(OPTIONS_MAX + 1) }),
            json!({ "files": ids(FILES_MAX + 1) }),
            json!({ "files": ["x".repeat(FILE_REF_MAX + 1)] }),
            json!({ "files": large }),
            json!(null),
            json!([]),
            json!({ "secret": "x" }),
            json!({ "selected": ["a"], "secret": { "key": "x" } }),
            json!({ "fields": { "region": "eu" } }),
            json!({ "selected": [] }),
            json!({ "selected": ["a", "a"] }),
            json!({ "selected": ["Not A Code"] }),
            json!({ "free_text": "  " }),
            json!({ "free_text": "x".repeat(FREE_TEXT_MAX + 1) }),
            json!({ "decision": "yes" }),
            json!({ "decision": "confirm", "selected": ["a"] }),
            json!({ "files": ["a\nb"] }),
        ] {
            assert_eq!(response_of(&bad), None, "{bad}");
        }
    }

    #[test]
    fn knows_the_scope_only_from_exactly_true() {
        let known = |v: Value| server_knows_actions_scope(&json!({ "supports": v }));
        assert!(known(json!({ "setup_actions": true })));
        for other in [
            json!({}),
            json!(null),
            json!([]),
            json!({ "setup_actions": false }),
            json!({ "setup_actions": "true" }),
        ] {
            assert!(!known(other));
        }
        assert!(!server_knows_actions_scope(&json!(null)));
    }
}
