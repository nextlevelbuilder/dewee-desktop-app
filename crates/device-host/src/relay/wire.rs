//! The Gateway's socket frames and the bodies of the relay's requests, responses and
//! events besides the command envelope, the device messages and the grant request and
//! creation, which the protocol and action-table crates own.
//!
//! Frames are the Gateway's WebSocket RPC frames: `{type: "req", id, method, params}`,
//! `{type: "res", id, ok, payload?, error?}` and `{type: "event", event, payload?}`. The
//! first request is `connect` with the relay key as `params.token`.
//!
//! The bodies follow the upstream Gateway's Computer Use protocol messages and its decision
//! record (ADR-039, section 3). The fixtures pinned in `protocol/fixtures/v1` cover the
//! requests, the responses and the events the relay reads, and `protocol/fixtures/local`
//! the answer to `connect`; the tests decode every one of them. Every body is read through
//! the protocol's strict reader and refuses unknown members, as the Gateway does on its
//! side.

use dewee_desktop_control::{
    BackgroundReason, BackgroundSupport, Capability, DisplayInfo, ElementAction, RuleRisk,
    MAX_ELEMENT_LANES,
};
use dewee_device_broker::MAX_QUEUED_PER_SESSION;
use dewee_device_protocol::{
    strict, ActionName, AgentId, CommandId, DeviceId, GrantId, Mode, RequestId, ResourceRef,
    SessionId,
};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

/// The Gateway's method and event names.
pub mod names {
    /// The first request on a socket.
    pub const CONNECT: &str = "connect";
    /// A single-use attach nonce.
    pub const CHALLENGE: &str = "computer.device.challenge";
    /// The attach with the install key's proof.
    pub const ATTACH: &str = "computer.device.attach";
    /// Presence, every 20 s.
    pub const HEARTBEAT: &str = "computer.device.heartbeat";
    /// The displays after a change, from an attached socket.
    pub const DISPLAYS: &str = "computer.device.displays";
    /// Declare what the attached installation can do in the background.
    pub const DEVICE_CAPABILITIES: &str = "computer.device.capabilities";
    /// The local stop lane's state.
    pub const CONTROL_STATE: &str = "computer.control.state";
    /// A grant after native consent.
    pub const GRANT_CREATE: &str = "computer.grant.create";
    /// The person declined a grant request in the consent prompt.
    pub const GRANT_DENY: &str = "computer.grant.deny";
    /// The workspace policy as it applies to this installation. Asking for it also tells
    /// the Gateway this broker shows policy approvals.
    pub const DEVICE_POLICY: &str = "computer.device.policy";
    /// The workspace rules of that policy that apply to this installation.
    pub const DEVICE_RULES: &str = "computer.device.rules";
    /// The person's answer to an approval request, from the native approval prompt.
    pub const APPROVAL_RESOLVE: &str = "computer.approval.resolve";
    /// The Gateway asks the person to approve one command before it is sent.
    pub const APPROVAL_REQUEST: &str = "computer.approval.request";
    /// The Gateway withdrew an approval request the person has not answered.
    pub const APPROVAL_CANCELLED: &str = "computer.approval.cancelled";
    /// A command's ACK.
    pub const ACK: &str = "computer.command.ack";
    /// A command's result.
    pub const RESULT: &str = "computer.command.result";
    /// A command whose outcome is unknown.
    pub const OUTCOME_UNKNOWN: &str = "computer.command.outcome_unknown";
    /// A command envelope.
    pub const COMMAND: &str = "computer.command";
    /// A command the Gateway stopped waiting for.
    pub const CANCEL: &str = "computer.command.cancel";
    /// An agent asked for a grant.
    pub const GRANT_REQUEST: &str = "computer.grant.request";
    /// A grant ended.
    pub const GRANT_REVOKED: &str = "computer.grant.revoked";
    /// A new policy epoch.
    pub const POLICY_EPOCH: &str = "computer.policy.epoch";
    /// A new lease generation.
    pub const LEASE_FENCED: &str = "computer.lease.fenced";
}

/// The Gateway's error codes the relay acts on.
pub mod codes {
    /// The credential is refused: the relay key expired, was revoked or was replaced, or
    /// the attach proof failed.
    pub const UNAUTHORIZED: &str = "UNAUTHORIZED";
    /// The relay key's tenant access ended.
    pub const TENANT_ACCESS_REVOKED: &str = "TENANT_ACCESS_REVOKED";
    /// Over a rate or count limit (`limit_reached`), or busy: try again later.
    pub const RESOURCE_EXHAUSTED: &str = "RESOURCE_EXHAUSTED";
    /// A malformed request, or a method this Gateway does not have.
    pub const INVALID_REQUEST: &str = "INVALID_REQUEST";
    /// What the request needs is off, such as Computer Use (`capability_off`).
    pub const FAILED_PRECONDITION: &str = "FAILED_PRECONDITION";
}

/// A frame from the Gateway. Members the relay does not read (`seq`, `stateVersion`) are
/// ignored; a repeated member is refused.
#[derive(Debug, Deserialize)]
pub struct InFrame {
    /// `req`, `res` or `event`.
    #[serde(rename = "type")]
    pub kind: String,
    /// The request a response answers.
    #[serde(default)]
    pub id: Option<String>,
    /// Whether the request succeeded.
    #[serde(default)]
    pub ok: Option<bool>,
    /// The event's name.
    #[serde(default)]
    pub event: Option<String>,
    /// The body, kept as sent.
    #[serde(default)]
    pub payload: Option<Box<RawValue>>,
    /// Why a request failed.
    #[serde(default)]
    pub error: Option<ErrorShape>,
}

