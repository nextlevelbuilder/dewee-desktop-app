//! Background element actions (ADR-039 §13): finding, reading, pressing and setting the
//! accessibility elements of one application, without the foreground, the pointer, the
//! keyboard or the clipboard. This module holds their arguments and mode check, what a
//! provider reports, and the ids under which the broker hands elements to an agent.
//!
//! One of them, `elements.capture`, pictures one window of that application from the
//! window's own content, for what the elements do not tell. It has no coordinates and no
//! capture id, so nothing can point into it.

use crate::action::{AppId, ImageFormat, WindowId};
use crate::command::resource_names_this_device;
use crate::provider::ProviderError;
use dewee_device_broker::Risk;
use dewee_device_protocol::{
    is_element_action, lower_hex, parse_command, Access, ActionName, CommandEnvelope, FailureCode,
    ParsedCommand, Presence, ResourceRef, ELEMENT_ACTIONS, ELEMENT_ROLES, MAX_ELEMENTS,
    MAX_ELEMENT_NAME_CHARS, MAX_ELEMENT_NAME_FILTER_CHARS, MAX_ELEMENT_VALUE_CHARS,
};
use serde_json::{Map, Value};
use std::collections::VecDeque;
use std::fmt;

/// The widest a picture may be asked for, in pixels: the contract's largest coordinate.
const MAX_PICTURE_WIDTH: u64 = 1 << 20;

/// The longest text `elements.set_value` writes, in characters, as `keyboard.type`.
const MAX_SET_VALUE_CHARS: usize = crate::action::MAX_TYPE_CHARS;

/// How long an element id can be used after it was last handed out. Longer than the person
/// may take over an approval, and every use reads the element again first.
pub const ELEMENT_TTL_MS: u64 = 15 * 60_000;

/// The most element ids held at once; the oldest is forgotten past it.
pub const MAX_HELD_ELEMENTS: usize = 1_000;

/// A platform-neutral accessibility role.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ElementRole {
    /// A push button.
    Button,
    /// A checkbox or switch.
    Checkbox,
    /// A combo box or drop-down.
    Combobox,
    /// A container of other elements.
    Group,
    /// Static text.
    Label,
    /// A link.
    Link,
    /// A list, table or tree.
    List,
    /// One item of a list, table or tree.
    ListItem,
    /// An item of a menu.
    MenuItem,
    /// Anything else.
    Other,
    /// A radio button.
    Radio,
    /// A slider or stepper.
    Slider,
    /// A tab.
    Tab,
    /// A multi-line text field.
    TextArea,
    /// A single-line text field.
    TextField,
    /// A window or dialog.
    Window,
}

impl ElementRole {
    /// Every role, in the contract's order.
    pub const ALL: [Self; 16] = [
        Self::Button,
        Self::Checkbox,
        Self::Combobox,
        Self::Group,
        Self::Label,
        Self::Link,
        Self::List,
        Self::ListItem,
        Self::MenuItem,
        Self::Other,
        Self::Radio,
        Self::Slider,
        Self::Tab,
        Self::TextArea,
        Self::TextField,
        Self::Window,
    ];

    /// The role's wire name.
    pub fn as_str(self) -> &'static str {
        ELEMENT_ROLES[self as usize]
    }

    fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|r| r.as_str() == name)
    }
}

/// One background element action with its arguments.
#[derive(Clone, PartialEq, Eq)]
pub enum ElementAction {
    /// `elements.find`.
    Find {
        /// The window to look in; every window of the application when absent.
        window: Option<WindowId>,
        /// Only elements of this role.
        role: Option<ElementRole>,
        /// Only elements whose name contains this text.
        name: Option<String>,
        /// The most elements to return.
        limit: usize,
    },
    /// `elements.read`.
    Read {
        /// The window the element is in.
        window: WindowId,
        /// The id `elements.find` handed out.
        element: String,
    },
    /// `elements.press`.
    Press {
        /// The window the element is in.
        window: WindowId,
        /// The id `elements.find` handed out.
        element: String,
    },
    /// `elements.set_value`.
    SetValue {
        /// The window the element is in.
        window: WindowId,
        /// The id `elements.find` handed out.
        element: String,
        /// The whole new value.
        value: String,
    },
    /// `elements.capture`: a picture of one window.
    Capture {
        /// The window to picture.
        window: WindowId,
        /// The widest the picture may be.
        max_width: Option<u32>,
        /// The image format.
        format: ImageFormat,
    },
}

