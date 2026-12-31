//! The messages a device sends, and the device-side cutting that makes a result fit one
//! message, as the contract requires: a non-capture result encodes to at most
//! [`MAX_MESSAGE_BYTES`]. Clipboard text is cut at a code-point boundary and a list after
//! its last whole entry, and the output then says `truncated: true`.
//!
//! [`OutgoingMessage`] is the only way to encode a device message: [`DeviceMessage`] and
//! the types in it do not implement `Serialize`. So every message on the wire went through
//! these constructors and their checks.

use crate::envelope::{
    Ack, CommandResult, DeviceMessage, Outcome, OutcomeUnknown, ParsedCommand, UnknownReason,
    MAX_MESSAGE_BYTES, PROTOCOL_VERSION,
};
use crate::output::{validate_output, MAX_CLIPBOARD_CHARS};
use crate::{parse_device_message, CommandId, FailureCode};
use serde_json::{Map, Value};
use std::fmt;

/// Why a success result could not be built.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FitError {
    /// A list action's output has no array under its list key.
    NotAList,
    /// The output does not fit its message: for a list, even with an empty list; for an
    /// action that is not cut, as it is.
    DoesNotFit,
    /// The output is not one the contract allows for the command's action.
    Invalid,
}

impl fmt::Display for FitError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::NotAList => "no list under the list key",
            Self::DoesNotFit => "the output does not fit one message",
            Self::Invalid => "the output is not valid for the action",
        })
    }
}

impl std::error::Error for FitError {}

/// A device message ready to send, encoded. Only its constructors build one, and nothing
/// else in this crate encodes a [`DeviceMessage`]. Each takes the [`ParsedCommand`] it
/// answers, which only [`crate::parse_command`] makes, so a message names exactly the
/// command that arrived:
///
/// - [`OutgoingMessage::ack`] and [`OutgoingMessage::outcome_unknown`];
/// - [`OutgoingMessage::succeeded`]: the checks of the command's own action always apply:
///   a `clipboard.read` or a list is cut to fit, and every output is checked with
///   [`validate_output`] and then by [`parse_device_message`], the Gateway's parser, which
///   holds it to the size limits;
/// - [`OutgoingMessage::failed`].
///
/// ```
/// use dewee_device_protocol::{parse_command, FailureCode, OutgoingMessage};
///
/// let bytes = br#"{"v":1,"command_id":"cmd-1","trace_id":"trace-1","tenant_id":"ws-1",
///   "principal_id":"user-1","device_id":"dev-1","target_id":"screen","grant_id":"grant-1",
///   "agent_id":"agent-1","session_id":"sess-1",
///   "mode":{"access":"observe","presence":"background"},"resource":"desktop:dev-1",
///   "action":"displays.list","args":{},"policy_epoch":7,"lease_generation":0,
///   "issued_at_ms":1000,"deadline_ms":31000}"#;
/// let cmd = parse_command(bytes).unwrap();
/// let failed = OutgoingMessage::failed(&cmd, FailureCode::Stopped);
/// assert!(!failed.as_bytes().is_empty());
/// ```
///
/// It cannot be built any other way, and a device message cannot be encoded directly:
///
/// ```compile_fail
/// let m = dewee_device_protocol::OutgoingMessage { bytes: Vec::new() };
/// ```
///
/// ```compile_fail
/// let m: dewee_device_protocol::OutgoingMessage = Default::default();
/// ```
///
/// ```compile_fail
/// let m: dewee_device_protocol::OutgoingMessage = serde_json::from_str("{}").unwrap();
/// ```
///
/// ```compile_fail
/// fn encode(m: &dewee_device_protocol::DeviceMessage) -> Vec<u8> {
///     serde_json::to_vec(m).unwrap()
/// }
/// ```
///
/// ```compile_fail
/// fn encode(r: &dewee_device_protocol::CommandResult) -> Vec<u8> {
///     serde_json::to_vec(r).unwrap()
/// }
/// ```
#[derive(Clone, PartialEq, Eq)]
pub struct OutgoingMessage {
    bytes: Vec<u8>,
}