impl InFrame {
    /// Reads one frame.
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        serde_json::from_slice(bytes).ok()
    }

    /// The payload's bytes, `null` when there is none.
    pub fn payload_bytes(&self) -> &[u8] {
        self.payload
            .as_deref()
            .map_or(b"null", |p| p.get().as_bytes())
    }
}

/// A failed request's error. Its message is never logged or shown: only the code is read.
#[derive(Debug, Deserialize)]
pub struct ErrorShape {
    /// The Gateway's error code.
    pub code: String,
}

/// Encodes a request frame with `params` as raw JSON.
pub fn request(id: u64, method: &str, params: &RawValue) -> String {
    #[derive(Serialize)]
    struct Req<'a> {
        #[serde(rename = "type")]
        kind: &'static str,
        id: String,
        method: &'a str,
        params: &'a RawValue,
    }
    serde_json::to_string(&Req {
        kind: "req",
        id: id.to_string(),
        method,
        params,
    })
    .unwrap_or_default()
}

/// Encodes `body` as raw JSON for [`request`].
pub fn raw<T: Serialize>(body: &T) -> Option<Box<RawValue>> {
    serde_json::to_string(body)
        .ok()
        .and_then(|s| RawValue::from_string(s).ok())
}

/// Reads a body strictly.
pub fn body<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Option<T> {
    strict::from_slice(bytes).ok()
}

/// What `connect` answers that the relay reads: the verified tenant and member the relay
/// key belongs to (`protocol/fixtures/local/response.connect.json`). The rest of the
/// answer is not the relay's, so other members are ignored.
#[derive(Debug, Deserialize)]
pub struct ConnectOk {
    /// The Gateway tenant.
    pub tenant_id: String,
    /// The member, `usr_` and 32 hex digits.
    pub user_id: String,
}

/// The body of `computer.grant.deny` (`GrantDeny`).
#[derive(Debug, Serialize)]
pub struct GrantDeny<'a> {
    /// This installation.
    pub device_id: &'a DeviceId,
    /// The grant request the person declined.
    pub request_id: &'a RequestId,
}

/// What the workspace policy does with one capability.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Effect {
    /// Runs under the grant.
    Allow,
    /// Each command needs the person's approval on this device.
    Ask,
    /// Refused.
    Deny,
}

/// The workspace policy's preset, which the effects already include.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Preset {
    /// Risk-based: the default.
    Adaptive,
    /// Every effect asks.
    Strict,
    /// What the grant covers runs.
    Session,
}

/// The effect on each capability.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CapabilityEffects {
    /// Seeing the screen.
    pub screen: Effect,
    /// Pointer, keyboard, apps and windows.
    pub input: Effect,
    /// Reading the clipboard.
    pub clipboard_read: Effect,
    /// Writing the clipboard.
    pub clipboard_write: Effect,
    /// Listing and reading files.
    pub files_read: Effect,
    /// Writing files: never `allow`.
    pub files_write: Effect,
}

impl CapabilityEffects {
    /// The effect on `capability`.
    pub fn of(&self, capability: Capability) -> Effect {
        match capability {
            Capability::Screen => self.screen,
            Capability::Input => self.input,
            Capability::ClipboardRead => self.clipboard_read,
            Capability::ClipboardWrite => self.clipboard_write,
            Capability::FilesRead => self.files_read,
            Capability::FilesWrite => self.files_write,
        }
    }
}

/// The answer to `computer.device.policy` (`DevicePolicy`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DevicePolicy {
    /// This installation.
    pub device_id: DeviceId,
    /// The policy epoch it was read for.
    pub policy_epoch: u64,
    /// The preset.
    pub preset: Preset,
    /// The effect on each capability.
    pub capabilities: CapabilityEffects,
    /// The workspace rules that apply to this installation, read with their own method
    /// (`computer.device.rules`): never part of this answer.
    #[serde(skip)]
    pub rules: Vec<DeviceRule>,
}

/// The most rules a workspace policy holds.
pub const MAX_POLICY_RULES: usize = 50;

/// What a workspace rule does. A rule only narrows: there is no `allow`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleEffect {
    /// Each matching command needs the person's approval on this device.
    Ask,
    /// Matching commands are refused.
    Deny,
}

/// The capability a rule selects.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleCapability {
    /// Seeing the screen.
    Screen,
    /// Pointer, keyboard, apps and windows.
    Input,
    /// Reading the clipboard.
    ClipboardRead,
    /// Writing the clipboard.
    ClipboardWrite,
    /// Listing and reading files.
    FilesRead,
    /// Writing files.
    FilesWrite,
}

impl RuleCapability {
    /// The capability it names.
    pub fn capability(self) -> Capability {
        match self {
            Self::Screen => Capability::Screen,
            Self::Input => Capability::Input,
            Self::ClipboardRead => Capability::ClipboardRead,
            Self::ClipboardWrite => Capability::ClipboardWrite,
            Self::FilesRead => Capability::FilesRead,
            Self::FilesWrite => Capability::FilesWrite,
        }
    }
}

