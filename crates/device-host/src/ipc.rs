//! The private IPC contract between the desktop host and the broker: one JSON object per
//! line on the broker's stdin and stdout, each with a `type` field.
//!
//! The host's messages are read strictly: a line over [`MAX_LINE_BYTES`], anything that is
//! not one JSON object, an unknown `type`, a missing, repeated or unknown member, or a
//! value out of its bounds is an [`IpcError`], and the broker answers it with an `error`
//! and ends. Error messages are fixed text and never echo what was read, so a relay key
//! sent in a malformed line is not repeated back.

use crate::relay::pin::{parse_pins, CertificatePin};
use dewee_desktop_control::{ApprovalPreview, ElementTarget, TakeoverSupport};
use dewee_device_broker::MAX_FOLDER_PATH_BYTES;
use dewee_device_protocol::{
    strict, ActionName, AgentId, ApprovalId, DeviceId, GrantId, Mode, RequestId, ResourceRef,
};
use dewee_relay_url::RelayUrl;
use serde::de::IgnoredAny;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::fmt;
use std::io::{self, BufRead, Read};
use std::path::PathBuf;
use zeroize::Zeroizing;

/// The longest line either side sends, in bytes, without its line break.
pub const MAX_LINE_BYTES: usize = 64 * 1024;
/// The longest `build` name, which also names the secure-store service.
pub const MAX_BUILD_CHARS: usize = 128;
/// The longest `ws_url`.
pub const MAX_WS_URL_BYTES: usize = 2048;
/// The longest relay key.
pub const MAX_RELAY_KEY_BYTES: usize = 4096;
/// The longest `data_dir`, in bytes.
pub const MAX_DATA_DIR_BYTES: usize = 4096;

/// Why a host line was refused. Each one ends the broker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IpcError {
    /// The line is longer than [`MAX_LINE_BYTES`].
    LineTooLong,
    /// The line is not one JSON object of a known shape, or a value is out of bounds.
    Malformed,
    /// The `type` names no host message.
    UnknownType,
    /// Reading stdin failed.
    Read,
}

impl IpcError {
    /// The error code and the fixed message the broker answers with.
    pub fn reply(self) -> BrokerMessage {
        let (code, message) = match self {
            Self::LineTooLong => (ErrorCode::LineTooLong, "line too long"),
            Self::Malformed => (ErrorCode::Malformed, "malformed message"),
            Self::UnknownType => (ErrorCode::UnknownType, "unknown message type"),
            Self::Read => (ErrorCode::Malformed, "input could not be read"),
        };
        BrokerMessage::error(code, message)
    }
}

impl fmt::Display for IpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::LineTooLong => "line too long",
            Self::Malformed => "malformed message",
            Self::UnknownType => "unknown message type",
            Self::Read => "input could not be read",
        })
    }
}

impl std::error::Error for IpcError {}

/// Reads one line of at most [`MAX_LINE_BYTES`] (not counting its `\n` or `\r\n`), never
/// buffering more than one byte past the limit. `Ok(None)` at the end of input. A last
/// line without a line break is still a line.
pub fn read_line(input: &mut impl BufRead) -> Result<Option<Vec<u8>>, IpcError> {
    let mut line = Vec::new();
    // The limit, its line break (up to two bytes) and one byte to tell an over-long line.
    let cap = (MAX_LINE_BYTES + 3) as u64;
    let read = input
        .by_ref()
        .take(cap)
        .read_until(b'\n', &mut line)
        .map_err(|_| IpcError::Read)?;
    if read == 0 {
        return Ok(None);
    }
    let ended = line.last() == Some(&b'\n');
    if ended {
        line.pop();
        if line.last() == Some(&b'\r') {
            line.pop();
        }
    }
    if line.len() > MAX_LINE_BYTES || (!ended && read as u64 == cap) {
        return Err(IpcError::LineTooLong);
    }
    Ok(Some(line))
}

/// A relay key: the short-lived ticket with which the broker opens the Gateway socket. It
/// is never logged or echoed: it has no `Display`, its `Debug` shows nothing of it, and it
/// is cleared from memory when dropped.
#[derive(Clone, PartialEq, Eq)]
pub struct RelayKey(Zeroizing<String>);

impl RelayKey {
    /// The key itself, for the relay to present.
    pub fn secret(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for RelayKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("RelayKey(..)")
    }
}

/// `hello`: the first message, once.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hello {
    /// This build's identifier, such as `app.dewee.desktop.beta`: 1 to
    /// [`MAX_BUILD_CHARS`] ASCII letters, digits, `.`, `-` or `_`. It also names the
    /// secure-store service that holds this build's install key.
    pub build: String,
    /// The host's OS, `macos`, `linux` or `windows`; it must be the broker's own.
    pub platform: String,
    /// An absolute directory the broker keeps its grant journal in, created if missing.
    pub data_dir: PathBuf,
    /// The server switch: the open workspace's capabilities report Computer Use `on`.
    pub server_switch_on: bool,
    /// The person opted in to Computer Use on this device.
    pub device_opt_in: bool,
}

/// `connect`: where and how the relay attaches.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Connect {
    /// The Gateway socket: `wss://`, or `ws://` to this machine's loopback only
    /// ([`RelayUrl`]).
    pub ws_url: String,
    /// The relay key the host fetched for this installation.
    pub relay_key: RelayKey,
    /// This installation's enrolled id.
    pub device_id: DeviceId,
    /// The pins of `ws_url`'s server; empty when it has none.
    pub pins: Vec<CertificatePin>,
}

/// The person's answer in the native consent prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Answer {
    /// Grant what was asked.
    Allow,
    /// Refuse it.
    Deny,
}

/// `consent`: the answer to a `consent_request`.
#[derive(Clone, PartialEq, Eq)]
pub struct ConsentAnswer {
    /// The request answered.
    pub request_id: RequestId,
    /// Allow or deny.
    pub answer: Answer,
    /// The grant's lifetime in seconds, when the person chose one.
    pub lifetime_s: Option<u64>,
    /// The absolute path of the folder the person picked in the native folder dialog, for
    /// a request naming `folder:pick`. It stays on this device, and `Debug` never prints it.
    pub folder_path: Option<String>,
}

impl fmt::Debug for ConsentAnswer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConsentAnswer")
            .field("request_id", &self.request_id)
            .field("answer", &self.answer)
            .field("lifetime_s", &self.lifetime_s)
            .field(
                "folder_path",
                &self
                    .folder_path
                    .as_ref()
                    .map(|_| format_args!("[redacted]")),
            )
            .finish()
    }
}

/// `approval`: the answer to an `approval_request`. Closing the prompt is a deny.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalAnswer {
    /// The approval answered.
    pub approval_id: ApprovalId,
    /// Allow or deny.
    pub answer: Answer,
}

