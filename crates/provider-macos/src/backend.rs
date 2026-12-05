//! What the provider needs from macOS, as safe calls. The `mac` module implements it on the
//! real OS; tests implement it in memory, so the provider's logic is checked on every OS.

use dewee_desktop_control::{
    AppId, AppInfo, Bounds, DisplayInfo, ImageFormat, OsPoint, ProviderError, WindowId, WindowInfo,
};

/// A mouse button as macOS input events name it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum MouseButton {
    /// Primary.
    Left,
    /// Secondary.
    Right,
    /// Middle (`other` button 2).
    Middle,
}

/// Modifier flags carried by an input event, as `CGEventFlags` bits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash)]
pub struct Flags(pub u64);

impl Flags {
    /// Shift.
    pub const SHIFT: u64 = 0x0002_0000;
    /// Control.
    pub const CONTROL: u64 = 0x0004_0000;
    /// Option.
    pub const OPTION: u64 = 0x0008_0000;
    /// Command.
    pub const COMMAND: u64 = 0x0010_0000;
    /// The Function key.
    pub const FUNCTION: u64 = 0x0080_0000;
}

/// One input event the provider posts, in global OS coordinates (points, origin at the
/// top-left of the main display).
#[derive(Debug, Clone, PartialEq)]
pub enum InputEvent {
    /// Move the pointer, no button held.
    MouseMove {
        /// Where.
        at: OsPoint,
    },
    /// Press a button.
    MouseDown {
        /// Which.
        button: MouseButton,
        /// Where.
        at: OsPoint,
        /// The click count: 1, or 2 for the second press of a double click.
        clicks: u8,
        /// Modifiers held.
        flags: Flags,
    },
    /// Release a button.
    MouseUp {
        /// Which.
        button: MouseButton,
        /// Where.
        at: OsPoint,
        /// The click count of the press it ends.
        clicks: u8,
        /// Modifiers held.
        flags: Flags,
    },
    /// Move the pointer with the left button held.
    MouseDrag {
        /// Where.
        at: OsPoint,
    },
    /// Scroll by whole lines; positive `dx` scrolls right, positive `dy` down.
    Scroll {
        /// Horizontal lines.
        dx: i32,
        /// Vertical lines.
        dy: i32,
    },
    /// Press a key by its virtual key code.
    KeyDown {
        /// The `kVK_*` code.
        code: u16,
        /// Modifiers held, this key included when it is a modifier.
        flags: Flags,
    },
    /// Release a key.
    KeyUp {
        /// The `kVK_*` code.
        code: u16,
        /// Modifiers still held.
        flags: Flags,
    },
    /// Type up to [`MAX_UNICODE_UNITS`] UTF-16 units as one key press, whatever the
    /// keyboard layout.
    Unicode {
        /// The text, never splitting a surrogate pair.
        text: String,
    },
}

/// The most UTF-16 units one Unicode key event carries.
pub const MAX_UNICODE_UNITS: usize = 20;

/// One window of the full on-screen stack, any layer: app windows, panels, menus, the
/// Dock, overlays and the system's own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StackedWindow {
    /// Its id.
    pub id: WindowId,
    /// The app owning it, or `None` when its owner cannot be identified as an app.
    pub app: Option<AppId>,
    /// Bounds in global points.
    pub bounds: Bounds,
}

/// Where keyboard input goes now: the frontmost app, and its focused window when that is
/// one the window server lists (a panel or sheet with focus may not be).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyboardFocus {
    /// The app with keyboard focus.
    pub app: AppId,
    /// Its focused window, or `None` when it has none or the window cannot be named.
    pub window: Option<WindowId>,
}

/// What to capture, in macOS's own ids.
#[derive(Debug, Clone, PartialEq)]
pub enum CaptureSource {
    /// One display.
    Display(u32),
    /// One window, on its own.
    Window(u32),
    /// Every display, composed into one image at one pixel per point. Each display with its
    /// bounds in global points.
    Screen(Vec<(u32, OsRect)>),
}

/// A rectangle in points.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct OsRect {
    /// Left.
    pub x: f64,
    /// Top.
    pub y: f64,
    /// Width.
    pub width: f64,
    /// Height.
    pub height: f64,
}