/// The risk a rule selects.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RiskName {
    /// Looking and listing.
    Low,
    /// Changing the computer.
    Medium,
    /// Writing files and reading the clipboard.
    High,
}

impl RiskName {
    /// The risk it names.
    pub fn risk(self) -> RuleRisk {
        match self {
            Self::Low => RuleRisk::Low,
            Self::Medium => RuleRisk::Medium,
            Self::High => RuleRisk::High,
        }
    }
}

/// One workspace rule as this installation reads it (`DeviceRule`): every selector it
/// names must match a command; an absent one matches anything.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceRule {
    /// Ask or deny.
    pub effect: RuleEffect,
    /// The agent.
    #[serde(default)]
    pub agent_id: Option<AgentId>,
    /// `app:<app_id>` or `folder:<folder_id>`.
    #[serde(default)]
    pub resource: Option<ResourceRef>,
    /// The capability.
    #[serde(default)]
    pub capability: Option<RuleCapability>,
    /// The action's wire name.
    #[serde(default)]
    pub action: Option<String>,
    /// The risk.
    #[serde(default)]
    pub risk: Option<RiskName>,
}

/// The answer to `computer.device.rules` (`DeviceRules`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceRules {
    /// This installation.
    pub device_id: DeviceId,
    /// The policy epoch they were read for.
    pub policy_epoch: u64,
    /// The rules.
    pub rules: Vec<DeviceRule>,
}

impl DeviceRules {
    /// Reads an answer for `device`. `None` when it does not have the contract's shape,
    /// names another installation, or holds a rule on a resource that is neither an
    /// application nor a folder.
    pub fn read(bytes: &[u8], device: &DeviceId) -> Option<Self> {
        let rules: Self = body(bytes)?;
        let known = |r: &DeviceRule| {
            r.resource.as_ref().map_or(true, |x| {
                x.as_str().starts_with("app:") || x.as_str().starts_with("folder:")
            })
        };
        (&rules.device_id == device
            && rules.rules.len() <= MAX_POLICY_RULES
            && rules.rules.iter().all(known))
        .then_some(rules)
    }
}

impl DevicePolicy {
    /// Reads an answer for `device`. `None` when it does not have the contract's shape,
    /// names another installation, or allows writing files without asking.
    pub fn read(bytes: &[u8], device: &DeviceId) -> Option<Self> {
        let policy: Self = body(bytes)?;
        (&policy.device_id == device && policy.capabilities.files_write != Effect::Allow)
            .then_some(policy)
    }
}

/// The body of `computer.device.challenge` and `computer.device.heartbeat`
/// (`DeviceRequest`).
#[derive(Debug, Serialize)]
pub struct DeviceRequest<'a> {
    /// This installation.
    pub device_id: &'a DeviceId,
}

/// The most characters of one text in a capability declaration.
const MAX_CAPABILITY_TEXT: usize = 64;

/// `OSInfo`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OsInfo {
    /// `macos`, `linux` or `windows`.
    pub name: String,
    /// The version, when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// The build, when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build: Option<String>,
}

/// `SessionInfo`: the desktop session the broker runs in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SessionInfo {
    /// `aqua`, `x11`, `wayland`, `windows` or `unknown`.
    #[serde(rename = "type")]
    pub kind: &'static str,
    /// The compositor or window manager, when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compositor: Option<String>,
}

/// `ProviderVersion`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProviderVersion {
    /// The provider's name.
    pub name: String,
    /// The broker's version, which ships the provider.
    pub version: String,
}

/// `BackgroundCapabilities`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BackgroundCapabilities {
    /// The element actions offered.
    pub actions: Vec<&'static str>,
    /// Why none is offered.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
    /// `application` when actions reach only the granted application, else `none`.
    pub isolation: &'static str,
    /// How many background control actions run at once.
    pub max_concurrent: u32,
    /// How many more may wait.
    pub queue_limit: u32,
}

/// What an installation declares with `computer.device.capabilities`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Capabilities {
    /// The operating system.
    pub os: OsInfo,
    /// The desktop session.
    pub session: SessionInfo,
    /// The platform provider.
    pub provider: ProviderVersion,
    /// What it can do without taking the foreground.
    pub background: BackgroundCapabilities,
}

/// The body of `computer.device.capabilities` (`DeviceCapabilities`).
#[derive(Debug, Serialize)]
pub struct CapabilitiesRequest<'a> {
    /// This installation.
    pub device_id: &'a DeviceId,
    /// The declaration.
    #[serde(flatten)]
    pub capabilities: &'a Capabilities,
}

