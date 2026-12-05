//! The provider-neutral desktop action table of the Computer Use device contract, version 1.
//!
//! A command names an action (`ActionName`) and carries opaque JSON `args`. This module
//! turns the pair into a typed [`DesktopAction`], or refuses it. Every bound is checked
//! here, before policy, grants or a provider see the action. Unknown fields are refused,
//! and no error echoes its input.

use dewee_device_broker::Risk;
use dewee_device_protocol::{strict, Access, ActionName, TargetId};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::fmt;

/// Longest text one `keyboard.type` may carry, in characters.
pub const MAX_TYPE_CHARS: usize = 10_000;
/// Longest text one `clipboard.write` may carry, in characters (Unicode code points): the
/// contract's clipboard limit, which also bounds `clipboard.read`'s output.
pub const MAX_CLIPBOARD_CHARS: usize = dewee_device_protocol::MAX_CLIPBOARD_CHARS;
/// Most key names in one `keyboard.key` combination.
pub const MAX_KEYS: usize = 6;
/// Longest `observe.wait`, in milliseconds.
pub const MAX_WAIT_MS: u64 = 10_000;
/// Longest display or window id, as `displays.list` and `windows.list` report them.
pub const MAX_SURFACE_ID_LEN: usize = 120;
/// Longest app id: a bundle id or an executable name.
pub const MAX_APP_ID_LEN: usize = 500;
/// Longest capture id; captures are named like every other contract id.
pub const MAX_CAPTURE_ID_LEN: usize = dewee_device_protocol::MAX_ID_LEN;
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
    /// Text contains a control character the action does not accept.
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
    ($(#[$doc:meta])* $name:ident, $max:expr, $colon:expr) => {
        $(#[$doc])*
        #[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
        pub struct $name(String);

        impl $name {
            /// Validates a reference: 1 to its maximum length of ASCII letters, digits,
            /// `.`, `_` and `-` (and `:` in a capture id), as the contract names it.
            pub fn new(s: impl Into<String>) -> Result<Self, ActionError> {
                let s = s.into();
                let ok = !s.is_empty()
                    && s.len() <= $max
                    && s.bytes().all(|b| {
                        b.is_ascii_alphanumeric()
                            || matches!(b, b'.' | b'_' | b'-')
                            || ($colon && b == b':')
                    });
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

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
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
    /// A display, as `displays.list` names it.
    DisplayId,
    MAX_SURFACE_ID_LEN,
    false
);
os_ref!(
    /// A window, as `windows.list` names it.
    WindowId,
    MAX_SURFACE_ID_LEN,
    false
);
os_ref!(
    /// An application: a bundle id on macOS, a desktop-entry id or executable name elsewhere.
    AppId,
    MAX_APP_ID_LEN,
    false
);
os_ref!(
    /// A capture, as `screen.capture` named it. Pointer coordinates are in its pixels.
    CaptureId,
    MAX_CAPTURE_ID_LEN,
    true
);

/// A point in the pixels of one capture, origin at the image's top-left.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PixelPoint {
    /// Horizontal pixel.
    pub x: i64,
    /// Vertical pixel.
    pub y: i64,
}

/// A region of a capture target, in the target's full-resolution pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Region {
    /// Left edge.
    pub x: i64,
    /// Top edge.
    pub y: i64,
    /// Width, at least 1.
    pub width: i64,
    /// Height, at least 1.
    pub height: i64,
}

/// What one capture covers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CaptureTarget {
    /// The whole screen, every display in one image.
    Screen,
    /// One display.
    Display(DisplayId),
    /// One window, captured on its own (never a screen region behind it).
    Window(WindowId),
}

impl CaptureTarget {
    /// The `target_id` a command capturing this target must carry.
    pub fn target_id(&self) -> String {
        match self {
            Self::Screen => "screen".to_owned(),
            Self::Display(id) => format!("display:{id}"),
            Self::Window(id) => format!("window:{id}"),
        }
    }
}

/// The image format of a capture.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImageFormat {
    /// PNG, the default.
    #[default]
    Png,
    /// JPEG.
    Jpeg,
}

impl ImageFormat {
    /// The MIME type.
    pub fn mime(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
        }
    }
}

/// A mouse button.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Button {
    /// Primary.
    Left,
    /// Secondary.
    Right,
    /// Middle.
    Middle,
}

/// A modifier key name of the contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Modifier {
    /// `cmd`: the platform's primary modifier (see [`os_modifier`]).
    Cmd,
    /// `ctrl`: Control.
    Ctrl,
    /// `alt`: Option on macOS, Alt elsewhere.
    Alt,
    /// `shift`: Shift.
    Shift,
    /// `super`: the Windows or Super key, its own key and never an alias of `cmd`.
    Super,
    /// `fn`: the Function key.
    Fn,
}

impl Modifier {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "cmd" => Self::Cmd,
            "ctrl" => Self::Ctrl,
            "alt" => Self::Alt,
            "shift" => Self::Shift,
            "super" => Self::Super,
            "fn" => Self::Fn,
            _ => return None,
        })
    }
}

/// An operating system a provider runs on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Os {
    /// macOS.
    MacOs,
    /// Linux (X11 or Wayland).
    Linux,
    /// Windows.
    Windows,
}

impl Os {
    /// Every supported OS.
    pub const ALL: [Os; 3] = [Os::MacOs, Os::Linux, Os::Windows];
}

/// A physical modifier key as an OS input API names it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum OsModifier {
    /// Command (macOS).
    Command,
    /// Control.
    Control,
    /// Option on macOS, Alt elsewhere.
    Alt,
    /// Shift.
    Shift,
    /// The Windows or Super key.
    Super,
    /// The Function key, which only macOS exposes to input APIs.
    Function,
}

