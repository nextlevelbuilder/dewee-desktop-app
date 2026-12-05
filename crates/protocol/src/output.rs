//! Checks on a successful result's output that depend on the action of the command it
//! answers, which the result itself does not name.

use crate::envelope::ProtocolError;
use serde_json::{Map, Value};

/// Longest clipboard text, both ways: `clipboard.write`'s `text` and `clipboard.read`'s
/// output, in characters (Unicode code points). It fits in one message under the 64 KiB cap.
pub const MAX_CLIPBOARD_CHARS: usize = 16_384;

/// The actions whose result a device may cut to fit one message, setting `truncated`:
/// clipboard text at a code-point boundary, a list after its last whole entry.
pub const TRUNCATABLE_ACTIONS: [&str; 4] = [
    "clipboard.read",
    "displays.list",
    "apps.list",
    "windows.list",
];

/// Checks a success `output` against `action`, the action of the command it answers:
///
/// - `truncated`, when present, is a boolean, and only on the actions in
///   [`TRUNCATABLE_ACTIONS`];
/// - a `clipboard.read` output carries `text`, a string of at most
///   [`MAX_CLIPBOARD_CHARS`] characters, and optionally `truncated`, and nothing else.
///
/// Every refusal is `invalid_command`.
pub fn validate_output(action: &str, output: &Map<String, Value>) -> Result<(), ProtocolError> {
    if let Some(truncated) = output.get("truncated") {
        if !TRUNCATABLE_ACTIONS.contains(&action) || !truncated.is_boolean() {
            return Err(ProtocolError::invalid(
                "truncated is a boolean, and only on a list or clipboard read",
            ));
        }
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
            let output = if action == "clipboard.read" {
                json!({"text": "x", "truncated": true})
            } else {
                json!({"items": [], "truncated": true})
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
