//! Checks on a successful result's output that depend on the action of the command it
//! answers, which the result itself does not name.

use crate::elements::{is_element_action, validate_element_output, ELEMENT_CAPTURE_ACTION};
use crate::envelope::ProtocolError;
use crate::files::{is_file_action, MAX_FILE_BYTES, MAX_FILE_LIST_ENTRIES};
use serde_json::{Map, Value};

/// Longest clipboard text, both ways: `clipboard.write`'s `text` and `clipboard.read`'s
/// output, in characters (Unicode code points). It fits in one message under the 64 KiB cap.
pub const MAX_CLIPBOARD_CHARS: usize = 16_384;

/// The actions whose result a device may cut to fit one message, setting `truncated`:
/// clipboard text at a code-point boundary, a list after its last whole entry, and file
/// content at `max_bytes`, and found elements after the last whole one.
pub const TRUNCATABLE_ACTIONS: [&str; 7] = [
    "clipboard.read",
    "displays.list",
    "apps.list",
    "windows.list",
    "files.list",
    "files.read",
    "elements.find",
];

/// Checks a success `output` against `action`, the action of the command it answers:
///
/// - `truncated`, when present, is a boolean, and only on the actions in
///   [`TRUNCATABLE_ACTIONS`];
/// - a `clipboard.read` output carries `text`, a string of at most
///   [`MAX_CLIPBOARD_CHARS`] characters, and optionally `truncated`, and nothing else.
///
/// - only a `files.read` output carries `content_base64`, and each `files.*` output
///   carries exactly its own members (see [`validate_file_output`]);
/// - each `elements.*` output carries exactly its own members (see
///   [`validate_element_output`]);
/// - only an `elements.capture` output carries an `image` without a `capture_id`.
///
/// Every refusal is `invalid_command`.
pub fn validate_output(action: &str, output: &Map<String, Value>) -> Result<(), ProtocolError> {
    if let Some(truncated) = output.get("truncated") {
        if !TRUNCATABLE_ACTIONS.contains(&action) || !truncated.is_boolean() {
            return Err(ProtocolError::invalid(
                "truncated is a boolean, and only on a list, clipboard read or file read",
            ));
        }
    }
    if output.contains_key("content_base64") && action != "files.read" {
        return Err(ProtocolError::invalid(
            "only a files.read output carries content_base64",
        ));
    }
    if output.contains_key("image")
        && !output.contains_key("capture_id")
        && action != ELEMENT_CAPTURE_ACTION
    {
        return Err(ProtocolError::invalid(
            "only an elements.capture output carries an image without a capture_id",
        ));
    }
    if is_file_action(action) {
        return validate_file_output(action, output);
    }
    if is_element_action(action) {
        return validate_element_output(action, output);
    }
    if action == "clipboard.read" {
        if output.keys().any(|k| k != "text" && k != "truncated") {
            return Err(ProtocolError::invalid(
                "a clipboard.read output carries text and truncated only",
            ));
        }
        let text = output
            .get("text")
            .and_then(Value::as_str)
            .ok_or(ProtocolError::invalid(
                "a clipboard.read output carries text",
            ))?;
        if text.chars().count() > MAX_CLIPBOARD_CHARS {
            return Err(ProtocolError::invalid("clipboard text too long"));
        }
    }
    Ok(())
}

/// True when `output` carries exactly the `required` members and nothing else.
fn exactly(output: &Map<String, Value>, required: &[&str]) -> bool {
    output.len() == required.len() && required.iter().all(|k| output.contains_key(*k))
}

/// True for a JSON integer from 0 to `hi`.
fn count(value: Option<&Value>, hi: u64) -> bool {
    value.and_then(Value::as_u64).is_some_and(|n| n <= hi)
}

/// Checks the output of a `files.*` action:
///
/// - `files.list`: exactly `entries` and `truncated`; at most [`MAX_FILE_LIST_ENTRIES`]
///   entries, each exactly `name` (any string; the Gateway drops a name no path could carry), `kind` (`file`, `dir` or
///   `other`) and, for a file only, `size_bytes`;
/// - `files.read`: exactly `content_base64`, `size_bytes` (an integer of 0 or more) and
///   `truncated`; the content's bound is checked with the message
///   ([`crate::parse_device_message`]);
/// - `files.write`: exactly `bytes_written`, an integer from 0 to [`MAX_FILE_BYTES`].
fn validate_file_output(action: &str, output: &Map<String, Value>) -> Result<(), ProtocolError> {
    let ok = match action {
        "files.list" => {
            exactly(output, &["entries", "truncated"])
                && output["entries"].as_array().is_some_and(|entries| {
                    entries.len() <= MAX_FILE_LIST_ENTRIES && entries.iter().all(file_entry)
                })
        }
        "files.read" => {
            exactly(output, &["content_base64", "size_bytes", "truncated"])
                && output["content_base64"].is_string()
                && count(output.get("size_bytes"), i64::MAX as u64)
        }
        "files.write" => {
            exactly(output, &["bytes_written"])
                && count(output.get("bytes_written"), MAX_FILE_BYTES as u64)
        }
        _ => false,
    };
    if ok {
        Ok(())
    } else {
        Err(ProtocolError::invalid("not a valid files output"))
    }
}

