//! The workspace search body (`POST …/workspaces/{id}/search`), under the rule every host applies
//! (the web Worker and the clients use `packages/core/src/workspace-search.ts`).
//!
//! The server takes `{q, scopes?, limit?, cursor?}` and nothing else. The app sends `q` already
//! normalized to NFC; the host does not normalize (it carries no Unicode normalization tables),
//! so it counts the characters of `q` as sent once trimmed. Normalizing never adds characters,
//! so a query within bounds here is never longer for the server, which normalizes and checks
//! again; a query the server finds too short after normalizing is refused there.

use serde::Deserialize;
use serde_json::{Map, Value};

use super::session::{ecma_space, present, ClientError};

/// The server's shortest search query, in characters once trimmed.
const SEARCH_QUERY_MIN: usize = 2;
/// The server's longest search query, in characters once trimmed.
const SEARCH_QUERY_MAX: usize = 200;
/// The server's most results per section and request.
const SEARCH_LIMIT_MAX: u64 = 50;
/// The server's longest cursor, in UTF-16 units (as JavaScript counts a string's length).
const SEARCH_CURSOR_MAX: usize = 512;
/// The server's largest search request body, in bytes.
const SEARCH_BODY_MAX: usize = 8 * 1024;
/// The searchable sections, in the fixed order the server answers them.
const SEARCH_SCOPES: [&str; 4] = ["knowledge", "tasks", "team_tasks", "agents"];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceSearchRequest {
    pub workspace_id: String,
    pub q: String,
    /// Absent (`None`) is every section; an explicit `null` (`Some(None)`) is refused.
    #[serde(default, deserialize_with = "present")]
    pub scopes: Option<Option<Vec<String>>>,
    /// Absent (`None`) is the server's default; an explicit `null` (`Some(None)`) is refused.
    #[serde(default, deserialize_with = "present")]
    pub limit: Option<Option<u64>>,
    /// Absent (`None`) is the first page; an explicit `null` (`Some(None)`) is refused.
    #[serde(default, deserialize_with = "present")]
    pub cursor: Option<Option<String>>,
}

/// The search body, as the server takes it and the web Worker forwards it: `q` trimmed as
/// ECMAScript trims, 2 to 200 characters; `scopes` known sections, each once, in the fixed order;
/// `limit` 1 to 50; `cursor` 1 to 512 UTF-16 units with exactly one scope. The body as the app
/// sent it must fit the server's 8 KiB, as the Worker requires. A fresh body is built: nothing
/// else is sent.
pub(crate) fn workspace_search_body(
    request: &WorkspaceSearchRequest,
) -> Result<Value, ClientError> {
    let invalid = || ClientError::invalid("invalid search");
    let q = request.q.trim_matches(ecma_space);
    let chars = q.chars().count();
    if !(SEARCH_QUERY_MIN..=SEARCH_QUERY_MAX).contains(&chars) {
        return Err(invalid());
    }
    let mut sent = Map::new();
    let mut body = Map::new();
    sent.insert("q".into(), Value::from(request.q.as_str()));
    body.insert("q".into(), Value::from(q));
    let mut one_scope = false;
    match &request.scopes {
        None => {}
        Some(None) => return Err(invalid()),
        Some(Some(scopes)) => {
            if scopes.is_empty() {
                return Err(invalid());
            }
            for (i, s) in scopes.iter().enumerate() {
                if !SEARCH_SCOPES.contains(&s.as_str()) || scopes[..i].contains(s) {
                    return Err(invalid());
                }
            }
            let ordered: Vec<Value> = SEARCH_SCOPES
                .iter()
                .filter(|s| scopes.iter().any(|x| x == *s))
                .map(|s| Value::from(*s))
                .collect();
            one_scope = ordered.len() == 1;
            sent.insert("scopes".into(), Value::from(scopes.clone()));
            body.insert("scopes".into(), Value::Array(ordered));
        }
    }
    match request.limit {
        None => {}
        Some(Some(n)) if (1..=SEARCH_LIMIT_MAX).contains(&n) => {
            sent.insert("limit".into(), Value::from(n));
            body.insert("limit".into(), Value::from(n));
        }
        Some(_) => return Err(invalid()),
    }
    match &request.cursor {
        None => {}
        Some(Some(c))
            if !c.is_empty() && c.encode_utf16().count() <= SEARCH_CURSOR_MAX && one_scope =>
        {
            sent.insert("cursor".into(), Value::from(c.as_str()));
            body.insert("cursor".into(), Value::from(c.as_str()));
        }
        Some(_) => return Err(invalid()),
    }
    let size = serde_json::to_vec(&Value::Object(sent)).map_or(usize::MAX, |bytes| bytes.len());
    if size > SEARCH_BODY_MAX {
        return Err(invalid());
    }
    Ok(Value::Object(body))
}

/// Whether a server check (`GET /api/client/v1/meta`) names workspace search among what it
/// `supports`, served or not: a server that knows the route knows its `search` sign-in scope. A
/// server that does not know a scope refuses the whole sign-in naming it, so sign-in asks for
/// `search` only when this holds. The key decides, not its value, which only says whether the
/// route is switched on (a known scope whose route is off is left out of the grant).
pub(crate) fn server_knows_search_scope(meta: &Value) -> bool {
    meta.get("supports")
        .and_then(Value::as_object)
        .and_then(|s| s.get("workspace_search"))
        .is_some_and(Value::is_boolean)
}