impl fmt::Debug for ElementAction {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Names and values are the person's or the agent's text; never print them.
        f.write_str(self.name())
    }
}

impl ElementAction {
    /// The wire names, in the contract's order.
    pub const NAMES: &'static [&'static str] = &ELEMENT_ACTIONS;

    /// The access the action table gives `name`, or `None` for a name outside it.
    pub fn access_of(name: &str) -> Option<Access> {
        match name {
            "elements.find" | "elements.read" | "elements.capture" => Some(Access::Observe),
            "elements.press" | "elements.set_value" => Some(Access::Control),
            _ => None,
        }
    }

    /// The action's wire name.
    pub fn name(&self) -> &'static str {
        match self {
            Self::Find { .. } => "elements.find",
            Self::Read { .. } => "elements.read",
            Self::Press { .. } => "elements.press",
            Self::SetValue { .. } => "elements.set_value",
            Self::Capture { .. } => "elements.capture",
        }
    }

    /// Whether the action observes or controls.
    pub fn access(&self) -> Access {
        match self {
            Self::Find { .. } | Self::Read { .. } | Self::Capture { .. } => Access::Observe,
            Self::Press { .. } | Self::SetValue { .. } => Access::Control,
        }
    }

    /// The local risk floor. The broker uses the stricter of this and the Gateway's risk.
    pub fn risk_floor(&self) -> Risk {
        match self.access() {
            Access::Observe => Risk::Low,
            Access::Control => Risk::Medium,
        }
    }

    /// The window and element an action on one element names.
    pub fn element(&self) -> Option<(&WindowId, &str)> {
        match self {
            Self::Find { .. } | Self::Capture { .. } => None,
            Self::Read { window, element }
            | Self::Press { window, element }
            | Self::SetValue {
                window, element, ..
            } => Some((window, element)),
        }
    }

    /// The window the action is confined to, when it names one.
    pub fn window(&self) -> Option<&WindowId> {
        match self {
            Self::Find { window, .. } => window.as_ref(),
            Self::Capture { window, .. } => Some(window),
            _ => self.element().map(|(window, _)| window),
        }
    }

    /// Reads the arguments into their shape: `invalid_command` for an unknown, missing,
    /// mistyped or out-of-bounds member.
    pub fn parse(action: &ActionName, args: &Map<String, Value>) -> Result<Self, FailureCode> {
        let invalid = FailureCode::InvalidCommand;
        let allowed: &[&str] = match action.as_str() {
            "elements.find" => &["window_id", "role", "name", "limit"],
            "elements.read" | "elements.press" => &["window_id", "element_id"],
            "elements.set_value" => &["window_id", "element_id", "value"],
            "elements.capture" => &["window_id", "max_width", "format"],
            _ => return Err(invalid),
        };
        if args.keys().any(|k| !allowed.contains(&k.as_str())) {
            return Err(invalid);
        }
        let text = |name: &str| match args.get(name) {
            None => Ok(None),
            Some(v) => v.as_str().map(Some).ok_or(invalid),
        };
        let window = text("window_id")?
            .map(|w| WindowId::new(w).map_err(|_| invalid))
            .transpose()?;
        if action.as_str() == "elements.find" {
            let role = text("role")?
                .map(|r| ElementRole::parse(r).ok_or(invalid))
                .transpose()?;
            let name = text("name")?;
            if name.is_some_and(|n| {
                !(1..=MAX_ELEMENT_NAME_FILTER_CHARS).contains(&n.chars().count())
                    || n.chars().any(char::is_control)
            }) {
                return Err(invalid);
            }
            let limit = match args.get("limit") {
                None => MAX_ELEMENTS,
                Some(v) => v
                    .as_u64()
                    .and_then(|n| usize::try_from(n).ok())
                    .filter(|n| (1..=MAX_ELEMENTS).contains(n))
                    .ok_or(invalid)?,
            };
            return Ok(Self::Find {
                window,
                role,
                name: name.map(str::to_owned),
                limit,
            });
        }
        let window = window.ok_or(invalid)?;
        if action.as_str() == "elements.capture" {
            let max_width = match args.get("max_width") {
                None => None,
                Some(v) => Some(
                    v.as_u64()
                        .filter(|n| (1..=MAX_PICTURE_WIDTH).contains(n))
                        .and_then(|n| u32::try_from(n).ok())
                        .ok_or(invalid)?,
                ),
            };
            let format = match text("format")? {
                None => ImageFormat::default(),
                Some("png") => ImageFormat::Png,
                Some("jpeg") => ImageFormat::Jpeg,
                Some(_) => return Err(invalid),
            };
            return Ok(Self::Capture {
                window,
                max_width,
                format,
            });
        }
        let element = text("element_id")?.ok_or(invalid)?;
        if !is_element_id(element) {
            return Err(invalid);
        }
        let element = element.to_owned();
        Ok(match action.as_str() {
            "elements.read" => Self::Read { window, element },
            "elements.press" => Self::Press { window, element },
            _ => {
                let value = text("value")?.ok_or(invalid)?;
                if value.chars().count() > MAX_SET_VALUE_CHARS
                    || value
                        .chars()
                        .any(|c| c.is_control() && c != '\n' && c != '\t')
                {
                    return Err(invalid);
                }
                Self::SetValue {
                    window,
                    element,
                    value: value.to_owned(),
                }
            }
        })
    }
}

