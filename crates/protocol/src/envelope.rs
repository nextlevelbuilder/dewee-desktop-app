//! The command envelope and the three device messages: ACK, result and outcome unknown.

use crate::failure::FailureCode;
use crate::ids::{
    ActionName, AgentId, CommandId, DeviceId, GrantId, PrincipalId, ResourceRef, SessionId,
    TargetId, TenantId, TraceId,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fmt;

/// PROPOSAL: the only protocol version this crate speaks. Any other version is refused
/// with [`FailureCode::UnsupportedVersion`], never read as the nearest known one.
pub const PROTOCOL_VERSION: u32 = 1;

/// Largest serialized message accepted, in bytes. Larger input is refused before parsing.
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024;

/// PROPOSAL: whether a grant or command observes or changes state. Observe and control
/// are separate grants; one never implies the other.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Access {
    /// Read-only observation.
    Observe,
    /// State-changing control.
    Control,
}

/// PROPOSAL: whether the work runs in the background next to the person, or holds the
/// attended foreground. Foreground needs its own grant; background never escalates to it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Presence {
    /// Collaborative, background-first work (mode A).
    Background,
    /// Explicit attended foreground handoff (mode B).
    Foreground,
}

/// PROPOSAL: the mode a grant covers and a command asks for. Compared exactly.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Mode {
    /// Observe or control.
    pub access: Access,
    /// Background or foreground.
    pub presence: Presence,
}

/// PROPOSAL: one command from the Gateway to a device.
///
/// Every authority field is repeated here so the broker can recheck it against the grant
/// it holds at the moment of the side effect. `args` is opaque until the action table
/// exists; `Debug` never prints it.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommandEnvelope {
    /// Protocol version; always [`PROTOCOL_VERSION`].
    pub v: u32,
    /// Deduplication key.
    pub command_id: CommandId,
    /// Trace correlation.
    pub trace_id: TraceId,
    /// Workspace.
    pub tenant_id: TenantId,
    /// Verified requester.
    pub principal_id: PrincipalId,
    /// Executing installation or isolated target.
    pub device_id: DeviceId,
    /// Target handle inside the device.
    pub target_id: TargetId,
    /// Authorising grant.
    pub grant_id: GrantId,
    /// Acting agent.
    pub agent_id: AgentId,
    /// Agent session.
    pub session_id: SessionId,
    /// Requested mode.
    pub mode: Mode,
    /// Exact resource.
    pub resource: ResourceRef,
    /// Opaque action name.
    pub action: ActionName,
    /// Opaque, bounded action arguments.
    #[serde(default)]
    pub args: Map<String, Value>,
    /// Policy epoch the Gateway evaluated against.
    pub policy_epoch: u64,
    /// Lease generation the grant was issued under.
    pub lease_generation: u64,
    /// When the Gateway issued the command, Unix milliseconds.
    pub issued_at_ms: u64,
    /// After this instant (Unix milliseconds) the command must not start.
    pub deadline_ms: u64,
}

impl fmt::Debug for CommandEnvelope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CommandEnvelope")
            .field("v", &self.v)
            .field("command_id", &self.command_id)
            .field("trace_id", &self.trace_id)
            .field("tenant_id", &self.tenant_id)
            .field("principal_id", &self.principal_id)
            .field("device_id", &self.device_id)
            .field("target_id", &self.target_id)
            .field("grant_id", &self.grant_id)
            .field("agent_id", &self.agent_id)
            .field("session_id", &self.session_id)
            .field("mode", &self.mode)
            .field("resource", &self.resource)
            .field("action", &self.action)
            .field("args", &Redacted(self.args.len()))
            .field("policy_epoch", &self.policy_epoch)
            .field("lease_generation", &self.lease_generation)
            .field("issued_at_ms", &self.issued_at_ms)
            .field("deadline_ms", &self.deadline_ms)
            .finish()
    }
}

/// Prints only how many fields were withheld.
struct Redacted(usize);

impl fmt::Debug for Redacted {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[redacted; {} fields]", self.0)
    }
}

/// PROPOSAL: the device received and accepted a command for processing. An ACK says
/// nothing about the result, and a missing result after an ACK is an unknown outcome.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Ack {
    /// Protocol version.
    pub v: u32,
    /// The acknowledged command.
    pub command_id: CommandId,
    /// When the device received it, Unix milliseconds.
    pub received_at_ms: u64,
}