/// The declaration of a `platform` broker over a provider named `provider`, whose element
/// commands on different applications run `lanes` at a time (1 without element lanes);
/// text the Gateway would refuse is left out.
pub fn capabilities(
    platform: &str,
    provider: &str,
    broker_version: &str,
    support: &BackgroundSupport,
    lanes: usize,
) -> Capabilities {
    let text = |s: &Option<String>| {
        s.clone().filter(|s| {
            (1..=MAX_CAPABILITY_TEXT).contains(&s.chars().count())
                && !s.chars().any(char::is_control)
        })
    };
    let actions: Vec<&'static str> = ElementAction::NAMES
        .iter()
        .copied()
        .filter(|a| support.supports(a))
        .collect();
    let background = if actions.is_empty() {
        BackgroundCapabilities {
            actions,
            reason: Some(
                support
                    .reason
                    .unwrap_or(BackgroundReason::NotImplemented)
                    .as_str(),
            ),
            isolation: "none",
            max_concurrent: 0,
            queue_limit: 0,
        }
    } else {
        BackgroundCapabilities {
            actions,
            reason: None,
            isolation: "application",
            max_concurrent: lanes.clamp(1, MAX_ELEMENT_LANES) as u32,
            queue_limit: MAX_QUEUED_PER_SESSION as u32,
        }
    };
    Capabilities {
        os: OsInfo {
            name: platform.to_owned(),
            version: text(&support.os_version),
            build: text(&support.os_build),
        },
        session: SessionInfo {
            kind: support.session.as_str(),
            compositor: text(&support.compositor),
        },
        provider: ProviderVersion {
            name: provider.to_owned(),
            version: broker_version.to_owned(),
        },
        background,
    }
}

/// The body of `computer.device.displays` (`DisplaysUpdate`): the attached installation's
/// displays after a change. The list is always present, `[]` when there are none.
#[derive(Debug, Serialize)]
pub struct DisplaysRequest<'a> {
    /// This installation.
    pub device_id: &'a DeviceId,
    /// The displays, filtered as [`displays`] does.
    pub displays: &'a [Display],
}

/// The answer to `computer.device.challenge` (`ChallengeResponse`).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChallengeResponse {
    /// The single-use nonce.
    pub nonce: String,
    /// When it expires, Gateway clock.
    pub expires_at_ms: u64,
}

/// The most displays an attach reports, as the Gateway bounds the list.
pub const MAX_DISPLAYS: usize = 16;

/// The largest scale factor the Gateway accepts for a display.
pub const MAX_SCALE_FACTOR: f64 = 16.0;

/// A rectangle in global OS coordinates (`Rect`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Rect {
    /// Left edge.
    pub x: i64,
    /// Top edge.
    pub y: i64,
    /// Width, above zero.
    pub width: u32,
    /// Height, above zero.
    pub height: u32,
}

/// A display reported at attach (`Display`), as `displays.list` reports it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Display {
    /// The provider's id.
    pub id: String,
    /// Where it is.
    pub bounds: Rect,
    /// Physical pixels per OS point, above zero.
    pub scale_factor: f64,
    /// True for the main display.
    pub primary: bool,
}

/// The displays an attach reports, from the provider's list: the first
/// [`MAX_DISPLAYS`] with a distinct id, a size, and a scale above zero and at most
/// [`MAX_SCALE_FACTOR`], in the provider's order. The Gateway refuses an attach whose list breaks one of these, so a
/// display that would is left out rather than failing every attach.
pub fn displays(list: &[DisplayInfo]) -> Vec<Display> {
    let mut out: Vec<Display> = Vec::new();
    for d in list {
        if out.len() == MAX_DISPLAYS {
            break;
        }
        let usable = d.bounds.width > 0
            && d.bounds.height > 0
            && d.scale_factor.is_finite()
            && d.scale_factor > 0.0
            && d.scale_factor <= MAX_SCALE_FACTOR
            && !out.iter().any(|o| o.id == d.id.as_str());
        if usable {
            out.push(Display {
                id: d.id.as_str().to_owned(),
                bounds: Rect {
                    x: d.bounds.x,
                    y: d.bounds.y,
                    width: d.bounds.width,
                    height: d.bounds.height,
                },
                scale_factor: d.scale_factor,
                primary: d.primary,
            });
        }
    }
    out
}

/// The body of `computer.device.attach` (`AttachRequest`).
#[derive(Debug, Serialize)]
pub struct AttachRequest<'a> {
    /// This installation.
    pub device_id: &'a DeviceId,
    /// The nonce from the challenge.
    pub nonce: &'a str,
    /// The install key's signature over the attach message.
    pub signature: &'a str,
    /// `macos` or `linux`.
    pub platform: &'a str,
    /// This broker's version.
    pub broker_version: &'a str,
    /// What this provider supports.
    pub actions: &'a [String],
    /// The displays, as the provider listed them when the relay last refreshed them.
    pub displays: &'a [Display],
}

/// The installation's lease as the Gateway holds it (`Lease`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Lease {
    /// The fencing generation.
    pub generation: u64,
    /// The local stop lane's state the Gateway last recorded.
    pub state: LaneReport,
}

/// A grant as the Gateway sends it (`Grant`). It carries no tenant or member: they are
/// the connection's.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WireGrant {
    /// Grant id.
    pub grant_id: GrantId,
    /// The installation.
    pub device_id: DeviceId,
    /// The agent.
    pub agent_id: AgentId,
    /// The agent session.
    pub session_id: SessionId,
    /// The mode.
    pub mode: Mode,
    /// The resource.
    pub resource: ResourceRef,
    /// The actions.
    pub actions: Vec<ActionName>,
    /// The consent it was created under, as this device minted it.
    pub consent_id: String,
    /// The policy epoch.
    pub policy_epoch: u64,
    /// The lease generation.
    pub lease_generation: u64,
    /// Issued, Gateway clock.
    pub issued_at_ms: u64,
    /// Expires, Gateway clock.
    pub expires_at_ms: u64,
}