/// True for an id in the alphabet the contract gives element ids.
fn is_element_id(id: &str) -> bool {
    WindowId::new(id).is_ok()
}

/// True when `cmd` names a background element action. Such a command is checked only by
/// [`check_elements_command`].
pub fn is_elements_command(cmd: &CommandEnvelope) -> bool {
    is_element_action(cmd.action.as_str())
}

/// Checks an element command against the action table and its mode, in the Gateway's order,
/// and returns it with the application it acts on:
///
/// - a resource other than `app:<app id>`, or a presence other than background, is
///   `invalid_command`;
/// - a control action under observe access is `wrong_mode`;
/// - bad arguments are `invalid_command`;
/// - so is a `target_id` other than `window:<id>` of the window the arguments name, or,
///   for an `elements.find` naming none, the application resource itself.
pub fn check_elements_command(
    cmd: &CommandEnvelope,
) -> Result<(ElementAction, AppId), FailureCode> {
    let invalid = FailureCode::InvalidCommand;
    let resource = cmd.resource.as_str();
    let app = resource
        .strip_prefix("app:")
        .and_then(|a| AppId::new(a).ok())
        .ok_or(invalid)?;
    if !resource_names_this_device(&cmd.resource, cmd.device_id.as_str())
        || cmd.mode.presence != Presence::Background
    {
        return Err(invalid);
    }
    match ElementAction::access_of(cmd.action.as_str()) {
        None => return Err(invalid),
        Some(Access::Control) if cmd.mode.access != Access::Control => {
            return Err(FailureCode::WrongMode)
        }
        Some(_) => {}
    }
    let action = ElementAction::parse(&cmd.action, &cmd.args)?;
    let target = cmd.target_id.as_str();
    let target_ok = match action.window() {
        Some(window) => target.strip_prefix("window:") == Some(window.as_str()),
        None => target == resource,
    };
    if !target_ok {
        return Err(invalid);
    }
    Ok((action, app))
}

/// Parses an element command from the wire and checks it with [`check_elements_command`].
pub fn parse_elements_command(bytes: &[u8]) -> Result<(ParsedCommand, ElementAction), FailureCode> {
    let cmd = parse_command(bytes).map_err(|e| e.code)?;
    let (action, _) = check_elements_command(&cmd)?;
    Ok((cmd, action))
}

/// Why an installation offers no background action.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackgroundReason {
    /// This provider has no background actions yet.
    NotImplemented,
    /// This OS version lacks what they need.
    UnsupportedOs,
    /// The compositor or session type has no supported path.
    UnsupportedCompositor,
    /// The OS permission they need is missing: on macOS the Accessibility permission, on
    /// Linux an accessibility bus that cannot be reached.
    PermissionMissing,
}

impl BackgroundReason {
    /// The wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotImplemented => "not_implemented",
            Self::UnsupportedOs => "unsupported_os",
            Self::UnsupportedCompositor => "unsupported_compositor",
            Self::PermissionMissing => "permission_missing",
        }
    }
}

/// The desktop session the provider runs in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SessionType {
    /// The macOS window server.
    Aqua,
    /// An X11 session.
    X11,
    /// A Wayland session.
    Wayland,
    /// A Windows interactive session.
    Windows,
    /// Not determined.
    #[default]
    Unknown,
}

impl SessionType {
    /// The wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Aqua => "aqua",
            Self::X11 => "x11",
            Self::Wayland => "wayland",
            Self::Windows => "windows",
            Self::Unknown => "unknown",
        }
    }
}