/// PROPOSAL: the definite outcome of a command.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum Outcome {
    /// The action completed. `output` is opaque and bounded; `Debug` never prints it.
    Succeeded {
        /// Opaque action output.
        #[serde(default)]
        output: Map<String, Value>,
    },
    /// The action did not complete, for a stable reason.
    Failed {
        /// Why.
        code: FailureCode,
    },
}

impl fmt::Debug for Outcome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Succeeded { output } => f
                .debug_struct("Succeeded")
                .field("output", &Redacted(output.len()))
                .finish(),
            Self::Failed { code } => f.debug_struct("Failed").field("code", code).finish(),
        }
    }
}

/// PROPOSAL: the definite result of a command.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommandResult {
    /// Protocol version.
    pub v: u32,
    /// The command this settles.
    pub command_id: CommandId,
    /// What happened.
    pub outcome: Outcome,
}

/// PROPOSAL: why an outcome is unknown.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnknownReason {
    /// A result was expected but never arrived.
    ResultLost,
    /// The deadline passed with no result.
    DeadlinePassed,
    /// The connection dropped while the command was in flight.
    ConnectionLost,
    /// The broker restarted while the command was in flight.
    BrokerRestarted,
}

/// PROPOSAL: nobody can say whether the command took effect. It must be reconciled
/// against the target before anything on the same resource runs again, and it is never
/// replayed automatically.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OutcomeUnknown {
    /// Protocol version.
    pub v: u32,
    /// The uncertain command.
    pub command_id: CommandId,
    /// Why the outcome is unknown.
    pub reason: UnknownReason,
}

/// PROPOSAL: a message from a device about a command. Three distinct kinds; an ACK is
/// never a result, and an unknown outcome is never a failure.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DeviceMessage {
    /// Received, not yet settled.
    Ack(Ack),
    /// Settled.
    Result(CommandResult),
    /// Uncertain; reconcile, do not replay.
    OutcomeUnknown(OutcomeUnknown),
}

impl DeviceMessage {
    /// The command the message is about.
    pub fn command_id(&self) -> &CommandId {
        match self {
            Self::Ack(m) => &m.command_id,
            Self::Result(m) => &m.command_id,
            Self::OutcomeUnknown(m) => &m.command_id,
        }
    }

    fn version(&self) -> u32 {
        match self {
            Self::Ack(m) => m.v,
            Self::Result(m) => m.v,
            Self::OutcomeUnknown(m) => m.v,
        }
    }
}

/// A refused message. Carries a stable code and a fixed description, never the input,
/// so it is safe to log and trace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProtocolError {
    /// [`FailureCode::UnsupportedVersion`] or [`FailureCode::InvalidCommand`].
    pub code: FailureCode,
    /// A fixed description of the check that failed.
    pub detail: &'static str,
}

impl ProtocolError {
    const fn invalid(detail: &'static str) -> Self {
        Self {
            code: FailureCode::InvalidCommand,
            detail,
        }
    }
}

impl fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.detail)
    }
}

impl std::error::Error for ProtocolError {}

/// Size and version gate shared by both parsers: refuses oversized input before parsing,
/// and reads the version before the shape so an unknown version is reported as such.
fn gate(bytes: &[u8]) -> Result<Value, ProtocolError> {
    if bytes.len() > MAX_MESSAGE_BYTES {
        return Err(ProtocolError::invalid("message too large"));
    }
    let value: Value =
        serde_json::from_slice(bytes).map_err(|_| ProtocolError::invalid("not JSON"))?;
    let version = value
        .as_object()
        .ok_or(ProtocolError::invalid("not an object"))?
        .get("v")
        .and_then(Value::as_u64)
        .ok_or(ProtocolError::invalid("missing version"))?;
    if version != u64::from(PROTOCOL_VERSION) {
        return Err(ProtocolError {
            code: FailureCode::UnsupportedVersion,
            detail: "unsupported version",
        });
    }
    Ok(value)
}

/// Parses and validates a command at the system boundary.
pub fn parse_command(bytes: &[u8]) -> Result<CommandEnvelope, ProtocolError> {
    let cmd: CommandEnvelope = serde_json::from_value(gate(bytes)?)
        .map_err(|_| ProtocolError::invalid("command shape"))?;
    if cmd.deadline_ms <= cmd.issued_at_ms {
        return Err(ProtocolError::invalid("deadline not after issue time"));
    }
    Ok(cmd)
}