/// Whether a server check says the DevBox reads are served and the `devbox` sign-in scope is known:
/// exactly `true`, by the rule of packages/core/src/devbox-routes.ts.
pub(crate) fn server_knows_devbox_scope(meta: &Value) -> bool {
    meta.get("supports").and_then(|s| s.get("devbox")) == Some(&Value::Bool(true))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn request(value: Value) -> Result<WorkspaceSearchRequest, serde_json::Error> {
        serde_json::from_value(value)
    }

    fn body(value: Value) -> Result<Value, ClientError> {
        workspace_search_body(&request(value).expect("request shape"))
    }

    #[test]
    fn builds_the_trimmed_body_with_scopes_in_order() {
        assert_eq!(
            body(json!({"workspaceId": "ws", "q": "\u{3000} Đà Nẵng \u{feff}", "scopes": ["agents", "knowledge"], "limit": 5}))
                .unwrap(),
            json!({"q": "Đà Nẵng", "scopes": ["knowledge", "agents"], "limit": 5})
        );
        assert_eq!(
            body(json!({"workspaceId": "ws", "q": "bao gia", "scopes": ["team_tasks"], "cursor": "c1"})).unwrap(),
            json!({"q": "bao gia", "scopes": ["team_tasks"], "cursor": "c1"})
        );
        assert_eq!(
            body(json!({"workspaceId": "ws", "q": "ab"})).unwrap(),
            json!({"q": "ab"})
        );
        // U+0085 is not ECMAScript whitespace: it stays and counts.
        assert_eq!(
            body(json!({"workspaceId": "ws", "q": "a\u{85}"})).unwrap(),
            json!({"q": "a\u{85}"})
        );
        let longest = "😀".repeat(200);
        assert_eq!(
            body(json!({"workspaceId": "ws", "q": longest, "limit": 50})).unwrap(),
            json!({"q": longest, "limit": 50})
        );
        let cursor = "x".repeat(512);
        assert!(body(
            json!({"workspaceId": "ws", "q": "ab", "scopes": ["tasks"], "cursor": cursor})
        )
        .is_ok());
    }

    #[test]
    fn refuses_what_the_server_refuses() {
        let long_cursor = "x".repeat(513);
        let too_long = "😀".repeat(201);
        let padded = format!("{}ab", " ".repeat(SEARCH_BODY_MAX));
        for value in [
            json!({"workspaceId": "ws", "q": "a"}),
            json!({"workspaceId": "ws", "q": " a \u{3000}"}),
            json!({"workspaceId": "ws", "q": too_long}),
            json!({"workspaceId": "ws", "q": padded}),
            json!({"workspaceId": "ws", "q": "ab", "scopes": []}),
            json!({"workspaceId": "ws", "q": "ab", "scopes": null}),
            json!({"workspaceId": "ws", "q": "ab", "scopes": ["messages"]}),
            json!({"workspaceId": "ws", "q": "ab", "scopes": ["tasks", "tasks"]}),
            json!({"workspaceId": "ws", "q": "ab", "limit": null}),
            json!({"workspaceId": "ws", "q": "ab", "limit": 0}),
            json!({"workspaceId": "ws", "q": "ab", "limit": 51}),
            json!({"workspaceId": "ws", "q": "ab", "cursor": "c1"}),
            json!({"workspaceId": "ws", "q": "ab", "scopes": ["tasks", "agents"], "cursor": "c1"}),
            json!({"workspaceId": "ws", "q": "ab", "scopes": ["tasks"], "cursor": ""}),
            json!({"workspaceId": "ws", "q": "ab", "scopes": ["tasks"], "cursor": null}),
            json!({"workspaceId": "ws", "q": "ab", "scopes": ["tasks"], "cursor": long_cursor}),
        ] {
            let err = body(value.clone()).expect_err(&value.to_string());
            assert_eq!(err.code, "INVALID_REQUEST", "{value}");
        }
    }

    #[test]
    fn refuses_a_field_it_does_not_name() {
        assert!(request(json!({"workspaceId": "ws", "q": "ab", "query": "ab"})).is_err());
        assert!(request(json!({"workspaceId": "ws", "q": 5})).is_err());
        assert!(request(json!({"workspaceId": "ws", "q": "ab", "limit": 1.5})).is_err());
    }

    #[test]
    fn knows_the_search_scope_by_the_supports_key() {
        assert!(server_knows_search_scope(
            &json!({"supports": {"workspace_search": true}})
        ));
        assert!(server_knows_search_scope(
            &json!({"supports": {"workspace_search": false}})
        ));
        for meta in [
            json!(null),
            json!({}),
            json!({"supports": null}),
            json!({"supports": {"chat_files": true}}),
            json!({"supports": {"workspace_search": "true"}}),
            json!({"workspace_search": true}),
        ] {
            assert!(!server_knows_search_scope(&meta), "{meta}");
        }
    }
}