/// What a provider can do in the background here, and the facts about the system the
/// broker declares with it (`computer.device.capabilities`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackgroundSupport {
    /// The element actions it supports: none, or at least `elements.find` and
    /// `elements.read`.
    pub actions: Vec<&'static str>,
    /// Why `actions` is empty; `None` when it is not.
    pub reason: Option<BackgroundReason>,
    /// The OS version, when known.
    pub os_version: Option<String>,
    /// The OS build, when known.
    pub os_build: Option<String>,
    /// The kind of desktop session.
    pub session: SessionType,
    /// The compositor or window manager, when known.
    pub compositor: Option<String>,
}

impl BackgroundSupport {
    /// No background action, for `reason`.
    pub fn unsupported(reason: BackgroundReason) -> Self {
        Self {
            actions: Vec::new(),
            reason: Some(reason),
            os_version: None,
            os_build: None,
            session: SessionType::Unknown,
            compositor: None,
        }
    }

    /// Whether `action` is offered: only an element action, and only beside `elements.find`
    /// and `elements.read`, without which no element can be named or checked.
    pub fn supports(&self, action: &str) -> bool {
        let has = |name: &str| self.actions.contains(&name);
        is_element_action(action) && has("elements.find") && has("elements.read") && has(action)
    }
}

/// A provider's own reference to an element, such as an accessibility object path. It never
/// leaves the device: the agent sees only the broker's element id.
#[derive(Clone, PartialEq, Eq)]
pub struct ElementHandle(pub String);

impl fmt::Debug for ElementHandle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ElementHandle")
    }
}

/// One accessibility element as a provider reads it. Its strings come from the application
/// and are untrusted.
#[derive(Clone, PartialEq, Eq)]
pub struct ElementNode {
    /// The provider's reference to it.
    pub handle: ElementHandle,
    /// The window it is in.
    pub window: WindowId,
    /// Its role.
    pub role: ElementRole,
    /// Its accessible name; empty when it has none.
    pub name: String,
    /// Its value, when it has one. A provider never reads a secure element's value.
    pub value: Option<String>,
    /// Whether it accepts actions now.
    pub enabled: bool,
    /// Whether the accessibility interface can press it.
    pub press: bool,
    /// Whether the accessibility interface can set its value.
    pub set_value: bool,
    /// A password field or other secure input.
    pub secure: bool,
}

impl fmt::Debug for ElementNode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Names and values are what is on the person's screen; never print them.
        write!(f, "ElementNode({:?}, {})", self.window, self.role.as_str())
    }
}

/// What `elements.find` asks a provider for.
#[derive(Clone, PartialEq, Eq)]
pub struct ElementQuery {
    /// Only this window; every window of the application when absent.
    pub window: Option<WindowId>,
    /// Only this role.
    pub role: Option<ElementRole>,
    /// Only names containing this text, without regard to case.
    pub name: Option<String>,
    /// The most elements to return.
    pub limit: usize,
}

/// What a provider found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FoundElements {
    /// At most the query's `limit`, in the order a person would read them.
    pub elements: Vec<ElementNode>,
    /// True when more elements match than are listed.
    pub truncated: bool,
}

/// One element as a result shows it: the node under the broker's id, cut to the contract's
/// bounds, a secure element without its value.
#[derive(Clone, PartialEq, Eq)]
pub struct ElementView {
    /// The broker's id for it.
    pub element_id: String,
    /// The window it is in.
    pub window: WindowId,
    /// Its role.
    pub role: ElementRole,
    /// Its name.
    pub name: String,
    /// Its value, when it has one and is not secure.
    pub value: Option<String>,
    /// True when `value` is only the start of it.
    pub value_truncated: bool,
    /// Whether it accepts actions now.
    pub enabled: bool,
    /// Whether `elements.press` applies.
    pub press: bool,
    /// Whether `elements.set_value` applies.
    pub set_value: bool,
    /// A password field or other secure input.
    pub secure: bool,
}

impl fmt::Debug for ElementView {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "ElementView({}, {})",
            self.element_id,
            self.role.as_str()
        )
    }
}

/// The first `max` characters of `text`, and whether that cut anything.
fn cut(text: &str, max: usize) -> (&str, bool) {
    match text.char_indices().nth(max) {
        Some((end, _)) => (&text[..end], true),
        None => (text, false),
    }
}