/// Parses and validates a device message at the system boundary.
pub fn parse_device_message(bytes: &[u8]) -> Result<DeviceMessage, ProtocolError> {
    let value = gate(bytes)?;
    // The tag is checked before the variant body, so an unknown kind is never read as a
    // known one.
    match value.get("kind").and_then(Value::as_str) {
        Some("ack" | "result" | "outcome_unknown") => {}
        _ => return Err(ProtocolError::invalid("unknown message kind")),
    }
    let msg: DeviceMessage =
        serde_json::from_value(value).map_err(|_| ProtocolError::invalid("message shape"))?;
    debug_assert_eq!(msg.version(), PROTOCOL_VERSION);
    Ok(msg)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    pub(crate) fn command_json() -> Value {
        json!({
            "v": 1,
            "command_id": "cmd-1",
            "trace_id": "trace-1",
            "tenant_id": "ws-1",
            "principal_id": "user-1",
            "device_id": "dev-1",
            "target_id": "target-1",
            "grant_id": "grant-1",
            "agent_id": "agent-1",
            "session_id": "sess-1",
            "mode": { "access": "control", "presence": "background" },
            "resource": "folder:reports",
            "action": "files.write",
            "args": { "name": "q4.txt" },
            "policy_epoch": 7,
            "lease_generation": 3,
            "issued_at_ms": 1_000,
            "deadline_ms": 31_000
        })
    }

    pub(crate) fn command() -> CommandEnvelope {
        parse_command(command_json().to_string().as_bytes()).unwrap()
    }

    fn with(mut v: Value, key: &str, value: Value) -> Vec<u8> {
        v[key] = value;
        v.to_string().into_bytes()
    }

    #[test]
    fn parses_a_valid_command() {
        let cmd = command();
        assert_eq!(cmd.command_id.as_str(), "cmd-1");
        assert_eq!(
            cmd.mode,
            Mode {
                access: Access::Control,
                presence: Presence::Background
            }
        );
        assert_eq!(cmd.lease_generation, 3);
    }

    #[test]
    fn round_trips() {
        let cmd = command();
        let again = parse_command(serde_json::to_string(&cmd).unwrap().as_bytes()).unwrap();
        assert_eq!(cmd, again);
    }

    #[test]
    fn refuses_other_versions_as_unsupported() {
        for v in [json!(0), json!(2), json!(u64::MAX)] {
            let err = parse_command(&with(command_json(), "v", v)).unwrap_err();
            assert_eq!(err.code, FailureCode::UnsupportedVersion);
        }
    }

    #[test]
    fn refuses_a_missing_or_malformed_version_as_invalid() {
        let mut v = command_json();
        v.as_object_mut().unwrap().remove("v");
        assert_eq!(
            parse_command(v.to_string().as_bytes()).unwrap_err().code,
            FailureCode::InvalidCommand
        );
        assert_eq!(
            parse_command(&with(command_json(), "v", json!("1")))
                .unwrap_err()
                .code,
            FailureCode::InvalidCommand
        );
        assert_eq!(
            parse_command(b"[1]").unwrap_err().code,
            FailureCode::InvalidCommand
        );
        assert_eq!(
            parse_command(b"not json").unwrap_err().code,
            FailureCode::InvalidCommand
        );
    }

    #[test]
    fn refuses_unknown_fields_and_bad_names() {
        assert_eq!(
            parse_command(&with(command_json(), "extra", json!(1)))
                .unwrap_err()
                .code,
            FailureCode::InvalidCommand
        );
        assert_eq!(
            parse_command(&with(command_json(), "agent_id", json!("a b")))
                .unwrap_err()
                .code,
            FailureCode::InvalidCommand
        );
        assert_eq!(
            parse_command(&with(command_json(), "action", json!("Click")))
                .unwrap_err()
                .code,
            FailureCode::InvalidCommand
        );
        let bad_mode = json!({ "access": "control", "presence": "background", "elevated": true });
        assert_eq!(
            parse_command(&with(command_json(), "mode", bad_mode))
                .unwrap_err()
                .code,
            FailureCode::InvalidCommand
        );
        assert_eq!(
            parse_command(&with(command_json(), "args", json!([1])))
                .unwrap_err()
                .code,
            FailureCode::InvalidCommand
        );
    }

    #[test]
    fn refuses_a_deadline_not_after_issue() {
        let err = parse_command(&with(command_json(), "deadline_ms", json!(1_000))).unwrap_err();
        assert_eq!(err, ProtocolError::invalid("deadline not after issue time"));
    }

    #[test]
    fn refuses_oversized_input_before_parsing() {
        let big = with(
            command_json(),
            "args",
            json!({ "blob": "x".repeat(MAX_MESSAGE_BYTES) }),
        );
        assert_eq!(parse_command(&big).unwrap_err().detail, "message too large");
    }

    #[test]
    fn errors_and_debug_never_echo_input() {
        let secret = "[redacted-test-value]";
        let err = parse_command(&with(command_json(), "agent_id", json!(secret))).unwrap_err();
        assert!(!err.to_string().contains(secret));
        let cmd = parse_command(&with(command_json(), "args", json!({ "text": secret }))).unwrap();
        let debug = format!("{cmd:?}");
        assert!(!debug.contains(secret));
        assert!(debug.contains("[redacted; 1 fields]"));
        let out = Outcome::Succeeded {
            output: json!({ "text": secret }).as_object().unwrap().clone(),
        };
        assert!(!format!("{out:?}").contains(secret));
    }

    #[test]
    fn ack_result_and_unknown_are_distinct_kinds() {
        let ack = parse_device_message(
            json!({ "kind": "ack", "v": 1, "command_id": "cmd-1", "received_at_ms": 5 })
                .to_string()
                .as_bytes(),
        )
        .unwrap();
        assert!(matches!(ack, DeviceMessage::Ack(_)));

        let ok = json!({ "kind": "result", "v": 1, "command_id": "cmd-1", "outcome": { "status": "succeeded", "output": {} } });
        assert!(matches!(
            parse_device_message(ok.to_string().as_bytes()).unwrap(),
            DeviceMessage::Result(CommandResult {
                outcome: Outcome::Succeeded { .. },
                ..
            })
        ));

        let failed = json!({ "kind": "result", "v": 1, "command_id": "cmd-1", "outcome": { "status": "failed", "code": "grant_revoked" } });
        assert!(matches!(
            parse_device_message(failed.to_string().as_bytes()).unwrap(),
            DeviceMessage::Result(CommandResult {
                outcome: Outcome::Failed {
                    code: FailureCode::GrantRevoked
                },
                ..
            })
        ));

        let unknown = json!({ "kind": "outcome_unknown", "v": 1, "command_id": "cmd-1", "reason": "connection_lost" });
        let msg = parse_device_message(unknown.to_string().as_bytes()).unwrap();
        assert!(matches!(
            msg,
            DeviceMessage::OutcomeUnknown(OutcomeUnknown {
                reason: UnknownReason::ConnectionLost,
                ..
            })
        ));
        assert_eq!(msg.command_id().as_str(), "cmd-1");
    }

    #[test]
    fn refuses_unknown_kinds_codes_and_fields_in_device_messages() {
        let cases = [
            json!({ "kind": "done", "v": 1, "command_id": "cmd-1" }),
            json!({ "v": 1, "command_id": "cmd-1", "received_at_ms": 5 }),
            json!({ "kind": "ack", "v": 1, "command_id": "cmd-1", "received_at_ms": 5, "result": "ok" }),
            json!({ "kind": "result", "v": 1, "command_id": "cmd-1", "outcome": { "status": "failed", "code": "made_up" } }),
            json!({ "kind": "result", "v": 1, "command_id": "cmd-1", "outcome": { "status": "maybe" } }),
            json!({ "kind": "outcome_unknown", "v": 1, "command_id": "cmd-1", "reason": "shrug" }),
        ];
        for case in cases {
            assert_eq!(
                parse_device_message(case.to_string().as_bytes())
                    .unwrap_err()
                    .code,
                FailureCode::InvalidCommand,
                "{case}"
            );
        }
        let v2 = json!({ "kind": "ack", "v": 2, "command_id": "cmd-1", "received_at_ms": 5 });
        assert_eq!(
            parse_device_message(v2.to_string().as_bytes())
                .unwrap_err()
                .code,
            FailureCode::UnsupportedVersion
        );
    }
}
