//! The host's side of the broker's private IPC: one JSON object per line on the broker's
//! stdin and stdout (`crates/device-host/src/ipc.rs` sets the contract).
//!
//! Lines to the broker are checked against the broker's own bounds before they are written,
//! because the broker ends on any line it refuses. Lines from the broker are read leniently:
//! a message this host does not know is skipped, never answered.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::auth::secret::Secret;

/// The longest line either side sends, in bytes, without its line break.
pub const MAX_LINE_BYTES: usize = 64 * 1024;
/// The longest `build` name the broker takes.
const MAX_BUILD_CHARS: usize = 128;
/// The longest `data_dir` the broker takes, in bytes.
const MAX_DATA_DIR_BYTES: usize = 4096;
/// The longest `ws_url` the broker takes.
pub const MAX_WS_URL_BYTES: usize = 2048;
/// The longest relay key the broker takes.
pub const MAX_RELAY_KEY_BYTES: usize = 4096;
/// The longest id the broker takes (device and request ids).
const MAX_ID_BYTES: usize = 128;

/// A line to the broker, with its `\n`. It may carry the relay key, so it has no `Debug`
/// and is never logged.
pub struct HostLine(String);

impl HostLine {
    fn new(value: Value) -> Option<Self> {
        let mut line = value.to_string();
        if line.len() > MAX_LINE_BYTES {
            return None;
        }
        line.push('\n');
        Some(Self(line))
    }

    pub fn as_bytes(&self) -> &[u8] {
        self.0.as_bytes()
    }
}

/// `hello`'s fields.
pub struct Hello<'a> {
    pub build: &'a str,
    pub platform: &'a str,
    pub data_dir: &'a std::path::Path,
    pub server_switch_on: bool,
    pub device_opt_in: bool,
}

fn valid_build(build: &str) -> bool {
    (1..=MAX_BUILD_CHARS).contains(&build.len())
        && build
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

/// An id the broker takes: ASCII letters, digits and `.` `_` `:` `-`, at most 128 bytes.
pub fn valid_id(id: &str) -> bool {
    (1..=MAX_ID_BYTES).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

/// `hello`, or none when a field is outside what the broker takes.
pub fn hello(h: &Hello<'_>) -> Option<HostLine> {
    let dir = h.data_dir.to_str()?;
    let platform_ok = matches!(h.platform, "macos" | "linux" | "windows");
    if !valid_build(h.build)
        || !platform_ok
        || dir.is_empty()
        || dir.len() > MAX_DATA_DIR_BYTES
        || dir.contains('\0')
        || !h.data_dir.is_absolute()
    {
        return None;
    }
    HostLine::new(json!({
        "type": "hello",
        "build": h.build,
        "platform": h.platform,
        "data_dir": dir,
        "server_switch_on": h.server_switch_on,
        "device_opt_in": h.device_opt_in,
    }))
}

pub fn public_key() -> HostLine {
    HostLine(String::from("{\"type\":\"public_key\"}\n"))
}

/// `connect`, or none when a field is outside what the broker takes. `ws_url` has passed
/// the host's own socket rule (`relay_url`) already.
pub fn connect(
    ws_url: &str,
    relay_key: &Secret,
    device_id: &str,
    pins: &[String],
) -> Option<HostLine> {
    let key = relay_key.expose();
    let url_ok = ws_url.len() <= MAX_WS_URL_BYTES && ws_url.bytes().all(|b| b.is_ascii_graphic());
    let key_ok =
        (1..=MAX_RELAY_KEY_BYTES).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_graphic());
    if !url_ok || !key_ok || !valid_id(device_id) {
        return None;
    }
    let mut line = json!({
        "type": "connect",
        "ws_url": ws_url,
        "relay_key": key,
        "device_id": device_id,
    });
    // Left out for a server that is not pinned.
    if !pins.is_empty() {
        line["pins"] = json!(pins);
    }
    HostLine::new(line)
}

/// `pins`: the pins of the server the last `connect` named changed; none removes them.
pub fn pins(pins: &[String]) -> HostLine {
    HostLine(format!("{}\n", json!({ "type": "pins", "pins": pins })))
}

/// The person's pause: a running action ends between two input events, and grants stay.
pub fn pause() -> HostLine {
    HostLine(String::from("{\"type\":\"pause\"}\n"))
}

/// Holds (`true`) or releases the broker's input while another broker's prompt is on screen.
pub fn hold(on: bool) -> HostLine {
    HostLine(format!("{}\n", json!({ "type": "hold", "on": on })))
}

/// The person's answer to a consent request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Answer {
    Allow,
    Deny,
}