/// The answer to `computer.device.attach` (`AttachResponse`).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AttachResponse {
    /// This installation.
    pub device_id: DeviceId,
    /// The policy epoch commands are issued under.
    pub policy_epoch: u64,
    /// The lease commands are issued under.
    pub lease: Lease,
    /// The grants that still authorize under them.
    pub grants: Vec<WireGrant>,
    /// The Gateway's clock when it answered.
    pub server_time_ms: u64,
}

/// The local stop lane's state, as `computer.control.state` reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LaneReport {
    /// Commands may run.
    Running,
    /// The person took over; resume continues.
    Paused,
    /// The person stopped the device.
    Stopped,
}

/// Why the lane is paused: the person took over the mouse or keyboard, which fences the
/// lease (`ControlReasonTakenOver`).
pub const REASON_TAKEN_OVER: &str = "taken_over";

/// The body of `computer.control.state` (`ControlState`), as
/// `request.computer.control.state.json` pins it.
#[derive(Debug, Serialize)]
pub struct ControlState<'a> {
    /// This installation.
    pub device_id: &'a DeviceId,
    /// The lane's state.
    pub state: LaneReport,
    /// Why, when there is a reason the Gateway acts on.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
}

/// The body of `computer.approval.resolve`: the person's decision on one approval.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ApprovalResolve {
    /// This installation.
    pub device_id: DeviceId,
    /// The approval answered.
    pub approval_id: dewee_device_protocol::ApprovalId,
    /// What the person decided.
    pub decision: Decision,
}

/// An approval decision. Closing the prompt and a stop are a denial; a prompt whose time
/// runs out sends none, so its request expires.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    /// The person approved the command.
    Approved,
    /// The person did not.
    Denied,
}

/// The answer to `computer.control.state`: the lease after it.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ControlStateResponse {
    /// The lease.
    pub lease: Lease,
}

/// The answer to `computer.grant.create` (`GrantCreateResponse`).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GrantCreateResponse {
    /// The grant the Gateway stored.
    pub grant: WireGrant,
}

/// `computer.command.cancel` (`CommandCancelEvent`).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CancelEvent {
    /// The command not to start.
    pub command_id: CommandId,
    /// Why.
    pub code: String,
}

/// `computer.grant.revoked` (`GrantRevokedEvent`).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GrantRevokedEvent {
    /// The grant.
    pub grant_id: GrantId,
    /// The installation.
    pub device_id: DeviceId,
    /// Why.
    pub reason: String,
}

/// `computer.policy.epoch` (`PolicyEpochEvent`).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicyEpochEvent {
    /// The installation.
    pub device_id: DeviceId,
    /// The new epoch.
    pub policy_epoch: u64,
}