/// A message from the host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostMessage {
    /// Starts the broker for this build.
    Hello(Hello),
    /// Asks for the install public key.
    PublicKey,
    /// Hands the relay its socket, key and device id.
    Connect(Connect),
    /// The person's consent answer.
    Consent(ConsentAnswer),
    /// The person's answer in the approval prompt.
    Approval(ApprovalAnswer),
    /// The host's access indicator is on screen with these words; or it is not on screen. No
    /// command runs until it shows the access that is live.
    Indicator(Option<ShownAccess>),
    /// The person pressed stop; `scope` is `all`.
    Stop,
    /// The person stopped one grant; `scope` is `grant`.
    StopGrant(GrantId),
    /// The person paused.
    Pause,
    /// The person resumed.
    Resume,
    /// A prompt of the host's own, for another broker's request, is on screen (`true`) or
    /// gone (`false`). While it is, no input is pressed or moved: the prompt is the
    /// person's alone to answer.
    Hold(bool),
    /// The pins of the server the last `connect` named changed.
    Pins(Vec<CertificatePin>),
    /// Ends the broker.
    Shutdown,
}

#[derive(Deserialize)]
struct Tag {
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {
    #[serde(rename = "type")]
    _kind: IgnoredAny,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HoldWire {
    #[serde(rename = "type")]
    _kind: IgnoredAny,
    on: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HelloWire {
    #[serde(rename = "type")]
    _kind: IgnoredAny,
    build: String,
    platform: String,
    data_dir: String,
    server_switch_on: bool,
    device_opt_in: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConnectWire {
    #[serde(rename = "type")]
    _kind: IgnoredAny,
    ws_url: String,
    relay_key: Zeroizing<String>,
    device_id: DeviceId,
    #[serde(default)]
    pins: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PinsWire {
    #[serde(rename = "type")]
    _kind: IgnoredAny,
    pins: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConsentWire {
    #[serde(rename = "type")]
    _kind: IgnoredAny,
    request_id: RequestId,
    answer: Answer,
    #[serde(default)]
    lifetime_s: Option<u64>,
    #[serde(default)]
    folder_path: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ApprovalWire {
    #[serde(rename = "type")]
    _kind: IgnoredAny,
    approval_id: ApprovalId,
    answer: Answer,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IndicatorWire {
    #[serde(rename = "type")]
    _kind: IgnoredAny,
    /// All three left out when the indicator is not on screen.
    #[serde(default)]
    grant_id: Option<GrantId>,
    #[serde(default)]
    live_grants: Option<usize>,
    #[serde(default)]
    live_agents: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum StopScope {
    All,
    Grant,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StopWire {
    #[serde(rename = "type")]
    _kind: IgnoredAny,
    scope: StopScope,
    /// The grant to stop, with `scope` `grant` alone.
    #[serde(default)]
    grant_id: Option<GrantId>,
}

fn body<T: serde::de::DeserializeOwned>(line: &[u8]) -> Result<T, IpcError> {
    strict::from_slice(line).map_err(|_| IpcError::Malformed)
}

fn valid_build(build: &str) -> bool {
    (1..=MAX_BUILD_CHARS).contains(&build.len())
        && build
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

/// Parses one host line. The `type` is read first, then the whole line as that message,
/// refusing unknown and repeated members.
pub fn parse_host_message(line: &[u8]) -> Result<HostMessage, IpcError> {
    if line.len() > MAX_LINE_BYTES {
        return Err(IpcError::LineTooLong);
    }
    let tag: Tag = body(line)?;
    match tag.kind.as_str() {
        "hello" => {
            let w: HelloWire = body(line)?;
            let data_dir = PathBuf::from(&w.data_dir);
            if !valid_build(&w.build)
                || !matches!(w.platform.as_str(), "macos" | "linux" | "windows")
                || w.data_dir.is_empty()
                || w.data_dir.len() > MAX_DATA_DIR_BYTES
                || w.data_dir.contains('\0')
                || !data_dir.is_absolute()
            {
                return Err(IpcError::Malformed);
            }
            Ok(HostMessage::Hello(Hello {
                build: w.build,
                platform: w.platform,
                data_dir,
                server_switch_on: w.server_switch_on,
                device_opt_in: w.device_opt_in,
            }))
        }
        "public_key" => body::<Empty>(line).map(|_| HostMessage::PublicKey),
        "hold" => body::<HoldWire>(line).map(|w| HostMessage::Hold(w.on)),
        "connect" => {
            let w: ConnectWire = body(line)?;
            let url_ok = w.ws_url.len() <= MAX_WS_URL_BYTES && RelayUrl::parse(&w.ws_url).is_some();
            let key_ok = (1..=MAX_RELAY_KEY_BYTES).contains(&w.relay_key.len())
                && w.relay_key.bytes().all(|b| b.is_ascii_graphic());
            if !url_ok || !key_ok {
                return Err(IpcError::Malformed);
            }
            Ok(HostMessage::Connect(Connect {
                ws_url: w.ws_url,
                relay_key: RelayKey(w.relay_key),
                device_id: w.device_id,
                pins: parse_pins(&w.pins).ok_or(IpcError::Malformed)?,
            }))
        }
        "consent" => {
            let w: ConsentWire = body(line)?;
            let path_ok = w.folder_path.as_deref().map_or(true, |p| {
                !p.is_empty()
                    && p.len() <= MAX_FOLDER_PATH_BYTES
                    && !p.chars().any(char::is_control)
            });
            if !path_ok {
                return Err(IpcError::Malformed);
            }
            Ok(HostMessage::Consent(ConsentAnswer {
                request_id: w.request_id,
                answer: w.answer,
                lifetime_s: w.lifetime_s,
                folder_path: w.folder_path,
            }))
        }
        "approval" => body::<ApprovalWire>(line).map(|w| {
            HostMessage::Approval(ApprovalAnswer {
                approval_id: w.approval_id,
                answer: w.answer,
            })
        }),
        "indicator" => {
            let w = body::<IndicatorWire>(line)?;
            match (w.grant_id, w.live_grants, w.live_agents) {
                (Some(grant_id), Some(live_grants), Some(live_agents)) => {
                    Ok(HostMessage::Indicator(Some(ShownAccess {
                        grant_id,
                        live_grants,
                        live_agents,
                    })))
                }
                (None, None, None) => Ok(HostMessage::Indicator(None)),
                _ => Err(IpcError::Malformed),
            }
        }
        "stop" => {
            let w: StopWire = body(line)?;
            match (w.scope, w.grant_id) {
                (StopScope::All, None) => Ok(HostMessage::Stop),
                (StopScope::Grant, Some(grant_id)) => Ok(HostMessage::StopGrant(grant_id)),
                _ => Err(IpcError::Malformed),
            }
        }
        "pause" => body::<Empty>(line).map(|_| HostMessage::Pause),
        "pins" => {
            let w: PinsWire = body(line)?;
            parse_pins(&w.pins)
                .map(HostMessage::Pins)
                .ok_or(IpcError::Malformed)
        }
        "resume" => body::<Empty>(line).map(|_| HostMessage::Resume),
        "shutdown" => body::<Empty>(line).map(|_| HostMessage::Shutdown),
        _ => Err(IpcError::UnknownType),
    }
}

/// The relay's connection to the Gateway, as the host shows it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayState {
    /// Opening the socket or attaching.
    Connecting,
    /// Attached; commands can arrive.
    Attached,
    /// Not connected.
    Offline,
}

impl RelayState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Connecting => "connecting",
            Self::Attached => "attached",
            Self::Offline => "offline",
        }
    }
}

/// The grant the host shows as active: the strongest live one (control before observe before
/// a folder), and how many are live beside it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveGrant {
    /// The grant.
    pub grant_id: GrantId,
    /// The agent it is for.
    pub agent_id: AgentId,
    /// The agent's name in the request the person approved: untrusted, bounded by
    /// [`dewee_desktop_control::parse_grant_request`]. `None` when it is not known.
    pub agent_name: Option<String>,
    /// Its mode.
    pub mode: Mode,
    /// Its resource.
    pub resource: ResourceRef,
    /// Its actions.
    pub actions: Vec<ActionName>,
    /// When it expires, Unix milliseconds on the broker's clock.
    pub expires_at_ms: u64,
    /// How many grants are live, this one included.
    pub live_grants: usize,
    /// How many agents hold them, this one's included.
    pub live_agents: usize,
}

/// What the host's access indicator says: the active grant it describes and how many it
/// counts, as the `state` it was drawn for named them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShownAccess {
    /// [`ActiveGrant::grant_id`].
    pub grant_id: GrantId,
    /// [`ActiveGrant::live_grants`].
    pub live_grants: usize,
    /// [`ActiveGrant::live_agents`].
    pub live_agents: usize,
}

impl ShownAccess {
    /// Whether these words tell the person of `active`. Words that count more than is still
    /// live hide nothing.
    pub fn tells_of(&self, active: &ActiveGrant) -> bool {
        self.grant_id == active.grant_id
            && self.live_grants >= active.live_grants
            && self.live_agents >= active.live_agents
    }
}

/// `state`: where the broker stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StateReport {
    /// The relay's connection.
    pub relay: RelayState,
    /// The person stopped the device; only `resume` starts it again, under new consent.
    pub stopped: bool,
    /// The device lane is paused, by the person or because they took over the mouse or
    /// keyboard; `resume` continues.
    pub paused: bool,
    /// Who paused it, when that is known.
    pub paused_by: Option<PausedBy>,
    /// The active grant, if any.
    pub active_grant: Option<ActiveGrant>,
    /// Every live grant, strongest first, at most [`MAX_LISTED_GRANTS`].
    pub grants: Vec<LiveGrant>,
    /// Why the relay refused to connect, while it is not connected.
    pub relay_refusal: Option<RelayRefusal>,
}

/// The most grants a `state` lists.
pub const MAX_LISTED_GRANTS: usize = 32;

/// The most bytes of listed grants one `state` carries, so it stays within the line limit
/// whatever their names hold; the weakest beyond it are left out.
const MAX_LISTED_BYTES: usize = MAX_LINE_BYTES / 2;

/// Who paused the device.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PausedBy {
    /// The person's `pause`.
    Person,
    /// The person used the mouse or keyboard while the agent had it.
    Takeover,
}

impl PausedBy {
    fn as_str(self) -> &'static str {
        match self {
            Self::Person => "person",
            Self::Takeover => "takeover",
        }
    }
}

/// Why the relay refused to connect.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayRefusal {
    /// The server's certificate did not match its pins.
    CertificatePin,
}

impl RelayRefusal {
    fn as_str(self) -> &'static str {
        match self {
            Self::CertificatePin => "certificate_pin",
        }
    }
}