/// Maps a contract modifier to the key it presses on `os`, or `None` when that OS has no
/// such key for input APIs.
///
/// - `cmd` is Command on macOS and Control on Linux and Windows.
/// - `super` is the Super (Windows) key on Linux and Windows. macOS has no separate key for
///   it, and it is never an alias of `cmd`, so it has no mapping there.
/// - `fn` is the Function key on macOS. Elsewhere the keyboard handles Fn itself and input
///   APIs cannot press it.
pub fn os_modifier(m: Modifier, os: Os) -> Option<OsModifier> {
    Some(match (m, os) {
        (Modifier::Cmd, Os::MacOs) => OsModifier::Command,
        (Modifier::Cmd, Os::Linux | Os::Windows) => OsModifier::Control,
        (Modifier::Ctrl, _) => OsModifier::Control,
        (Modifier::Alt, _) => OsModifier::Alt,
        (Modifier::Shift, _) => OsModifier::Shift,
        (Modifier::Super, Os::MacOs) => return None,
        (Modifier::Super, Os::Linux | Os::Windows) => OsModifier::Super,
        (Modifier::Fn, Os::MacOs) => OsModifier::Function,
        (Modifier::Fn, Os::Linux | Os::Windows) => return None,
    })
}

/// A named non-modifier key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum NamedKey {
    /// `enter`.
    Enter,
    /// `tab`.
    Tab,
    /// `escape`.
    Escape,
    /// `backspace`.
    Backspace,
    /// `delete` (forward delete).
    Delete,
    /// `space`.
    Space,
    /// `up`.
    Up,
    /// `down`.
    Down,
    /// `left`.
    Left,
    /// `right`.
    Right,
    /// `home`.
    Home,
    /// `end`.
    End,
    /// `pageup`.
    PageUp,
    /// `pagedown`.
    PageDown,
    /// `f1` to `f24`.
    F(u8),
}

/// The key a combination presses after its modifiers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Key {
    /// A named key.
    Named(NamedKey),
    /// A lower-case ASCII letter or a digit.
    Char(char),
}

fn parse_key(name: &str) -> Option<Key> {
    let named = match name {
        "enter" => NamedKey::Enter,
        "tab" => NamedKey::Tab,
        "escape" => NamedKey::Escape,
        "backspace" => NamedKey::Backspace,
        "delete" => NamedKey::Delete,
        "space" => NamedKey::Space,
        "up" => NamedKey::Up,
        "down" => NamedKey::Down,
        "left" => NamedKey::Left,
        "right" => NamedKey::Right,
        "home" => NamedKey::Home,
        "end" => NamedKey::End,
        "pageup" => NamedKey::PageUp,
        "pagedown" => NamedKey::PageDown,
        _ => {
            let bytes = name.as_bytes();
            if let [c] = bytes {
                return (c.is_ascii_lowercase() || c.is_ascii_digit())
                    .then_some(Key::Char(char::from(*c)));
            }
            let digits = name.strip_prefix('f')?;
            // Strict: one or two digits, no sign and no leading zero.
            let ok = matches!(digits.len(), 1 | 2)
                && digits.bytes().all(|b| b.is_ascii_digit())
                && !digits.starts_with('0');
            let n: u8 = if ok {
                digits.parse().ok()?
            } else {
                return None;
            };
            return (1..=24).contains(&n).then_some(Key::Named(NamedKey::F(n)));
        }
    };
    Some(Key::Named(named))
}

fn parse_modifiers<'a>(
    names: impl IntoIterator<Item = &'a String>,
) -> Result<Vec<Modifier>, ActionError> {
    let mut out = Vec::new();
    for name in names {
        let m = Modifier::parse(name).ok_or(ActionError::BadKeys)?;
        if out.contains(&m) {
            return Err(ActionError::BadKeys);
        }
        out.push(m);
    }
    out.sort();
    Ok(out)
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
    /// Parses 1 to [`MAX_KEYS`] lower-case key names, such as `["cmd", "shift", "4"]`.
    pub fn parse(names: &[String]) -> Result<Self, ActionError> {
        if names.is_empty() || names.len() > MAX_KEYS {
            return Err(ActionError::BadKeys);
        }
        let (mods, keys): (Vec<&String>, Vec<&String>) = names
            .iter()
            .partition(|n| Modifier::parse(n.as_str()).is_some());
        let modifiers = parse_modifiers(mods)?;
        let key = match keys.as_slice() {
            [] => None,
            [k] => Some(parse_key(k).ok_or(ActionError::BadKeys)?),
            _ => return Err(ActionError::BadKeys),
        };
        Ok(Self { modifiers, key })
    }

    /// The OS modifiers this combination holds on `os`, sorted and unique (on Linux and
    /// Windows `cmd` and `ctrl` are the same key), or `None` when one of them has no key on
    /// that OS (see [`os_modifier`]).
    pub fn os_modifiers(&self, os: Os) -> Option<Vec<OsModifier>> {
        let mut out = self
            .modifiers
            .iter()
            .map(|m| os_modifier(*m, os))
            .collect::<Option<Vec<_>>>()?;
        out.sort();
        out.dedup();
        Some(out)
    }

    /// True for combinations that reach the OS security layer on any OS: the secure
    /// attention sequence, locking the session, logging out, force quit or leaving the
    /// graphical session. They are restricted (always denied), because the lock screen and
    /// secure surfaces are never driven. The check covers every OS, so the floor does not
    /// depend on which provider runs. A modifier with no key on an OS is left out of that
    /// OS's check rather than skipping it, so adding `fn` or `super` never lowers the floor.
    pub fn is_restricted(&self) -> bool {
        Os::ALL.iter().any(|os| {
            let mut mods: Vec<OsModifier> = self
                .modifiers
                .iter()
                .filter_map(|m| os_modifier(*m, *os))
                .collect();
            mods.sort();
            mods.dedup();
            restricted_on(*os, &mods, self.key)
        })
    }
}

