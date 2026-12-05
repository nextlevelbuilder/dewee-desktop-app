//! Device-side cutting of a result so it fits one message, as the contract requires: a
//! non-capture result encodes to at most [`MAX_MESSAGE_BYTES`]. Clipboard text is cut at a
//! code-point boundary and a list after its last whole entry, and the output then says
//! `truncated: true`. Providers build their `clipboard.read` and list outputs with these.

use dewee_device_protocol::{
    CommandId, CommandResult, DeviceMessage, Outcome, MAX_CLIPBOARD_CHARS, MAX_MESSAGE_BYTES,
    PROTOCOL_VERSION,
};
use serde_json::{Map, Value};
use std::fmt;

/// Why an output could not be made to fit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FitError {
    /// The output has no array under the list key.
    NotAList,
    /// Even with an empty list, the rest of the output is too large for one message.
    DoesNotFit,
}

impl fmt::Display for FitError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::NotAList => "no list under the list key",
            Self::DoesNotFit => "the output does not fit one message",
        })
    }
}

impl std::error::Error for FitError {}

/// The size of the result message for `command_id` carrying `output`, as sent.
fn encoded_len(command_id: &CommandId, output: &Map<String, Value>) -> usize {
    let msg = DeviceMessage::Result(CommandResult {
        v: PROTOCOL_VERSION,
        command_id: command_id.clone(),
        outcome: Outcome::Succeeded {
            output: output.clone(),
        },
    });
    // Serializing a JSON value cannot fail; an impossible failure counts as too large.
    serde_json::to_vec(&msg).map_or(usize::MAX, |bytes| bytes.len())
}

fn fits(command_id: &CommandId, output: &Map<String, Value>) -> bool {
    encoded_len(command_id, output) <= MAX_MESSAGE_BYTES
}