impl ElementView {
    /// `node` under `element_id`.
    pub(crate) fn of(element_id: String, node: &ElementNode) -> Self {
        let value = node
            .value
            .as_deref()
            .filter(|_| !node.secure)
            .map(|v| cut(v, MAX_ELEMENT_VALUE_CHARS));
        Self {
            element_id,
            window: node.window.clone(),
            role: node.role,
            name: cut(&node.name, MAX_ELEMENT_NAME_CHARS).0.to_owned(),
            value: value.map(|(v, _)| v.to_owned()),
            value_truncated: value.is_some_and(|(_, was_cut)| was_cut),
            enabled: node.enabled,
            press: node.press && !node.secure,
            set_value: node.set_value && !node.secure,
            secure: node.secure,
        }
    }
}

/// What the person is shown of an element they are asked to approve an action on: what it
/// is and what the application calls it, read from the element itself. Never its value.
#[derive(Clone, PartialEq, Eq)]
pub struct ElementTarget {
    /// Its role.
    pub role: ElementRole,
    /// Its accessible name, cut to the contract's bound; empty when it has none. The
    /// application's own words, untrusted.
    pub name: String,
}

impl ElementTarget {
    /// What `node` is.
    pub(crate) fn of(node: &ElementNode) -> Self {
        Self {
            role: node.role,
            name: cut(&node.name, MAX_ELEMENT_NAME_CHARS).0.to_owned(),
        }
    }
}

impl fmt::Debug for ElementTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Its name is what is on the person's screen; never print it.
        write!(f, "ElementTarget({})", self.role.as_str())
    }
}

/// What the broker keeps of an element it handed out, to find it again and to tell that it
/// is still the one the agent saw.
#[derive(Clone)]
pub(crate) struct Recorded {
    id: String,
    resource: ResourceRef,
    pub(crate) handle: ElementHandle,
    window: WindowId,
    role: ElementRole,
    name: String,
    seen_ms: u64,
}

impl Recorded {
    /// Whether `node` is still the element handed out: same window, role and name.
    pub(crate) fn still(&self, node: &ElementNode) -> bool {
        node.window == self.window && node.role == self.role && node.name == self.name
    }

    fn same(&self, resource: &ResourceRef, node: &ElementNode) -> bool {
        self.resource == *resource && self.handle == node.handle && self.still(node)
    }
}

/// The elements handed out, so an agent names them by ids no one can guess, each usable
/// only under the resource it was found under.
#[derive(Default)]
pub(crate) struct ElementRegistry {
    entries: VecDeque<Recorded>,
}

impl ElementRegistry {
    /// The id of `node`, found under `resource`: the one it already has, else a new one.
    /// `None`, recording nothing, when the random source fails.
    pub(crate) fn record(
        &mut self,
        resource: &ResourceRef,
        node: &ElementNode,
        now_ms: u64,
    ) -> Option<String> {
        self.entries
            .retain(|e| now_ms.saturating_sub(e.seen_ms) <= ELEMENT_TTL_MS);
        let known = self.entries.iter().position(|e| e.same(resource, node));
        let mut entry = match known.and_then(|i| self.entries.remove(i)) {
            Some(entry) => entry,
            None => {
                let mut bytes = [0u8; 16];
                getrandom::getrandom(&mut bytes).ok()?;
                Recorded {
                    id: format!("el-{}", lower_hex(&bytes)),
                    resource: resource.clone(),
                    handle: node.handle.clone(),
                    window: node.window.clone(),
                    role: node.role,
                    name: node.name.clone(),
                    seen_ms: now_ms,
                }
            }
        };
        entry.seen_ms = now_ms;
        let id = entry.id.clone();
        while self.entries.len() >= MAX_HELD_ELEMENTS {
            self.entries.pop_front();
        }
        self.entries.push_back(entry);
        Some(id)
    }

    /// The element `id` names under `resource` in `window`, while the id is live.
    pub(crate) fn get(
        &self,
        resource: &ResourceRef,
        window: &WindowId,
        id: &str,
        now_ms: u64,
    ) -> Option<Recorded> {
        self.entries
            .iter()
            .find(|e| e.id == id && e.resource == *resource && e.window == *window)
            .filter(|e| now_ms.saturating_sub(e.seen_ms) <= ELEMENT_TTL_MS)
            .cloned()
    }

