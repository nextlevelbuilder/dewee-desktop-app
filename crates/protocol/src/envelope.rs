//! The command envelope and the three device messages: ACK, result and outcome unknown.

use crate::failure::FailureCode;
use crate::ids::{
    ActionName, AgentId, ApprovalId, CommandId, DeviceId, GrantId, PrincipalId, ResourceRef,
    SessionId, TargetId, TenantId, TraceId,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fmt;

/// PROPOSAL: the only protocol version this crate speaks. Any other version is refused
/// with [`FailureCode::UnsupportedVersion`], never read as the nearest known one.
pub const PROTOCOL_VERSION: u32 = 1;

/// Largest serialized message accepted, in bytes. Larger input is refused before parsing,
/// except a capture result (see [`MAX_CAPTURE_RESULT_BYTES`]) and a `files.write` command
/// or `files.read` result (see [`crate::MAX_FILE_MESSAGE_BYTES`]).
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024;

/// Largest result message carrying a capture, in bytes (v1 contract: 6 MiB on a desktop
/// socket).
pub const MAX_CAPTURE_RESULT_BYTES: usize = 6 * 1024 * 1024;

/// Largest captured image in a result, in bytes before base64 encoding (4 MiB).
pub const MAX_CAPTURE_IMAGE_BYTES: usize = 4 * 1024 * 1024;

/// Longest command window (`deadline_ms - issued_at_ms`) accepted, in milliseconds.
pub const MAX_DEADLINE_WINDOW_MS: u64 = 120_000;

/// Whether a grant or command observes or changes state. A foreground control grant also
/// covers the observe actions it lists by name; an observe grant never covers control.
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

/// The mode a grant covers and a command asks for. The broker compares it with the
/// grant's mode under the rule on [`Access`].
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
#[serde(try_from = "RawCommand")]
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
    /// Present when a person approved this command: binds the approval to the exact args.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval: Option<CommandApproval>,
}

/// The approval a command carries. `params_digest` is [`crate::params_digest`] of the args
/// the person approved, computed by the Gateway; the broker recomputes it from the args it
/// is about to execute and refuses a mismatch with `approval_mismatch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommandApproval {
    /// The approval.
    pub approval_id: ApprovalId,
    /// 64 lowercase hex characters.
    pub params_digest: String,
}

/// The wire shape before validation. Every way of deserializing a [`CommandEnvelope`]
/// goes through [`CommandEnvelope::try_from`], so the version and deadline checks cannot
/// be skipped.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawCommand {
    v: u32,
    command_id: CommandId,
    trace_id: TraceId,
    tenant_id: TenantId,
    principal_id: PrincipalId,
    device_id: DeviceId,
    target_id: TargetId,
    grant_id: GrantId,
    agent_id: AgentId,
    session_id: SessionId,
    mode: Mode,
    resource: ResourceRef,
    action: ActionName,
    #[serde(default, deserialize_with = "unique_object")]
    args: Map<String, Value>,
    policy_epoch: u64,
    lease_generation: u64,
    issued_at_ms: u64,
    deadline_ms: u64,
    #[serde(default)]
    approval: Option<CommandApproval>,
}

impl TryFrom<RawCommand> for CommandEnvelope {
    type Error = ProtocolError;

    fn try_from(r: RawCommand) -> Result<Self, ProtocolError> {
        let cmd = Self {
            v: r.v,
            command_id: r.command_id,
            trace_id: r.trace_id,
            tenant_id: r.tenant_id,
            principal_id: r.principal_id,
            device_id: r.device_id,
            target_id: r.target_id,
            grant_id: r.grant_id,
            agent_id: r.agent_id,
            session_id: r.session_id,
            mode: r.mode,
            resource: r.resource,
            action: r.action,
            args: r.args,
            policy_epoch: r.policy_epoch,
            lease_generation: r.lease_generation,
            issued_at_ms: r.issued_at_ms,
            deadline_ms: r.deadline_ms,
            approval: r.approval,
        };
        cmd.check()?;
        Ok(cmd)
    }
}