/// One live grant, as the host lists it. Its members are as in [`ActiveGrant`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveGrant {
    /// The grant.
    pub grant_id: GrantId,
    /// The agent it is for.
    pub agent_id: AgentId,
    /// The agent's name in the request the person approved: untrusted. `None` when it is
    /// not known.
    pub agent_name: Option<String>,
    /// Its mode.
    pub mode: Mode,
    /// Its resource.
    pub resource: ResourceRef,
    /// Its actions.
    pub actions: Vec<ActionName>,
    /// When it expires, Unix milliseconds on the broker's clock.
    pub expires_at_ms: u64,
}

impl LiveGrant {
    fn to_value(&self) -> Value {
        let mut grant = json!({
            "grant_id": self.grant_id,
            "agent_id": self.agent_id,
            "mode": self.mode,
            "resource": self.resource,
            "actions": self.actions,
            "expires_at_ms": self.expires_at_ms,
        });
        if let Some(name) = &self.agent_name {
            grant["agent_name"] = json!(name);
        }
        grant
    }
}

/// `consent_request`: what the native consent prompt shows. `reason` is the agent's own
/// words, untrusted, and is shown as plain text apart from the trusted fields.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConsentRequest {
    /// The pending request; the answer names it.
    pub request_id: RequestId,
    /// The agent's name as the Gateway knows it.
    pub agent_name: String,
    /// The agent's explanation, if any.
    pub reason: Option<String>,
    /// Requested access and presence.
    pub mode: Mode,
    /// Requested resource.
    pub resource: ResourceRef,
    /// Requested actions.
    pub actions: Vec<ActionName>,
    /// For a request naming a folder picked before, its name as the person saw it when
    /// they picked it. Never its path.
    pub folder_label: Option<String>,
    /// Whether the provider notices the person using the mouse or keyboard, so the prompt
    /// promises a pause only where there is one.
    pub takeover: TakeoverSupport,
}

/// The wire name of what the provider can tell about the person's own input.
fn takeover_name(takeover: TakeoverSupport) -> &'static str {
    match takeover {
        TakeoverSupport::Reliable => "reliable",
        TakeoverSupport::BestEffort => "best_effort",
        TakeoverSupport::None => "none",
    }
}