/// True for one `files.list` entry. A name that is not one valid path component is not
/// refused: the broker leaves such entries out, and the Gateway drops one that still
/// arrives, so one odd name never loses the listing.
fn file_entry(entry: &Value) -> bool {
    let Some(e) = entry.as_object() else {
        return false;
    };
    let name = e.get("name").and_then(Value::as_str);
    let kind = e.get("kind").and_then(Value::as_str);
    let sized = e.contains_key("size_bytes");
    let members = if sized { 3 } else { 2 };
    e.len() == members
        && name.is_some()
        && match kind {
            Some("file") => !sized || count(e.get("size_bytes"), i64::MAX as u64),
            Some("dir" | "other") => !sized,
            _ => false,
        }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::FailureCode;
    use serde_json::json;

    fn check(action: &str, output: Value) -> Result<(), FailureCode> {
        let Value::Object(map) = output else {
            panic!("an object")
        };
        validate_output(action, &map).map_err(|e| e.code)
    }

    #[test]
    fn truncated_is_a_boolean_on_lists_and_clipboard_reads_only() {
        for action in TRUNCATABLE_ACTIONS {
            let output = match action {
                "clipboard.read" => json!({"text": "x", "truncated": true}),
                "files.list" => json!({"entries": [], "truncated": true}),
                "files.read" => json!({"content_base64": "", "size_bytes": 0, "truncated": true}),
                "elements.find" => json!({"elements": [], "truncated": true}),
                _ => json!({"items": [], "truncated": true}),
            };
            assert!(check(action, output).is_ok(), "{action}");
        }
        assert!(check("windows.list", json!({"windows": [], "truncated": false})).is_ok());
        assert_eq!(
            check("windows.list", json!({"windows": [], "truncated": "yes"})),
            Err(FailureCode::InvalidCommand)
        );
        assert_eq!(
            check("windows.list", json!({"windows": [], "truncated": null})),
            Err(FailureCode::InvalidCommand)
        );
        assert_eq!(
            check("screen.capture", json!({"truncated": true})),
            Err(FailureCode::InvalidCommand)
        );
        assert_eq!(
            check("keyboard.type", json!({"truncated": false})),
            Err(FailureCode::InvalidCommand)
        );
    }

    #[test]
    fn files_outputs_carry_exactly_their_members() {
        let bad = Err(FailureCode::InvalidCommand);
        let entries = json!([
            {"name": "a.txt", "kind": "file", "size_bytes": 3},
            {"name": "sub", "kind": "dir"},
            {"name": "link", "kind": "other"}
        ]);
        assert!(check(
            "files.list",
            json!({"entries": entries, "truncated": false})
        )
        .is_ok());
        for entry in [
            json!({"name": 1, "kind": "file"}),
            json!({"name": "a", "kind": "symlink"}),
            json!({"name": "a", "kind": "dir", "size_bytes": 1}),
            json!({"name": "a", "kind": "file", "size_bytes": -1}),
            json!({"name": "a", "kind": "file", "extra": 1}),
            json!({"name": "a"}),
        ] {
            let out = json!({"entries": [entry], "truncated": false});
            assert_eq!(check("files.list", out), bad, "{entry}");
        }
        // A name no path could carry is left for the Gateway to drop, not refused.
        for name in ["CON", "report.pdf:Zone.Identifier", "draft.", "a/b", ".."] {
            let out = json!({"entries": [{"name": name, "kind": "dir"}], "truncated": false});
            assert!(check("files.list", out).is_ok(), "{name}");
        }
        let many: Vec<Value> = (0..=MAX_FILE_LIST_ENTRIES)
            .map(|i| json!({"name": format!("f{i}"), "kind": "file"}))
            .collect();
        assert_eq!(
            check("files.list", json!({"entries": many, "truncated": true})),
            bad
        );
        assert_eq!(check("files.list", json!({"entries": []})), bad);
        let read = json!({"content_base64": "aGk=", "size_bytes": 2, "truncated": false});
        assert!(check("files.read", read).is_ok());
        assert_eq!(
            check(
                "files.read",
                json!({"content_base64": "aGk=", "size_bytes": 2})
            ),
            bad
        );
        assert_eq!(
            check(
                "files.read",
                json!({"content_base64": "aGk=", "size_bytes": 2, "truncated": false, "x": 1})
            ),
            bad
        );
        assert!(check("files.write", json!({"bytes_written": MAX_FILE_BYTES})).is_ok());
        assert_eq!(
            check("files.write", json!({"bytes_written": MAX_FILE_BYTES + 1})),
            bad
        );
        assert_eq!(
            check(
                "files.write",
                json!({"bytes_written": 1, "truncated": false})
            ),
            bad
        );
        // Only a file read carries content.
        assert_eq!(
            check("clipboard.read", json!({"text": "x", "content_base64": ""})),
            bad
        );
    }

    #[test]
    fn a_clipboard_read_carries_bounded_text_and_nothing_else() {
        let text = |n: usize| json!({"text": "é".repeat(n)});
        assert!(check("clipboard.read", text(0)).is_ok());
        assert!(check("clipboard.read", text(MAX_CLIPBOARD_CHARS)).is_ok());
        assert_eq!(
            check("clipboard.read", text(MAX_CLIPBOARD_CHARS + 1)),
            Err(FailureCode::InvalidCommand)
        );
        for bad in [
            json!({}),
            json!({"text": null}),
            json!({"text": 1}),
            json!({"text": "x", "html": "<b>x</b>"}),
        ] {
            assert_eq!(
                check("clipboard.read", bad.clone()),
                Err(FailureCode::InvalidCommand),
                "{bad}"
            );
        }
    }
}