/// `computer.lease.fenced` (`LeaseFencedEvent`).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LeaseFencedEvent {
    /// The installation.
    pub device_id: DeviceId,
    /// The new generation.
    pub lease_generation: u64,
    /// Why.
    pub reason: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use dewee_device_protocol::ELEMENT_CAPTURE_ACTION;
    use serde_json::{json, Value};

    fn fixture(name: &str) -> Vec<u8> {
        let path = format!(
            "{}/../protocol/fixtures/v1/{name}",
            env!("CARGO_MANIFEST_DIR")
        );
        std::fs::read(path).unwrap()
    }

    #[test]
    fn requests_match_the_pinned_fixtures() {
        let device = DeviceId::new("0193a5b0-7000-4000-8000-0000000000d1").unwrap();
        let challenge: Value =
            serde_json::from_slice(&fixture("request.computer.device.challenge.json")).unwrap();
        assert_eq!(
            serde_json::to_value(DeviceRequest { device_id: &device }).unwrap(),
            challenge
        );
        let state: Value =
            serde_json::from_slice(&fixture("request.computer.control.state.json")).unwrap();
        let ours = ControlState {
            device_id: &device,
            state: LaneReport::Stopped,
            reason: None,
        };
        assert_eq!(serde_json::to_value(ours).unwrap(), state);
        let attach: Value =
            serde_json::from_slice(&fixture("request.computer.device.attach.json")).unwrap();
        let actions: Vec<String> = serde_json::from_value(attach["actions"].clone()).unwrap();
        let ours = AttachRequest {
            device_id: &device,
            nonce: attach["nonce"].as_str().unwrap(),
            signature: attach["signature"].as_str().unwrap(),
            platform: "macos",
            broker_version: "0.1.0",
            actions: &actions,
            displays: &[Display {
                id: "1".into(),
                bounds: Rect {
                    x: 0,
                    y: 0,
                    width: 1512,
                    height: 982,
                },
                scale_factor: 2.0,
                primary: true,
            }],
        };
        assert_eq!(serde_json::to_value(ours).unwrap(), attach);
    }

    #[test]
    fn capability_declarations_match_the_pinned_fixtures_and_no_refused_one_can_be_made() {
        use dewee_desktop_control::SessionType;
        let device = DeviceId::new("0193a5b0-7000-4000-8000-0000000000d1").unwrap();
        let sent = |c: &Capabilities| {
            serde_json::to_value(CapabilitiesRequest {
                device_id: &device,
                capabilities: c,
            })
            .unwrap()
        };
        let all = BackgroundSupport {
            actions: ElementAction::NAMES.to_vec(),
            reason: None,
            os_version: Some("15.2".into()),
            os_build: Some("24C101".into()),
            session: SessionType::Aqua,
            compositor: None,
        };
        let want: Value = serde_json::from_slice(&fixture(
            "request.computer.device.capabilities.pictures.json",
        ))
        .unwrap();
        assert_eq!(
            sent(&capabilities("macos", "macos", "0.1.0", &all, 1)),
            want
        );
        // A provider that takes no window pictures declares the elements alone.
        let elements = BackgroundSupport {
            actions: ElementAction::NAMES
                .iter()
                .copied()
                .filter(|a| *a != ELEMENT_CAPTURE_ACTION)
                .collect(),
            ..all.clone()
        };
        let want: Value =
            serde_json::from_slice(&fixture("request.computer.device.capabilities.json")).unwrap();
        assert_eq!(
            sent(&capabilities("macos", "macos", "0.1.0", &elements, 1)),
            want
        );
        let none = BackgroundSupport {
            os_version: Some("24.04".into()),
            session: SessionType::Wayland,
            compositor: Some("gnome-shell".into()),
            ..BackgroundSupport::unsupported(BackgroundReason::NotImplemented)
        };
        let want: Value = serde_json::from_slice(&fixture(
            "request.computer.device.capabilities.unsupported.json",
        ))
        .unwrap();
        assert_eq!(
            sent(&capabilities("linux", "linux", "0.1.0", &none, 1)),
            want
        );
        // Actions without find and read, or names outside the table, are not declared, and
        // text the Gateway refuses is left out.
        let odd = BackgroundSupport {
            actions: vec!["elements.press", "pointer.click"],
            os_version: Some("x".repeat(MAX_CAPABILITY_TEXT + 1)),
            compositor: Some("a\nb".into()),
            ..all.clone()
        };
        let odd = capabilities("linux", "linux", "0.1.0", &odd, 2);
        assert!(odd.background.actions.is_empty());
        assert_eq!(odd.background.reason, Some("not_implemented"));
        assert_eq!((odd.os.version, odd.session.compositor), (None, None));
    }

    #[test]
    fn the_cancel_and_fence_events_read_the_pinned_fixtures() {
        let cancel: CancelEvent = body(&fixture("event.computer.command.cancel.json")).unwrap();
        assert_eq!(
            cancel.command_id.as_str(),
            "0193a5b0-7000-4000-8000-000000000c07"
        );
        let fenced: LeaseFencedEvent = body(&fixture("event.computer.lease.fenced.json")).unwrap();
        assert_eq!(fenced.lease_generation, 4);
    }

    /// The displays of a request body, as a provider would list them; `None` for a
    /// member a provider cannot report (a missing list, an id it would not name).
    fn listed(body: &Value) -> Option<Vec<DisplayInfo>> {
        use dewee_desktop_control::{Bounds, DisplayId};
        body["displays"]
            .as_array()?
            .iter()
            .map(|d| {
                let b = &d["bounds"];
                Some(DisplayInfo {
                    id: DisplayId::new(d["id"].as_str()?).ok()?,
                    bounds: Bounds {
                        x: b["x"].as_i64()?,
                        y: b["y"].as_i64()?,
                        width: u32::try_from(b["width"].as_u64()?).ok()?,
                        height: u32::try_from(b["height"].as_u64()?).ok()?,
                    },
                    scale_factor: d["scale_factor"].as_f64()?,
                    primary: d["primary"].as_bool()?,
                })
            })
            .collect()
    }

    #[test]
    fn a_display_update_matches_the_pinned_fixture() {
        let want: Value =
            serde_json::from_slice(&fixture("request.computer.device.displays.json")).unwrap();
        let device = DeviceId::new(want["device_id"].as_str().unwrap()).unwrap();
        let list = displays(&listed(&want).unwrap());
        let ours = DisplaysRequest {
            device_id: &device,
            displays: &list,
        };
        assert_eq!(serde_json::to_value(ours).unwrap(), want);
        let none = DisplaysRequest {
            device_id: &device,
            displays: &[],
        };
        assert_eq!(
            serde_json::to_value(none).unwrap(),
            json!({"device_id": want["device_id"], "displays": []})
        );
    }

    #[test]
    fn no_refused_display_update_can_be_sent() {
        let dir = format!("{}/../protocol/fixtures/v1", env!("CARGO_MANIFEST_DIR"));
        let mut checked = 0;
        for entry in std::fs::read_dir(dir).unwrap() {
            let name = entry.unwrap().file_name().into_string().unwrap();
            if !name.starts_with("invalid.request.computer.device.displays.")
                || name.ends_with(".expect.json")
            {
                continue;
            }
            let refused: Value = serde_json::from_slice(&fixture(&name)).unwrap();
            let device = refused["device_id"]
                .as_str()
                .and_then(|d| DeviceId::new(d).ok())
                .unwrap();
            // Whatever the provider lists, what the relay sends is filtered first.
            let list = displays(&listed(&refused).unwrap_or_default());
            let ours = serde_json::to_value(DisplaysRequest {
                device_id: &device,
                displays: &list,
            })
            .unwrap();
            assert_ne!(ours, refused, "{name}");
            assert_eq!(ours.as_object().unwrap().len(), 2, "{name}");
            let sent = ours["displays"].as_array().unwrap();
            assert!(sent.len() <= MAX_DISPLAYS, "{name}");
            for (i, d) in sent.iter().enumerate() {
                assert!(sent[..i].iter().all(|o| o["id"] != d["id"]), "{name}");
                assert!(d["bounds"]["width"].as_u64().unwrap() > 0, "{name}");
                assert!(d["bounds"]["height"].as_u64().unwrap() > 0, "{name}");
                let scale = d["scale_factor"].as_f64().unwrap();
                assert!(scale > 0.0 && scale <= MAX_SCALE_FACTOR, "{name}");
            }
            checked += 1;
        }
        assert_eq!(checked, 7);
    }

    #[test]
    fn attach_reports_the_displays_the_gateway_accepts() {
        use dewee_desktop_control::{Bounds, DisplayId};
        let info = |id: &str, width: u32, scale_factor: f64| DisplayInfo {
            id: DisplayId::new(id).unwrap(),
            bounds: Bounds {
                x: -10,
                y: 20,
                width,
                height: 900,
            },
            scale_factor,
            primary: id == "1",
        };
        let list = [
            info("1", 1440, 2.0),
            info("1", 800, 1.0),
            info("2", 0, 1.0),
            info("3", 800, 0.0),
            info("4", 800, f64::NAN),
            info("5", 800, f64::INFINITY),
            info("7", 800, 16.5),
            info("8", 800, MAX_SCALE_FACTOR),
            info("6", 1920, 1.25),
        ];
        let out = displays(&list);
        let ids: Vec<&str> = out.iter().map(|d| d.id.as_str()).collect();
        assert_eq!(ids, ["1", "8", "6"]);
        assert_eq!(
            serde_json::to_value(&out[0]).unwrap(),
            json!({
                "id": "1",
                "bounds": {"x": -10, "y": 20, "width": 1440, "height": 900},
                "scale_factor": 2.0,
                "primary": true,
            })
        );
        let many: Vec<DisplayInfo> = (0..MAX_DISPLAYS + 4)
            .map(|i| info(&format!("d{i}"), 800, 1.0))
            .collect();
        let out = displays(&many);
        assert_eq!(out.len(), MAX_DISPLAYS);
        assert_eq!(out[MAX_DISPLAYS - 1].id, format!("d{}", MAX_DISPLAYS - 1));
        assert!(displays(&[]).is_empty());
    }

    /// The same body with one member the contract does not define.
    fn with_extra_member(bytes: &[u8]) -> Vec<u8> {
        let mut v: Value = serde_json::from_slice(bytes).unwrap();
        v["extra"] = json!(1);
        v.to_string().into_bytes()
    }

    #[test]
    fn responses_and_events_read_the_pinned_fixtures() {
        let challenge = fixture("response.computer.device.challenge.json");
        let c: ChallengeResponse = body(&challenge).unwrap();
        assert!(dewee_device_protocol::is_valid_nonce(&c.nonce));
        assert!(body::<ChallengeResponse>(&with_extra_member(&challenge)).is_none());

        let attach = fixture("response.computer.device.attach.json");
        let a: AttachResponse = body(&attach).unwrap();
        assert_eq!((a.policy_epoch, a.lease.generation), (7, 3));
        assert_eq!(a.lease.state, LaneReport::Running);
        assert_eq!(a.grants.len(), 1);
        assert_eq!(a.grants[0].lease_generation, 3);
        assert!(body::<AttachResponse>(&with_extra_member(&attach)).is_none());

        let created = fixture("response.computer.grant.create.json");
        let g: GrantCreateResponse = body(&created).unwrap();
        assert_eq!(
            g.grant.consent_id,
            "cns-0193a5b0-7000-4000-8000-0000000000f1"
        );
        assert!(body::<GrantCreateResponse>(&with_extra_member(&created)).is_none());

        let revoked = fixture("event.computer.grant.revoked.json");
        let r: GrantRevokedEvent = body(&revoked).unwrap();
        assert_eq!(r.grant_id.as_str(), "0193a5b0-7000-4000-8000-0000000000a1");
        assert!(body::<GrantRevokedEvent>(&with_extra_member(&revoked)).is_none());

        let epoch = fixture("event.computer.policy.epoch.json");
        let e: PolicyEpochEvent = body(&epoch).unwrap();
        assert_eq!(e.policy_epoch, 8);
        assert!(body::<PolicyEpochEvent>(&with_extra_member(&epoch)).is_none());

        // Not pinned as a fixture upstream; the shape the Gateway's handler answers.
        let state: ControlStateResponse =
            body(br#"{"lease":{"generation":4,"state":"stopped"}}"#).unwrap();
        assert_eq!(state.lease.state, LaneReport::Stopped);
    }

    /// `connect` is the Gateway's general first request; its answer carries members for
    /// other clients that come and go, so the relay reads only the two it needs.
    #[test]
    fn the_connect_answer_reads_the_local_fixture() {
        let path = format!(
            "{}/../protocol/fixtures/local/response.connect.json",
            env!("CARGO_MANIFEST_DIR")
        );
        let ok: ConnectOk = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert_eq!(ok.tenant_id, "0193a5b0-7000-7000-8000-000000000223");
        assert_eq!(ok.user_id, "usr_0123456789abcdef0123456789abcdef");
    }

    #[test]
    fn unknown_or_repeated_members_are_refused() {
        assert!(
            body::<PolicyEpochEvent>(br#"{"device_id":"dev-1","policy_epoch":8,"extra":1}"#)
                .is_none()
        );
        assert!(body::<PolicyEpochEvent>(
            br#"{"device_id":"dev-1","policy_epoch":8,"policy_epoch":9}"#
        )
        .is_none());
        assert!(InFrame::parse(br#"{"type":"event","event":"a","event":"b"}"#).is_none());
    }

    #[test]
    fn a_frame_keeps_its_payload_bytes() {
        let f = InFrame::parse(
            br#"{"type":"event","event":"computer.command","payload":{"a":1,"a":2},"seq":4}"#,
        )
        .unwrap();
        assert_eq!(f.payload_bytes(), br#"{"a":1,"a":2}"#);
        let id = 7;
        let params = raw(&json!({"device_id": "dev-1"})).unwrap();
        let text = request(id, names::HEARTBEAT, &params);
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            v,
            json!({"type": "req", "id": "7", "method": "computer.device.heartbeat",
                   "params": {"device_id": "dev-1"}})
        );
    }

    #[test]
    fn the_device_policy_reads_the_pinned_fixtures() {
        let device = DeviceId::new("0193a5b0-7000-4000-8000-0000000000d1").unwrap();
        let answer = fixture("response.computer.device.policy.json");
        let policy = DevicePolicy::read(&answer, &device).unwrap();
        assert_eq!((policy.policy_epoch, policy.preset), (4, Preset::Strict));
        assert_eq!(policy.capabilities.of(Capability::Input), Effect::Ask);
        assert_eq!(
            policy.capabilities.of(Capability::ClipboardWrite),
            Effect::Deny
        );
        assert!(DevicePolicy::read(&with_extra_member(&answer), &device).is_none());
        let other = DeviceId::new("dev-2").unwrap();
        assert!(DevicePolicy::read(&answer, &other).is_none());
        for name in [
            "invalid.response.computer.device.policy.files_write_allowed.json",
            "invalid.response.computer.device.policy.unknown_effect.json",
        ] {
            assert!(
                DevicePolicy::read(&fixture(name), &device).is_none(),
                "{name}"
            );
        }
    }

    #[test]
    fn the_device_rules_read_the_pinned_fixtures() {
        let device = DeviceId::new("0193a5b0-7000-4000-8000-0000000000d1").unwrap();
        let answer = fixture("response.computer.device.rules.json");
        let read = DeviceRules::read(&answer, &device).unwrap();
        assert_eq!((read.policy_epoch, read.rules.len()), (4, 6));
        assert_eq!(read.rules[0].effect, RuleEffect::Deny);
        assert_eq!(read.rules[3].risk, Some(RiskName::Medium));
        assert!(DeviceRules::read(&with_extra_member(&answer), &device).is_none());
        let other = DeviceId::new("dev-2").unwrap();
        assert!(DeviceRules::read(&answer, &other).is_none());
        assert!(DeviceRules::read(
            &fixture("invalid.response.computer.device.rules.allow_effect.json"),
            &device
        )
        .is_none());
        // A rule that selects no action is one the Gateway refuses to store; read here it
        // narrows nothing.
        let effects = DevicePolicy::read(&fixture("response.computer.device.policy.json"), &device)
            .unwrap()
            .capabilities;
        let narrowed = |rules: &[DeviceRule]| crate::relay::governed(4, &effects, rules);
        let empty = DeviceRules::read(
            &fixture("invalid.response.computer.device.rules.matches_nothing.json"),
            &device,
        );
        assert!(empty.map_or(true, |r| narrowed(&r.rules) == narrowed(&[])));
    }

    #[test]
    fn a_grant_denial_matches_the_pinned_fixture_and_never_the_refused_one() {
        let want: Value =
            serde_json::from_slice(&fixture("request.computer.grant.deny.json")).unwrap();
        let device = DeviceId::new(want["device_id"].as_str().unwrap()).unwrap();
        let request = RequestId::new(want["request_id"].as_str().unwrap()).unwrap();
        let ours = serde_json::to_value(GrantDeny {
            device_id: &device,
            request_id: &request,
        })
        .unwrap();
        assert_eq!(ours, want);
        let refused: Value = serde_json::from_slice(&fixture(
            "invalid.request.computer.grant.deny.unknown_member.json",
        ))
        .unwrap();
        assert_ne!(ours, refused);
    }

    #[test]
    fn approval_answers_match_the_pinned_fixtures() {
        for (name, decision) in [
            ("request.computer.approval.resolve.json", Decision::Approved),
            (
                "request.computer.approval.resolve.denied.json",
                Decision::Denied,
            ),
        ] {
            let want: Value = serde_json::from_slice(&fixture(name)).unwrap();
            let ours = ApprovalResolve {
                device_id: DeviceId::new(want["device_id"].as_str().unwrap()).unwrap(),
                approval_id: dewee_device_protocol::ApprovalId::new(
                    want["approval_id"].as_str().unwrap(),
                )
                .unwrap(),
                decision,
            };
            assert_eq!(serde_json::to_value(&ours).unwrap(), want, "{name}");
        }
    }
}
