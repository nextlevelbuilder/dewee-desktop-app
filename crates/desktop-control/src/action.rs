//! The provider-neutral desktop action table.
//!
//! A command names an action (`ActionName`) and carries opaque JSON `args`. This module
//! turns the pair into a typed [`DesktopAction`], or refuses it. Every bound is checked
//! here, before policy, grants or a provider see the action.

use dewee_device_broker::Risk;
use dewee_device_protocol::{Access, ActionName};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::fmt;

/// Longest text one `keyboard.type` or `clipboard.write` may carry, in characters.
pub const MAX_TEXT_CHARS: usize = 4096;
/// Most keys in one `keyboard.keys` combination.
pub const MAX_KEYS: usize = 5;
/// Longest `wait`, in milliseconds.
pub const MAX_WAIT_MS: u64 = 10_000;
/// Longest display, window or app reference.
pub const MAX_REF_LEN: usize = 256;
/// Largest coordinate or size accepted, in pixels.
pub const MAX_COORD: i64 = 1 << 20;
/// Largest scroll step in one action, in lines.
pub const MAX_SCROLL: i32 = 100;

/// Why an action was refused before it reached policy or a provider. Never echoes input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActionError {
    /// The action name is not in the table.
    UnknownAction,
    /// The arguments are missing, malformed, of the wrong type or carry unknown fields.
    BadArgs,
    /// A value is outside its bound (text length, key count, coordinates, wait).
    OutOfBounds,
    /// Text contains a control character other than newline or tab.
    ControlCharacter,
    /// A key name is not known, or the combination has more than one non-modifier key.
    BadKeys,
}

impl fmt::Display for ActionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::UnknownAction => "unknown action",
            Self::BadArgs => "malformed action arguments",
            Self::OutOfBounds => "action argument out of bounds",
            Self::ControlCharacter => "text contains a control character",
            Self::BadKeys => "unknown key or invalid key combination",
        })
    }
}

impl std::error::Error for ActionError {}

macro_rules! os_ref {
    ($(#[$doc:meta])* $name:ident) => {
        $(#[$doc])*
        #[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
        pub struct $name(String);

        impl $name {
            /// Validates an OS reference: 1 to [`MAX_REF_LEN`] printable ASCII characters.
            pub fn new(s: impl Into<String>) -> Result<Self, ActionError> {
                let s = s.into();
                let ok = !s.is_empty()
                    && s.len() <= MAX_REF_LEN
                    && s.bytes().all(|b| b.is_ascii_graphic() || b == b' ');
                if ok { Ok(Self(s)) } else { Err(ActionError::OutOfBounds) }
            }

            /// The reference as given.
            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Debug for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, concat!(stringify!($name), "({:?})"), self.0)
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                let s = String::deserialize(d)?;
                Self::new(s).map_err(serde::de::Error::custom)
            }
        }
    };
}

os_ref!(
    /// A display as the provider names it (stable for the session, never a screen index
    /// the agent guesses).
    DisplayId
);
os_ref!(
    /// A window as the provider names it.
    WindowId
);
os_ref!(
    /// An application: a bundle id on macOS, a desktop-entry id on Linux.
    AppId
);

/// A point in the captured pixels of one display, origin at its top-left. The provider
/// maps it to OS coordinates with that display's scale (see [`crate::DisplayInfo::to_os`]).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Point {
    /// Display the coordinates belong to.
    pub display: DisplayId,
    /// Horizontal pixel.
    pub x: i64,
    /// Vertical pixel.
    pub y: i64,
}

/// A rectangle in captured pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rect {
    /// Left edge.
    pub x: i64,
    /// Top edge.
    pub y: i64,
    /// Width, at least 1.
    pub w: i64,
    /// Height, at least 1.
    pub h: i64,
}

/// What one capture covers.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum CaptureScope {
    /// Every display.
    Screen,
    /// One display.
    Display {
        /// Which display.
        id: DisplayId,
    },
    /// One window, captured on its own (never a screen region behind it).
    Window {
        /// Which window.
        id: WindowId,
    },
}

/// A mouse button.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Button {
    /// Primary.
    Left,
    /// Secondary.
    Right,
    /// Middle.
    Middle,
}