/// `approval_request`: what the native approval prompt shows for one command. Every
/// field is the Gateway's and checked; the folder's name is this device's own. A write
/// shows where it goes, how, how much, and the start of its content when that is text:
/// the agent's untrusted words, which the prompt shows escaped, apart from the rest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalPrompt {
    /// The approval; the answer names it.
    pub approval_id: ApprovalId,
    /// The agent's name as the Gateway knows it.
    pub agent_name: String,
    /// The resource the command acts on.
    pub resource: ResourceRef,
    /// The command's action.
    pub action: ActionName,
    /// For a folder, its name when it was picked.
    pub folder_label: Option<String>,
    /// For a write, its preview as the Gateway sent it.
    pub preview: Option<Box<ApprovalPreview>>,
    /// For an element action, the element's role and name, which this broker read from
    /// the element. The name is the application's untrusted words, which the prompt shows
    /// escaped. Never its value.
    pub target: Option<ElementTarget>,
    /// How long the prompt waits for the person before the request expires unanswered.
    pub wait_ms: u64,
}

/// `activity`: a command reached the provider.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Activity {
    /// The command.
    pub command_id: String,
    /// Its action.
    pub action: ActionName,
    /// When it ran, Unix milliseconds on the broker's clock.
    pub at_ms: u64,
}

/// The stable codes of `error`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorCode {
    /// A host line that is not a valid message. The broker ends.
    Malformed,
    /// A host message of an unknown type. The broker ends.
    UnknownType,
    /// A host line over the limit. The broker ends.
    LineTooLong,
    /// A message out of order: anything before `hello`, or a second `hello`. The broker
    /// ends.
    Unexpected,
    /// This OS has no provider, or `hello` named another OS. The broker ends.
    UnsupportedPlatform,
    /// This build is not a beta against a non-production issuer, or the server switch or
    /// the device opt-in is off in `hello`. The broker ends without starting anything.
    CapabilityOff,
    /// The grant journal could not be opened or written.
    StateUnavailable,
    /// The desktop provider could not start. The broker ends.
    ProviderUnavailable,
    /// The virtual session's X server or bus is not installed or did not start. The broker
    /// ends.
    VirtualDisplayUnavailable,
    /// The OS secure store failed, or holds an install key the broker cannot read.
    SecureStore,
    /// A consent answer for no pending request.
    UnknownRequest,
    /// The consent could not be recorded, or its lifetime is out of bounds.
    ConsentFailed,
    /// The device is stopped; resume first.
    Stopped,
}

impl ErrorCode {
    /// The wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Malformed => "malformed",
            Self::UnknownType => "unknown_type",
            Self::LineTooLong => "line_too_long",
            Self::Unexpected => "unexpected",
            Self::UnsupportedPlatform => "unsupported_platform",
            Self::CapabilityOff => "capability_off",
            Self::StateUnavailable => "state_unavailable",
            Self::ProviderUnavailable => "provider_unavailable",
            Self::VirtualDisplayUnavailable => "virtual_display_unavailable",
            Self::SecureStore => "secure_store",
            Self::UnknownRequest => "unknown_request",
            Self::ConsentFailed => "consent_failed",
            Self::Stopped => "stopped",
        }
    }
}

/// Why something the person approved did not take effect (`grant_failed`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GrantFailure {
    /// The person allowed a request, but the Gateway refused to create the grant, or the
    /// grant it created does not match the consent or was refused by the grant store. No
    /// command runs under it; the host can offer to ask again.
    GrantNotCreated,
    /// The Gateway reported a lease generation lower than the device's own, which the
    /// grant store refused: grants at the Gateway's generation do not run until the
    /// person approves access again.
    LeaseBehind,
}

impl GrantFailure {
    /// The wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::GrantNotCreated => "grant_not_created",
            Self::LeaseBehind => "lease_behind",
        }
    }
}

/// A message to the host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BrokerMessage {
    /// The broker is running this provider, which supports `actions`.
    Ready {
        /// This broker's version.
        broker_version: String,
        /// The provider's actions, by wire name.
        actions: Vec<String>,
        /// Whether windows can be read in this session. Where they cannot (Wayland), the
        /// host cannot tell what covers its indicator either.
        reads_windows: bool,
    },
    /// The install public key, `ed25519:` and standard padded base64.
    PublicKey {
        /// The key.
        key: String,
    },
    /// Where the broker stands.
    State(StateReport),
    /// Ask the person.
    ConsentRequest(ConsentRequest),
    /// An approval request the native approval prompt shows.
    ApprovalRequest(ApprovalPrompt),
    /// The consent prompt for this request closes unanswered: the workspace policy changed,
    /// and the Gateway forgot the request. Any answer to it is ignored.
    ConsentClosed(RequestId),
    /// The approval prompt for this request closes unanswered: the Gateway withdrew it, or
    /// the socket it came on dropped. Any answer to it is ignored.
    ApprovalClosed(ApprovalId),
    /// A command ran.
    Activity(Activity),
    /// The relay key expired or the socket closed; the host fetches a new one.
    NeedTicket,
    /// `hold` was applied: no input runs from here on (`true`), or it may again.
    Held {
        /// What `hold` said.
        on: bool,
    },
    /// An approval did not take effect. `request_id` names the consent request the
    /// person answered, when the failure belongs to one.
    GrantFailed {
        /// The answered consent request, for `grant_not_created`.
        request_id: Option<RequestId>,
        /// Why.
        code: GrantFailure,
    },
    /// Something failed. The message is fixed text and carries no secret.
    Error {
        /// The stable code.
        code: ErrorCode,
        /// A fixed description.
        message: &'static str,
    },
}

impl BrokerMessage {
    /// An `error`.
    pub fn error(code: ErrorCode, message: &'static str) -> Self {
        Self::Error { code, message }
    }

    fn typed(kind: &str, mut body: Map<String, Value>) -> Value {
        body.insert("type".into(), Value::String(kind.into()));
        Value::Object(body)
    }

