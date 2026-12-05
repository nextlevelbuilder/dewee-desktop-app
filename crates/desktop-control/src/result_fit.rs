//! The results a device sends, and the device-side cutting that makes them fit one
//! message, as the contract requires: a non-capture result encodes to at most
//! [`MAX_MESSAGE_BYTES`]. Clipboard text is cut at a code-point boundary and a list after
//! its last whole entry, and the output then says `truncated: true`.
//!
//! [`FittedResult`] is the only result type the device sends, and only this module builds
//! one, so every result on the wire went through these checks.

use dewee_device_protocol::{
    parse_device_message, validate_output, CommandId, CommandResult, DeviceMessage, FailureCode,
    Outcome, MAX_CLIPBOARD_CHARS, MAX_MESSAGE_BYTES, PROTOCOL_VERSION,
};
use serde_json::{Map, Value};
use std::fmt;

/// Why an output could not be made to fit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FitError {
    /// The output has no array under the list key.
    NotAList,
    /// Even with an empty list, the rest of the output is too large for one message; or,
    /// for another action, the output is too large for its message.
    DoesNotFit,
    /// The output is not one the contract allows for the action.
    Invalid,
    /// The action is not a list action.
    NotAListAction,
}

impl fmt::Display for FitError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::NotAList => "no list under the list key",
            Self::DoesNotFit => "the output does not fit one message",
            Self::Invalid => "the output is not valid for the action",
            Self::NotAListAction => "not a list action",
        })
    }
}

impl std::error::Error for FitError {}

/// A result message ready to send, encoded. Only this module builds one: a success through
/// [`clipboard_read_result`], [`list_result`] or [`fitted_result`], which check that it is
/// valid for its action and that the Gateway's parser accepts it, size included; a failure
/// through [`FittedResult::failed`]. The host sends nothing else as a result.
///
/// ```
/// use dewee_desktop_control::{clipboard_read_result, FittedResult};
/// use dewee_device_protocol::{CommandId, FailureCode};
///
/// let id = CommandId::new("0193a5b0-7000-4000-8000-000000000c06").unwrap();
/// let read = clipboard_read_result(&id, "hello");
/// let failed = FittedResult::failed(&id, FailureCode::Stopped);
/// assert!(!read.as_bytes().is_empty() && !failed.as_bytes().is_empty());
/// ```
///
/// It has no public constructor, so it cannot be built any other way:
///
/// ```compile_fail
/// let result = dewee_desktop_control::FittedResult { bytes: Vec::new() };
/// ```
///
/// ```compile_fail
/// let result: dewee_desktop_control::FittedResult = Default::default();
/// ```
///
/// ```compile_fail
/// let result: dewee_desktop_control::FittedResult = serde_json::from_str("{}").unwrap();
/// ```
#[derive(Clone, PartialEq, Eq)]
pub struct FittedResult {
    bytes: Vec<u8>,
}

impl FittedResult {
    /// The failure result for `command_id` with `code`. A failure always fits.
    pub fn failed(command_id: &CommandId, code: FailureCode) -> Self {
        Self {
            bytes: encode(command_id, Outcome::Failed { code }),
        }
    }

    /// The message, as sent.
    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// The message, as sent.
    pub fn into_bytes(self) -> Vec<u8> {
        self.bytes
    }
}

impl fmt::Debug for FittedResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // The output may carry clipboard text or window titles; only its size is shown.
        write!(f, "FittedResult([{} bytes])", self.bytes.len())
    }
}

/// The result message for `command_id` with `outcome`, as sent.
fn encode(command_id: &CommandId, outcome: Outcome) -> Vec<u8> {
    let msg = DeviceMessage::Result(CommandResult {
        v: PROTOCOL_VERSION,
        command_id: command_id.clone(),
        outcome,
    });
    // Serializing a JSON value with string keys cannot fail.
    serde_json::to_vec(&msg).unwrap_or_default()
}

/// Seals a success `output` for `action`: it must be valid for the action, and its message
/// must pass the Gateway's parser, which holds it to the size limits.
fn seal(
    command_id: &CommandId,
    action: &str,
    output: Map<String, Value>,
) -> Result<FittedResult, FitError> {
    validate_output(action, &output).map_err(|_| FitError::Invalid)?;
    let bytes = encode(command_id, Outcome::Succeeded { output });
    match parse_device_message(&bytes) {
        Ok(_) => Ok(FittedResult { bytes }),
        Err(_) if bytes.len() > MAX_MESSAGE_BYTES => Err(FitError::DoesNotFit),
        Err(_) => Err(FitError::Invalid),
    }
}