/// A modifier key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Modifier {
    /// Shift.
    Shift,
    /// Control.
    Ctrl,
    /// Option on macOS, Alt elsewhere.
    Alt,
    /// Command on macOS, Super elsewhere.
    Meta,
}

/// A named non-modifier key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum NamedKey {
    /// Return.
    Enter,
    /// Tab.
    Tab,
    /// Escape.
    Escape,
    /// Backspace.
    Backspace,
    /// Forward delete.
    Delete,
    /// Space bar.
    Space,
    /// Arrow up.
    Up,
    /// Arrow down.
    Down,
    /// Arrow left.
    Left,
    /// Arrow right.
    Right,
    /// Home.
    Home,
    /// End.
    End,
    /// Page up.
    PageUp,
    /// Page down.
    PageDown,
    /// Function key F1 to F12.
    F(u8),
}

/// The key a combination presses after its modifiers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Key {
    /// A named key.
    Named(NamedKey),
    /// One printable character, lowercase for letters.
    Char(char),
}

/// A key combination: modifiers held, then at most one key pressed and released.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyCombo {
    /// Modifiers, sorted and unique.
    pub modifiers: Vec<Modifier>,
    /// The key, if any (a combination of modifiers alone is allowed).
    pub key: Option<Key>,
}

impl KeyCombo {
    /// Parses names such as `["ctrl", "shift", "t"]`.
    pub fn parse(names: &[String]) -> Result<Self, ActionError> {
        if names.is_empty() || names.len() > MAX_KEYS {
            return Err(ActionError::BadKeys);
        }
        let mut modifiers = Vec::new();
        let mut key = None;
        for raw in names {
            let name = raw.to_ascii_lowercase();
            let modifier = match name.as_str() {
                "shift" => Some(Modifier::Shift),
                "ctrl" | "control" => Some(Modifier::Ctrl),
                "alt" | "option" => Some(Modifier::Alt),
                "meta" | "cmd" | "command" | "super" => Some(Modifier::Meta),
                _ => None,
            };
            if let Some(m) = modifier {
                if modifiers.contains(&m) {
                    return Err(ActionError::BadKeys);
                }
                modifiers.push(m);
                continue;
            }
            if key.is_some() {
                return Err(ActionError::BadKeys);
            }
            key = Some(parse_key(&name).ok_or(ActionError::BadKeys)?);
        }
        modifiers.sort();
        Ok(Self { modifiers, key })
    }

    fn has(&self, m: Modifier) -> bool {
        self.modifiers.contains(&m)
    }

    /// True for combinations that reach the OS security layer: the secure attention
    /// sequence, locking the session, logging out, or force quit. They are restricted
    /// (always denied), because the lock screen and secure surfaces are never driven.
    pub fn is_restricted(&self) -> bool {
        let key = self.key;
        let ctrl_alt = self.has(Modifier::Ctrl) && self.has(Modifier::Alt);
        let meta_ctrl = self.has(Modifier::Meta) && self.has(Modifier::Ctrl);
        let meta_alt = self.has(Modifier::Meta) && self.has(Modifier::Alt);
        let meta_shift = self.has(Modifier::Meta) && self.has(Modifier::Shift);
        match key {
            Some(Key::Named(NamedKey::Delete)) | Some(Key::Named(NamedKey::Backspace)) => ctrl_alt,
            Some(Key::Named(NamedKey::Escape)) => meta_alt,
            Some(Key::Char('q')) => meta_ctrl || meta_shift,
            Some(Key::Char('l')) => self.has(Modifier::Meta) || ctrl_alt,
            _ => false,
        }
    }
}

fn parse_key(name: &str) -> Option<Key> {
    let named = match name {
        "enter" | "return" => NamedKey::Enter,
        "tab" => NamedKey::Tab,
        "escape" | "esc" => NamedKey::Escape,
        "backspace" => NamedKey::Backspace,
        "delete" => NamedKey::Delete,
        "space" => NamedKey::Space,
        "up" => NamedKey::Up,
        "down" => NamedKey::Down,
        "left" => NamedKey::Left,
        "right" => NamedKey::Right,
        "home" => NamedKey::Home,
        "end" => NamedKey::End,
        "page_up" | "pageup" => NamedKey::PageUp,
        "page_down" | "pagedown" => NamedKey::PageDown,
        _ => {
            if let Some(n) = name.strip_prefix('f').and_then(|d| d.parse::<u8>().ok()) {
                if (1..=12).contains(&n) {
                    return Some(Key::Named(NamedKey::F(n)));
                }
                return None;
            }
            let mut chars = name.chars();
            let c = chars.next()?;
            if chars.next().is_some() || c.is_control() || c.is_whitespace() {
                return None;
            }
            return Some(Key::Char(c));
        }
    };
    Some(Key::Named(named))
}