    /// The message as a JSON value.
    pub fn to_value(&self) -> Value {
        let object = |v: Value| match v {
            Value::Object(m) => m,
            _ => Map::new(),
        };
        match self {
            Self::Ready {
                broker_version,
                actions,
                reads_windows,
            } => Self::typed(
                "ready",
                object(json!({
                    "broker_version": broker_version,
                    "actions": actions,
                    "reads_windows": reads_windows,
                })),
            ),
            Self::PublicKey { key } => Self::typed("public_key", object(json!({ "key": key }))),
            Self::State(s) => {
                let mut body = object(json!({
                    "relay": s.relay.as_str(),
                    "stopped": s.stopped,
                    "paused": s.paused,
                }));
                if let Some(g) = &s.active_grant {
                    let mut grant = json!({
                        "grant_id": g.grant_id,
                        "agent_id": g.agent_id,
                        "mode": g.mode,
                        "resource": g.resource,
                        "actions": g.actions,
                        "expires_at_ms": g.expires_at_ms,
                        "live_grants": g.live_grants,
                        "live_agents": g.live_agents,
                    });
                    if let Some(name) = &g.agent_name {
                        grant["agent_name"] = json!(name);
                    }
                    body.insert("active_grant".into(), grant);
                }
                if let Some(by) = s.paused_by {
                    body.insert("paused_by".into(), by.as_str().into());
                }
                let mut bytes = 0;
                let grants: Vec<Value> = s
                    .grants
                    .iter()
                    .map(LiveGrant::to_value)
                    .take_while(|grant| {
                        bytes += grant.to_string().len();
                        bytes <= MAX_LISTED_BYTES
                    })
                    .collect();
                if !grants.is_empty() {
                    body.insert("grants".into(), grants.into());
                }
                if let Some(refusal) = s.relay_refusal {
                    body.insert("relay_refusal".into(), refusal.as_str().into());
                }
                Self::typed("state", body)
            }
            Self::ConsentRequest(c) => {
                let mut body = object(json!({
                    "request_id": c.request_id,
                    "agent_name": c.agent_name,
                    "mode": c.mode,
                    "resource": c.resource,
                    "actions": c.actions,
                    "takeover": takeover_name(c.takeover),
                }));
                if let Some(reason) = &c.reason {
                    body.insert("reason".into(), Value::String(reason.clone()));
                }
                if let Some(label) = &c.folder_label {
                    body.insert("folder_label".into(), Value::String(label.clone()));
                }
                Self::typed("consent_request", body)
            }
            Self::ApprovalRequest(a) => {
                let mut body = object(json!({
                    "approval_id": a.approval_id,
                    "agent_name": a.agent_name,
                    "resource": a.resource,
                    "action": a.action,
                    "wait_ms": a.wait_ms,
                }));
                if let Some(label) = &a.folder_label {
                    body.insert("folder_label".into(), Value::String(label.clone()));
                }
                if let Some(preview) = &a.preview {
                    body.insert("preview".into(), json!(preview));
                }
                if let Some(target) = &a.target {
                    body.insert(
                        "target".into(),
                        json!({"role": target.role.as_str(), "name": target.name}),
                    );
                }
                Self::typed("approval_request", body)
            }
            Self::ConsentClosed(id) => {
                Self::typed("consent_closed", object(json!({ "request_id": id })))
            }
            Self::ApprovalClosed(id) => {
                Self::typed("approval_closed", object(json!({ "approval_id": id })))
            }
            Self::Activity(a) => Self::typed(
                "activity",
                object(json!({
                    "command_id": a.command_id,
                    "action": a.action,
                    "at_ms": a.at_ms,
                })),
            ),
            Self::NeedTicket => Self::typed("need_ticket", Map::new()),
            Self::Held { on } => Self::typed("held", object(json!({ "on": on }))),
            Self::GrantFailed { request_id, code } => {
                let mut body = object(json!({ "code": code.as_str() }));
                if let Some(id) = request_id {
                    body.insert("request_id".into(), Value::String(id.as_str().to_owned()));
                }
                Self::typed("grant_failed", body)
            }
            Self::Error { code, message } => Self::typed(
                "error",
                object(json!({ "code": code.as_str(), "message": message })),
            ),
        }
    }

    /// The message as one line, with its `\n`.
    pub fn to_line(&self) -> String {
        let mut line = self.to_value().to_string();
        line.push('\n');
        line
    }
}