/// The largest `n` in `0..=hi` for which `ok(n)` holds, given that `ok` holds for every
/// smaller `n` whenever it holds for `n`, and `ok(0)` holds.
fn largest(hi: usize, ok: impl Fn(usize) -> bool) -> usize {
    let (mut lo, mut hi) = (0, hi);
    while lo < hi {
        let mid = lo + (hi - lo).div_ceil(2);
        if ok(mid) {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    lo
}

/// The `clipboard.read` output for `text`: at most [`MAX_CLIPBOARD_CHARS`] characters, cut
/// at a code-point boundary until the result for `command_id` fits one message. When any
/// of the text was cut it carries `truncated: true`.
pub fn clipboard_read_output(command_id: &CommandId, text: &str) -> Map<String, Value> {
    // The byte offset just after each character: the prefix of n characters ends at
    // ends[n - 1].
    let ends: Vec<usize> = text.char_indices().map(|(i, c)| i + c.len_utf8()).collect();
    let count = ends.len();
    let prefix = |n: usize| if n == 0 { "" } else { &text[..ends[n - 1]] };
    let output = |n: usize| {
        let mut out = Map::new();
        out.insert("text".into(), Value::String(prefix(n).to_string()));
        if n < count {
            out.insert("truncated".into(), Value::Bool(true));
        }
        out
    };
    let cap = count.min(MAX_CLIPBOARD_CHARS);
    let whole = output(cap);
    if fits(command_id, &whole) {
        return whole;
    }
    let n = largest(cap, |n| fits(command_id, &output(n)));
    output(n)
}

/// `output` for a list action, with the array under `list_key` cut after its last whole
/// entry until the result for `command_id` fits one message. When entries were cut it
/// carries `truncated: true`; an output that fits as it is comes back unchanged.
pub fn list_output(
    command_id: &CommandId,
    mut output: Map<String, Value>,
    list_key: &str,
) -> Result<Map<String, Value>, FitError> {
    let items = match output.get(list_key) {
        Some(Value::Array(items)) => items.clone(),
        _ => return Err(FitError::NotAList),
    };
    if fits(command_id, &output) {
        return Ok(output);
    }
    output.insert("truncated".into(), Value::Bool(true));
    let with = |n: usize| {
        let mut out = output.clone();
        out.insert(list_key.into(), Value::Array(items[..n].to_vec()));
        out
    };
    if !fits(command_id, &with(0)) {
        return Err(FitError::DoesNotFit);
    }
    let n = largest(items.len(), |n| fits(command_id, &with(n)));
    Ok(with(n))
}

#[cfg(test)]
mod tests {
    use super::*;
    use dewee_device_protocol::{parse_device_message, validate_output};
    use serde_json::json;

    fn id() -> CommandId {
        CommandId::new("0193a5b0-7000-4000-8000-000000000c06").unwrap()
    }

    /// The output is valid for `action` and its result parses as a device message.
    fn sendable(action: &str, output: &Map<String, Value>) {
        validate_output(action, output).unwrap();
        let msg = json!({
            "kind": "result",
            "v": PROTOCOL_VERSION,
            "command_id": id(),
            "outcome": {"status": "succeeded", "output": output},
        });
        let bytes = serde_json::to_vec(&msg).unwrap();
        assert!(bytes.len() <= MAX_MESSAGE_BYTES);
        parse_device_message(&bytes).unwrap();
    }

    fn text(out: &Map<String, Value>) -> &str {
        out["text"].as_str().unwrap()
    }

    #[test]
    fn short_clipboard_text_is_sent_whole() {
        for t in ["", "hello", "😀 é"] {
            let out = clipboard_read_output(&id(), t);
            assert_eq!(text(&out), t);
            assert!(!out.contains_key("truncated"));
            sendable("clipboard.read", &out);
        }
        let exact = "é".repeat(MAX_CLIPBOARD_CHARS);
        let out = clipboard_read_output(&id(), &exact);
        assert_eq!(text(&out), exact);
        assert!(!out.contains_key("truncated"));
        sendable("clipboard.read", &out);
    }

    #[test]
    fn long_clipboard_text_is_cut_to_the_character_limit() {
        let long = "a".repeat(MAX_CLIPBOARD_CHARS + 1);
        let out = clipboard_read_output(&id(), &long);
        assert_eq!(text(&out).chars().count(), MAX_CLIPBOARD_CHARS);
        assert_eq!(out["truncated"], true);
        sendable("clipboard.read", &out);
    }

    #[test]
    fn clipboard_text_that_encodes_large_is_cut_further_on_a_code_point_boundary() {
        // Each control character encodes as six bytes, and each emoji as four, so the
        // character limit alone would overflow the message.
        for unit in ["\u{1}", "😀", "\u{1}😀"] {
            let big = unit.repeat(MAX_CLIPBOARD_CHARS);
            let out = clipboard_read_output(&id(), &big);
            let cut = text(&out);
            assert!(cut.len() < big.len(), "{unit:?}");
            assert!(big.starts_with(cut), "{unit:?}");
            assert_eq!(out["truncated"], true);
            sendable("clipboard.read", &out);
            // As much as fits: one more character would not.
            let next = big[cut.len()..].chars().next().unwrap();
            let mut more = out.clone();
            more.insert("text".into(), Value::String(format!("{cut}{next}")));
            assert!(!fits(&id(), &more), "{unit:?}");
        }
    }

    fn window(i: usize) -> Value {
        json!({
            "id": format!("w-{i}"),
            "app_id": "com.example.editor",
            "title": "x".repeat(200),
            "bounds": {"x": 0, "y": 0, "width": 800, "height": 600},
            "display_id": "1",
            "focused": false,
            "minimized": false,
        })
    }

    fn windows(n: usize) -> Map<String, Value> {
        let mut out = Map::new();
        out.insert("windows".into(), Value::Array((0..n).map(window).collect()));
        out
    }

    #[test]
    fn a_list_that_fits_is_unchanged() {
        let out = list_output(&id(), windows(3), "windows").unwrap();
        assert_eq!(out, windows(3));
        sendable("windows.list", &out);
    }

    #[test]
    fn a_long_list_is_cut_after_its_last_whole_entry() {
        let all = windows(1000);
        let out = list_output(&id(), all.clone(), "windows").unwrap();
        let kept = out["windows"].as_array().unwrap();
        assert!(!kept.is_empty() && kept.len() < 1000);
        assert_eq!(kept[..], all["windows"].as_array().unwrap()[..kept.len()]);
        assert_eq!(out["truncated"], true);
        sendable("windows.list", &out);
        // As many as fit: one more entry would not.
        let mut more = out.clone();
        more.insert(
            "windows".into(),
            Value::Array((0..=kept.len()).map(window).collect()),
        );
        assert!(!fits(&id(), &more));
    }

    #[test]
    fn a_list_output_without_its_list_or_too_large_without_it_is_refused() {
        assert_eq!(
            list_output(&id(), Map::new(), "windows"),
            Err(FitError::NotAList)
        );
        let mut huge = windows(0);
        huge.insert("note".into(), Value::String("x".repeat(MAX_MESSAGE_BYTES)));
        assert_eq!(
            list_output(&id(), huge, "windows"),
            Err(FitError::DoesNotFit)
        );
    }
}