/// PROPOSAL: one desktop action. The wire name of each variant is in [`DesktopAction::NAMES`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DesktopAction {
    /// `screen.capture`: capture a screen, a display or a window, optionally one region of it.
    Capture {
        /// What to capture.
        scope: CaptureScope,
        /// Zoom on this region of the capture, in its pixels.
        region: Option<Rect>,
    },
    /// `screen.list_displays`: displays with their size and scale.
    ListDisplays,
    /// `pointer.move`.
    MouseMove {
        /// Where.
        to: Point,
    },
    /// `pointer.click`: one, two or three clicks.
    Click {
        /// Where.
        at: Point,
        /// Which button.
        button: Button,
        /// 1 (single), 2 (double) or 3 (triple).
        count: u8,
    },
    /// `pointer.drag`: press at `from`, move to `to`, release. Both on the same display.
    Drag {
        /// Start.
        from: Point,
        /// End.
        to: Point,
        /// Which button.
        button: Button,
    },
    /// `pointer.scroll`, in lines.
    Scroll {
        /// Where.
        at: Point,
        /// Horizontal lines, positive to the right.
        dx: i32,
        /// Vertical lines, positive down.
        dy: i32,
    },
    /// `keyboard.type`: Unicode text, typed exactly as given (no normalisation).
    TypeText {
        /// The text.
        text: String,
    },
    /// `keyboard.keys`: a key combination.
    Keys {
        /// The combination.
        combo: KeyCombo,
    },
    /// `apps.list`.
    ListApps,
    /// `windows.list`.
    ListWindows,
    /// `windows.focus`.
    FocusWindow {
        /// Which window.
        window: WindowId,
    },
    /// `apps.open`.
    OpenApp {
        /// Which app.
        app: AppId,
    },
    /// `clipboard.read`: needs a grant of its own.
    ClipboardRead,
    /// `clipboard.write`: needs a grant of its own.
    ClipboardWrite {
        /// The text.
        text: String,
    },
    /// `wait`: observe nothing, do nothing, for up to [`MAX_WAIT_MS`].
    Wait {
        /// How long.
        ms: u64,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CaptureArgs {
    scope: CaptureScope,
    #[serde(default)]
    region: Option<Rect>,
}

#[derive(Deserialize)]
struct ClickArgs {
    #[serde(flatten)]
    at: PointFields,
    #[serde(default = "left")]
    button: Button,
    #[serde(default = "one")]
    count: u8,
}

#[derive(Deserialize)]
struct PointFields {
    display: DisplayId,
    x: i64,
    y: i64,
}

impl From<PointFields> for Point {
    fn from(p: PointFields) -> Self {
        Self {
            display: p.display,
            x: p.x,
            y: p.y,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DragArgs {
    from: Point,
    to: Point,
    #[serde(default = "left")]
    button: Button,
}

#[derive(Deserialize)]
struct ScrollArgs {
    #[serde(flatten)]
    at: PointFields,
    #[serde(default)]
    dx: i32,
    #[serde(default)]
    dy: i32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TextArgs {
    text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct KeysArgs {
    keys: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WindowArgs {
    window: WindowId,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AppArgs {
    app: AppId,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WaitArgs {
    ms: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NoArgs {}

fn left() -> Button {
    Button::Left
}

fn one() -> u8 {
    1
}

fn args<T: for<'de> Deserialize<'de>>(map: &Map<String, Value>) -> Result<T, ActionError> {
    // Points are flattened into some argument objects; serde's flatten does not support
    // deny_unknown_fields, so those shapes are checked for unknown keys below.
    serde_json::from_value(Value::Object(map.clone())).map_err(|_| ActionError::BadArgs)
}

fn only_keys(map: &Map<String, Value>, allowed: &[&str]) -> Result<(), ActionError> {
    if map.keys().all(|k| allowed.contains(&k.as_str())) {
        Ok(())
    } else {
        Err(ActionError::BadArgs)
    }
}

fn coord(v: i64) -> Result<i64, ActionError> {
    if (0..=MAX_COORD).contains(&v) {
        Ok(v)
    } else {
        Err(ActionError::OutOfBounds)
    }
}

fn point(p: Point) -> Result<Point, ActionError> {
    coord(p.x)?;
    coord(p.y)?;
    Ok(p)
}

fn text(t: String) -> Result<String, ActionError> {
    if t.is_empty() || t.chars().count() > MAX_TEXT_CHARS {
        return Err(ActionError::OutOfBounds);
    }
    if t.chars().any(|c| c.is_control() && c != '\n' && c != '\t') {
        return Err(ActionError::ControlCharacter);
    }
    Ok(t)
}

impl DesktopAction {
    /// Every wire name, in table order.
    pub const NAMES: &'static [&'static str] = &[
        "screen.capture",
        "screen.list_displays",
        "pointer.move",
        "pointer.click",
        "pointer.drag",
        "pointer.scroll",
        "keyboard.type",
        "keyboard.keys",
        "apps.list",
        "windows.list",
        "windows.focus",
        "apps.open",
        "clipboard.read",
        "clipboard.write",
        "wait",
    ];

    /// Parses `action` with `args`, checking every bound.
    pub fn parse(action: &ActionName, map: &Map<String, Value>) -> Result<Self, ActionError> {
        Ok(match action.as_str() {
            "screen.capture" => {
                let a: CaptureArgs = args(map)?;
                if let Some(r) = a.region {
                    coord(r.x)?;
                    coord(r.y)?;
                    if !(1..=MAX_COORD).contains(&r.w) || !(1..=MAX_COORD).contains(&r.h) {
                        return Err(ActionError::OutOfBounds);
                    }
                }
                Self::Capture {
                    scope: a.scope,
                    region: a.region,
                }
            }
            "screen.list_displays" => {
                args::<NoArgs>(map)?;
                Self::ListDisplays
            }
            "pointer.move" => Self::MouseMove {
                to: point(args(map)?)?,
            },
            "pointer.click" => {
                only_keys(map, &["display", "x", "y", "button", "count"])?;
                let a: ClickArgs = args(map)?;
                if !(1..=3).contains(&a.count) {
                    return Err(ActionError::OutOfBounds);
                }
                Self::Click {
                    at: point(a.at.into())?,
                    button: a.button,
                    count: a.count,
                }
            }
            "pointer.drag" => {
                let a: DragArgs = args(map)?;
                if a.from.display != a.to.display {
                    return Err(ActionError::BadArgs);
                }
                Self::Drag {
                    from: point(a.from)?,
                    to: point(a.to)?,
                    button: a.button,
                }
            }
            "pointer.scroll" => {
                only_keys(map, &["display", "x", "y", "dx", "dy"])?;
                let a: ScrollArgs = args(map)?;
                let step = -MAX_SCROLL..=MAX_SCROLL;
                if !step.contains(&a.dx) || !step.contains(&a.dy) || (a.dx == 0 && a.dy == 0) {
                    return Err(ActionError::OutOfBounds);
                }
                Self::Scroll {
                    at: point(a.at.into())?,
                    dx: a.dx,
                    dy: a.dy,
                }
            }
            "keyboard.type" => Self::TypeText {
                text: text(args::<TextArgs>(map)?.text)?,
            },
            "keyboard.keys" => Self::Keys {
                combo: KeyCombo::parse(&args::<KeysArgs>(map)?.keys)?,
            },
            "apps.list" => {
                args::<NoArgs>(map)?;
                Self::ListApps
            }
            "windows.list" => {
                args::<NoArgs>(map)?;
                Self::ListWindows
            }
            "windows.focus" => Self::FocusWindow {
                window: args::<WindowArgs>(map)?.window,
            },
            "apps.open" => Self::OpenApp {
                app: args::<AppArgs>(map)?.app,
            },
            "clipboard.read" => {
                args::<NoArgs>(map)?;
                Self::ClipboardRead
            }
            "clipboard.write" => Self::ClipboardWrite {
                text: text(args::<TextArgs>(map)?.text)?,
            },
            "wait" => {
                let ms = args::<WaitArgs>(map)?.ms;
                if ms == 0 || ms > MAX_WAIT_MS {
                    return Err(ActionError::OutOfBounds);
                }
                Self::Wait { ms }
            }
            _ => return Err(ActionError::UnknownAction),
        })
    }

    /// The wire name.
    pub fn name(&self) -> &'static str {
        match self {
            Self::Capture { .. } => "screen.capture",
            Self::ListDisplays => "screen.list_displays",
            Self::MouseMove { .. } => "pointer.move",
            Self::Click { .. } => "pointer.click",
            Self::Drag { .. } => "pointer.drag",
            Self::Scroll { .. } => "pointer.scroll",
            Self::TypeText { .. } => "keyboard.type",
            Self::Keys { .. } => "keyboard.keys",
            Self::ListApps => "apps.list",
            Self::ListWindows => "windows.list",
            Self::FocusWindow { .. } => "windows.focus",
            Self::OpenApp { .. } => "apps.open",
            Self::ClipboardRead => "clipboard.read",
            Self::ClipboardWrite { .. } => "clipboard.write",
            Self::Wait { .. } => "wait",
        }
    }

    /// Whether the action only observes, or changes state. The command's mode must match.
    pub fn access(&self) -> Access {
        match self {
            Self::Capture { .. }
            | Self::ListDisplays
            | Self::ListApps
            | Self::ListWindows
            | Self::Wait { .. } => Access::Observe,
            _ => Access::Control,
        }
    }

    /// True for clipboard actions, which need a grant that covers nothing else.
    pub fn is_clipboard(&self) -> bool {
        matches!(self, Self::ClipboardRead | Self::ClipboardWrite { .. })
    }

    /// True when the action presses or moves input the person also uses, so takeover
    /// applies before it.
    pub fn uses_input(&self) -> bool {
        matches!(
            self,
            Self::MouseMove { .. }
                | Self::Click { .. }
                | Self::Drag { .. }
                | Self::Scroll { .. }
                | Self::TypeText { .. }
                | Self::Keys { .. }
                | Self::FocusWindow { .. }
                | Self::OpenApp { .. }
        )
    }

    /// PROPOSAL: the local risk floor. The Gateway's verified classification applies
    /// first; the broker uses the stricter of the two (see [`combine_risk`]), so this
    /// floor can only raise risk, never lower it.
    ///
    /// Observation is low. Pointer, keyboard, focus and opening an app are medium
    /// (scoped edits inside a session grant). Reading the clipboard is high, because it
    /// can expose what the person copied. Combinations that reach the OS security layer
    /// are restricted.
    pub fn risk_floor(&self) -> Risk {
        match self {
            Self::Keys { combo } if combo.is_restricted() => Risk::Restricted,
            Self::ClipboardRead => Risk::High,
            a if a.access() == Access::Observe => Risk::Low,
            _ => Risk::Medium,
        }
    }
}

fn rank(r: Risk) -> u8 {
    match r {
        Risk::Low => 0,
        Risk::Medium => 1,
        Risk::High => 2,
        Risk::Unknown => 3,
        Risk::Critical => 4,
        Risk::Restricted => 5,
    }
}

/// The stricter of the Gateway's risk and the local floor. Unknown ranks above high, so
/// an unclassified request is never lowered to a known class, and critical and
/// restricted still win over unknown.
pub fn combine_risk(gateway: Risk, floor: Risk) -> Risk {
    if rank(floor) > rank(gateway) {
        floor
    } else {
        gateway
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(name: &str, args: Value) -> Result<DesktopAction, ActionError> {
        let Value::Object(map) = args else {
            panic!("args must be an object")
        };
        DesktopAction::parse(&ActionName::new(name).unwrap(), &map)
    }

    #[test]
    fn every_name_parses_with_valid_args() {
        let valid = [
            ("screen.capture", json!({"scope": {"kind": "screen"}})),
            ("screen.list_displays", json!({})),
            ("pointer.move", json!({"display": "d1", "x": 1, "y": 2})),
            ("pointer.click", json!({"display": "d1", "x": 1, "y": 2})),
            (
                "pointer.drag",
                json!({"from": {"display": "d1", "x": 1, "y": 2}, "to": {"display": "d1", "x": 9, "y": 9}}),
            ),
            (
                "pointer.scroll",
                json!({"display": "d1", "x": 1, "y": 2, "dy": 3}),
            ),
            ("keyboard.type", json!({"text": "Xin chào"})),
            ("keyboard.keys", json!({"keys": ["ctrl", "s"]})),
            ("apps.list", json!({})),
            ("windows.list", json!({})),
            ("windows.focus", json!({"window": "w1"})),
            ("apps.open", json!({"app": "com.example.Fixture"})),
            ("clipboard.read", json!({})),
            ("clipboard.write", json!({"text": "hi"})),
            ("wait", json!({"ms": 500})),
        ];
        assert_eq!(valid.len(), DesktopAction::NAMES.len());
        for (name, args) in valid {
            let a = parse(name, args).unwrap_or_else(|e| panic!("{name}: {e}"));
            assert_eq!(a.name(), name);
        }
    }

    #[test]
    fn capture_scopes_and_region() {
        let a = parse(
            "screen.capture",
            json!({"scope": {"kind": "window", "id": "w7"}, "region": {"x": 0, "y": 0, "w": 10, "h": 10}}),
        )
        .unwrap();
        assert_eq!(
            a,
            DesktopAction::Capture {
                scope: CaptureScope::Window {
                    id: WindowId::new("w7").unwrap()
                },
                region: Some(Rect {
                    x: 0,
                    y: 0,
                    w: 10,
                    h: 10
                })
            }
        );
        assert_eq!(
            parse(
                "screen.capture",
                json!({"scope": {"kind": "screen"}, "region": {"x": 0, "y": 0, "w": 0, "h": 1}})
            ),
            Err(ActionError::OutOfBounds)
        );
        assert_eq!(
            parse(
                "screen.capture",
                json!({"scope": {"kind": "desktop_duplication"}})
            ),
            Err(ActionError::BadArgs)
        );
    }

    #[test]
    fn unknown_actions_and_fields_are_refused() {
        assert_eq!(
            parse("shell.exec", json!({})),
            Err(ActionError::UnknownAction)
        );
        assert_eq!(
            parse(
                "pointer.click",
                json!({"display": "d1", "x": 1, "y": 2, "z": 0})
            ),
            Err(ActionError::BadArgs)
        );
        assert_eq!(
            parse(
                "pointer.scroll",
                json!({"display": "d1", "x": 1, "y": 2, "dy": 1, "speed": 9})
            ),
            Err(ActionError::BadArgs)
        );
        assert_eq!(
            parse("apps.list", json!({"all": true})),
            Err(ActionError::BadArgs)
        );
        assert_eq!(
            parse("pointer.move", json!({"x": 1, "y": 2})),
            Err(ActionError::BadArgs)
        );
    }

    #[test]
    fn bounds_are_enforced() {
        let out = Err(ActionError::OutOfBounds);
        assert_eq!(
            parse("pointer.move", json!({"display": "d", "x": -1, "y": 0})),
            out
        );
        assert_eq!(
            parse(
                "pointer.move",
                json!({"display": "d", "x": MAX_COORD + 1, "y": 0})
            ),
            out
        );
        assert_eq!(
            parse(
                "pointer.click",
                json!({"display": "d", "x": 1, "y": 1, "count": 4})
            ),
            out
        );
        assert_eq!(
            parse("pointer.scroll", json!({"display": "d", "x": 1, "y": 1})),
            out
        );
        assert_eq!(
            parse(
                "pointer.scroll",
                json!({"display": "d", "x": 1, "y": 1, "dy": 101})
            ),
            out
        );
        assert_eq!(parse("wait", json!({"ms": 0})), out);
        assert_eq!(parse("wait", json!({"ms": MAX_WAIT_MS + 1})), out);
        assert_eq!(parse("keyboard.type", json!({"text": ""})), out);
        let long: String = "a".repeat(MAX_TEXT_CHARS + 1);
        assert_eq!(parse("keyboard.type", json!({ "text": long })), out);
        assert_eq!(
            parse("windows.focus", json!({"window": ""})),
            Err(ActionError::BadArgs)
        );
        assert_eq!(
            parse(
                "pointer.drag",
                json!({"from": {"display": "a", "x": 1, "y": 1}, "to": {"display": "b", "x": 1, "y": 1}})
            ),
            Err(ActionError::BadArgs)
        );
    }

    #[test]
    fn text_is_kept_exactly_and_control_characters_are_refused() {
        // NFC and NFD forms of the same Vietnamese word stay distinct, byte for byte.
        let nfc = "Vi\u{1EC7}t";
        let nfd = "Vie\u{0323}\u{0302}t";
        for t in [nfc, nfd, "line\nnext\ttab", "emoji \u{1F600} 漢字"] {
            assert_eq!(
                parse("keyboard.type", json!({ "text": t })),
                Ok(DesktopAction::TypeText {
                    text: t.to_string()
                })
            );
        }
        assert_eq!(
            parse("keyboard.type", json!({"text": "a\u{0007}b"})),
            Err(ActionError::ControlCharacter)
        );
        assert_eq!(
            parse("clipboard.write", json!({"text": "\u{001b}[2J"})),
            Err(ActionError::ControlCharacter)
        );
    }

    #[test]
    fn key_combinations_parse_and_validate() {
        let keys =
            |k: &[&str]| KeyCombo::parse(&k.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert_eq!(
            keys(&["Shift", "cmd", "T"]).unwrap(),
            KeyCombo {
                modifiers: vec![Modifier::Shift, Modifier::Meta],
                key: Some(Key::Char('t'))
            }
        );
        assert_eq!(
            keys(&["f12"]).unwrap().key,
            Some(Key::Named(NamedKey::F(12)))
        );
        assert_eq!(keys(&["ctrl"]).unwrap().key, None);
        assert_eq!(keys(&[]), Err(ActionError::BadKeys));
        assert_eq!(keys(&["a", "b"]), Err(ActionError::BadKeys));
        assert_eq!(keys(&["ctrl", "ctrl", "a"]), Err(ActionError::BadKeys));
        assert_eq!(keys(&["f13"]), Err(ActionError::BadKeys));
        assert_eq!(keys(&["hyper"]), Err(ActionError::BadKeys));
        assert_eq!(
            keys(&["shift", "ctrl", "alt", "meta", "x", "y"]),
            Err(ActionError::BadKeys)
        );
    }

    #[test]
    fn security_layer_combinations_are_restricted() {
        let combo = |k: &[&str]| {
            parse("keyboard.keys", json!({ "keys": k }))
                .unwrap()
                .risk_floor()
        };
        assert_eq!(combo(&["ctrl", "alt", "delete"]), Risk::Restricted);
        assert_eq!(combo(&["cmd", "ctrl", "q"]), Risk::Restricted);
        assert_eq!(combo(&["cmd", "l"]), Risk::Restricted);
        assert_eq!(combo(&["cmd", "alt", "escape"]), Risk::Restricted);
        assert_eq!(combo(&["cmd", "shift", "q"]), Risk::Restricted);
        assert_eq!(combo(&["ctrl", "s"]), Risk::Medium);
    }

    #[test]
    fn access_risk_and_input_classes() {
        let capture = parse("screen.capture", json!({"scope": {"kind": "screen"}})).unwrap();
        assert_eq!(capture.access(), Access::Observe);
        assert_eq!(capture.risk_floor(), Risk::Low);
        assert!(!capture.uses_input());
        let click = parse("pointer.click", json!({"display": "d", "x": 1, "y": 1})).unwrap();
        assert_eq!(click.access(), Access::Control);
        assert_eq!(click.risk_floor(), Risk::Medium);
        assert!(click.uses_input());
        let read = parse("clipboard.read", json!({})).unwrap();
        assert!(read.is_clipboard());
        assert_eq!(read.access(), Access::Control);
        assert_eq!(read.risk_floor(), Risk::High);
    }

    #[test]
    fn the_floor_only_raises_risk() {
        assert_eq!(combine_risk(Risk::Low, Risk::Medium), Risk::Medium);
        assert_eq!(combine_risk(Risk::High, Risk::Medium), Risk::High);
        assert_eq!(combine_risk(Risk::Unknown, Risk::High), Risk::Unknown);
        assert_eq!(
            combine_risk(Risk::Unknown, Risk::Restricted),
            Risk::Restricted
        );
        assert_eq!(combine_risk(Risk::Critical, Risk::Low), Risk::Critical);
    }
}