/// Writes `message` as one line and flushes it. A line over [`MAX_LINE_BYTES`] is never
/// written: it fails with [`io::ErrorKind::InvalidData`], and the broker ends. Every
/// text a message carries from the Gateway is bounded when it is read (an agent's name and
/// reason by [`dewee_desktop_control::parse_grant_request`]), so this does not happen.
pub fn write_message(out: &mut impl io::Write, message: &BrokerMessage) -> io::Result<()> {
    let line = message.to_line();
    if line.len() - 1 > MAX_LINE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "message over the line limit",
        ));
    }
    out.write_all(line.as_bytes())?;
    out.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use dewee_desktop_control::ElementRole;
    use dewee_device_protocol::{Access, Presence};
    use std::io::Cursor;

    fn parse(v: Value) -> Result<HostMessage, IpcError> {
        parse_host_message(v.to_string().as_bytes())
    }

    fn hello() -> Value {
        let dir = std::env::temp_dir();
        json!({
            "type": "hello",
            "build": "app.dewee.desktop.beta",
            "platform": "linux",
            "data_dir": dir.to_str().unwrap(),
            "server_switch_on": true,
            "device_opt_in": true,
        })
    }

    fn connect() -> Value {
        json!({
            "type": "connect",
            "ws_url": "wss://gateway.example/ws",
            "relay_key": "rk-secret-value",
            "device_id": "dev-1",
        })
    }

    fn with(mut v: Value, key: &str, value: Value) -> Value {
        v[key] = value;
        v
    }

    fn without(mut v: Value, key: &str) -> Value {
        v.as_object_mut().unwrap().remove(key);
        v
    }

    #[test]
    fn every_host_message_parses() {
        let HostMessage::Hello(h) = parse(hello()).unwrap() else {
            panic!("hello")
        };
        assert_eq!(h.build, "app.dewee.desktop.beta");
        assert_eq!(h.platform, "linux");
        assert!(h.server_switch_on && h.device_opt_in);

        assert_eq!(
            parse(json!({"type": "public_key"})).unwrap(),
            HostMessage::PublicKey
        );
        let HostMessage::Connect(c) = parse(connect()).unwrap() else {
            panic!("connect")
        };
        assert_eq!(c.ws_url, "wss://gateway.example/ws");
        assert_eq!(c.relay_key.secret(), "rk-secret-value");
        assert_eq!(c.device_id.as_str(), "dev-1");
        // A self-hosted Gateway in development: plain `ws://` to the loopback only.
        for url in [
            "ws://localhost:18790/ws",
            "ws://127.0.0.1:18790/ws",
            "ws://[::1]:18790/ws",
        ] {
            let HostMessage::Connect(c) = parse(with(connect(), "ws_url", json!(url))).unwrap()
            else {
                panic!("{url}")
            };
            assert_eq!(c.ws_url, url);
        }

        let consent =
            json!({"type": "consent", "request_id": "req-1", "answer": "allow", "lifetime_s": 600});
        assert_eq!(
            parse(consent).unwrap(),
            HostMessage::Consent(ConsentAnswer {
                request_id: RequestId::new("req-1").unwrap(),
                answer: Answer::Allow,
                lifetime_s: Some(600),
                folder_path: None,
            })
        );
        let deny = json!({"type": "consent", "request_id": "req-1", "answer": "deny"});
        let HostMessage::Consent(d) = parse(deny).unwrap() else {
            panic!("consent")
        };
        assert_eq!((d.answer, d.lifetime_s), (Answer::Deny, None));
        let picked = json!({"type": "consent", "request_id": "req-1", "answer": "allow",
            "folder_path": "/home/someone/Báo cáo"});
        let HostMessage::Consent(p) = parse(picked).unwrap() else {
            panic!("consent")
        };
        assert_eq!(p.folder_path.as_deref(), Some("/home/someone/Báo cáo"));
        // The picked path is never printed.
        assert!(!format!("{p:?}").contains("someone"), "{p:?}");

        assert_eq!(
            parse(json!({"type": "approval", "approval_id": "apr-1", "answer": "allow"})).unwrap(),
            HostMessage::Approval(ApprovalAnswer {
                approval_id: ApprovalId::new("apr-1").unwrap(),
                answer: Answer::Allow,
            })
        );
        assert_eq!(
            parse(
                json!({"type": "indicator", "grant_id": "g-1", "live_grants": 2, "live_agents": 1})
            )
            .unwrap(),
            HostMessage::Indicator(Some(ShownAccess {
                grant_id: GrantId::new("g-1").unwrap(),
                live_grants: 2,
                live_agents: 1,
            }))
        );
        for hidden in [
            json!({"type": "indicator"}),
            json!({"type": "indicator", "grant_id": null}),
        ] {
            assert_eq!(parse(hidden).unwrap(), HostMessage::Indicator(None));
        }
        assert_eq!(
            parse(json!({"type": "stop", "scope": "all"})).unwrap(),
            HostMessage::Stop
        );
        assert_eq!(
            parse(json!({"type": "stop", "scope": "grant", "grant_id": "g-1"})).unwrap(),
            HostMessage::StopGrant(GrantId::new("g-1").unwrap())
        );
        assert_eq!(parse(json!({"type": "pause"})).unwrap(), HostMessage::Pause);
        assert_eq!(
            parse(json!({"type": "hold", "on": true})).unwrap(),
            HostMessage::Hold(true)
        );
        assert_eq!(
            parse(json!({"type": "resume"})).unwrap(),
            HostMessage::Resume
        );
        let pin = |byte: u8| {
            format!(
                "sha256/{}",
                base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [byte; 32])
            )
        };
        assert_eq!(
            parse(json!({"type": "pins", "pins": [pin(1), pin(2)]})).unwrap(),
            HostMessage::Pins(vec![CertificatePin([1; 32]), CertificatePin([2; 32])])
        );
        assert_eq!(
            parse(json!({"type": "pins", "pins": []})).unwrap(),
            HostMessage::Pins(Vec::new())
        );
        let HostMessage::Connect(pinned) = parse(with(connect(), "pins", json!([pin(3)]))).unwrap()
        else {
            panic!("connect")
        };
        assert_eq!(pinned.pins, [CertificatePin([3; 32])]);
        for bad in [
            with(connect(), "pins", json!([pin(1), pin(1)])),
            with(connect(), "pins", json!(["sha256/short"])),
            with(connect(), "pins", json!([pin(1), pin(2), pin(3), pin(4)])),
            with(connect(), "pins", json!(pin(1))),
            json!({"type": "pins"}),
            json!({"type": "pins", "pins": ["md5/abc"]}),
            json!({"type": "pause", "extra": 1}),
            json!({"type": "stop", "scope": "grant"}),
            json!({"type": "stop", "scope": "all", "grant_id": "g-1"}),
            json!({"type": "stop", "scope": "agent"}),
        ] {
            assert_eq!(parse(bad.clone()), Err(IpcError::Malformed), "{bad}");
        }
        assert_eq!(
            parse(json!({"type": "shutdown"})).unwrap(),
            HostMessage::Shutdown
        );
    }

    #[test]
    fn malformed_and_unknown_messages_are_refused() {
        let malformed = Err(IpcError::Malformed);
        for bad in [
            json!([]),
            json!("hello"),
            json!({}),
            json!({"type": 7}),
            json!({"type": "public_key", "extra": 1}),
            json!({"type": "resume", "now": true}),
            json!({"type": "hold"}),
            json!({"type": "hold", "on": "yes"}),
            json!({"type": "indicator", "grant_id": ""}),
            json!({"type": "indicator", "grant_id": "g-1"}),
            json!({"type": "indicator", "live_grants": 1, "live_agents": 1}),
            json!({"type": "indicator", "grant_id": "g-1", "live_grants": 1, "live_agents": 1,
                "shown": true}),
            json!({"type": "stop"}),
            json!({"type": "stop", "scope": "agent"}),
            with(hello(), "build", json!("")),
            with(hello(), "build", json!("a b")),
            with(hello(), "build", json!("x".repeat(MAX_BUILD_CHARS + 1))),
            with(hello(), "platform", json!("plan9")),
            with(hello(), "data_dir", json!("relative/dir")),
            with(hello(), "data_dir", json!("")),
            with(hello(), "server_switch_on", json!("yes")),
            without(hello(), "device_opt_in"),
            with(connect(), "ws_url", json!("ws://gateway.example/ws")),
            with(connect(), "ws_url", json!("ws://localhost.example/ws")),
            with(
                connect(),
                "ws_url",
                json!("ws://localhost@gateway.example/ws"),
            ),
            with(connect(), "ws_url", json!("https://gateway.example/ws")),
            with(connect(), "ws_url", json!("wss://")),
            with(connect(), "ws_url", json!("wss://a b")),
            with(connect(), "relay_key", json!("")),
            with(connect(), "relay_key", json!("has space")),
            with(
                connect(),
                "relay_key",
                json!("k".repeat(MAX_RELAY_KEY_BYTES + 1)),
            ),
            with(connect(), "device_id", json!("dev 1")),
            without(connect(), "relay_key"),
            json!({"type": "consent", "request_id": "req-1", "answer": "maybe"}),
            json!({"type": "consent", "request_id": "req-1", "answer": "allow", "lifetime_s": -1}),
            json!({"type": "consent", "answer": "allow"}),
            json!({"type": "approval", "approval_id": "apr 1", "answer": "allow"}),
            json!({"type": "approval", "approval_id": "apr-1", "answer": "allow", "path": "x"}),
            json!({"type": "approval", "approval_id": "apr-1"}),
            json!({"type": "consent", "request_id": "req-1", "answer": "allow", "folder_path": ""}),
            json!({"type": "consent", "request_id": "req-1", "answer": "allow", "folder_path": "/a\nb"}),
            json!({"type": "consent", "request_id": "req-1", "answer": "allow", "folder_path": 1}),
            json!({"type": "consent", "request_id": "req-1", "answer": "allow",
                "folder_path": format!("/{}", "a".repeat(MAX_FOLDER_PATH_BYTES))}),
        ] {
            assert_eq!(parse(bad.clone()), malformed, "{bad}");
        }
        for bad in [
            &b"not json"[..],
            b"{\"type\":\"resume\"} trailing",
            b"{\"type\":\"resume\",\"type\":\"shutdown\"}",
            b"{\"type\":\"consent\",\"request_id\":\"a\",\"request_id\":\"b\",\"answer\":\"deny\"}",
            b"",
        ] {
            assert_eq!(parse_host_message(bad), malformed);
        }
        assert_eq!(parse(json!({"type": "grant"})), Err(IpcError::UnknownType));
        assert_eq!(parse(json!({"type": "Hello"})), Err(IpcError::UnknownType));
    }

    #[test]
    fn the_relay_key_is_never_shown() {
        let HostMessage::Connect(c) = parse(connect()).unwrap() else {
            panic!("connect")
        };
        let shown = format!("{:?} {:?}", c, HostMessage::Connect(c.clone()));
        assert!(!shown.contains("rk-secret-value"), "{shown}");
        assert!(shown.contains("RelayKey(..)"));
        // A malformed line that carries a key gets a fixed message back.
        let bad = with(connect(), "extra", json!(1));
        let err = parse(bad).unwrap_err();
        assert!(!err.reply().to_line().contains("rk-secret-value"));
    }

    #[test]
    fn lines_are_bounded() {
        let ok = format!("{}\n", "a".repeat(MAX_LINE_BYTES));
        let mut input = Cursor::new(ok.into_bytes());
        assert_eq!(
            read_line(&mut input).unwrap().unwrap().len(),
            MAX_LINE_BYTES
        );
        assert_eq!(read_line(&mut input), Ok(None));

        let crlf = format!("{}\r\n", "a".repeat(MAX_LINE_BYTES));
        let mut input = Cursor::new(crlf.into_bytes());
        assert_eq!(
            read_line(&mut input).unwrap().unwrap().len(),
            MAX_LINE_BYTES
        );

        let long = format!("{}\n", "a".repeat(MAX_LINE_BYTES + 1));
        let mut input = Cursor::new(long.into_bytes());
        assert_eq!(read_line(&mut input), Err(IpcError::LineTooLong));

        let endless = vec![b'a'; MAX_LINE_BYTES * 4];
        let mut input = Cursor::new(endless);
        assert_eq!(read_line(&mut input), Err(IpcError::LineTooLong));
        // No more than the limit and its slack was taken from the input.
        assert!(input.position() <= (MAX_LINE_BYTES + 3) as u64);

        let mut input = Cursor::new(b"{\"type\":\"resume\"}\nlast".to_vec());
        assert_eq!(
            read_line(&mut input).unwrap().unwrap(),
            b"{\"type\":\"resume\"}"
        );
        assert_eq!(read_line(&mut input).unwrap().unwrap(), b"last");
        assert_eq!(read_line(&mut input), Ok(None));

        assert_eq!(
            parse_host_message(&vec![b' '; MAX_LINE_BYTES + 1]),
            Err(IpcError::LineTooLong)
        );
    }

    #[test]
    fn no_line_over_the_limit_is_written() {
        let mut out = Vec::new();
        let at_limit = BrokerMessage::PublicKey {
            key: "k".repeat(MAX_LINE_BYTES - r#"{"key":"","type":"public_key"}"#.len()),
        };
        write_message(&mut out, &at_limit).unwrap();
        assert_eq!(out.len(), MAX_LINE_BYTES + 1);
        let mut out = Vec::new();
        let over = BrokerMessage::PublicKey {
            key: "k".repeat(MAX_LINE_BYTES),
        };
        let err = write_message(&mut out, &over).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        assert!(out.is_empty());
    }

    #[test]
    fn every_broker_message_has_its_shape() {
        let mode = Mode {
            access: Access::Control,
            presence: Presence::Foreground,
        };
        let line = |m: BrokerMessage| -> Value {
            let text = m.to_line();
            assert!(text.ends_with('\n') && !text[..text.len() - 1].contains('\n'));
            serde_json::from_str(&text).unwrap()
        };
        assert_eq!(
            line(BrokerMessage::Ready {
                broker_version: "0.0.0".into(),
                actions: vec!["screen.capture".into()],
                reads_windows: true,
            }),
            json!({"type": "ready", "broker_version": "0.0.0", "actions": ["screen.capture"],
                "reads_windows": true})
        );
        assert_eq!(
            line(BrokerMessage::PublicKey {
                key: "ed25519:AAAA".into()
            }),
            json!({"type": "public_key", "key": "ed25519:AAAA"})
        );
        assert_eq!(
            line(BrokerMessage::State(StateReport {
                relay: RelayState::Offline,
                stopped: true,
                paused: false,
                paused_by: None,
                active_grant: None,
                grants: Vec::new(),
                relay_refusal: None,
            })),
            json!({"type": "state", "relay": "offline", "stopped": true, "paused": false})
        );
        assert_eq!(
            line(BrokerMessage::State(StateReport {
                relay: RelayState::Attached,
                stopped: false,
                paused: false,
                paused_by: None,
                grants: Vec::new(),
                relay_refusal: None,
                active_grant: Some(ActiveGrant {
                    grant_id: GrantId::new("g-1").unwrap(),
                    agent_id: AgentId::new("agent-1").unwrap(),
                    agent_name: Some("Research assistant".into()),
                    mode,
                    resource: ResourceRef::new("desktop:dev-1").unwrap(),
                    actions: vec![ActionName::new("screen.capture").unwrap()],
                    expires_at_ms: 9,
                    live_grants: 3,
                    live_agents: 2,
                }),
            })),
            json!({"type": "state", "relay": "attached", "stopped": false, "paused": false,
                "active_grant": {"grant_id": "g-1", "agent_id": "agent-1",
                    "agent_name": "Research assistant",
                    "mode": {"access": "control", "presence": "foreground"},
                    "resource": "desktop:dev-1", "actions": ["screen.capture"],
                    "expires_at_ms": 9, "live_grants": 3, "live_agents": 2}})
        );
        assert_eq!(
            line(BrokerMessage::State(StateReport {
                relay: RelayState::Connecting,
                stopped: false,
                paused: true,
                paused_by: None,
                active_grant: None,
                grants: Vec::new(),
                relay_refusal: None,
            }))["relay"],
            "connecting"
        );
        let grant = |n: usize| LiveGrant {
            grant_id: GrantId::new(format!("g-{n}")).unwrap(),
            agent_id: AgentId::new("agent-1").unwrap(),
            agent_name: None,
            mode,
            resource: ResourceRef::new("desktop:dev-1").unwrap(),
            actions: vec![ActionName::new("screen.capture").unwrap()],
            expires_at_ms: 9,
        };
        let state = |grants, paused_by: Option<PausedBy>, relay_refusal| {
            line(BrokerMessage::State(StateReport {
                relay: RelayState::Offline,
                stopped: false,
                paused: paused_by.is_some(),
                paused_by,
                active_grant: None,
                grants,
                relay_refusal,
            }))
        };
        assert_eq!(
            state(
                vec![grant(1)],
                Some(PausedBy::Takeover),
                Some(RelayRefusal::CertificatePin)
            ),
            json!({"type": "state", "relay": "offline", "stopped": false, "paused": true,
                "paused_by": "takeover", "relay_refusal": "certificate_pin",
                "grants": [{"grant_id": "g-1", "agent_id": "agent-1",
                    "mode": {"access": "control", "presence": "foreground"},
                    "resource": "desktop:dev-1", "actions": ["screen.capture"],
                    "expires_at_ms": 9}]})
        );
        assert_eq!(
            state(Vec::new(), Some(PausedBy::Person), None)["paused_by"],
            "person"
        );
        // Names too long for one line leave the weakest grants out, never the line.
        let long: Vec<LiveGrant> = (0..MAX_LISTED_GRANTS)
            .map(|n| LiveGrant {
                agent_name: Some("x".repeat(4_000)),
                ..grant(n)
            })
            .collect();
        let listed = state(long, None, None);
        let grants = listed["grants"].as_array().unwrap();
        assert!(!grants.is_empty() && grants.len() < MAX_LISTED_GRANTS);
        assert_eq!(grants[0]["grant_id"], "g-0");
        assert!(listed.to_string().len() <= MAX_LINE_BYTES);
        let request = ConsentRequest {
            request_id: RequestId::new("req-1").unwrap(),
            agent_name: "Research assistant".into(),
            reason: Some("Fill in the form".into()),
            mode,
            resource: ResourceRef::new("desktop:dev-1").unwrap(),
            actions: vec![ActionName::new("pointer.click").unwrap()],
            folder_label: None,
            takeover: TakeoverSupport::Reliable,
        };
        assert_eq!(
            line(BrokerMessage::ConsentRequest(request.clone())),
            json!({"type": "consent_request", "request_id": "req-1",
                "agent_name": "Research assistant", "reason": "Fill in the form",
                "mode": {"access": "control", "presence": "foreground"},
                "resource": "desktop:dev-1", "actions": ["pointer.click"],
                "takeover": "reliable"})
        );
        for (takeover, name) in [
            (TakeoverSupport::BestEffort, "best_effort"),
            (TakeoverSupport::None, "none"),
        ] {
            let line = line(BrokerMessage::ConsentRequest(ConsentRequest {
                takeover,
                ..request.clone()
            }));
            assert_eq!(line["takeover"], name);
        }
        let no_reason = line(BrokerMessage::ConsentRequest(ConsentRequest {
            reason: None,
            ..request.clone()
        }));
        assert!(no_reason.get("reason").is_none());
        assert!(no_reason.get("folder_label").is_none());
        let folder = line(BrokerMessage::ConsentRequest(ConsentRequest {
            resource: ResourceRef::new(format!("folder:fld-{}", "a".repeat(26))).unwrap(),
            folder_label: Some("Reports".into()),
            ..request
        }));
        assert_eq!(folder["folder_label"], "Reports");
        let approval = line(BrokerMessage::ApprovalRequest(ApprovalPrompt {
            approval_id: ApprovalId::new("apr-1").unwrap(),
            agent_name: "Research assistant".into(),
            resource: ResourceRef::new(format!("folder:fld-{}", "a".repeat(26))).unwrap(),
            action: ActionName::new("files.write").unwrap(),
            folder_label: Some("Reports".into()),
            preview: Some(Box::new(ApprovalPreview {
                path: Some("notes/draft.md".into()),
                mode: Some(dewee_desktop_control::WriteMode::Create),
                bytes: Some(12),
                truncated: Some(true),
                content_head: Some("Xin chào".into()),
                ..ApprovalPreview::default()
            })),
            target: None,
            wait_ms: 300_000,
        }));
        assert_eq!(
            approval,
            json!({"type": "approval_request", "approval_id": "apr-1",
                "agent_name": "Research assistant",
                "resource": format!("folder:fld-{}", "a".repeat(26)),
                "action": "files.write", "folder_label": "Reports", "wait_ms": 300_000,
                "preview": {"path": "notes/draft.md", "mode": "create", "bytes": 12,
                    "truncated": true, "content_head": "Xin chào"}})
        );
        let element = line(BrokerMessage::ApprovalRequest(ApprovalPrompt {
            approval_id: ApprovalId::new("apr-2").unwrap(),
            agent_name: "Research assistant".into(),
            resource: ResourceRef::new("app:org.editor").unwrap(),
            action: ActionName::new("elements.press").unwrap(),
            folder_label: None,
            preview: None,
            target: Some(ElementTarget {
                role: ElementRole::Button,
                name: "Save".into(),
            }),
            wait_ms: 300_000,
        }));
        assert_eq!(element["target"], json!({"role": "button", "name": "Save"}));
        assert_eq!(
            line(BrokerMessage::ApprovalClosed(
                ApprovalId::new("apr-1").unwrap()
            )),
            json!({"type": "approval_closed", "approval_id": "apr-1"})
        );
        assert_eq!(
            line(BrokerMessage::Activity(Activity {
                command_id: "cmd-1".into(),
                action: ActionName::new("pointer.click").unwrap(),
                at_ms: 5,
            })),
            json!({"type": "activity", "command_id": "cmd-1", "action": "pointer.click", "at_ms": 5})
        );
        assert_eq!(
            line(BrokerMessage::NeedTicket),
            json!({"type": "need_ticket"})
        );
        assert_eq!(
            line(BrokerMessage::Held { on: true }),
            json!({"type": "held", "on": true})
        );
        assert_eq!(
            line(BrokerMessage::GrantFailed {
                request_id: Some(RequestId::new("req-1").unwrap()),
                code: GrantFailure::GrantNotCreated,
            }),
            json!({"type": "grant_failed", "request_id": "req-1", "code": "grant_not_created"})
        );
        assert_eq!(
            line(BrokerMessage::GrantFailed {
                request_id: None,
                code: GrantFailure::LeaseBehind,
            }),
            json!({"type": "grant_failed", "code": "lease_behind"})
        );
        assert_eq!(
            line(IpcError::UnknownType.reply()),
            json!({"type": "error", "code": "unknown_type", "message": "unknown message type"})
        );
        assert_eq!(line(IpcError::LineTooLong.reply())["code"], "line_too_long");
        assert_eq!(line(IpcError::Malformed.reply())["code"], "malformed");
    }
}