/// The longest folder path the broker takes, in bytes.
const MAX_FOLDER_PATH_BYTES: usize = 4096;

/// `consent`. `folder_path` is the folder the person picked for a request naming
/// `folder:pick`, sent only with an allow; it goes to the broker alone and never leaves
/// the device.
pub fn consent(request_id: &str, answer: Answer, folder_path: Option<&str>) -> Option<HostLine> {
    if !valid_id(request_id) {
        return None;
    }
    let mut line = json!({ "type": "consent", "request_id": request_id });
    match answer {
        Answer::Allow => {
            line["answer"] = json!("allow");
            if let Some(path) = folder_path {
                let ok = !path.is_empty()
                    && path.len() <= MAX_FOLDER_PATH_BYTES
                    && !path.chars().any(char::is_control);
                if !ok {
                    return None;
                }
                line["folder_path"] = json!(path);
            }
        }
        Answer::Deny => line["answer"] = json!("deny"),
    }
    HostLine::new(line)
}

/// `approval`: the person's answer in the approval prompt.
pub fn approval(approval_id: &str, answer: Answer) -> Option<HostLine> {
    if !valid_id(approval_id) {
        return None;
    }
    let answer = match answer {
        Answer::Allow => "allow",
        Answer::Deny => "deny",
    };
    HostLine::new(json!({ "type": "approval", "approval_id": approval_id, "answer": answer }))
}

/// `indicator`: the access indicator is on screen and tells of this access, or is not on
/// screen. The broker runs no command until its words match the access that is live.
pub fn indicator(shown: Option<&ShownAccess>) -> HostLine {
    let mut line = json!({ "type": "indicator" });
    // The broker would end on an id it refuses; without one it runs nothing.
    if let Some(shown) = shown.filter(|s| valid_id(&s.grant_id)) {
        line["grant_id"] = json!(shown.grant_id);
        line["live_grants"] = json!(shown.live_grants);
        line["live_agents"] = json!(shown.live_agents);
    }
    HostLine(format!("{line}\n"))
}

pub fn stop() -> HostLine {
    HostLine(String::from("{\"type\":\"stop\",\"scope\":\"all\"}\n"))
}

pub fn resume() -> HostLine {
    HostLine(String::from("{\"type\":\"resume\"}\n"))
}

/// The person's stop of one grant: the broker revokes it at once, and the other grants stay.
pub fn stop_grant(grant_id: &str) -> Option<HostLine> {
    if !valid_id(grant_id) {
        return None;
    }
    HostLine::new(json!({ "type": "stop", "scope": "grant", "grant_id": grant_id }))
}

pub fn shutdown() -> HostLine {
    HostLine(String::from("{\"type\":\"shutdown\"}\n"))
}

/// A grant's mode, as the broker reports it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Mode {
    pub access: String,
    pub presence: String,
}

/// The strongest grant the broker holds live, and how many are live beside it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub struct ActiveGrant {
    pub grant_id: String,
    pub agent_id: String,
    /// The agent's name in the request the person approved: untrusted until
    /// `consent::shown_grant` made it plain. None from an older broker.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    pub mode: Mode,
    pub resource: String,
    pub actions: Vec<String>,
    pub expires_at_ms: u64,
    /// How many grants are live, and for how many agents, this one included. An older
    /// broker does not say, and tells of this one only.
    #[serde(default = "one")]
    pub live_grants: u32,
    #[serde(default = "one")]
    pub live_agents: u32,
}

/// One live grant, as `state` lists it. Its members are as in [`ActiveGrant`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub struct LiveGrant {
    pub grant_id: String,
    pub agent_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    pub mode: Mode,
    pub resource: String,
    pub actions: Vec<String>,
    pub expires_at_ms: u64,
}

/// The access the indicator's words tell of.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShownAccess {
    pub grant_id: String,
    pub live_grants: u32,
    pub live_agents: u32,
}

impl From<&ActiveGrant> for ShownAccess {
    fn from(g: &ActiveGrant) -> Self {
        Self {
            grant_id: g.grant_id.clone(),
            live_grants: g.live_grants,
            live_agents: g.live_agents,
        }
    }
}