impl OutgoingMessage {
    /// The ACK of `cmd`, received at `received_at_ms`.
    pub fn ack(cmd: &ParsedCommand, received_at_ms: u64) -> Self {
        Self::encode(&DeviceMessage::Ack(Ack {
            v: PROTOCOL_VERSION,
            command_id: cmd.command_id.clone(),
            received_at_ms,
        }))
    }

    /// The `outcome_unknown` message for `cmd`.
    pub fn outcome_unknown(cmd: &ParsedCommand, reason: UnknownReason) -> Self {
        Self::encode(&DeviceMessage::OutcomeUnknown(OutcomeUnknown {
            v: PROTOCOL_VERSION,
            command_id: cmd.command_id.clone(),
            reason,
        }))
    }

    /// The failure result of `cmd` with `code`. A failure always fits.
    pub fn failed(cmd: &ParsedCommand, code: FailureCode) -> Self {
        Self::encode(&result(&cmd.command_id, Outcome::Failed { code }))
    }

    /// The success result of `cmd`, the parsed command it answers, carrying `output`.
    ///
    /// For `clipboard.read`, `output` carries the clipboard `text`, and `truncated: true`
    /// if the provider already cut it, and nothing else; the text is cut at a code-point
    /// boundary to at most [`MAX_CLIPBOARD_CHARS`] characters and until the result fits. For `displays.list`, `apps.list` and `windows.list`, the
    /// array under `displays`, `apps` or `windows` is cut after its last whole entry until
    /// the result fits. Either way a cut output says `truncated: true`. Any other action's
    /// output is sent as it is, or refused when it does not fit.
    pub fn succeeded(cmd: &ParsedCommand, output: Map<String, Value>) -> Result<Self, FitError> {
        let id = &cmd.command_id;
        let action = cmd.action.as_str();
        let output = match action {
            "clipboard.read" => {
                if output.keys().any(|k| k != "text" && k != "truncated") {
                    return Err(FitError::Invalid);
                }
                let cut = match output.get("truncated") {
                    None | Some(Value::Bool(false)) => false,
                    Some(Value::Bool(true)) => true,
                    Some(_) => return Err(FitError::Invalid),
                };
                let text = output
                    .get("text")
                    .and_then(Value::as_str)
                    .ok_or(FitError::Invalid)?;
                let mut out = clipboard_read_output(id, text);
                if cut {
                    out.insert("truncated".into(), Value::Bool(true));
                }
                out
            }
            "displays.list" => list_output(id, output, "displays")?,
            "apps.list" => list_output(id, output, "apps")?,
            "windows.list" => list_output(id, output, "windows")?,
            "files.list" => list_output(id, output, "entries")?,
            "elements.find" => list_output(id, output, "elements")?,
            _ => output,
        };
        validate_output(action, &output).map_err(|_| FitError::Invalid)?;
        let message = Self::encode(&result(id, Outcome::Succeeded { output }));
        match parse_device_message(&message.bytes) {
            Ok(_) => Ok(message),
            Err(_) if message.bytes.len() > MAX_MESSAGE_BYTES => Err(FitError::DoesNotFit),
            Err(_) => Err(FitError::Invalid),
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

    fn encode(message: &DeviceMessage) -> Self {
        Self {
            bytes: encode(message),
        }
    }
}

impl fmt::Debug for OutgoingMessage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // The output may carry clipboard text or window titles; only its size is shown.
        write!(f, "OutgoingMessage([{} bytes])", self.bytes.len())
    }
}

fn result(command_id: &CommandId, outcome: Outcome) -> DeviceMessage {
    DeviceMessage::Result(CommandResult {
        v: PROTOCOL_VERSION,
        command_id: command_id.clone(),
        outcome,
    })
}