fn restricted_on(os: Os, mods: &[OsModifier], key: Option<Key>) -> bool {
    use OsModifier as M;
    let has = |m: M| mods.contains(&m);
    let Some(key) = key else {
        return false;
    };
    match os {
        Os::MacOs => match key {
            // Force quit.
            Key::Named(NamedKey::Escape) => has(M::Command) && has(M::Alt),
            // Lock screen, log out.
            Key::Char('q') => has(M::Command) && (has(M::Control) || has(M::Shift)),
            _ => false,
        },
        Os::Linux | Os::Windows => {
            let ctrl_alt = has(M::Control) && has(M::Alt);
            match key {
                // Secure attention sequence; X server kill.
                Key::Named(NamedKey::Delete | NamedKey::Backspace) => ctrl_alt,
                // Lock screen.
                Key::Char('l') => has(M::Super) || ctrl_alt,
                // Switch to a text console.
                Key::Named(NamedKey::F(_)) => os == Os::Linux && ctrl_alt,
                _ => false,
            }
        }
    }
}

/// One desktop action of the contract's action table, version 1. The wire name of each
/// variant is in [`DesktopAction::NAMES`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DesktopAction {
    /// `displays.list`: displays with their bounds and scale.
    ListDisplays,
    /// `screen.capture`: capture the screen, a display or a window, optionally one region
    /// of it (zoom), at most `max_width` pixels wide.
    Capture {
        /// What to capture.
        target: CaptureTarget,
        /// Zoom on this region of the target, in its full-resolution pixels.
        region: Option<Region>,
        /// Largest image width; a wider capture is scaled down.
        max_width: Option<u32>,
        /// Image format.
        format: ImageFormat,
    },
    /// `apps.list`.
    ListApps,
    /// `windows.list`, optionally of one app.
    ListWindows {
        /// Only this app's windows.
        app: Option<AppId>,
    },
    /// `observe.wait`: observe nothing, do nothing, for up to [`MAX_WAIT_MS`].
    Wait {
        /// How long.
        ms: u64,
    },
    /// `clipboard.read`: needs a grant of its own.
    ClipboardRead,
    /// `pointer.move`.
    PointerMove {
        /// The capture the coordinates belong to.
        capture: CaptureId,
        /// Where, in the capture's pixels.
        at: PixelPoint,
    },
    /// `pointer.click`: one or two clicks, optionally with modifiers held.
    PointerClick {
        /// The capture the coordinates belong to.
        capture: CaptureId,
        /// Where, in the capture's pixels.
        at: PixelPoint,
        /// Which button.
        button: Button,
        /// 1 (single) or 2 (double).
        count: u8,
        /// Modifiers held during the click, sorted and unique.
        modifiers: Vec<Modifier>,
    },
    /// `pointer.drag`: press the left button at `from`, move to `to`, release.
    PointerDrag {
        /// The capture the coordinates belong to.
        capture: CaptureId,
        /// Start, in the capture's pixels.
        from: PixelPoint,
        /// End, in the capture's pixels.
        to: PixelPoint,
    },
    /// `pointer.scroll`, in lines.
    PointerScroll {
        /// The capture the coordinates belong to.
        capture: CaptureId,
        /// Where, in the capture's pixels.
        at: PixelPoint,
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
    /// `keyboard.key`: one key combination.
    KeyPress {
        /// The combination.
        combo: KeyCombo,
    },
    /// `apps.open`.
    OpenApp {
        /// Which app.
        app: AppId,
    },
    /// `apps.focus`.
    FocusApp {
        /// Which app.
        app: AppId,
    },
    /// `windows.focus`.
    FocusWindow {
        /// Which window.
        window: WindowId,
    },
    /// `clipboard.write`: needs a grant of its own.
    ClipboardWrite {
        /// The text.
        text: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum CaptureKind {
    Screen,
    Display,
    Window,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CaptureArgs {
    target: CaptureKind,
    #[serde(default)]
    display_id: Option<DisplayId>,
    #[serde(default)]
    window_id: Option<WindowId>,
    #[serde(default)]
    region: Option<Region>,
    #[serde(default)]
    max_width: Option<i64>,
    #[serde(default)]
    format: Option<ImageFormat>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListWindowsArgs {
    #[serde(default)]
    app_id: Option<AppId>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WaitArgs {
    ms: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MoveArgs {
    capture_id: CaptureId,
    x: i64,
    y: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ClickArgs {
    capture_id: CaptureId,
    x: i64,
    y: i64,
    button: Button,
    count: u8,
    #[serde(default)]
    modifiers: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DragArgs {
    capture_id: CaptureId,
    from: PixelPoint,
    to: PixelPoint,
    button: Button,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ScrollArgs {
    capture_id: CaptureId,
    x: i64,
    y: i64,
    dx: i32,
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
struct AppArgs {
    app_id: AppId,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WindowArgs {
    window_id: WindowId,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NoArgs {}

/// Reads the arguments into their shape. An argument given as `null` is refused, also an
/// optional one: leave it out instead, as the Gateway requires.
fn args<T: for<'de> Deserialize<'de>>(map: &Map<String, Value>) -> Result<T, ActionError> {
    if map.values().any(Value::is_null) {
        return Err(ActionError::BadArgs);
    }
    strict::from_value(Value::Object(map.clone())).map_err(|_| ActionError::BadArgs)
}

fn coord(v: i64) -> Result<i64, ActionError> {
    if (0..=MAX_COORD).contains(&v) {
        Ok(v)
    } else {
        Err(ActionError::OutOfBounds)
    }
}

fn point(p: PixelPoint) -> Result<PixelPoint, ActionError> {
    coord(p.x)?;
    coord(p.y)?;
    Ok(p)
}

fn size(v: i64) -> Result<i64, ActionError> {
    if (1..=MAX_COORD).contains(&v) {
        Ok(v)
    } else {
        Err(ActionError::OutOfBounds)
    }
}

/// Checks text length and characters. Newline and tab are always accepted; carriage return
/// only where `allow_cr` (clipboard text keeps the line endings it was given).
fn text(t: String, min: usize, max: usize, allow_cr: bool) -> Result<String, ActionError> {
    let n = t.chars().count();
    if n < min || n > max {
        return Err(ActionError::OutOfBounds);
    }
    let ok = |c: char| !c.is_control() || c == '\n' || c == '\t' || (allow_cr && c == '\r');
    if !t.chars().all(ok) {
        return Err(ActionError::ControlCharacter);
    }
    Ok(t)
}

fn capture(a: CaptureArgs) -> Result<DesktopAction, ActionError> {
    let target = match (a.target, a.display_id, a.window_id) {
        (CaptureKind::Screen, None, None) => CaptureTarget::Screen,
        (CaptureKind::Display, Some(d), None) => CaptureTarget::Display(d),
        (CaptureKind::Window, None, Some(w)) => CaptureTarget::Window(w),
        _ => return Err(ActionError::BadArgs),
    };
    if let Some(r) = a.region {
        coord(r.x)?;
        coord(r.y)?;
        size(r.width)?;
        size(r.height)?;
    }
    let max_width = match a.max_width {
        Some(w) => Some(u32::try_from(size(w)?).map_err(|_| ActionError::OutOfBounds)?),
        None => None,
    };
    Ok(DesktopAction::Capture {
        target,
        region: a.region,
        max_width,
        format: a.format.unwrap_or_default(),
    })
}

impl DesktopAction {
    /// Every wire name, in the contract's table order.
    pub const NAMES: &'static [&'static str] = &[
        "displays.list",
        "screen.capture",
        "apps.list",
        "windows.list",
        "observe.wait",
        "clipboard.read",
        "pointer.move",
        "pointer.click",
        "pointer.drag",
        "pointer.scroll",
        "keyboard.type",
        "keyboard.key",
        "apps.open",
        "apps.focus",
        "windows.focus",
        "clipboard.write",
    ];

    /// Parses `action` with `args`, checking every bound.
    pub fn parse(action: &ActionName, map: &Map<String, Value>) -> Result<Self, ActionError> {
        Ok(match action.as_str() {
            "displays.list" => {
                args::<NoArgs>(map)?;
                Self::ListDisplays
            }
            "screen.capture" => capture(args(map)?)?,
            "apps.list" => {
                args::<NoArgs>(map)?;
                Self::ListApps
            }
            "windows.list" => Self::ListWindows {
                app: args::<ListWindowsArgs>(map)?.app_id,
            },
            "observe.wait" => {
                let ms = args::<WaitArgs>(map)?.ms;
                if !(1..=MAX_WAIT_MS).contains(&ms) {
                    return Err(ActionError::OutOfBounds);
                }
                Self::Wait { ms }
            }
            "clipboard.read" => {
                args::<NoArgs>(map)?;
                Self::ClipboardRead
            }
            "pointer.move" => {
                let a: MoveArgs = args(map)?;
                Self::PointerMove {
                    capture: a.capture_id,
                    at: point(PixelPoint { x: a.x, y: a.y })?,
                }
            }
            "pointer.click" => {
                let a: ClickArgs = args(map)?;
                if !(1..=2).contains(&a.count) {
                    return Err(ActionError::OutOfBounds);
                }
                Self::PointerClick {
                    capture: a.capture_id,
                    at: point(PixelPoint { x: a.x, y: a.y })?,
                    button: a.button,
                    count: a.count,
                    modifiers: parse_modifiers(&a.modifiers)?,
                }
            }
            "pointer.drag" => {
                let a: DragArgs = args(map)?;
                if a.button != Button::Left {
                    return Err(ActionError::BadArgs);
                }
                Self::PointerDrag {
                    capture: a.capture_id,
                    from: point(a.from)?,
                    to: point(a.to)?,
                }
            }
            "pointer.scroll" => {
                let a: ScrollArgs = args(map)?;
                let step = -MAX_SCROLL..=MAX_SCROLL;
                if !step.contains(&a.dx) || !step.contains(&a.dy) || (a.dx == 0 && a.dy == 0) {
                    return Err(ActionError::OutOfBounds);
                }
                Self::PointerScroll {
                    capture: a.capture_id,
                    at: point(PixelPoint { x: a.x, y: a.y })?,
                    dx: a.dx,
                    dy: a.dy,
                }
            }
            "keyboard.type" => Self::TypeText {
                text: text(args::<TextArgs>(map)?.text, 1, MAX_TYPE_CHARS, false)?,
            },
            "keyboard.key" => Self::KeyPress {
                combo: KeyCombo::parse(&args::<KeysArgs>(map)?.keys)?,
            },
            "apps.open" => Self::OpenApp {
                app: args::<AppArgs>(map)?.app_id,
            },
            "apps.focus" => Self::FocusApp {
                app: args::<AppArgs>(map)?.app_id,
            },
            "windows.focus" => Self::FocusWindow {
                window: args::<WindowArgs>(map)?.window_id,
            },
            "clipboard.write" => Self::ClipboardWrite {
                text: text(args::<TextArgs>(map)?.text, 0, MAX_CLIPBOARD_CHARS, true)?,
            },
            _ => return Err(ActionError::UnknownAction),
        })
    }

    /// The wire name.
    pub fn name(&self) -> &'static str {
        match self {
            Self::ListDisplays => "displays.list",
            Self::Capture { .. } => "screen.capture",
            Self::ListApps => "apps.list",
            Self::ListWindows { .. } => "windows.list",
            Self::Wait { .. } => "observe.wait",
            Self::ClipboardRead => "clipboard.read",
            Self::PointerMove { .. } => "pointer.move",
            Self::PointerClick { .. } => "pointer.click",
            Self::PointerDrag { .. } => "pointer.drag",
            Self::PointerScroll { .. } => "pointer.scroll",
            Self::TypeText { .. } => "keyboard.type",
            Self::KeyPress { .. } => "keyboard.key",
            Self::OpenApp { .. } => "apps.open",
            Self::FocusApp { .. } => "apps.focus",
            Self::FocusWindow { .. } => "windows.focus",
            Self::ClipboardWrite { .. } => "clipboard.write",
        }
    }

    /// Whether the action only observes or changes state, per the contract's table.
    pub fn access(&self) -> Access {
        Self::access_of(self.name()).unwrap_or(Access::Control)
    }

    /// The access the table gives the action named `name`, or `None` for a name not in
    /// the table. Lets the mode be checked before the arguments are read.
    pub fn access_of(name: &str) -> Option<Access> {
        match name {
            "displays.list" | "screen.capture" | "apps.list" | "windows.list" | "observe.wait"
            | "clipboard.read" => Some(Access::Observe),
            _ if Self::NAMES.contains(&name) => Some(Access::Control),
            _ => None,
        }
    }

    /// True for clipboard actions, which need a grant that lists nothing else.
    pub fn is_clipboard(&self) -> bool {
        matches!(self, Self::ClipboardRead | Self::ClipboardWrite { .. })
    }

    /// True when the action presses or moves input the person also uses, so takeover
    /// applies before it.
    pub fn uses_input(&self) -> bool {
        matches!(
            self,
            Self::PointerMove { .. }
                | Self::PointerClick { .. }
                | Self::PointerDrag { .. }
                | Self::PointerScroll { .. }
                | Self::TypeText { .. }
                | Self::KeyPress { .. }
                | Self::OpenApp { .. }
                | Self::FocusApp { .. }
                | Self::FocusWindow { .. }
        )
    }

    /// For a pointer action, the capture it names and its points in that capture's pixels,
    /// in argument order (`from` before `to` for a drag).
    pub fn capture_points(&self) -> Option<(&CaptureId, Vec<PixelPoint>)> {
        match self {
            Self::PointerMove { capture, at }
            | Self::PointerClick { capture, at, .. }
            | Self::PointerScroll { capture, at, .. } => Some((capture, vec![*at])),
            Self::PointerDrag { capture, from, to } => Some((capture, vec![*from, *to])),
            _ => None,
        }
    }

    /// True when the arguments name the same target as the command's `target_id`. The
    /// broker checks `target_id` against the granted resource, so an argument that names a
    /// display or window must not point anywhere else.
    pub fn target_matches(&self, target_id: &TargetId) -> bool {
        match self {
            Self::Capture { target, .. } => target.target_id() == target_id.as_str(),
            Self::FocusWindow { window } => {
                target_id.as_str().strip_prefix("window:") == Some(window.as_str())
            }
            _ => true,
        }
    }

    /// The local risk floor. The Gateway's verified classification applies first; the
    /// broker uses the stricter of the two (see [`combine_risk`]), so this floor can only
    /// raise risk, never lower it.
    ///
    /// Observation is low. Pointer, keyboard, focus, opening an app and writing the
    /// clipboard are medium (scoped edits inside a session grant). Reading the clipboard is
    /// high, because it can expose what the person copied. Combinations that reach the OS
    /// security layer are restricted.
    pub fn risk_floor(&self) -> Risk {
        match self {
            Self::KeyPress { combo } if combo.is_restricted() => Risk::Restricted,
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

    fn keys(k: &[&str]) -> Result<KeyCombo, ActionError> {
        KeyCombo::parse(&k.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn every_name_parses_with_valid_args() {
        let valid = [
            ("displays.list", json!({})),
            ("screen.capture", json!({"target": "screen"})),
            ("apps.list", json!({})),
            ("windows.list", json!({})),
            ("observe.wait", json!({"ms": 500})),
            ("clipboard.read", json!({})),
            ("pointer.move", json!({"capture_id": "c1", "x": 1, "y": 2})),
            (
                "pointer.click",
                json!({"capture_id": "c1", "x": 1, "y": 2, "button": "left", "count": 1}),
            ),
            (
                "pointer.drag",
                json!({"capture_id": "c1", "from": {"x": 1, "y": 2}, "to": {"x": 9, "y": 9}, "button": "left"}),
            ),
            (
                "pointer.scroll",
                json!({"capture_id": "c1", "x": 1, "y": 2, "dx": 0, "dy": 3}),
            ),
            ("keyboard.type", json!({"text": "Xin chào"})),
            ("keyboard.key", json!({"keys": ["ctrl", "s"]})),
            ("apps.open", json!({"app_id": "com.example.Fixture"})),
            ("apps.focus", json!({"app_id": "com.example.Fixture"})),
            ("windows.focus", json!({"window_id": "w1"})),
            ("clipboard.write", json!({"text": "hi"})),
        ];
        assert_eq!(valid.len(), DesktopAction::NAMES.len());
        assert_eq!(DesktopAction::NAMES.len(), 16);
        for (name, args) in valid {
            let a = parse(name, args).unwrap_or_else(|e| panic!("{name}: {e}"));
            assert_eq!(a.name(), name);
        }
    }

    #[test]
    fn capture_targets_region_and_format() {
        let a = parse(
            "screen.capture",
            json!({"target": "window", "window_id": "w7", "region": {"x": 0, "y": 0, "width": 10, "height": 10}, "max_width": 800, "format": "jpeg"}),
        )
        .unwrap();
        assert_eq!(
            a,
            DesktopAction::Capture {
                target: CaptureTarget::Window(WindowId::new("w7").unwrap()),
                region: Some(Region {
                    x: 0,
                    y: 0,
                    width: 10,
                    height: 10
                }),
                max_width: Some(800),
                format: ImageFormat::Jpeg,
            }
        );
        let bad = Err(ActionError::BadArgs);
        // The id must match the target kind, and only the matching id may be given.
        assert_eq!(parse("screen.capture", json!({"target": "display"})), bad);
        assert_eq!(
            parse(
                "screen.capture",
                json!({"target": "screen", "display_id": "1"})
            ),
            bad
        );
        assert_eq!(
            parse(
                "screen.capture",
                json!({"target": "display", "display_id": "1", "window_id": "w"})
            ),
            bad
        );
        assert_eq!(parse("screen.capture", json!({"target": "desktop"})), bad);
        assert_eq!(
            parse(
                "screen.capture",
                json!({"target": "screen", "format": "gif"})
            ),
            bad
        );
        assert_eq!(
            parse(
                "screen.capture",
                json!({"target": "screen", "region": {"x": 0, "y": 0, "width": 0, "height": 1}})
            ),
            Err(ActionError::OutOfBounds)
        );
        assert_eq!(
            parse(
                "screen.capture",
                json!({"target": "screen", "max_width": 0})
            ),
            Err(ActionError::OutOfBounds)
        );
    }

    #[test]
    fn unknown_actions_and_fields_are_refused() {
        let bad = Err(ActionError::BadArgs);
        assert_eq!(
            parse("shell.exec", json!({})),
            Err(ActionError::UnknownAction)
        );
        // Names of an earlier draft are not in the table.
        for old in ["screen.list_displays", "keyboard.keys", "wait"] {
            assert_eq!(parse(old, json!({})), Err(ActionError::UnknownAction));
        }
        assert_eq!(
            parse(
                "pointer.click",
                json!({"capture_id": "c", "x": 1, "y": 2, "button": "left", "count": 1, "z": 0})
            ),
            bad
        );
        assert_eq!(
            parse(
                "pointer.scroll",
                json!({"capture_id": "c", "x": 1, "y": 2, "dx": 0, "dy": 1, "speed": 9})
            ),
            bad
        );
        assert_eq!(parse("apps.list", json!({"all": true})), bad);
        // A pointer action without a capture.
        assert_eq!(parse("pointer.move", json!({"x": 1, "y": 2})), bad);
        assert_eq!(
            parse(
                "pointer.click",
                json!({"x": 1, "y": 2, "button": "left", "count": 1})
            ),
            bad
        );
        // Required fields stay required.
        assert_eq!(
            parse("pointer.click", json!({"capture_id": "c", "x": 1, "y": 2})),
            bad
        );
        assert_eq!(
            parse(
                "pointer.scroll",
                json!({"capture_id": "c", "x": 1, "y": 2, "dy": 1})
            ),
            bad
        );
        assert_eq!(
            parse(
                "pointer.drag",
                json!({"capture_id": "c", "from": {"x": 1, "y": 1}, "to": {"x": 2, "y": 2}, "button": "right"})
            ),
            bad
        );
        assert_eq!(parse("windows.focus", json!({"window": "w"})), bad);
        assert_eq!(parse("apps.open", json!({"app": "x"})), bad);
    }

    #[test]
    fn an_optional_argument_given_as_null_is_refused() {
        let bad = Err(ActionError::BadArgs);
        for (name, args) in [
            (
                "screen.capture",
                json!({"target": "screen", "region": null}),
            ),
            (
                "screen.capture",
                json!({"target": "screen", "max_width": null}),
            ),
            (
                "screen.capture",
                json!({"target": "screen", "format": null}),
            ),
            (
                "screen.capture",
                json!({"target": "screen", "display_id": null}),
            ),
            (
                "screen.capture",
                json!({"target": "screen", "window_id": null}),
            ),
            ("windows.list", json!({"app_id": null})),
            (
                "pointer.click",
                json!({"capture_id": "c", "x": 1, "y": 1, "button": "left", "count": 1, "modifiers": null}),
            ),
        ] {
            assert_eq!(parse(name, args.clone()), bad, "{name} {args}");
        }
        // Left out, the same optional arguments are fine.
        assert!(parse("screen.capture", json!({"target": "screen"})).is_ok());
        assert!(parse("windows.list", json!({})).is_ok());
    }

    #[test]
    fn bounds_are_enforced() {
        let out = Err(ActionError::OutOfBounds);
        let mv = |x: i64, y: i64| parse("pointer.move", json!({"capture_id": "c", "x": x, "y": y}));
        assert_eq!(mv(-1, 0), out);
        assert_eq!(mv(MAX_COORD + 1, 0), out);
        assert!(mv(MAX_COORD, 0).is_ok());
        let click = |count: u8| {
            parse(
                "pointer.click",
                json!({"capture_id": "c", "x": 1, "y": 1, "button": "left", "count": count}),
            )
        };
        assert_eq!(click(0), out);
        assert_eq!(click(3), out);
        assert!(click(2).is_ok());
        let scroll = |dx: i32, dy: i32| {
            parse(
                "pointer.scroll",
                json!({"capture_id": "c", "x": 1, "y": 1, "dx": dx, "dy": dy}),
            )
        };
        assert_eq!(scroll(0, 0), out);
        assert_eq!(scroll(0, MAX_SCROLL + 1), out);
        let wait = |ms: u64| parse("observe.wait", json!({ "ms": ms }));
        assert_eq!(wait(0), out);
        assert_eq!(wait(MAX_WAIT_MS + 1), out);
        assert!(wait(1).is_ok() && wait(MAX_WAIT_MS).is_ok());
        assert_eq!(parse("keyboard.type", json!({"text": ""})), out);
        let typed = |n: usize| parse("keyboard.type", json!({ "text": "a".repeat(n) }));
        assert!(typed(MAX_TYPE_CHARS).is_ok());
        assert_eq!(typed(MAX_TYPE_CHARS + 1), out);
        let clip = |n: usize| parse("clipboard.write", json!({ "text": "é".repeat(n) }));
        assert!(clip(0).is_ok());
        assert!(clip(MAX_CLIPBOARD_CHARS).is_ok());
        assert_eq!(clip(MAX_CLIPBOARD_CHARS + 1), out);
        assert_eq!(
            parse("windows.focus", json!({"window_id": ""})),
            Err(ActionError::BadArgs)
        );
        assert_eq!(
            parse("pointer.move", json!({"capture_id": "", "x": 1, "y": 1})),
            Err(ActionError::BadArgs)
        );
    }

    #[test]
    fn references_use_the_contract_id_alphabets() {
        assert!(DisplayId::new("1").is_ok());
        assert!(DisplayId::new("a".repeat(MAX_SURFACE_ID_LEN)).is_ok());
        assert!(DisplayId::new("a".repeat(MAX_SURFACE_ID_LEN + 1)).is_err());
        assert!(WindowId::new("w-9001").is_ok());
        assert!(AppId::new("com.apple.Safari").is_ok());
        assert!(AppId::new("a".repeat(MAX_APP_ID_LEN)).is_ok());
        assert!(AppId::new("a".repeat(MAX_APP_ID_LEN + 1)).is_err());
        assert!(CaptureId::new("cap-0193a5b0-0001:2").is_ok());
        assert!(CaptureId::new("a".repeat(MAX_CAPTURE_ID_LEN + 1)).is_err());
        for bad in ["my window", "w/1", "w:1", "é", ""] {
            assert!(WindowId::new(bad).is_err(), "{bad}");
            assert!(AppId::new(bad).is_err(), "{bad}");
        }
        assert!(CaptureId::new("cap 1").is_err());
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
            parse("keyboard.type", json!({"text": "a\rb"})),
            Err(ActionError::ControlCharacter)
        );
        assert!(parse("clipboard.write", json!({"text": "a\r\nb"})).is_ok());
        assert_eq!(
            parse("clipboard.write", json!({"text": "\u{001b}[2J"})),
            Err(ActionError::ControlCharacter)
        );
    }

    #[test]
    fn key_names_follow_the_contract_exactly() {
        assert_eq!(
            keys(&["cmd", "shift", "4"]).unwrap(),
            KeyCombo {
                modifiers: vec![Modifier::Cmd, Modifier::Shift],
                key: Some(Key::Char('4'))
            }
        );
        assert_eq!(
            keys(&["f24"]).unwrap().key,
            Some(Key::Named(NamedKey::F(24)))
        );
        assert_eq!(keys(&["f1"]).unwrap().key, Some(Key::Named(NamedKey::F(1))));
        for name in [
            "enter",
            "tab",
            "escape",
            "backspace",
            "delete",
            "space",
            "up",
            "down",
            "left",
            "right",
            "home",
            "end",
            "pageup",
            "pagedown",
            "a",
            "z",
            "0",
            "9",
        ] {
            assert!(keys(&[name]).is_ok(), "{name}");
        }
        assert_eq!(keys(&["ctrl"]).unwrap().key, None);
        let all_mods = ["cmd", "ctrl", "alt", "shift", "super", "fn"];
        assert_eq!(keys(&all_mods).unwrap().modifiers.len(), 6);
        let bad = Err(ActionError::BadKeys);
        assert_eq!(keys(&[]), bad);
        assert_eq!(keys(&["a", "b"]), bad);
        assert_eq!(keys(&["ctrl", "ctrl", "a"]), bad);
        assert_eq!(
            keys(&["cmd", "ctrl", "alt", "shift", "super", "fn", "a"]),
            bad
        );
        // Lower case only, no aliases, no punctuation, strict function keys.
        for name in [
            "Shift", "A", "CMD", "command", "meta", "control", "option", "return", "esc",
            "page_up", "f0", "f25", "f01", "f+5", ",", " ", "é", "hyper",
        ] {
            assert_eq!(keys(&[name]), bad, "{name}");
        }
    }

    #[test]
    fn modifiers_map_to_each_os() {
        use Modifier as K;
        use OsModifier as M;
        let mac = |m| os_modifier(m, Os::MacOs);
        let linux = |m| os_modifier(m, Os::Linux);
        let windows = |m| os_modifier(m, Os::Windows);
        assert_eq!(mac(K::Cmd), Some(M::Command));
        assert_eq!(linux(K::Cmd), Some(M::Control));
        assert_eq!(windows(K::Cmd), Some(M::Control));
        assert_eq!(mac(K::Ctrl), Some(M::Control));
        assert_eq!(linux(K::Super), Some(M::Super));
        assert_eq!(windows(K::Super), Some(M::Super));
        // Super is never an alias of cmd.
        assert_eq!(mac(K::Super), None);
        assert_eq!(mac(K::Fn), Some(M::Function));
        assert_eq!(linux(K::Fn), None);
        for os in Os::ALL {
            assert_eq!(os_modifier(K::Alt, os), Some(M::Alt));
            assert_eq!(os_modifier(K::Shift, os), Some(M::Shift));
        }
        // cmd and ctrl are one key on Linux and Windows.
        let combo = keys(&["cmd", "ctrl", "c"]).unwrap();
        assert_eq!(combo.os_modifiers(Os::Linux), Some(vec![M::Control]));
        assert_eq!(
            combo.os_modifiers(Os::MacOs),
            Some(vec![M::Command, M::Control])
        );
        assert_eq!(keys(&["super", "l"]).unwrap().os_modifiers(Os::MacOs), None);
    }

    #[test]
    fn security_layer_combinations_are_restricted_on_every_os() {
        let floor = |k: &[&str]| {
            parse("keyboard.key", json!({ "keys": k }))
                .unwrap()
                .risk_floor()
        };
        for restricted in [
            &["ctrl", "alt", "delete"][..],
            &["cmd", "alt", "delete"],
            &["cmd", "alt", "backspace"],
            &["cmd", "ctrl", "q"],
            &["cmd", "shift", "q"],
            &["cmd", "alt", "escape"],
            &["super", "l"],
            &["ctrl", "alt", "l"],
            &["ctrl", "alt", "f2"],
            // An unmappable modifier does not hide the combination on that OS.
            &["fn", "ctrl", "alt", "delete"],
            &["super", "cmd", "ctrl", "q"],
            &["super", "cmd", "alt", "escape"],
        ] {
            assert_eq!(floor(restricted), Risk::Restricted, "{restricted:?}");
        }
        // cmd+l is the address bar on macOS and Ctrl+L elsewhere, not the lock screen.
        for medium in [&["ctrl", "s"][..], &["cmd", "l"], &["cmd", "shift", "4"]] {
            assert_eq!(floor(medium), Risk::Medium, "{medium:?}");
        }
    }

    #[test]
    fn access_risk_and_input_classes() {
        let capture = parse("screen.capture", json!({"target": "screen"})).unwrap();
        assert_eq!(capture.access(), Access::Observe);
        assert_eq!(capture.risk_floor(), Risk::Low);
        assert!(!capture.uses_input());
        let click = parse(
            "pointer.click",
            json!({"capture_id": "c", "x": 1, "y": 1, "button": "left", "count": 1}),
        )
        .unwrap();
        assert_eq!(click.access(), Access::Control);
        assert_eq!(click.risk_floor(), Risk::Medium);
        assert!(click.uses_input());
        let read = parse("clipboard.read", json!({})).unwrap();
        assert!(read.is_clipboard());
        assert_eq!(read.access(), Access::Observe);
        assert_eq!(read.risk_floor(), Risk::High);
        let write = parse("clipboard.write", json!({"text": "x"})).unwrap();
        assert!(write.is_clipboard());
        assert_eq!(write.access(), Access::Control);
        let observe: Vec<&str> = DesktopAction::NAMES[..6].to_vec();
        assert_eq!(
            observe,
            [
                "displays.list",
                "screen.capture",
                "apps.list",
                "windows.list",
                "observe.wait",
                "clipboard.read"
            ]
        );
    }

    #[test]
    fn arguments_must_name_the_command_target() {
        let t = |s: &str| TargetId::new(s).unwrap();
        let display = parse(
            "screen.capture",
            json!({"target": "display", "display_id": "1"}),
        )
        .unwrap();
        assert!(display.target_matches(&t("display:1")));
        assert!(!display.target_matches(&t("display:2")));
        assert!(!display.target_matches(&t("screen")));
        let screen = parse("screen.capture", json!({"target": "screen"})).unwrap();
        assert!(screen.target_matches(&t("screen")));
        assert!(!screen.target_matches(&t("window:w")));
        let focus = parse("windows.focus", json!({"window_id": "w-1"})).unwrap();
        assert!(focus.target_matches(&t("window:w-1")));
        assert!(!focus.target_matches(&t("window:w-2")));
        assert!(!focus.target_matches(&t("screen")));
    }

    #[test]
    fn pointer_actions_expose_their_capture_points_in_order() {
        let drag = parse(
            "pointer.drag",
            json!({"capture_id": "c", "from": {"x": 1, "y": 2}, "to": {"x": 3, "y": 4}, "button": "left"}),
        )
        .unwrap();
        let (id, pts) = drag.capture_points().unwrap();
        assert_eq!(id.as_str(), "c");
        assert_eq!(pts, [PixelPoint { x: 1, y: 2 }, PixelPoint { x: 3, y: 4 }]);
        assert!(parse("apps.list", json!({}))
            .unwrap()
            .capture_points()
            .is_none());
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