fn one() -> u32 {
    1
}

/// The relay's connection, as the broker reports it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Relay {
    Connecting,
    Attached,
    Offline,
}

/// `state`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct BrokerState {
    pub relay: Relay,
    pub stopped: bool,
    pub paused: bool,
    #[serde(default)]
    pub active_grant: Option<ActiveGrant>,
    /// Every live grant, strongest first. An older broker does not list them.
    #[serde(default)]
    pub grants: Vec<LiveGrant>,
    /// `person` or `takeover`; left out when the broker does not know.
    #[serde(default)]
    pub paused_by: Option<String>,
    /// `certificate_pin` while the socket is down because the server's certificate did
    /// not match its pins.
    #[serde(default)]
    pub relay_refusal: Option<String>,
}

/// Whether the broker's desktop provider notices the person using the mouse or keyboard,
/// and so pauses the agent.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Takeover {
    Reliable,
    /// It may miss it.
    BestEffort,
    /// It never does (Wayland).
    None,
    /// The broker did not say, or said something this host does not know.
    #[default]
    #[serde(other)]
    Unknown,
}

/// `consent_request`. `reason` is the agent's own words: untrusted, shown apart.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct ConsentRequest {
    pub request_id: String,
    pub agent_name: String,
    #[serde(default)]
    pub reason: Option<String>,
    pub mode: Mode,
    pub resource: String,
    pub actions: Vec<String>,
    /// For a request naming a folder picked before, the name it had when it was picked.
    #[serde(default)]
    pub folder_label: Option<String>,
    #[serde(default)]
    pub takeover: Takeover,
}

/// What an approval shows of the command, by its action: for a write where, how and how
/// much, and the start of the content when it is text; for typing and the clipboard the
/// start of the text; the keys, the app, or the path. All of it is the agent's, untrusted.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
pub struct ApprovalPreview {
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub bytes: Option<u64>,
    /// True when the content or text goes on past what is shown.
    #[serde(default)]
    pub truncated: bool,
    /// The start of a write's content, when it is text.
    #[serde(default)]
    pub content_head: Option<String>,
    /// A write's content is not text, so none is shown.
    #[serde(default)]
    pub binary: bool,
    /// The start of the text to type or put on the clipboard.
    #[serde(default)]
    pub text_head: Option<String>,
    #[serde(default)]
    pub keys: Option<Vec<String>>,
    #[serde(default)]
    pub app_id: Option<String>,
}

/// The element an element action acts on, as the broker read it from the application.
#[derive(Clone, PartialEq, Eq, Deserialize)]
pub struct ElementTarget {
    /// The contract's platform-neutral role.
    pub role: String,
    /// The application's own name for it, untrusted; empty when it has none.
    #[serde(default)]
    pub name: String,
}

impl std::fmt::Debug for ElementTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The name is what is on the person's screen; never print it.
        write!(f, "ElementTarget({})", self.role)
    }
}

/// `approval_request`: one command the Gateway asks the person to approve.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct ApprovalRequest {
    pub approval_id: String,
    pub agent_name: String,
    pub resource: String,
    pub action: String,
    #[serde(default)]
    pub folder_label: Option<String>,
    #[serde(default)]
    pub preview: Option<ApprovalPreview>,
    /// For an element action, what the element is. A broker without it shows none.
    #[serde(default)]
    pub target: Option<ElementTarget>,
    /// How long the broker waits for the answer, at most; a request sent again after a
    /// re-attach waits only for what is left of its time.
    #[serde(default)]
    pub wait_ms: Option<u64>,
}

/// The resource of a request asking the person to pick a folder.
pub const FOLDER_PICK: &str = "folder:pick";

/// A message from the broker.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BrokerEvent {
    Ready {
        broker_version: String,
        /// Whether windows can be read in this session; false when the broker does not say.
        reads_windows: bool,
    },
    PublicKey {
        key: String,
    },
    State(BrokerState),
    ConsentRequest(ConsentRequest),
    ApprovalRequest(ApprovalRequest),
    /// The consent prompt for this request closes unanswered: the workspace policy changed.
    ConsentClosed {
        request_id: String,
    },
    /// The approval prompt for this request closes unanswered: the Gateway withdrew it, or
    /// the broker's socket dropped.
    ApprovalClosed {
        approval_id: String,
    },
    Activity {
        action: String,
        at_ms: u64,
    },
    NeedTicket,
    /// `hold` was applied.
    Held {
        on: bool,
    },
    Error {
        code: String,
    },
    /// The person's approval did not take effect. Only the code is read: what the person
    /// is told depends on it alone, in the host's own words. (`grant_not_created` also names
    /// the consent request, which the host does not need: that prompt is already closed.)
    GrantFailed {
        code: String,
    },
    /// A message of a type this host does not know, or one it could not read.
    Unknown,
}