impl CommandEnvelope {
    /// Checks the envelope rules (version and deadline window). Parsing runs it; run it
    /// again on a command built in code before trusting it.
    pub fn check(&self) -> Result<(), ProtocolError> {
        if self.v != PROTOCOL_VERSION {
            return Err(ProtocolError {
                code: FailureCode::UnsupportedVersion,
                detail: "unsupported version",
            });
        }
        match self.deadline_ms.checked_sub(self.issued_at_ms) {
            Some(w) if w > 0 && w <= MAX_DEADLINE_WINDOW_MS => {}
            Some(0) | None => return Err(ProtocolError::invalid("deadline not after issue time")),
            Some(_) => return Err(ProtocolError::invalid("deadline window too long")),
        }
        if let Some(a) = &self.approval {
            let hex = a.params_digest.len() == 64
                && a.params_digest
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
            if !hex {
                return Err(ProtocolError::invalid(
                    "approval digest not 64 lowercase hex",
                ));
            }
        }
        Ok(())
    }

    /// Recomputes the parameters digest of `args` and compares it with the approval's.
    /// A command without an approval passes; whether it needed one is policy, not this
    /// check. Run it at the effect.
    pub fn verify_approval(&self) -> Result<(), FailureCode> {
        match &self.approval {
            Some(a) if a.params_digest != crate::params_digest(&self.args) => {
                Err(FailureCode::ApprovalMismatch)
            }
            _ => Ok(()),
        }
    }

    /// How long the command may wait before it starts, by the Gateway's own clock. Zero
    /// for a deadline at or before the issue time, which [`CommandEnvelope::check`]
    /// refuses.
    pub fn window_ms(&self) -> u64 {
        self.deadline_ms.saturating_sub(self.issued_at_ms)
    }

    /// The local deadline: the device's receive time plus the command's window. The
    /// absolute Gateway timestamps are never compared with the device clock.
    pub fn local_deadline_ms(&self, received_at_ms: u64) -> u64 {
        received_at_ms.saturating_add(self.window_ms())
    }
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
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Ack {
    /// Protocol version.
    #[serde(deserialize_with = "version")]
    pub v: u32,
    /// The acknowledged command.
    pub command_id: CommandId,
    /// When the device received it, Unix milliseconds.
    pub received_at_ms: u64,
}

/// PROPOSAL: the definite outcome of a command.
///
/// Read by hand, not by a derive: serde buffers an internally tagged enum's content
/// past [`crate::strict`] and accepts it in array form. Encoded only by
/// [`crate::OutgoingMessage`].
#[derive(Clone, PartialEq)]
pub enum Outcome {
    /// The action completed. `output` is opaque and bounded; `Debug` never prints it.
    Succeeded {
        /// Opaque action output.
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
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommandResult {
    /// Protocol version.
    #[serde(deserialize_with = "version")]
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

impl UnknownReason {
    /// The wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ResultLost => "result_lost",
            Self::DeadlinePassed => "deadline_passed",
            Self::ConnectionLost => "connection_lost",
            Self::BrokerRestarted => "broker_restarted",
        }
    }
}

/// PROPOSAL: nobody can say whether the command took effect. It must be reconciled
/// against the target before anything on the same resource runs again, and it is never
/// replayed automatically.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OutcomeUnknown {
    /// Protocol version.
    #[serde(deserialize_with = "version")]
    pub v: u32,
    /// The uncertain command.
    pub command_id: CommandId,
    /// Why the outcome is unknown.
    pub reason: UnknownReason,
}

/// PROPOSAL: a message from a device about a command. Three distinct kinds; an ACK is
/// never a result, and an unknown outcome is never a failure.
///
/// Read by hand, not by a derive, like [`Outcome`]. It does not implement `Serialize`: a
/// device sends only an [`crate::OutgoingMessage`].
#[derive(Debug, Clone, PartialEq)]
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

/// Reads an internally tagged enum: a JSON object, with no key repeated at any depth, whose
/// `tag` names the variant. Returns the variant name and the other fields, which the caller
/// reads through [`content`], so the variant's content refuses the array form at any depth
/// as everything read through [`crate::strict`] does.
fn tagged<'de, D: serde::Deserializer<'de>>(
    d: D,
    tag: &'static str,
) -> Result<(String, Map<String, Value>), D::Error> {
    let mut map = unique_object(d)?;
    match map.remove(tag) {
        Some(Value::String(name)) => Ok((name, map)),
        Some(_) => Err(serde::de::Error::custom(format_args!(
            "{tag} is not a string"
        ))),
        None => Err(serde::de::Error::missing_field(tag)),
    }
}

/// Reads a tagged variant's content strictly.
fn content<T: serde::de::DeserializeOwned, E: serde::de::Error>(
    fields: Map<String, Value>,
) -> Result<T, E> {
    crate::strict::from_value(Value::Object(fields)).map_err(E::custom)
}

/// The content of [`Outcome::Succeeded`].
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Succeeded {
    #[serde(default, deserialize_with = "unique_object")]
    output: Map<String, Value>,
}

/// The content of [`Outcome::Failed`].
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Failed {
    code: FailureCode,
}

impl<'de> Deserialize<'de> for Outcome {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let (status, fields) = tagged(d, "status")?;
        match status.as_str() {
            "succeeded" => {
                content::<Succeeded, _>(fields).map(|s| Self::Succeeded { output: s.output })
            }
            "failed" => content::<Failed, _>(fields).map(|f| Self::Failed { code: f.code }),
            other => Err(serde::de::Error::unknown_variant(
                other,
                &["succeeded", "failed"],
            )),
        }
    }
}