/// `message` as JSON, in the contract's shape.
fn encode(message: &DeviceMessage) -> Vec<u8> {
    let id = |c: &CommandId| Value::String(c.as_str().to_string());
    let mut m = Map::new();
    match message {
        DeviceMessage::Ack(a) => {
            m.insert("kind".into(), "ack".into());
            m.insert("v".into(), a.v.into());
            m.insert("command_id".into(), id(&a.command_id));
            m.insert("received_at_ms".into(), a.received_at_ms.into());
        }
        DeviceMessage::Result(r) => {
            let mut outcome = Map::new();
            match &r.outcome {
                Outcome::Succeeded { output } => {
                    outcome.insert("status".into(), "succeeded".into());
                    outcome.insert("output".into(), Value::Object(output.clone()));
                }
                Outcome::Failed { code } => {
                    outcome.insert("status".into(), "failed".into());
                    outcome.insert("code".into(), code.as_str().into());
                }
            }
            m.insert("kind".into(), "result".into());
            m.insert("v".into(), r.v.into());
            m.insert("command_id".into(), id(&r.command_id));
            m.insert("outcome".into(), Value::Object(outcome));
        }
        DeviceMessage::OutcomeUnknown(u) => {
            m.insert("kind".into(), "outcome_unknown".into());
            m.insert("v".into(), u.v.into());
            m.insert("command_id".into(), id(&u.command_id));
            m.insert("reason".into(), u.reason.as_str().into());
        }
    }
    Value::Object(m).to_string().into_bytes()
}