    /// The element `id` names under `resource`, in whatever window, while the id is live.
    pub(crate) fn named(&self, resource: &ResourceRef, id: &str, now_ms: u64) -> Option<Recorded> {
        self.entries
            .iter()
            .find(|e| e.id == id && e.resource == *resource)
            .filter(|e| now_ms.saturating_sub(e.seen_ms) <= ELEMENT_TTL_MS)
            .cloned()
    }
}

/// The error of a provider that has no background actions.
pub(crate) fn no_background<T>() -> Result<T, ProviderError> {
    Err(ProviderError::UnsupportedAction)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(name: &str, args: Value) -> Result<ElementAction, FailureCode> {
        let Value::Object(map) = args else {
            panic!("an object")
        };
        ElementAction::parse(&ActionName::new(name).unwrap(), &map)
    }

    #[test]
    fn the_roles_are_the_contract_s_in_its_order() {
        for (role, name) in ElementRole::ALL.into_iter().zip(ELEMENT_ROLES) {
            assert_eq!(role.as_str(), name);
            assert_eq!(ElementRole::parse(name), Some(role));
        }
    }

    #[test]
    fn arguments_are_strict() {
        let bad = Err(FailureCode::InvalidCommand);
        assert!(parse("elements.find", json!({})).is_ok());
        for (name, args) in [
            ("elements.find", json!({"element_id": "el-1"})),
            ("elements.find", json!({"role": "password"})),
            ("elements.find", json!({"name": ""})),
            ("elements.find", json!({"limit": 0})),
            ("elements.find", json!({"limit": MAX_ELEMENTS + 1})),
            ("elements.find", json!({"window_id": null})),
            ("elements.press", json!({"window_id": "w-1"})),
            ("elements.press", json!({"element_id": "el-1"})),
            (
                "elements.press",
                json!({"window_id": "w-1", "element_id": "a b"}),
            ),
            (
                "elements.set_value",
                json!({"window_id": "w-1", "element_id": "el-1"}),
            ),
            (
                "elements.set_value",
                json!({"window_id": "w-1", "element_id": "el-1", "value": "a\u{0}"}),
            ),
        ] {
            assert_eq!(parse(name, args.clone()), bad, "{name} {args}");
        }
        let set = json!({"window_id": "w-1", "element_id": "el-1", "value": "a\n\tb"});
        assert!(parse("elements.set_value", set).is_ok());
    }

    fn node(handle: &str, name: &str) -> ElementNode {
        ElementNode {
            handle: ElementHandle(handle.into()),
            window: WindowId::new("w-1").unwrap(),
            role: ElementRole::TextField,
            name: name.into(),
            value: Some("v".repeat(MAX_ELEMENT_VALUE_CHARS + 1)),
            enabled: true,
            press: false,
            set_value: true,
            secure: false,
        }
    }

    #[test]
    fn an_id_is_kept_for_the_same_element_and_bound_to_its_resource() {
        let app = ResourceRef::new("app:a").unwrap();
        let other = ResourceRef::new("app:b").unwrap();
        let window = WindowId::new("w-1").unwrap();
        let mut registry = ElementRegistry::default();
        let first = registry.record(&app, &node("h1", "Title"), 1_000).unwrap();
        assert_eq!(
            registry.record(&app, &node("h1", "Title"), 2_000),
            Some(first.clone())
        );
        // A handle that now names something else gets a new id.
        assert_ne!(
            registry.record(&app, &node("h1", "Delete"), 2_000),
            Some(first.clone())
        );
        assert!(registry.get(&app, &window, &first, 3_000).is_some());
        assert!(registry.get(&other, &window, &first, 3_000).is_none());
        assert!(registry
            .get(&app, &window, &first, 3_000 + ELEMENT_TTL_MS)
            .is_none());
        for i in 0..MAX_HELD_ELEMENTS {
            registry.record(&app, &node(&format!("n{i}"), "x"), 3_000);
        }
        assert!(registry.get(&app, &window, &first, 3_000).is_none());
    }

    #[test]
    fn a_view_is_cut_and_a_secure_element_has_no_value() {
        let view = ElementView::of("el-1".into(), &node("h", "n"));
        assert_eq!(view.value.unwrap().chars().count(), MAX_ELEMENT_VALUE_CHARS);
        assert!(view.value_truncated);
        let mut secure = node("h", "Password");
        secure.secure = true;
        secure.press = true;
        let view = ElementView::of("el-1".into(), &secure);
        assert_eq!(
            (view.value, view.set_value, view.press),
            (None, false, false)
        );
        assert!(!format!("{:?}", node("h", "secret-name")).contains("secret"));
    }
}