impl<'de> Deserialize<'de> for DeviceMessage {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let (kind, fields) = tagged(d, "kind")?;
        match kind.as_str() {
            "ack" => content(fields).map(Self::Ack),
            "result" => content(fields).map(Self::Result),
            "outcome_unknown" => content(fields).map(Self::OutcomeUnknown),
            other => Err(serde::de::Error::unknown_variant(
                other,
                &["ack", "result", "outcome_unknown"],
            )),
        }
    }
}

/// Reads a protocol version and refuses any other, so a device message deserialized
/// directly is held to the same version rule as one parsed at the boundary.
fn version<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u32, D::Error> {
    let v = u32::deserialize(d)?;
    if v == PROTOCOL_VERSION {
        Ok(v)
    } else {
        Err(serde::de::Error::custom("unsupported version"))
    }
}

/// Reads an opaque object, refusing a key repeated at any depth. A plain `Map` keeps the
/// last of two equal keys, so a reader that kept the first would see different arguments.
fn unique_object<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Map<String, Value>, D::Error> {
    match d.deserialize_any(UniqueValue)? {
        Value::Object(map) => Ok(map),
        _ => Err(serde::de::Error::custom("expected an object")),
    }
}

/// Builds a [`Value`] like serde_json does, but refuses a repeated object key.
struct UniqueValue;

impl<'de> serde::de::DeserializeSeed<'de> for UniqueValue {
    type Value = Value;
    fn deserialize<D: serde::Deserializer<'de>>(self, d: D) -> Result<Value, D::Error> {
        d.deserialize_any(self)
    }
}