/// The size of the result message for `command_id` carrying `output`, as sent.
fn encoded_len(command_id: &CommandId, output: &Map<String, Value>) -> usize {
    encode(&result(
        command_id,
        Outcome::Succeeded {
            output: output.clone(),
        },
    ))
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
    use crate::envelope::tests::command_json;
    use crate::parse_command;
    use serde_json::json;

    /// A parsed command for `action`.
    fn cmd(action: &str) -> ParsedCommand {
        let mut v = command_json();
        v["command_id"] = json!("0193a5b0-7000-4000-8000-000000000c06");
        v["action"] = json!(action);
        v["args"] = json!({});
        parse_command(v.to_string().as_bytes()).unwrap()
    }

    fn id() -> CommandId {
        cmd("windows.list").command_id.clone()
    }

    /// The message `m` carries, parsed as the Gateway parses it.
    fn sent(m: &OutgoingMessage) -> DeviceMessage {
        let msg = parse_device_message(m.as_bytes()).unwrap();
        assert_eq!(msg.command_id(), &id());
        msg
    }

    fn sent_output(m: &OutgoingMessage) -> Map<String, Value> {
        match sent(m) {
            DeviceMessage::Result(CommandResult {
                outcome: Outcome::Succeeded { output },
                ..
            }) => output,
            other => panic!("not a success: {other:?}"),
        }
    }

    fn text_output(text: &str) -> Map<String, Value> {
        let mut out = Map::new();
        out.insert("text".into(), Value::String(text.to_string()));
        out
    }

    fn read_with(output: Map<String, Value>) -> Map<String, Value> {
        sent_output(&OutgoingMessage::succeeded(&cmd("clipboard.read"), output).unwrap())
    }

    fn read(text: &str) -> Map<String, Value> {
        sent_output(&OutgoingMessage::succeeded(&cmd("clipboard.read"), text_output(text)).unwrap())
    }

    fn text(out: &Map<String, Value>) -> &str {
        out["text"].as_str().unwrap()
    }

    #[test]
    fn short_clipboard_text_is_sent_whole() {
        for t in ["", "hello", "😀 é"] {
            let out = read(t);
            assert_eq!(text(&out), t);
            assert!(!out.contains_key("truncated"));
        }
        let exact = "é".repeat(MAX_CLIPBOARD_CHARS);
        let out = read(&exact);
        assert_eq!(text(&out), exact);
        assert!(!out.contains_key("truncated"));
    }

    #[test]
    fn long_clipboard_text_is_cut_to_the_character_limit() {
        let out = read(&"a".repeat(MAX_CLIPBOARD_CHARS + 1));
        assert_eq!(text(&out).chars().count(), MAX_CLIPBOARD_CHARS);
        assert_eq!(out["truncated"], true);
    }

    #[test]
    fn clipboard_text_that_encodes_large_is_cut_further_on_a_code_point_boundary() {
        // Each control character encodes as six bytes, and each emoji as four, so the
        // character limit alone would overflow the message.
        for unit in ["\u{1}", "😀", "\u{1}😀"] {
            let big = unit.repeat(MAX_CLIPBOARD_CHARS);
            let out = read(&big);
            let cut = text(&out);
            assert!(cut.len() < big.len(), "{unit:?}");
            assert!(big.starts_with(cut), "{unit:?}");
            assert_eq!(out["truncated"], true);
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

    fn listed(n: usize) -> Result<OutgoingMessage, FitError> {
        OutgoingMessage::succeeded(&cmd("windows.list"), windows(n))
    }

    #[test]
    fn a_list_that_fits_is_unchanged() {
        assert_eq!(sent_output(&listed(3).unwrap()), windows(3));
    }

    #[test]
    fn a_long_list_is_cut_after_its_last_whole_entry() {
        let all = windows(1000);
        let out = sent_output(&listed(1000).unwrap());
        let kept = out["windows"].as_array().unwrap();
        assert!(!kept.is_empty() && kept.len() < 1000);
        assert_eq!(kept[..], all["windows"].as_array().unwrap()[..kept.len()]);
        assert_eq!(out["truncated"], true);
        // As many as fit: one more entry would not.
        let mut more = out.clone();
        more.insert(
            "windows".into(),
            Value::Array((0..=kept.len()).map(window).collect()),
        );
        assert!(!fits(&id(), &more));
    }

    #[test]
    fn the_command_s_own_action_decides_the_checks() {
        // The same output is cut for a list, refused uncut for an action that is never
        // cut, and refused for an action whose output it is not.
        assert!(listed(1000).is_ok());
        assert_eq!(
            OutgoingMessage::succeeded(&cmd("screen.capture"), windows(1000)),
            Err(FitError::DoesNotFit)
        );
        assert_eq!(
            OutgoingMessage::succeeded(&cmd("apps.list"), windows(1)),
            Err(FitError::NotAList)
        );
        assert_eq!(
            OutgoingMessage::succeeded(&cmd("clipboard.read"), windows(1)),
            Err(FitError::Invalid)
        );
        let mut truncated = text_output("x");
        truncated.insert("truncated".into(), Value::Bool(true));
        // A provider that already cut the text says so, and that is kept.
        assert_eq!(read_with(truncated.clone())["truncated"], true);
        let mut not_bool = truncated.clone();
        not_bool.insert("truncated".into(), json!("yes"));
        assert_eq!(
            OutgoingMessage::succeeded(&cmd("clipboard.read"), not_bool),
            Err(FitError::Invalid)
        );
        let mut other = truncated.clone();
        other.insert("html".into(), json!("<b>x</b>"));
        assert_eq!(
            OutgoingMessage::succeeded(&cmd("clipboard.read"), other),
            Err(FitError::Invalid)
        );
        truncated.remove("text");
        assert_eq!(
            OutgoingMessage::succeeded(&cmd("keyboard.type"), truncated),
            Err(FitError::Invalid)
        );
        assert!(sent_output(
            &OutgoingMessage::succeeded(&cmd("keyboard.type"), Map::new()).unwrap()
        )
        .is_empty());
        let mut huge = windows(0);
        huge.insert("note".into(), Value::String("x".repeat(MAX_MESSAGE_BYTES)));
        assert_eq!(
            OutgoingMessage::succeeded(&cmd("windows.list"), huge),
            Err(FitError::DoesNotFit)
        );
    }

    #[test]
    fn every_kind_of_message_is_one_the_gateway_accepts() {
        assert_eq!(
            sent(&OutgoingMessage::ack(&cmd("windows.list"), 5)),
            DeviceMessage::Ack(Ack {
                v: PROTOCOL_VERSION,
                command_id: id(),
                received_at_ms: 5
            })
        );
        assert_eq!(
            sent(&OutgoingMessage::failed(
                &cmd("windows.list"),
                FailureCode::Stopped
            )),
            result(
                &id(),
                Outcome::Failed {
                    code: FailureCode::Stopped
                }
            )
        );
        assert_eq!(
            sent(&OutgoingMessage::outcome_unknown(
                &cmd("windows.list"),
                UnknownReason::BrokerRestarted
            )),
            DeviceMessage::OutcomeUnknown(OutcomeUnknown {
                v: PROTOCOL_VERSION,
                command_id: id(),
                reason: UnknownReason::BrokerRestarted
            })
        );
        let debug = format!(
            "{:?}",
            OutgoingMessage::succeeded(&cmd("clipboard.read"), text_output("secret")).unwrap()
        );
        assert!(!debug.contains("secret"), "{debug}");
    }
}