/// The `clipboard.read` result for `text`, cut at a code-point boundary to fit.
pub fn clipboard_read_result(command_id: &CommandId, text: &str) -> FittedResult {
    let output = clipboard_read_output(command_id, text);
    // The cut output is valid and fits by construction; should that ever not hold, the
    // command fails rather than send a result the Gateway would refuse.
    seal(command_id, "clipboard.read", output)
        .unwrap_or_else(|_| FittedResult::failed(command_id, FailureCode::ProviderFailed))
}

/// The result of the list action `action` (`displays.list`, `apps.list` or
/// `windows.list`), whose list is under the key named by the action (`displays`, `apps`,
/// `windows`), cut after its last whole entry to fit.
pub fn list_result(
    command_id: &CommandId,
    action: &str,
    output: Map<String, Value>,
) -> Result<FittedResult, FitError> {
    let key = match action {
        "displays.list" => "displays",
        "apps.list" => "apps",
        "windows.list" => "windows",
        _ => return Err(FitError::NotAListAction),
    };
    seal(command_id, action, list_output(command_id, output, key)?)
}

/// The result of any other action: `output` as it is, refused when it is not valid for
/// `action` or does not fit its message (a capture result has its own, larger limit).
/// Clipboard reads and lists go through [`clipboard_read_result`] and [`list_result`],
/// which cut them to fit instead.
pub fn fitted_result(
    command_id: &CommandId,
    action: &str,
    output: Map<String, Value>,
) -> Result<FittedResult, FitError> {
    seal(command_id, action, output)
}

/// The size of the result message for `command_id` carrying `output`, as sent.
fn encoded_len(command_id: &CommandId, output: &Map<String, Value>) -> usize {
    encode(
        command_id,
        Outcome::Succeeded {
            output: output.clone(),
        },
    )
    .len()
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
fn clipboard_read_output(command_id: &CommandId, text: &str) -> Map<String, Value> {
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
fn list_output(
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

    /// The message `result` carries, parsed as the Gateway parses it.
    fn sent(result: &FittedResult) -> Outcome {
        match parse_device_message(result.as_bytes()).unwrap() {
            DeviceMessage::Result(r) => {
                assert_eq!(r.command_id, id());
                r.outcome
            }
            other => panic!("not a result: {other:?}"),
        }
    }

    fn sent_output(result: &FittedResult) -> Map<String, Value> {
        match sent(result) {
            Outcome::Succeeded { output } => output,
            Outcome::Failed { code } => panic!("failed: {code}"),
        }
    }

    #[test]
    fn every_sealed_result_is_one_the_gateway_accepts() {
        let long = "\u{1}".repeat(MAX_CLIPBOARD_CHARS);
        let read = sent_output(&clipboard_read_result(&id(), &long));
        assert_eq!(read, clipboard_read_output(&id(), &long));
        assert_eq!(read["truncated"], true);

        let listed = sent_output(&list_result(&id(), "windows.list", windows(1000)).unwrap());
        assert_eq!(
            listed,
            list_output(&id(), windows(1000), "windows").unwrap()
        );
        assert_eq!(listed["truncated"], true);
        let mut displays = Map::new();
        displays.insert("displays".into(), json!([]));
        assert!(list_result(&id(), "displays.list", displays).is_ok());

        assert!(
            sent_output(&fitted_result(&id(), "keyboard.type", Map::new()).unwrap()).is_empty()
        );
        assert_eq!(
            sent(&FittedResult::failed(&id(), FailureCode::Stopped)),
            Outcome::Failed {
                code: FailureCode::Stopped
            }
        );
    }

    #[test]
    fn an_output_that_is_invalid_or_too_large_is_never_sealed() {
        assert_eq!(
            list_result(&id(), "clipboard.read", windows(1)),
            Err(FitError::NotAListAction)
        );
        assert_eq!(
            list_result(&id(), "apps.list", windows(1)),
            Err(FitError::NotAList)
        );
        let mut truncated = Map::new();
        truncated.insert("truncated".into(), Value::Bool(true));
        assert_eq!(
            fitted_result(&id(), "keyboard.type", truncated),
            Err(FitError::Invalid)
        );
        // A list or clipboard read is cut by its own constructor, never sent uncut.
        assert_eq!(
            fitted_result(&id(), "windows.list", windows(1000)),
            Err(FitError::DoesNotFit)
        );
        let mut big = Map::new();
        big.insert("note".into(), Value::String("x".repeat(MAX_MESSAGE_BYTES)));
        assert_eq!(
            fitted_result(&id(), "keyboard.type", big),
            Err(FitError::DoesNotFit)
        );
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