impl<'de> serde::de::Visitor<'de> for UniqueValue {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON value")
    }
    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_bool<E>(self, v: bool) -> Result<Value, E> {
        Ok(Value::Bool(v))
    }
    fn visit_i64<E>(self, v: i64) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_u64<E>(self, v: u64) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<Value, E> {
        serde_json::Number::from_f64(v)
            .map(Value::Number)
            .ok_or_else(|| E::custom("not a finite number"))
    }
    fn visit_str<E>(self, v: &str) -> Result<Value, E> {
        Ok(Value::String(v.to_owned()))
    }
    fn visit_string<E>(self, v: String) -> Result<Value, E> {
        Ok(Value::String(v))
    }
    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(item) = seq.next_element_seed(UniqueValue)? {
            items.push(item);
        }
        Ok(Value::Array(items))
    }
    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut access: A) -> Result<Value, A::Error> {
        let mut map = Map::new();
        while let Some(key) = access.next_key::<String>()? {
            if map.contains_key(&key) {
                return Err(serde::de::Error::custom("duplicate key"));
            }
            let value = access.next_value_seed(UniqueValue)?;
            map.insert(key, value);
        }
        Ok(Value::Object(map))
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
    pub(crate) const fn invalid(detail: &'static str) -> Self {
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
fn gate(bytes: &[u8], limit: usize) -> Result<Value, ProtocolError> {
    if bytes.len() > limit {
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

/// A command as it arrived, parsed and validated by [`parse_command`], which is the only
/// way to make one. Its fields are read through [`std::ops::Deref`] and cannot be changed,
/// so a result built from it ([`crate::OutgoingMessage`]) answers exactly the command that
/// arrived.
///
/// ```
/// let bytes = br#"{"v":1,"command_id":"cmd-1","trace_id":"trace-1","tenant_id":"ws-1",
///   "principal_id":"user-1","device_id":"dev-1","target_id":"screen","grant_id":"grant-1",
///   "agent_id":"agent-1","session_id":"sess-1",
///   "mode":{"access":"observe","presence":"background"},"resource":"desktop:dev-1",
///   "action":"displays.list","args":{},"policy_epoch":7,"lease_generation":0,
///   "issued_at_ms":1000,"deadline_ms":31000}"#;
/// let cmd = dewee_device_protocol::parse_command(bytes).unwrap();
/// assert_eq!(cmd.action.as_str(), "displays.list");
/// ```
///
/// It cannot be built, copied or changed outside this crate:
///
/// ```compile_fail
/// fn build(c: dewee_device_protocol::CommandEnvelope) -> dewee_device_protocol::ParsedCommand {
///     dewee_device_protocol::ParsedCommand { command: c }
/// }
/// ```
///
/// ```compile_fail
/// fn copy(c: &dewee_device_protocol::ParsedCommand) -> dewee_device_protocol::ParsedCommand {
///     c.clone()
/// }
/// ```
///
/// ```compile_fail
/// let c: dewee_device_protocol::ParsedCommand = Default::default();
/// ```
///
/// ```compile_fail
/// let c: dewee_device_protocol::ParsedCommand = serde_json::from_str("{}").unwrap();
/// ```
///
/// ```compile_fail
/// fn change(c: &mut dewee_device_protocol::ParsedCommand) {
///     c.command_id = dewee_device_protocol::CommandId::new("other").unwrap();
/// }
/// ```
///
/// ```compile_fail
/// fn change(c: &mut dewee_device_protocol::ParsedCommand) {
///     c.command_mut().action = dewee_device_protocol::ActionName::new("files.write").unwrap();
/// }
/// ```
#[derive(Debug, PartialEq)]
pub struct ParsedCommand {
    command: CommandEnvelope,
}

impl ParsedCommand {
    /// The command.
    pub fn command(&self) -> &CommandEnvelope {
        &self.command
    }

    /// The command as a plain envelope, which no longer builds a result.
    pub fn into_envelope(self) -> CommandEnvelope {
        self.command
    }
}

impl std::ops::Deref for ParsedCommand {
    type Target = CommandEnvelope;

    fn deref(&self) -> &CommandEnvelope {
        &self.command
    }
}

/// Parses and validates a command at the system boundary. Use it, not direct
/// deserialization, for untrusted input: its errors are fixed text, while serde's own
/// errors may quote the input.
pub fn parse_command(bytes: &[u8]) -> Result<ParsedCommand, ProtocolError> {
    // Only a `files.write` command, which carries file content, may exceed the usual limit.
    let value = gate(bytes, crate::MAX_FILE_MESSAGE_BYTES)?;
    if bytes.len() > MAX_MESSAGE_BYTES && value.get("action") != Some(&Value::from("files.write")) {
        return Err(ProtocolError::invalid("message too large"));
    }
    // Read the bytes again into the typed shape, which refuses duplicate keys; the
    // generic value read by `gate` keeps only the last of them.
    let raw: RawCommand =
        crate::strict::from_slice(bytes).map_err(|_| ProtocolError::invalid("command shape"))?;
    CommandEnvelope::try_from(raw).map(|command| ParsedCommand { command })
}

/// Parses and validates a device message at the system boundary.
///
/// A message is at most [`MAX_MESSAGE_BYTES`], except a successful result carrying a
/// capture, which may be up to [`MAX_CAPTURE_RESULT_BYTES`], and one carrying file content
/// (`content_base64`, strict standard base64 of at most [`crate::MAX_FILE_BYTES`] bytes),
/// which may be up to [`crate::MAX_FILE_MESSAGE_BYTES`]. A successful output that
/// names `capture_id` or `image` is a capture and must carry `image: {mime, data_base64}`,
/// with `mime` `image/png` or `image/jpeg` and `data_base64` the strict standard base64 of
/// 1 to [`MAX_CAPTURE_IMAGE_BYTES`] bytes, and its `capture_id`, or the `window_id` of a
/// window picture, which has none ([`crate::validate_output`] confines that shape to
/// `elements.capture`).
pub fn parse_device_message(bytes: &[u8]) -> Result<DeviceMessage, ProtocolError> {
    let value = gate(bytes, MAX_CAPTURE_RESULT_BYTES)?;
    let capture = capture_output(&value)?;
    let file = file_content_output(&value)?;
    let limit = match (capture, file) {
        (true, _) => MAX_CAPTURE_RESULT_BYTES,
        (false, true) => crate::MAX_FILE_MESSAGE_BYTES,
        (false, false) => MAX_MESSAGE_BYTES,
    };
    if bytes.len() > limit {
        return Err(ProtocolError::invalid("message too large"));
    }
    // The tag is checked before the variant body, so an unknown kind is never read as a
    // known one.
    match value.get("kind").and_then(Value::as_str) {
        Some("ack" | "result" | "outcome_unknown") => {}
        _ => return Err(ProtocolError::invalid("unknown message kind")),
    }
    // Typed read from the bytes, which refuses duplicate keys and other versions.
    let msg: DeviceMessage =
        crate::strict::from_slice(bytes).map_err(|_| ProtocolError::invalid("message shape"))?;
    debug_assert_eq!(msg.version(), PROTOCOL_VERSION);
    Ok(msg)
}

/// Checks a successful result's capture output, if it has one, and reports whether it
/// does. Anything else is left to the typed read.
fn capture_output(value: &Value) -> Result<bool, ProtocolError> {
    if value["kind"] != "result" || value["outcome"]["status"] != "succeeded" {
        return Ok(false);
    }
    let Some(output) = value["outcome"]["output"].as_object() else {
        return Ok(false);
    };
    if !output.contains_key("capture_id") && !output.contains_key("image") {
        return Ok(false);
    }
    let bad = ProtocolError::invalid("capture output needs capture_id and a bounded image");
    // A window picture names its window instead of a capture.
    if output.contains_key("capture_id") || !output.contains_key("window_id") {
        let id = output
            .get("capture_id")
            .and_then(Value::as_str)
            .ok_or(bad)?;
        if CommandId::new(id).is_err() {
            return Err(bad);
        }
    }
    let image = output.get("image").and_then(Value::as_object).ok_or(bad)?;
    let mime = image.get("mime").and_then(Value::as_str);
    let data = image.get("data_base64").and_then(Value::as_str);
    match (mime, data) {
        (Some("image/png" | "image/jpeg"), Some(data)) if image.len() == 2 => {
            match strict_base64_len(data) {
                Some(n) if (1..=MAX_CAPTURE_IMAGE_BYTES).contains(&n) => Ok(true),
                _ => Err(bad),
            }
        }
        _ => Err(bad),
    }
}

/// Checks a successful result's file content, if it carries `content_base64`, and reports
/// whether it does: strict standard base64 of at most [`crate::MAX_FILE_BYTES`] bytes.
/// Which action may carry it is checked against the command ([`crate::validate_output`]).
fn file_content_output(value: &Value) -> Result<bool, ProtocolError> {
    if value["kind"] != "result" || value["outcome"]["status"] != "succeeded" {
        return Ok(false);
    }
    let Some(content) = value["outcome"]["output"].get("content_base64") else {
        return Ok(false);
    };
    let bad = ProtocolError::invalid("content_base64 is bounded standard base64");
    match content.as_str().and_then(strict_base64_len) {
        Some(n) if n <= crate::MAX_FILE_BYTES => Ok(true),
        _ => Err(bad),
    }
}

/// The decoded length of `s` if it is strict standard base64 with padding (the unused
/// bits of the last character zero), else `None`.
fn strict_base64_len(s: &str) -> Option<usize> {
    fn value(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let b = s.as_bytes();
    if b.len() % 4 != 0 {
        return None;
    }
    let pad = b.iter().rev().take_while(|&&c| c == b'=').count();
    if pad > 2 {
        return None;
    }
    let body = &b[..b.len() - pad];
    let mut last = 0;
    for &c in body {
        last = value(c)?;
    }
    // The bits past the last whole byte must be zero.
    let unused_mask = match pad {
        1 => 0b11,
        2 => 0b1111,
        _ => 0,
    };
    if last & unused_mask != 0 {
        return None;
    }
    Some(b.len() / 4 * 3 - pad)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn unknown_reasons_read_back_from_their_wire_names() {
        for r in [
            UnknownReason::ResultLost,
            UnknownReason::DeadlinePassed,
            UnknownReason::ConnectionLost,
            UnknownReason::BrokerRestarted,
        ] {
            assert_eq!(serde_json::to_value(r).unwrap(), r.as_str());
        }
    }

    #[test]
    fn tagged_messages_and_their_content_refuse_the_array_form() {
        let id = "0193a5b0-7000-4000-8000-000000000c06";
        let parse = |v: Value| parse_device_message(v.to_string().as_bytes());
        let ok = json!({"kind": "result", "v": 1, "command_id": id,
            "outcome": {"status": "succeeded", "output": {"text": "x"}}});
        assert!(parse(ok).is_ok());
        for bad in [
            // The outcome as an array, tag first.
            json!({"kind": "result", "v": 1, "command_id": id,
                "outcome": ["succeeded", {"text": "x"}]}),
            json!({"kind": "result", "v": 1, "command_id": id, "outcome": ["failed", "stopped"]}),
            // The whole message as an array, tag first.
            json!(["result", 1, id, {"status": "failed", "code": "stopped"}]),
            json!(["ack", 1, id, 5]),
            json!(["outcome_unknown", 1, id, "result_lost"]),
            // A tagged message whose content is a struct in array form.
            json!({"kind": "ack", "v": 1, "command_id": id, "received_at_ms": [5]}),
        ] {
            assert!(parse(bad.clone()).is_err(), "{bad}");
        }
        // Read directly, not only at the boundary.
        let outcome: Result<Outcome, _> = crate::strict::from_value(json!(["failed", "stopped"]));
        assert!(outcome.is_err());
        let msg: Result<DeviceMessage, _> = crate::strict::from_value(json!(["ack", 1, id, 5]));
        assert!(msg.is_err());
        let msg: Result<DeviceMessage, _> = crate::strict::from_value(json!({"kind": "result",
            "v": 1, "command_id": id, "outcome": ["failed", "stopped"]}));
        assert!(msg.is_err());
        // A tag given twice is refused, as before.
        let twice = format!(
            r#"{{"kind":"ack","kind":"ack","v":1,"command_id":"{id}","received_at_ms":5}}"#
        );
        assert!(parse_device_message(twice.as_bytes()).is_err());
        let twice = format!(
            r#"{{"kind":"result","v":1,"command_id":"{id}","outcome":{{"status":"failed","status":"failed","code":"stopped"}}}}"#
        );
        assert!(parse_device_message(twice.as_bytes()).is_err());
    }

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
        parse_command(command_json().to_string().as_bytes())
            .unwrap()
            .into_envelope()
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
        assert_eq!(cmd, *again);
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
    fn refuses_a_deadline_window_over_two_minutes() {
        let ok = with(
            command_json(),
            "deadline_ms",
            json!(1_000 + MAX_DEADLINE_WINDOW_MS),
        );
        assert_eq!(
            parse_command(&ok).unwrap().window_ms(),
            MAX_DEADLINE_WINDOW_MS
        );
        let long = with(
            command_json(),
            "deadline_ms",
            json!(1_001 + MAX_DEADLINE_WINDOW_MS),
        );
        assert_eq!(
            parse_command(&long).unwrap_err(),
            ProtocolError::invalid("deadline window too long")
        );
    }

    #[test]
    fn duplicate_keys_are_refused() {
        let base = command_json().to_string();
        let dup = base.replacen("\"v\":1}", "\"v\":2,\"v\":1}", 1);
        assert_ne!(dup, base, "test input must contain the duplicate");
        assert_eq!(
            parse_command(dup.as_bytes()).unwrap_err().code,
            FailureCode::InvalidCommand
        );
        let ack = r#"{"kind":"ack","v":1,"command_id":"a","command_id":"b","received_at_ms":1}"#;
        assert!(parse_device_message(ack.as_bytes()).is_err());
    }

    #[test]
    fn duplicate_keys_inside_args_and_output_are_refused_at_any_depth() {
        let base = command_json().to_string();
        for (from, to) in [
            (
                r#""args":{"name":"q4.txt"}"#,
                r#""args":{"name":"q4.txt","name":"evil.txt"}"#,
            ),
            (
                r#""args":{"name":"q4.txt"}"#,
                r#""args":{"name":"q4.txt","opts":[{"k":1,"k":2}]}"#,
            ),
        ] {
            let dup = base.replacen(from, to, 1);
            assert_ne!(dup, base, "test input must contain the duplicate");
            assert_eq!(
                parse_command(dup.as_bytes()).unwrap_err().code,
                FailureCode::InvalidCommand
            );
        }
        let ok = r#"{"kind":"result","v":1,"command_id":"a","outcome":{"status":"succeeded","output":{"x":1}}}"#;
        assert!(parse_device_message(ok.as_bytes()).is_ok());
        let dup = ok.replacen(r#"{"x":1}"#, r#"{"x":1,"x":2}"#, 1);
        assert!(parse_device_message(dup.as_bytes()).is_err());
        // Values still read as serde_json would read them.
        let nested = base.replacen(
            r#""args":{"name":"q4.txt"}"#,
            r#""args":{"name":"q4.txt","n":-1.5,"big":18446744073709551615,"z":null,"l":[true]}"#,
            1,
        );
        let cmd = parse_command(nested.as_bytes()).unwrap();
        let plain: Value = serde_json::from_str(&nested).unwrap();
        assert_eq!(Value::Object(cmd.args.clone()), plain["args"]);
    }

    #[test]
    fn a_device_message_deserialized_directly_must_be_version_1() {
        let ack = r#"{"kind":"ack","v":99,"command_id":"a","received_at_ms":1}"#;
        assert!(serde_json::from_str::<DeviceMessage>(ack).is_err());
        let ok = r#"{"kind":"ack","v":1,"command_id":"a","received_at_ms":1}"#;
        assert!(serde_json::from_str::<DeviceMessage>(ok).is_ok());
    }

    #[test]
    fn the_window_of_a_backwards_command_is_zero_not_a_wraparound() {
        let mut cmd = command();
        cmd.deadline_ms = cmd.issued_at_ms - 1;
        assert_eq!(cmd.window_ms(), 0);
        assert!(cmd.check().is_err());
    }

    #[test]
    fn direct_deserialization_runs_the_same_checks() {
        let bad_version = with(command_json(), "v", json!(2));
        assert!(serde_json::from_slice::<CommandEnvelope>(&bad_version).is_err());
        let no_window = with(command_json(), "deadline_ms", json!(1_000));
        assert!(serde_json::from_slice::<CommandEnvelope>(&no_window).is_err());
        let long = with(command_json(), "deadline_ms", json!(500_000));
        assert!(serde_json::from_slice::<CommandEnvelope>(&long).is_err());
        let extra = with(command_json(), "extra", json!(1));
        assert!(serde_json::from_slice::<CommandEnvelope>(&extra).is_err());
        let good = serde_json::to_vec(&command_json()).unwrap();
        assert_eq!(
            serde_json::from_slice::<CommandEnvelope>(&good).unwrap(),
            command()
        );
    }

    #[test]
    fn the_local_deadline_uses_the_window_not_the_sender_clock() {
        let cmd = command();
        assert_eq!(cmd.window_ms(), 30_000);
        assert_eq!(cmd.local_deadline_ms(5_000_000), 5_030_000);
    }

    #[test]
    fn refuses_oversized_input_before_parsing() {
        let mut other = command_json();
        other["action"] = json!("keyboard.type");
        let big = with(
            other,
            "args",
            json!({ "blob": "x".repeat(MAX_MESSAGE_BYTES) }),
        );
        assert_eq!(parse_command(&big).unwrap_err().detail, "message too large");
        // A file write carries file content, up to its own limit.
        let blob = |n: usize| json!({ "blob": "x".repeat(n) });
        let write = with(command_json(), "args", blob(MAX_MESSAGE_BYTES));
        assert!(parse_command(&write).is_ok());
        let write = with(command_json(), "args", blob(crate::MAX_FILE_MESSAGE_BYTES));
        assert_eq!(
            parse_command(&write).unwrap_err().detail,
            "message too large"
        );
    }

    #[test]
    fn only_a_file_read_result_with_bounded_content_may_exceed_the_message_limit() {
        let result = |content: Value| {
            json!({
                "kind": "result", "v": 1, "command_id": "cmd-1",
                "outcome": { "status": "succeeded", "output": {
                    "content_base64": content, "size_bytes": 1, "truncated": false
                } }
            })
            .to_string()
            .into_bytes()
        };
        // 1 MiB of zero bytes, as base64.
        let full = "A".repeat(crate::MAX_FILE_BYTES / 3 * 4) + "AA==";
        let bytes = result(json!(full));
        assert!(bytes.len() > MAX_MESSAGE_BYTES);
        assert!(parse_device_message(&bytes).is_ok());
        for bad in [json!(full.clone() + "AAAA"), json!("a b="), json!(1)] {
            assert_eq!(
                parse_device_message(&result(bad)).unwrap_err().code,
                FailureCode::InvalidCommand
            );
        }
        // Any other large output is refused.
        let other = json!({
            "kind": "result", "v": 1, "command_id": "cmd-1",
            "outcome": { "status": "succeeded", "output": { "text": "x".repeat(MAX_MESSAGE_BYTES) } }
        });
        assert!(parse_device_message(other.to_string().as_bytes()).is_err());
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

    fn capture_result(output: Value) -> Vec<u8> {
        json!({
            "kind": "result",
            "v": 1,
            "command_id": "cmd-1",
            "outcome": { "status": "succeeded", "output": output }
        })
        .to_string()
        .into_bytes()
    }

    #[test]
    fn a_capture_output_carries_both_its_id_and_a_bounded_image() {
        let image = |mime: &str, data: &str| json!({ "mime": mime, "data_base64": data });
        let ok = |out: Value| parse_device_message(&capture_result(out));
        assert!(
            ok(json!({ "capture_id": "cap-1", "image": image("image/png", "iVBORw==") })).is_ok()
        );
        assert!(ok(json!({ "capture_id": "cap-1", "image": image("image/jpeg", "/9j/") })).is_ok());
        // Output without a capture is opaque.
        assert!(ok(json!({ "displays": [] })).is_ok());
        for bad in [
            json!({ "image": image("image/png", "iVBORw==") }),
            json!({ "capture_id": "cap-1" }),
            json!({ "capture_id": "cap 1", "image": image("image/png", "iVBORw==") }),
            json!({ "capture_id": 7, "image": image("image/png", "iVBORw==") }),
            json!({ "capture_id": "cap-1", "image": image("image/gif", "iVBORw==") }),
            json!({ "capture_id": "cap-1", "image": image("image/png", "") }),
            json!({ "capture_id": "cap-1", "image": image("image/png", "iVBORw") }),
            json!({ "capture_id": "cap-1", "image": image("image/png", "iVBORw=x") }),
            json!({ "capture_id": "cap-1", "image": image("image/png", "iVBORx==") }),
            json!({ "capture_id": "cap-1", "image": image("image/png", "iVBOR===") }),
            json!({ "capture_id": "cap-1", "image": { "mime": "image/png", "data_base64": "iVBORw==", "x": 1 } }),
        ] {
            let err = ok(bad.clone()).unwrap_err();
            assert_eq!(err.code, FailureCode::InvalidCommand, "{bad}");
        }
    }

    #[test]
    fn strict_base64_lengths() {
        assert_eq!(strict_base64_len("TWFu"), Some(3));
        assert_eq!(strict_base64_len("TWE="), Some(2));
        assert_eq!(strict_base64_len("TQ=="), Some(1));
        assert_eq!(strict_base64_len("TR=="), None);
        assert_eq!(strict_base64_len("TWF="), None);
        assert_eq!(strict_base64_len("TW-u"), None);
        assert_eq!(strict_base64_len("T==="), None);
        assert_eq!(strict_base64_len("=TWE"), None);
        // Line breaks, as MIME base64 has them, are not the strict encoding.
        assert_eq!(
            strict_base64_len(
                "TWFu
TWFu"
            ),
            None
        );
        assert_eq!(
            strict_base64_len(
                "TWFu
TWE="
            ),
            None
        );
        assert_eq!(
            strict_base64_len(
                "TWFuTWFu
"
            ),
            None
        );
    }
}
