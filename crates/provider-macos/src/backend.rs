//! What the provider needs from macOS, as safe calls. The `mac` module implements it on the
//! real OS; tests implement it in memory, so the provider's logic is checked on every OS.

use crate::ax::{AxTree, OsRelease};
use dewee_desktop_control::{
    AppId, AppInfo, DisplayInfo, ImageFormat, OsPoint, ProviderError, TakeoverSupport, WindowId,
    WindowInfo,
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
        /// Where the pointer is.
        at: OsPoint,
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

pub use dewee_provider_shared::{CaptureSource, KeyboardFocus, OsRect, StackedWindow, Unanswered};

/// Where keyboard input goes, and the process that has it. Answered together, so a typed
/// chunk does not look the application up again.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Focused {
    /// The application and window with keyboard focus.
    pub to: KeyboardFocus,
    /// The application's process.
    pub pid: i32,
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

/// Makes the backend of one element lane; `None` when it cannot be made now.
pub type ElementBackend<B> = Box<dyn Fn() -> Option<B> + Send + Sync>;

/// The macOS calls the provider makes. Every method is safe and has no effect unless its
/// name says so. Calls that read the desktop never prompt for a permission.
pub trait Backend: 'static {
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
    /// The apps drawing anything on screen, panels, popups and tool windows included (see
    /// `DesktopProvider::drawn_apps`). `None` when it cannot be told.
    fn drawn_apps(&self) -> Option<Vec<AppId>>;
    /// Every on-screen window across every layer, frontmost first, for diagnostics and
    /// default hit-testing. `None` when the list cannot be read.
    fn window_stack(&self) -> Option<Vec<StackedWindow>>;
    /// The topmost window that receives a pointer event at `at`, or `None` when none lies
    /// under `at` or hit-testing cannot be determined. Defaults to scanning
    /// [`Backend::window_stack`]; the real macOS backend uses Accessibility hit-testing
    /// so click-through overlays (such as the Dock's full-screen backing window or
    /// window-manager overlays) do not falsely block clicks, while real interactive
    /// windows, panels and modals still fail closed.
    fn window_at(&self, at: OsPoint) -> Option<StackedWindow> {
        self.window_stack()
            .and_then(|stack| dewee_provider_shared::topmost_at(&stack, at).cloned())
    }
    /// Where keyboard input goes now, read from the OS (the frontmost app's
    /// `AXFocusedWindow`), not inferred from the window order. `None` when it cannot be
    /// read.
    fn keyboard_focus(&self) -> Option<Focused>;
    /// [`Backend::keyboard_focus`], left [`Unanswered`] once `give_up` says so: the
    /// application answers when it gets to it, and a stop does not wait for that. The
    /// default asks on this thread and waits.
    fn keyboard_focus_unless(
        &mut self,
        give_up: &dyn Fn() -> bool,
    ) -> Result<Option<Focused>, Unanswered> {
        let _ = give_up;
        Ok(self.keyboard_focus())
    }
    /// True on the main thread. Input and waits are refused there: the main thread runs
    /// the app's event loop, which delivers the stop hotkey, so a stop could not end them.
    fn on_main_thread(&self) -> bool;
    /// The running regular apps.
    fn apps(&self) -> Vec<AppInfo>;
    /// The pointer, in global points.
    fn cursor(&self) -> Option<OsPoint>;
    /// How reliably [`Backend::seconds_since_human_input`] notices the person now:
    /// [`TakeoverSupport::Reliable`] only while their input is watched.
    fn takeover_support(&self) -> TakeoverSupport;
    /// Seconds since the person last used a mouse, trackpad or keyboard; the events this
    /// backend posts do not count, and any time their input was not watched does. `None` when
    /// it cannot be told.
    fn seconds_since_human_input(&self) -> Option<f64>;
    /// Captures and encodes an image. No effect on the desktop.
    fn capture(&mut self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError>;
    /// The process id of a running app, or `None` when it is not running.
    fn app_pid(&self, app: &AppId) -> Option<i32>;
    /// The process id that owns an on-screen window, or `None` when the window is gone.
    fn window_pid(&self, window: &WindowId) -> Option<i32>;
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
    /// The OS, for a backend that has [`Backend::accessibility`]; `None` for one without,
    /// which offers no background element action.
    fn os_release(&self) -> Option<OsRelease> {
        None
    }
    /// The Accessibility interface background element actions work through.
    fn accessibility(&mut self) -> Option<&mut dyn AxTree> {
        None
    }
    /// The application a `window:` target belongs to, as [`Backend::windows`] lists it,
    /// without a question to any application: it is asked for each element a search hands
    /// out, and the application in front may not be answering.
    fn window_app(&self, window: &str) -> Option<AppId> {
        self.windows()
            .into_iter()
            .find(|w| w.id.as_str() == window)
            .map(|w| w.app)
    }
    /// The keys `app` goes by, as `DesktopProvider::app_identity` gives them, read without
    /// a call into any application. `None` when it is not running.
    fn app_keys(&self, app: &AppId) -> Option<Vec<String>> {
        let pid = self.app_pid(app)?;
        Some(vec![format!("app:{}", app.as_str()), format!("pid:{pid}")])
    }
    /// What an element lane's backend is made from: a backend of its own for another
    /// thread, which reads and changes elements and shares this one's watch on the person,
    /// memory of which applications were in front, and names of the elements seen. It posts
    /// no input. `None`, the default, where element commands run one at a time.
    fn element_backend(&self) -> Option<ElementBackend<Self>>
    where
        Self: Sized,
    {
        None
    }
    /// One window can be captured from its own content with its child windows left out
    /// (macOS 14.2 or later).
    fn pictures_windows(&self) -> bool {
        false
    }
    /// When process `pid` started, as a value a later process with the same pid does not
    /// have; `None` when it is gone.
    fn process_start(&self, pid: i32) -> Option<u64> {
        let _ = pid;
        None
    }
    /// The picture of the one window `request` names, from its own content, never cut out of
    /// the screen, child windows left out. [`ProviderError::TargetGone`] when it draws
    /// nothing. No effect on the desktop.
    fn picture_window(&mut self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError> {
        let _ = request;
        Err(ProviderError::UnsupportedEnvironment)
    }
}
