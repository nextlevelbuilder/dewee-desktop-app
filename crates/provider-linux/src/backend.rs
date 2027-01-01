//! What the provider needs from the Linux desktop, as safe calls. The `x11` module
//! implements it on an X11 session; tests implement it in memory, so the provider's logic is
//! checked on every OS.

pub use dewee_provider_shared::{CaptureSource, KeyboardFocus, OsRect, StackedWindow};

use crate::accessibility::Accessibility;
pub use crate::elements::ModalWindows;
use crate::image::Rgb;
use crate::names::{DesktopEntry, RunningApp, SECURE_OWNERS};
use dewee_desktop_control::{
    AppId, AppInfo, DisplayInfo, ImageFormat, OsPoint, ProviderError, TakeoverSupport,
    WindowBinding, WindowId, WindowInfo,
};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

/// The accessibility bus as the checks before typing ask it.
#[derive(Debug, Clone)]
pub enum FocusBus {
    /// The session has none, so no program can be asked.
    Absent,
    /// It has one that did not answer.
    Unreachable,
    /// A connection whose calls are short enough that a stop does not wait on them.
    Bus(Arc<dyn Accessibility>),
}

/// The kind of graphical session the provider runs in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionKind {
    /// An X11 session: the provider can see every window, the focus and the stacking order.
    X11,
    /// A Wayland session, reached through xdg-desktop-portal: the provider sees neither
    /// windows nor focus, so input is allowed only on the whole computer.
    Wayland,
}

impl SessionKind {
    /// The session from the environment: Wayland when `XDG_SESSION_TYPE` says so or
    /// `WAYLAND_DISPLAY` is set, never falling back to X11 there, even with an XWayland
    /// `DISPLAY` (XWayland shows only its own windows, so its focus and hit tests would be
    /// wrong); X11 when `XDG_SESSION_TYPE` is `x11` or `DISPLAY` is set; else `None`.
    pub fn detect(
        xdg_session_type: Option<&str>,
        wayland_display: Option<&str>,
        display: Option<&str>,
    ) -> Option<Self> {
        let set = |v: Option<&str>| v.is_some_and(|v| !v.is_empty());
        let kind = xdg_session_type.map(str::to_ascii_lowercase);
        if kind.as_deref() == Some("wayland") || set(wayland_display) {
            Some(Self::Wayland)
        } else if kind.as_deref() == Some("x11") || set(display) {
            Some(Self::X11)
        } else {
            None
        }
    }

    /// The session of this process, from its environment.
    pub fn from_env() -> Option<Self> {
        let var = |name: &str| std::env::var(name).ok();
        Self::detect(
            var("XDG_SESSION_TYPE").as_deref(),
            var("WAYLAND_DISPLAY").as_deref(),
            var("DISPLAY").as_deref(),
        )
    }
}

/// A mouse button.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum MouseButton {
    /// Primary (X button 1).
    Left,
    /// Middle (X button 2).
    Middle,
    /// Secondary (X button 3).
    Right,
}

/// An X keysym, the layout-independent name of a key or character.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Keysym(pub u32);

/// One input event the provider sends, in global OS coordinates (pixels, origin at the
/// top-left of the whole screen).
#[derive(Debug, Clone, PartialEq)]
pub enum InputEvent {
    /// Move the pointer, whatever buttons are held.
    PointerMove {
        /// Where.
        at: OsPoint,
    },
    /// Press a button where the pointer is.
    ButtonDown {
        /// Which.
        button: MouseButton,
    },
    /// Release a button where the pointer is.
    ButtonUp {
        /// Which.
        button: MouseButton,
    },
    /// Scroll by whole steps where the pointer is; positive `dx` scrolls right, positive
    /// `dy` down.
    Scroll {
        /// Horizontal steps.
        dx: i32,
        /// Vertical steps.
        dy: i32,
    },
    /// Press a key.
    KeyDown {
        /// Its keysym.
        key: Keysym,
    },
    /// Release a key.
    KeyUp {
        /// Its keysym.
        key: Keysym,
    },
    /// Type one character, whatever the keyboard layout: the backend presses and releases
    /// whatever produces it (with Shift or a spare key code when needed) and leaves nothing
    /// held or remapped, even when it fails.
    Char {
        /// The character; never a control character.
        c: char,
    },
}

/// One capture: the part of `source` to show, and the image to make of it.
#[derive(Debug, Clone, PartialEq)]
pub struct CaptureRequest {
    /// What to capture.
    pub source: CaptureSource,
    /// The part of it, in pixels: relative to the display or window for those, global for
    /// the screen.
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

/// The identified owner of the popup that most likely holds a grab.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrabOwner {
    /// The popup window; its id names its owner process and start time.
    pub window: WindowId,
    /// The app owning it.
    pub app: AppId,
    /// The window says it is a menu (`_NET_WM_WINDOW_TYPE`): a dropdown, popup or torn-off
    /// menu, or a combo box list. A tooltip, notification or OSD on top is not, and then
    /// the grab's holder is unknown.
    pub menu: bool,
    /// It is a lock screen, an authentication or passphrase prompt, or covers the whole
    /// screen: input never goes to it.
    pub secure: bool,
}