/// One capture: the part of `source` to show, and the image to make of it.
#[derive(Debug, Clone, PartialEq)]
pub struct CaptureRequest {
    /// What to capture.
    pub source: CaptureSource,
    /// The part of it, in points: relative to the display or window for those, in global
    /// points for the screen.
    pub rect: OsRect,
    /// Image width in pixels.
    pub width: u32,
    /// Image height in pixels.
    pub height: u32,
    /// Encoding.
    pub format: ImageFormat,
    /// JPEG quality, 1 to 100; PNG ignores it.
    pub quality: u8,
}

/// The macOS calls the provider makes. Every method is safe and has no effect unless its
/// name says so. Calls that read the desktop never prompt for a permission.
pub trait Backend {
    /// Screen Recording is granted to this process (or the app responsible for it). Never
    /// prompts.
    fn screen_recording_granted(&self) -> bool;
    /// Accessibility is granted. Never prompts.
    fn accessibility_granted(&self) -> bool;
    /// The session is locked, or not on the console. True when it cannot be told.
    fn screen_locked(&self) -> bool;
    /// Secure keyboard entry is on (a password field or a terminal that enabled it).
    fn secure_input(&self) -> bool;
    /// An OS permission or authentication prompt is on screen.
    fn permission_prompt_on_screen(&self) -> bool;
    /// The active displays.
    fn displays(&self) -> Vec<DisplayInfo>;
    /// The on-screen windows of regular apps, frontmost first. Minimised windows are not
    /// on screen, so `windows.list` does not report them.
    fn windows(&self) -> Vec<WindowInfo>;
    /// Every on-screen window across every layer, frontmost first, for hit-testing the
    /// pointer. `None` when the list cannot be read.
    fn window_stack(&self) -> Option<Vec<StackedWindow>>;
    /// Where keyboard input goes now, read from the OS (the frontmost app's
    /// `AXFocusedWindow`), not inferred from the window order. `None` when it cannot be
    /// read.
    fn keyboard_focus(&self) -> Option<KeyboardFocus>;
    /// True on the main thread. Input and waits are refused there: the main thread runs
    /// the app's event loop, which delivers the stop hotkey, so a stop could not end them.
    fn on_main_thread(&self) -> bool;
    /// The running regular apps.
    fn apps(&self) -> Vec<AppInfo>;
    /// The pointer, in global points.
    fn cursor(&self) -> Option<OsPoint>;
    /// Seconds since the person last used a mouse, trackpad or keyboard; the events this
    /// backend posts do not count. `None` when it cannot be told.
    fn seconds_since_human_input(&self) -> Option<f64>;
    /// Captures and encodes an image. No effect on the desktop.
    fn capture(&mut self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError>;
    /// The process id of a running app, or `None` when it is not running.
    fn app_pid(&self, app: &AppId) -> Option<i32>;
    /// Posts one input event: to the process `to` only, or, for `None`, to the login
    /// session, where it reaches whatever has focus or lies under the pointer.
    fn post(&mut self, event: &InputEvent, to: Option<i32>) -> Result<(), ProviderError>;
    /// The clipboard's plain text, if it holds any.
    fn clipboard_text(&self) -> Result<Option<String>, ProviderError>;
    /// Replaces the clipboard with plain text.
    fn set_clipboard_text(&mut self, text: &str) -> Result<(), ProviderError>;
    /// Opens the app with this bundle id. [`ProviderError::TargetGone`] when none is
    /// installed, or for a generated `pid.` id, with nothing done.
    fn open_app(&mut self, app: &AppId) -> Result<(), ProviderError>;
    /// Brings a running app to the front. [`ProviderError::TargetGone`] when it is not
    /// running.
    fn activate_app(&mut self, app: &AppId) -> Result<(), ProviderError>;
    /// Raises one window and gives it focus. [`ProviderError::TargetGone`] when it cannot
    /// be found through Accessibility.
    fn raise_window(&mut self, window: &WindowInfo) -> Result<(), ProviderError>;
    /// Waits, with no effect.
    fn sleep_ms(&mut self, ms: u64);
}