#[derive(Deserialize)]
struct Tag {
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Deserialize)]
struct ReadyWire {
    #[serde(default)]
    reads_windows: bool,
    broker_version: String,
}

#[derive(Deserialize)]
struct KeyWire {
    key: String,
}

#[derive(Deserialize)]
struct ActivityWire {
    action: String,
    at_ms: u64,
}

#[derive(Deserialize)]
struct HeldWire {
    on: bool,
}

#[derive(Deserialize)]
struct ErrorWire {
    code: String,
}

#[derive(Deserialize)]
struct ConsentClosedWire {
    request_id: String,
}

#[derive(Deserialize)]
struct ApprovalClosedWire {
    approval_id: String,
}

/// Reads one broker line (without its line break).
pub fn parse_broker_line(line: &[u8]) -> BrokerEvent {
    fn body<T: serde::de::DeserializeOwned>(line: &[u8]) -> Option<T> {
        serde_json::from_slice(line).ok()
    }
    let Some(tag) = body::<Tag>(line) else {
        return BrokerEvent::Unknown;
    };
    let event = match tag.kind.as_str() {
        "ready" => body::<ReadyWire>(line).map(|w| BrokerEvent::Ready {
            broker_version: w.broker_version,
            reads_windows: w.reads_windows,
        }),
        "public_key" => body::<KeyWire>(line).map(|w| BrokerEvent::PublicKey { key: w.key }),
        "state" => body::<BrokerState>(line).map(BrokerEvent::State),
        "consent_request" => body::<ConsentRequest>(line)
            .filter(|c| valid_id(&c.request_id))
            .map(BrokerEvent::ConsentRequest),
        "approval_request" => body::<ApprovalRequest>(line)
            .filter(|a| valid_id(&a.approval_id))
            .map(BrokerEvent::ApprovalRequest),
        "consent_closed" => body::<ConsentClosedWire>(line)
            .filter(|c| valid_id(&c.request_id))
            .map(|c| BrokerEvent::ConsentClosed {
                request_id: c.request_id,
            }),
        "approval_closed" => body::<ApprovalClosedWire>(line)
            .filter(|a| valid_id(&a.approval_id))
            .map(|a| BrokerEvent::ApprovalClosed {
                approval_id: a.approval_id,
            }),
        "activity" => body::<ActivityWire>(line).map(|w| BrokerEvent::Activity {
            action: w.action,
            at_ms: w.at_ms,
        }),
        "need_ticket" => Some(BrokerEvent::NeedTicket),
        "held" => body::<HeldWire>(line).map(|w| BrokerEvent::Held { on: w.on }),
        "error" => body::<ErrorWire>(line).map(|w| BrokerEvent::Error { code: w.code }),
        "grant_failed" => {
            body::<ErrorWire>(line).map(|w| BrokerEvent::GrantFailed { code: w.code })
        }
        _ => None,
    };
    event.unwrap_or(BrokerEvent::Unknown)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn text(line: Option<HostLine>) -> Value {
        let line = line.expect("a line");
        let s = std::str::from_utf8(line.as_bytes()).unwrap();
        assert!(s.ends_with('\n') && !s[..s.len() - 1].contains('\n'));
        serde_json::from_str(s).unwrap()
    }

    fn data_dir() -> PathBuf {
        std::env::temp_dir().join("computer-use")
    }

    #[test]
    fn writes_each_host_message_in_the_brokers_shape() {
        let dir = data_dir();
        let hello_line = text(hello(&Hello {
            build: "sh.dewee.desktop.beta",
            platform: "macos",
            data_dir: &dir,
            server_switch_on: true,
            device_opt_in: true,
        }));
        assert_eq!(hello_line["type"], "hello");
        assert_eq!(hello_line["build"], "sh.dewee.desktop.beta");
        assert_eq!(hello_line["data_dir"], dir.to_str().unwrap());
        assert_eq!(hello_line.as_object().unwrap().len(), 6);
        assert_eq!(text(Some(public_key())), json!({"type": "public_key"}));
        let key = Secret::new("rk_value".into());
        assert_eq!(
            text(connect("wss://gw.example/ws", &key, "dev-1", &[])),
            json!({"type": "connect", "ws_url": "wss://gw.example/ws", "relay_key": "rk_value", "device_id": "dev-1"})
        );
        assert_eq!(
            text(consent("req-1", Answer::Deny, None)),
            json!({"type": "consent", "request_id": "req-1", "answer": "deny"})
        );
        assert_eq!(
            text(consent("req-1", Answer::Allow, Some("/home/someone/Notes"))),
            json!({"type": "consent", "request_id": "req-1", "answer": "allow",
                "folder_path": "/home/someone/Notes"})
        );
        // A deny never carries the folder.
        assert_eq!(
            text(consent("req-1", Answer::Deny, Some("/home/someone/Notes"))),
            json!({"type": "consent", "request_id": "req-1", "answer": "deny"})
        );
        assert_eq!(text(Some(stop())), json!({"type": "stop", "scope": "all"}));
        assert_eq!(
            text(stop_grant("g-1")),
            json!({"type": "stop", "scope": "grant", "grant_id": "g-1"})
        );
        assert!(stop_grant("g 1").is_none());
        assert_eq!(text(Some(resume())), json!({"type": "resume"}));
        assert_eq!(text(Some(pause())), json!({"type": "pause"}));
        let pinned = [String::from("sha256/AAAA")];
        assert_eq!(
            text(connect("wss://gw.example/ws", &key, "dev-1", &pinned))["pins"],
            json!(["sha256/AAAA"])
        );
        assert_eq!(
            text(Some(pins(&pinned))),
            json!({"type": "pins", "pins": ["sha256/AAAA"]})
        );
        assert_eq!(text(Some(pins(&[]))), json!({"type": "pins", "pins": []}));
        assert_eq!(text(Some(shutdown())), json!({"type": "shutdown"}));
    }

    #[test]
    fn never_writes_a_line_the_broker_would_refuse() {
        let dir = data_dir();
        let base = |build, platform, data_dir| {
            hello(&Hello {
                build,
                platform,
                data_dir,
                server_switch_on: true,
                device_opt_in: true,
            })
        };
        assert!(base("a b", "macos", &dir).is_none());
        assert!(base("", "macos", &dir).is_none());
        assert!(base("x", "plan9", &dir).is_none());
        assert!(base("x", "linux", std::path::Path::new("relative")).is_none());
        let key = Secret::new("rk".into());
        assert!(connect("wss://a b", &key, "dev-1", &[]).is_none());
        assert!(connect(
            "wss://gw/ws",
            &Secret::new("has space".into()),
            "dev-1",
            &[]
        )
        .is_none());
        assert!(connect("wss://gw/ws", &Secret::new(String::new()), "dev-1", &[]).is_none());
        assert!(connect("wss://gw/ws", &key, "dev/1", &[]).is_none());
        assert!(consent("req 1", Answer::Allow, None).is_none());
        assert!(consent("req-1", Answer::Allow, Some("")).is_none());
        assert!(consent("req-1", Answer::Allow, Some("/a\nb")).is_none());
    }

    #[test]
    fn reads_each_broker_message() {
        let p = |v: Value| parse_broker_line(v.to_string().as_bytes());
        assert_eq!(
            p(json!({"type": "ready", "broker_version": "0.1.0", "actions": []})),
            BrokerEvent::Ready {
                broker_version: "0.1.0".into(),
                reads_windows: false,
            }
        );
        assert_eq!(
            p(
                json!({"type": "ready", "broker_version": "0.1.0", "actions": [], "reads_windows": true})
            ),
            BrokerEvent::Ready {
                broker_version: "0.1.0".into(),
                reads_windows: true,
            }
        );
        assert_eq!(
            p(json!({"type": "public_key", "key": "ed25519:AA=="})),
            BrokerEvent::PublicKey {
                key: "ed25519:AA==".into()
            }
        );
        let BrokerEvent::State(state) = p(
            json!({"type": "state", "relay": "attached", "stopped": false, "paused": true,
            "active_grant": {"grant_id": "g-1", "agent_id": "a-1", "mode": {"access": "control", "presence": "foreground"},
            "resource": "desktop:dev-1", "actions": ["pointer.click"], "expires_at_ms": 9}}),
        ) else {
            panic!("state")
        };
        assert_eq!(state.relay, Relay::Attached);
        assert!(state.paused && !state.stopped);
        assert_eq!((state.paused_by, state.relay_refusal), (None, None));
        // A line from before the name and the counts tells of this one grant only.
        let old = state.active_grant.unwrap();
        assert_eq!(old.agent_id, "a-1");
        assert_eq!(
            (old.agent_name, old.live_grants, old.live_agents),
            (None, 1, 1)
        );
        assert!(state.grants.is_empty());
        let BrokerEvent::State(listed) = p(
            json!({"type": "state", "relay": "attached", "stopped": false, "paused": false,
            "grants": [{"grant_id": "g-2", "agent_id": "a-1", "mode": {"access": "observe", "presence": "background"},
            "resource": "clipboard:dev-1", "actions": ["clipboard.read"], "expires_at_ms": 7}]}),
        ) else {
            panic!("state")
        };
        assert_eq!(
            serde_json::to_value(&listed.grants).unwrap(),
            json!([{"grantId": "g-2", "agentId": "a-1", "mode": {"access": "observe", "presence": "background"},
                "resource": "clipboard:dev-1", "actions": ["clipboard.read"], "expiresAtMs": 7}])
        );
        let BrokerEvent::State(state) = p(
            json!({"type": "state", "relay": "attached", "stopped": false, "paused": false,
            "active_grant": {"grant_id": "g-1", "agent_id": "a-1", "agent_name": "Bot",
            "mode": {"access": "control", "presence": "foreground"},
            "resource": "desktop:dev-1", "actions": ["pointer.click"], "expires_at_ms": 9,
            "live_grants": 3, "live_agents": 2}}),
        ) else {
            panic!("state")
        };
        let grant = state.active_grant.unwrap();
        assert_eq!(
            serde_json::to_value(&grant).unwrap(),
            json!({"grantId": "g-1", "agentId": "a-1", "agentName": "Bot",
                "mode": {"access": "control", "presence": "foreground"},
                "resource": "desktop:dev-1", "actions": ["pointer.click"], "expiresAtMs": 9,
                "liveGrants": 3, "liveAgents": 2})
        );
        let BrokerEvent::ConsentRequest(c) =
            p(json!({"type": "consent_request", "request_id": "req-1",
            "agent_name": "Bot", "mode": {"access": "observe", "presence": "background"},
            "resource": "desktop:dev-1", "actions": ["screen.capture"]}))
        else {
            panic!("consent")
        };
        assert_eq!((c.request_id.as_str(), c.reason), ("req-1", None));
        assert_eq!(c.folder_label, None);
        // An older broker does not say whether it notices the person's own input.
        assert_eq!(c.takeover, Takeover::Unknown);
        for (name, takeover) in [
            ("reliable", Takeover::Reliable),
            ("best_effort", Takeover::BestEffort),
            ("none", Takeover::None),
            ("later", Takeover::Unknown),
        ] {
            let BrokerEvent::ConsentRequest(c) =
                p(json!({"type": "consent_request", "request_id": "req-1",
                "agent_name": "Bot", "mode": {"access": "control", "presence": "foreground"},
                "resource": "desktop:dev-1", "actions": ["pointer.click"], "takeover": name}))
            else {
                panic!("consent")
            };
            assert_eq!(c.takeover, takeover, "{name}");
        }
        let BrokerEvent::ConsentRequest(f) =
            p(json!({"type": "consent_request", "request_id": "req-2",
            "agent_name": "Bot", "mode": {"access": "observe", "presence": "foreground"},
            "resource": "folder:fld-aaaaaaaaaaaaaaaaaaaaaaaaaa", "actions": ["files.read"],
            "folder_label": "Notes"}))
        else {
            panic!("consent")
        };
        assert_eq!(f.folder_label.as_deref(), Some("Notes"));
        let BrokerEvent::ApprovalRequest(a) = p(json!({"type": "approval_request",
            "approval_id": "apr-1", "agent_name": "Bot",
            "resource": "folder:fld-aaaaaaaaaaaaaaaaaaaaaaaaaa", "action": "files.write",
            "folder_label": "Notes",
            "preview": {"path": "draft.md", "mode": "create", "bytes": 12}}))
        else {
            panic!("approval")
        };
        assert_eq!(a.preview.unwrap().bytes, Some(12));
        let BrokerEvent::ApprovalRequest(a) = p(json!({"type": "approval_request",
            "approval_id": "apr-2", "agent_name": "Bot",
            "resource": "folder:fld-aaaaaaaaaaaaaaaaaaaaaaaaaa", "action": "files.write",
            "preview": {"path": "a.md", "mode": "replace", "bytes": 9, "truncated": true,
                        "content_head": "abc"}}))
        else {
            panic!("approval")
        };
        let preview = a.preview.unwrap();
        assert_eq!(preview.content_head.as_deref(), Some("abc"));
        assert!(preview.truncated && !preview.binary);
        // An approval the workspace policy asks for.
        let BrokerEvent::ApprovalRequest(a) = p(json!({"type": "approval_request",
            "approval_id": "apr-3", "agent_name": "Bot", "resource": "desktop:dev-1",
            "action": "keyboard.type", "preview": {"text_head": "hi", "truncated": false}}))
        else {
            panic!("approval")
        };
        assert_eq!(a.preview.unwrap().text_head.as_deref(), Some("hi"));
        assert_eq!(a.target, None);
        let BrokerEvent::ApprovalRequest(a) = p(json!({"type": "approval_request",
            "approval_id": "a", "agent_name": "Bot", "resource": "app:org.editor",
            "action": "elements.press", "preview": {"element_id": "el-1"},
            "target": {"role": "button", "name": "Save"}}))
        else {
            panic!("an approval request")
        };
        let target = a.target.unwrap();
        assert_eq!(
            (target.role.as_str(), target.name.as_str()),
            ("button", "Save")
        );
        assert_eq!(format!("{target:?}"), "ElementTarget(button)");
        assert_eq!(
            p(json!({"type": "consent_closed", "request_id": "req-2"})),
            BrokerEvent::ConsentClosed {
                request_id: "req-2".into()
            }
        );
        assert_eq!(
            p(json!({"type": "approval_closed", "approval_id": "apr-2"})),
            BrokerEvent::ApprovalClosed {
                approval_id: "apr-2".into()
            }
        );
        assert_eq!(
            p(json!({"type": "approval_closed", "approval_id": "apr 2"})),
            BrokerEvent::Unknown
        );
        assert_eq!(
            text(approval("apr-1", Answer::Allow)),
            json!({"type": "approval", "approval_id": "apr-1", "answer": "allow"})
        );
        assert!(approval("apr 1", Answer::Deny).is_none());
        assert_eq!(
            p(
                json!({"type": "activity", "command_id": "c", "action": "pointer.click", "at_ms": 5})
            ),
            BrokerEvent::Activity {
                action: "pointer.click".into(),
                at_ms: 5
            }
        );
        assert_eq!(p(json!({"type": "need_ticket"})), BrokerEvent::NeedTicket);
        assert_eq!(
            p(json!({"type": "held", "on": true})),
            BrokerEvent::Held { on: true }
        );
        assert_eq!(
            p(json!({"type": "error", "code": "capability_off", "message": "computer use is off"})),
            BrokerEvent::Error {
                code: "capability_off".into()
            }
        );
        assert_eq!(
            p(
                json!({"type": "grant_failed", "request_id": "req-1", "code": "grant_not_created", "message": "gateway text"})
            ),
            BrokerEvent::GrantFailed {
                code: "grant_not_created".into()
            }
        );
        assert_eq!(
            p(json!({"type": "grant_failed", "code": "lease_behind"})),
            BrokerEvent::GrantFailed {
                code: "lease_behind".into()
            }
        );
        assert_eq!(
            p(json!({"type": "grant_failed", "request_id": "a b", "code": "grant_not_created"})),
            BrokerEvent::GrantFailed {
                code: "grant_not_created".into()
            }
        );
        assert_eq!(
            p(json!({"type": "grant_failed", "request_id": "req-1"})),
            BrokerEvent::Unknown
        );
        assert_eq!(p(json!({"type": "later"})), BrokerEvent::Unknown);
        assert_eq!(parse_broker_line(b"not json"), BrokerEvent::Unknown);
        assert_eq!(
            p(
                json!({"type": "consent_request", "request_id": "a b", "agent_name": "x",
                "mode": {"access": "observe", "presence": "background"}, "resource": "r", "actions": []})
            ),
            BrokerEvent::Unknown
        );
    }
}