/// What lies under a point, as a pointer event there would find it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Hit {
    /// The window tree could not be read.
    Unreadable,
    /// No window: the root window (the desktop background) gets the event.
    Nothing,
    /// The topmost window receiving input there, with its owner when it is known.
    Window(StackedWindow),
}

/// Makes the backend of one element lane; `None` when it cannot be made now.
pub type ElementBackend<B> = Box<dyn Fn() -> Option<B> + Send + Sync>;

/// The desktop calls the provider makes. Every method is safe and has no effect unless its
/// name says so.
pub trait Backend: 'static {
    /// The kind of session.
    fn session(&self) -> SessionKind;
    /// The stop hotkey is registered and delivered to Dewee. Input is refused without it.
    fn stop_hotkey_active(&self) -> bool;
    /// How reliably [`Backend::seconds_since_human_input`] tells the person's input from
    /// this backend's own.
    fn takeover_support(&self) -> TakeoverSupport;
    /// The person agreed to share the screen: always true on X11, the ScreenCast portal
    /// session on Wayland.
    fn capture_granted(&self) -> bool;
    /// The person agreed to remote input: always true on X11, the RemoteDesktop portal
    /// session on Wayland.
    fn input_granted(&self) -> bool;
    /// The session is locked or a screen saver is active. True when it cannot be told.
    fn screen_locked(&self) -> bool;
    /// Another client holds the keyboard: key events go to it, whatever has focus.
    fn keyboard_grabbed(&self) -> bool;
    /// Another client holds the pointer: pointer events go to it, whatever is under the
    /// point. A button this backend holds is not another client's grab.
    fn pointer_grabbed(&self) -> bool;
    /// Who most likely holds a grab: the owner of the topmost mapped override-redirect
    /// window (the open popup menu), when it is identified. `None` when there is no such
    /// window or its owner is unknown.
    fn grab_owner(&self) -> Option<GrabOwner>;
    /// An authentication prompt (a polkit agent) is on screen.
    fn permission_prompt_on_screen(&self) -> bool;
    /// The displays: every monitor on X11, the ones the person chose to share on Wayland.
    fn displays(&self) -> Vec<DisplayInfo>;
    /// The windows of identified apps, frontmost first. Empty on Wayland.
    fn windows(&self) -> Vec<WindowInfo>;
    /// The apps drawing anything on screen, panels, popups and tool windows included (see
    /// `DesktopProvider::drawn_apps`). `None` when it cannot be told.
    fn drawn_apps(&self) -> Option<Vec<AppId>>;
    /// The installed desktop entries and the apps with a window, with every name each goes
    /// by (see `DesktopProvider::app_aliases`). Nothing where windows have no owners.
    fn app_names(&self) -> (Vec<DesktopEntry>, Vec<RunningApp>) {
        Default::default()
    }
    /// What a pointer event at `at` would land on, read from the OS now.
    fn window_at(&self, at: OsPoint) -> Hit;
    /// Where key events go now, read from the OS. `None` when it cannot be read or the
    /// focused window's owner is unknown.
    fn keyboard_focus(&self) -> Option<KeyboardFocus>;
    /// The running apps with a window.
    fn apps(&self) -> Vec<AppInfo>;
    /// The pointer, in global pixels.
    fn cursor(&self) -> Option<OsPoint>;
    /// Seconds since the person last used a mouse or keyboard; the events this backend
    /// sends do not count. `None` when it cannot be told.
    fn seconds_since_human_input(&self) -> Option<f64>;
    /// Captures and encodes an image. No effect on the desktop.
    fn capture(&mut self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError>;

    /// Whether one window's own content can be read here, whatever covers it: on X11 with
    /// the Composite extension. On Wayland it cannot: the portal lets the person pick any
    /// window, so nothing says the window shared is the granted application's.
    fn pictures_windows(&self) -> bool {
        false
    }

    /// The binding of `window`, one of [`Backend::windows`], while it is on a screen and
    /// still owned by the process its id names.
    fn bind_window(&self, window: &WindowInfo) -> Result<WindowBinding, ProviderError> {
        let _ = window;
        Err(ProviderError::UnsupportedEnvironment)
    }

    /// The pixels of the window `binding` names, from the window's own content.
    fn picture_window(&mut self, binding: &WindowBinding) -> Result<Rgb, ProviderError> {
        let _ = binding;
        Err(ProviderError::UnsupportedEnvironment)
    }
    /// True when another client grabbed pressing `key` with the modifiers `held` (and the
    /// lock keys now on) on the whole screen, a global shortcut: the key event would go to
    /// that client, not to the window with focus. False when it cannot be told.
    fn key_grabbed_elsewhere(&self, key: Keysym, held: &[Keysym]) -> bool;
    /// Sends one input event.
    fn post(&mut self, event: &InputEvent) -> Result<(), ProviderError>;
    /// Asked before each [`InputEvent::ButtonDown`]. `false` while a button pressed now
    /// might not be released in good time: ask again after a pause.
    fn ready_to_press(&mut self) -> bool {
        true
    }
    /// Asked before each [`InputEvent::Char`]. `Ok(false)` while typing `c` now would
    /// change how the app reads what was typed before it, which it has not read yet: ask
    /// again after a pause. An error when the app does not take what was typed.
    fn ready_to_type(&mut self, _c: char) -> Result<bool, ProviderError> {
        Ok(true)
    }

    /// True, once, when characters typed since it was last asked may not all reach the
    /// app.
    fn typing_unconfirmed(&mut self) -> bool {
        false
    }
    /// The clipboard's plain text, if it holds any.
    fn clipboard_text(&self) -> Result<Option<String>, ProviderError>;
    /// Replaces the clipboard with plain text.
    fn set_clipboard_text(&mut self, text: &str) -> Result<(), ProviderError>;
    /// Launches the app with this desktop-entry id. [`ProviderError::TargetGone`] when no
    /// such entry is installed, or for a generated `pid.` id, with nothing done.
    fn open_app(&mut self, app: &AppId) -> Result<(), ProviderError>;
    /// Brings a window of a running app to the front. [`ProviderError::TargetGone`] when
    /// it has none.
    fn activate_app(&mut self, app: &AppId) -> Result<(), ProviderError>;
    /// Raises one window and gives it focus. [`ProviderError::TargetGone`] when it is gone.
    fn raise_window(&mut self, window: &WindowInfo) -> Result<(), ProviderError>;
    /// Waits, with no effect.
    fn sleep_ms(&mut self, ms: u64);

    /// Makes a backend of its own for an element lane, on the lane's thread: one that only
    /// reads and changes elements, over its own connections, sharing this one's stop
    /// hotkey state and watch on the person. `None`, the default, where element commands
    /// run one at a time.
    fn element_backend(&self) -> Option<ElementBackend<Self>>
    where
        Self: Sized,
    {
        None
    }
    /// The accessibility bus of this session, which the background element actions use;
    /// `None` when it cannot be reached.
    fn accessibility(&self) -> Option<Arc<dyn Accessibility>> {
        None
    }
    /// The accessibility bus for the checks before typing.
    fn focus_bus(&self) -> FocusBus {
        self.accessibility().map_or(FocusBus::Absent, FocusBus::Bus)
    }
    /// Milliseconds on a clock that only goes forward.
    fn now_ms(&self) -> u64 {
        static START: OnceLock<Instant> = OnceLock::new();
        let since = START.get_or_init(Instant::now).elapsed();
        u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
    }
    /// Which app's window has the keyboard focus now.
    fn focused_app(&self) -> FocusedApp {
        match self.keyboard_focus() {
            Some(focus) => FocusedApp::App(focus.app),
            None => FocusedApp::Unknown,
        }
    }
    /// The modal windows the display server reports for the application with process `pid`;
    /// `None` where windows cannot be read.
    fn modal_windows(&self, _pid: i32) -> Option<ModalWindows> {
        None
    }
    /// The class, instance and app names of lock screens and authentication prompts, whose
    /// elements are never acted on.
    fn secure_owners(&self) -> Vec<String> {
        SECURE_OWNERS.iter().map(|s| (*s).to_owned()).collect()
    }
    /// What the system is, as far as it can be told.
    fn desktop_facts(&self) -> DesktopFacts {
        DesktopFacts::default()
    }
}

/// Where the keyboard focus is, as far as the backend can tell.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FocusedApp {
    /// No window has it.
    Nothing,
    /// A window of this app.
    App(AppId),
    /// It cannot be told whose window has it.
    Unknown,
}

/// What a capability declaration says about the system.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DesktopFacts {
    /// The distribution's version.
    pub os_version: Option<String>,
    /// The kernel release.
    pub os_build: Option<String>,
    /// The window manager or compositor.
    pub compositor: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wayland_session_is_never_taken_for_x11() {
        let d = SessionKind::detect;
        assert_eq!(
            d(Some("wayland"), None, Some(":0")),
            Some(SessionKind::Wayland)
        );
        assert_eq!(
            d(None, Some("wayland-0"), Some(":0")),
            Some(SessionKind::Wayland)
        );
        assert_eq!(
            d(Some("x11"), Some("wayland-0"), Some(":0")),
            Some(SessionKind::Wayland)
        );
        assert_eq!(d(Some("x11"), None, None), Some(SessionKind::X11));
        assert_eq!(d(None, Some(""), Some(":1")), Some(SessionKind::X11));
        assert_eq!(d(Some("tty"), None, None), None);
    }
}
