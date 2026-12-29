//! Adding one text document (`POST …/knowledge/documents`), under the rule every host applies
//! (`packages/core/src/knowledge-add.ts`). The body is built again from the fields this app sends.

use serde::Deserialize;
use serde_json::{json, Value};

use super::session::{valid_document_id, workspace_path, ClientError, SessionManager, NOT_SENT};

/// The server's longest title and content, in characters.
const TITLE_MAX: usize = 200;
const CONTENT_MAX: usize = 100_000;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KnowledgeAddBody {
    agent_id: String,
    title: String,
    content: String,
    scope: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeCreateRequest {
    pub workspace_id: String,
    pub body: KnowledgeAddBody,
    pub idempotency_key: String,
}

/// Whether a server check says a sign-in may ask for `knowledge_write`. A server that does not
/// know a scope refuses the whole sign-in naming it.
pub(crate) fn server_knows_knowledge_write_scope(meta: &Value) -> bool {
    meta.pointer("/supports/knowledge_write") == Some(&Value::Bool(true))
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

fn text(s: &str, max: usize) -> bool {
    !s.trim().is_empty()
        && s.chars().count() <= max
        && !s
            .chars()
            .any(|c| c.is_ascii_control() && !matches!(c, '\t' | '\n' | '\r'))
}

fn body_of(body: &KnowledgeAddBody) -> Option<Value> {
    let valid = agent_ref(&body.agent_id)
        && text(&body.title, TITLE_MAX)
        && text(&body.content, CONTENT_MAX)
        && matches!(body.scope.as_str(), "personal" | "shared");
    valid.then(|| {
        json!({
            "agent_id": body.agent_id,
            "title": body.title,
            "content": body.content,
            "scope": body.scope,
        })
    })
}

impl SessionManager {
    /// Add one document under the key of the person's one confirmed press. Params this host
    /// refuses carry the `not_sent` relay code: nothing reached the server.
    pub async fn knowledge_create(
        &self,
        request: &KnowledgeCreateRequest,
    ) -> Result<Value, ClientError> {
        let not_sent = |message: &str| ClientError::invalid(message).with_relay_code(NOT_SENT);
        if !valid_document_id(&request.idempotency_key) {
            return Err(not_sent("invalid idempotency key"));
        }
        let body = body_of(&request.body).ok_or_else(|| not_sent("invalid document"))?;
        let path = workspace_path(&request.workspace_id, "knowledge/documents")
            .map_err(|error| error.with_relay_code(NOT_SENT))?;
        self.relay_keyed(path, body, &request.idempotency_key).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(agent: &str, title: &str, content: &str, scope: &str) -> KnowledgeAddBody {
        KnowledgeAddBody {
            agent_id: agent.into(),
            title: title.into(),
            content: content.into(),
            scope: scope.into(),
        }
    }

    #[test]
    fn takes_a_document_within_the_server_bounds_only() {
        assert!(body_of(&body("support", "Refunds", "a\n\tb", "shared")).is_some());
        for bad in [
            body("../a", "t", "c", "personal"),
            body("support", " ", "c", "personal"),
            body("support", &"x".repeat(TITLE_MAX + 1), "c", "personal"),
            body("support", "t", &"x".repeat(CONTENT_MAX + 1), "personal"),
            body("support", "t", "a\u{0}b", "personal"),
            body("support", "t", "c", "private"),
        ] {
            assert!(body_of(&bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn knows_the_scope_only_from_the_servers_word() {
        assert!(server_knows_knowledge_write_scope(
            &json!({ "supports": { "knowledge_write": true } })
        ));
        assert!(!server_knows_knowledge_write_scope(
            &json!({ "supports": {} })
        ));
    }
}
