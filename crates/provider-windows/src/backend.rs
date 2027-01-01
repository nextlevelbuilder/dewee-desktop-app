//! What the provider needs from Windows, as safe calls. The `win` module implements it on
//! the real OS; tests implement it in memory, so the provider's logic is checked on every
//! OS.
//!
//! Coordinates are physical pixels of the virtual screen (the backend is per-monitor DPI
//! aware), origin at the top-left of the primary display, so a display's scale factor is 1.

use crate::image::Rgb;
use dewee_desktop_control::{
    AppId, AppInfo, DisplayInfo, ImageFormat, OsPoint, ProviderError, TakeoverSupport, WindowId,
    WindowInfo,
};
use dewee_provider_shared::{CaptureSource, OsRect, Unanswered};
use std::collections::{BTreeMap, BTreeSet};

/// A mouse button as the person means it: `Left` is the primary button, also when the
/// buttons are swapped for a left-handed person.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum MouseButton {
    /// Primary.
    Left,
    /// Secondary.
    Right,
    /// Middle.
    Middle,
}

/// One input event the provider sends, in global OS coordinates.
#[derive(Debug, Clone, PartialEq)]
pub enum InputEvent {
    /// Move the pointer, with whatever buttons are held.
    MouseMove {
        /// Where.
        at: OsPoint,
    },
    /// Press a button at a point.
    MouseDown {
        /// Which.
        button: MouseButton,
        /// Where.
        at: OsPoint,
    },
    /// Release a button where the pointer is, without moving it.
    MouseUp {
        /// Which.
        button: MouseButton,
    },
    /// Scroll by whole notches where the pointer is; positive `dx` scrolls right, positive
    /// `dy` down.
    Scroll {
        /// Horizontal notches.
        dx: i32,
        /// Vertical notches.
        dy: i32,
    },
    /// Press a key by its virtual-key code.
    KeyDown {
        /// The `VK_*` code.
        vk: u16,
        /// An extended key, such as the arrows.
        extended: bool,
    },
    /// Release a key.
    KeyUp {
        /// The `VK_*` code.
        vk: u16,
        /// An extended key.
        extended: bool,
    },
    /// Type up to [`MAX_UNICODE_UNITS`] UTF-16 units, whatever the keyboard layout and
    /// input method.
    Unicode {
        /// The text, never splitting a surrogate pair.
        text: String,
    },
}

/// The most UTF-16 units typed at once, so stop and takeover are checked often.
pub const MAX_UNICODE_UNITS: usize = 20;

/// The keys and buttons currently down, so each is released exactly once.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct HeldInput {
    keys: BTreeMap<u16, bool>,
    buttons: BTreeSet<MouseButton>,
}

impl HeldInput {
    /// Records what a sent event pressed or released.
    pub fn note(&mut self, event: &InputEvent) {
        match *event {
            InputEvent::MouseDown { button, .. } => {
                self.buttons.insert(button);
            }
            InputEvent::MouseUp { button } => {
                self.buttons.remove(&button);
            }
            InputEvent::KeyDown { vk, extended } => {
                self.keys.insert(vk, extended);
            }
            InputEvent::KeyUp { vk, .. } => {
                self.keys.remove(&vk);
            }
            InputEvent::MouseMove { .. }
            | InputEvent::Scroll { .. }
            | InputEvent::Unicode { .. } => {}
        }
    }

    /// True when nothing is down.
    pub fn is_empty(&self) -> bool {
        self.keys.is_empty() && self.buttons.is_empty()
    }

    /// The events that release everything held, buttons first (a release under a held
    /// modifier keeps the meaning the press had), and forgets it all.
    pub fn release_events(&mut self) -> Vec<InputEvent> {
        let held = std::mem::take(self);
        held.buttons
            .into_iter()
            .map(|button| InputEvent::MouseUp { button })
            .chain(
                held.keys
                    .into_iter()
                    .map(|(vk, extended)| InputEvent::KeyUp { vk, extended }),
            )
            .collect()
    }
}

/// What input can reach now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Desktop {
    /// The person's own unlocked desktop.
    Normal,
    /// The lock screen, the screen saver, or a session that is not the active one.
    Locked,
    /// A secure desktop, such as a UAC prompt, or one that cannot be told.
    Secure,
}

/// The window input would reach: the one with keyboard focus, or the one under a point.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    /// Its process. For a packaged app hosted in a frame window, the app's own process.
    pub pid: i32,
    /// The process of the window that owns it (a drop-down or dialog of another window),
    /// else `pid`. Where that is a WebView2 process, the app that hosts it, as a WebView2
    /// popup need not be owned by any window.
    pub owner_pid: i32,
    /// Its app, when it can be named.
    pub app: Option<AppId>,
    /// Its top-level window, when `windows.list` could name it.
    pub window: Option<WindowId>,
    /// It runs elevated above this process, or that cannot be ruled out: Windows drops
    /// input into it without a word, and it is never driven.
    pub elevated: bool,
}

/// One capture: the part of `source` to show, and the image to make of it.
#[derive(Debug, Clone, PartialEq)]
pub struct CaptureRequest {
    /// What to capture. A window is named by its handle.
    pub source: CaptureSource,
    /// The part of it: relative to the display or window for those, in global coordinates
    /// for the screen.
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

/// A window as an object: the control, or the top-level window, that an element is.
///
/// Windows gives every window a handle that is another one for a window made later in the
/// same place, so with the process, its thread, the control id and the class this names one
/// object and never a position.
#[derive(Debug, Clone, PartialEq)]
pub struct Control {
    /// The window handle.
    pub handle: u32,
    /// The process that owns it.
    pub pid: i32,
    /// The thread that runs it.
    pub thread: u32,
    /// Its control id (0 for a top-level window).
    pub id: i32,
    /// Its window class.
    pub class: String,
    /// Its window style.
    pub style: u32,
    /// Where it is, in virtual screen coordinates.
    pub rect: OsRect,
    /// The top-level window it is in, as `windows.list` names it.
    pub window: WindowId,
}

/// What UI Automation says about a [`Control`], without its content.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ControlDetails {
    /// Its accessible name, such as a button's text or a field's label.
    pub name: String,
    /// The toolkit UI Automation reports, `Win32` for a classic control.
    pub framework: String,
    /// It takes a password; `None` when that cannot be told, which counts as yes.
    pub password: Option<bool>,
    /// It has the Invoke pattern.
    pub invoke: bool,
    /// The state of its Toggle pattern.
    pub toggled: Option<Toggled>,
    /// Whether its Selection Item pattern says it is selected.
    pub selected: Option<bool>,
    /// It has a Value pattern that is not read-only.
    pub settable: bool,
}

/// The state of a control with the Toggle pattern.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Toggled {
    /// Cleared.
    Off,
    /// Checked.
    On,
    /// Neither.
    Mixed,
}

/// What a press does to a button, by what UI Automation says it offers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Press {
    /// A push button: its application is told of a click.
    Invoke,
    /// A check box: its mark changes.
    Toggle,
    /// A radio button: it is chosen.
    Select,
}

/// Where the person's input went lately.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PersonRecent {
    /// The apps that were in front while they used the mouse or keyboard.
    pub apps: Vec<AppId>,
    /// They used the mouse, so the window under the pointer is one they are at.
    pub mouse: bool,
}

/// What UI Automation's answer for the focused element says about a password field.
///
/// A password field is one whatever else is reported. "Not a password field" only counts
/// from an element that has the keyboard focus: a browser that has not described its page
/// yet answers with the pane around it, which is no password field, and the keys would go
/// to whatever field the page has focused.
#[cfg(any(windows, test))]
pub(crate) fn password_verdict(is_password: Option<bool>, has_focus: Option<bool>) -> Option<bool> {
    match (is_password, has_focus) {
        (Some(true), _) => Some(true),
        (Some(false), Some(true)) => Some(false),
        _ => None,
    }
}

/// What the element with keyboard focus is, as its program says.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct FocusReport {
    /// A value that changes when the focus moves to another element; `None` when it cannot
    /// be told, or the element answered does not have the keyboard focus.
    pub element: Option<u64>,
    /// It is a password field; `None` when that cannot be told. See [`password_verdict`].
    pub password: Option<bool>,
}

/// Makes the backend of one element lane; `None` when it cannot be made now.
pub type ElementBackend<B> = Box<dyn Fn() -> Option<B> + Send + Sync>;

/// The Windows calls the provider makes. Every method is safe and has no effect unless its
/// name says so.
pub trait Backend: 'static {
    /// What input can reach now.
    fn desktop(&self) -> Desktop;
    /// A UAC or credential prompt is on the person's desktop.
    fn permission_prompt_on_screen(&self) -> bool;
    /// This process was elevated through UAC. It then sends no input at all.
    fn broker_elevated(&self) -> bool;
    /// The global stop hotkey is registered.
    fn stop_hotkey_armed(&self) -> bool;
    /// This process and the app that started it, whose windows input never reaches.
    fn own_processes(&self) -> Vec<i32>;
    /// The active displays.
    fn displays(&self) -> Vec<DisplayInfo>;
    /// The app windows, frontmost first.
    fn windows(&self) -> Vec<WindowInfo>;
    /// The apps drawing anything on screen, panels, popups and tool windows included (see
    /// `DesktopProvider::drawn_apps`). `None` when it cannot be told.
    fn drawn_apps(&self) -> Option<Vec<AppId>>;
    /// The apps with such a window.
    fn apps(&self) -> Vec<AppInfo>;
    /// The process of a running app, or `None` when it is not running.
    fn app_pid(&self, app: &AppId) -> Option<i32>;
    /// The process and elevation of one listed window.
    fn window_target(&self, window: &WindowId) -> Option<Target>;
    /// Where keyboard input goes now, or `None` when it cannot be told.
    fn keyboard_focus(&self) -> Option<Target>;
    /// The window that receives a pointer event at `at` (a click-through overlay is not
    /// it), or `None` when no window does.
    fn window_at(&self, at: OsPoint) -> Option<Target>;
    /// The wheel goes to the window under the pointer. When it does not (the person turned
    /// "scroll inactive windows" off), it goes to the window with keyboard focus.
    fn wheel_follows_pointer(&self) -> bool;
    /// What has keyboard focus, read from one answer, so that what is said of the element
    /// is said of that element. A program may answer with where the focus was a while ago.
    fn focus_report(&self) -> FocusReport;
    /// [`Backend::focus_report`], left [`Unanswered`] once `give_up` says so: the program
    /// answers when it gets to it, and a stop does not wait for that. The default asks on
    /// this thread and waits, as do the two like it below.
    fn focus_report_unless(
        &mut self,
        give_up: &dyn Fn() -> bool,
    ) -> Result<FocusReport, Unanswered> {
        let _ = give_up;
        Ok(self.focus_report())
    }
    /// The element with keyboard focus is a password field; `None` when it cannot be told,
    /// which counts as one. See [`password_verdict`].
    fn password_focused(&self) -> Option<bool> {
        self.focus_report().password
    }
    /// The element with keyboard focus takes the key `vk`, Tab or Enter, as text: a
    /// console, or an editor of several lines. False when that cannot be told.
    fn keeps_focus(&self, vk: u16) -> bool;
    /// [`Backend::keeps_focus`], left [`Unanswered`] once `give_up` says so.
    fn keeps_focus_unless(
        &mut self,
        vk: u16,
        give_up: &dyn Fn() -> bool,
    ) -> Result<bool, Unanswered> {
        let _ = give_up;
        Ok(self.keeps_focus(vk))
    }
    /// The element at `at` is a password field; `None` when it cannot be told.
    fn password_at(&self, at: OsPoint) -> Option<bool>;
    /// [`Backend::password_at`], left [`Unanswered`] once `give_up` says so.
    fn password_at_unless(
        &mut self,
        at: OsPoint,
        give_up: &dyn Fn() -> bool,
    ) -> Result<Option<bool>, Unanswered> {
        let _ = give_up;
        Ok(self.password_at(at))
    }
    /// Milliseconds on a clock that only goes forward.
    fn now_ms(&self) -> u64;
    /// The pointer.
    fn cursor(&self) -> Option<OsPoint>;
    /// How reliably the person's input is noticed now.
    fn takeover_support(&self) -> TakeoverSupport;
    /// Seconds since the person last used the mouse or keyboard; input this backend sends
    /// does not count, and time it did not watch does. `None` when it cannot be told.
    fn seconds_since_human_input(&self) -> Option<f64>;
    /// A value that changes whenever the person uses the mouse or keyboard, and whenever
    /// the watch for it was lost; `None` while nothing watches.
    fn human_input_mark(&self) -> Option<u64>;
    /// Captures and encodes an image. No effect on the desktop.
    fn capture(&mut self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError>;
    /// The pixels of the listed window `handle`, as the window draws itself whatever covers
    /// it, never cut out of the screen, with what another program drew inside it black.
    /// [`ProviderError::TargetGone`] for a window that hangs, keeps itself out of captures
    /// or draws nothing. No effect on the desktop.
    fn picture_window(&mut self, handle: u32) -> Result<Rgb, ProviderError>;
    /// Sends one input event.
    fn send(&mut self, event: &InputEvent) -> Result<(), ProviderError>;
    /// The clipboard's plain text, if it holds any.
    fn clipboard_text(&self) -> Result<Option<String>, ProviderError>;
    /// Replaces the clipboard with plain text.
    fn set_clipboard_text(&mut self, text: &str) -> Result<(), ProviderError>;
    /// Starts the app with this executable name, never with elevation.
    /// [`ProviderError::TargetGone`] when none is found, or it needs elevation, with
    /// nothing done.
    fn open_app(&mut self, app: &AppId) -> Result<(), ProviderError>;
    /// Brings a listed window to the front, restoring it when minimised.
    fn raise_window(&mut self, window: &WindowId) -> Result<(), ProviderError>;
    /// Waits, with no effect.
    fn sleep_ms(&mut self, ms: u64);

    /// UI Automation can be used.
    fn automation_available(&self) -> bool;
    /// The Windows version (`10.0`) and build, where the system says.
    fn os_version(&self) -> (Option<String>, Option<String>);
    /// The top-level window `window` names, as an object.
    fn window_control(&self, window: &WindowId) -> Option<Control>;
    /// The visible child windows of `window` that belong to its process, at most
    /// [`MAX_CONTROLS`], and whether there are more. Empty for a window that hangs.
    fn controls(&self, window: &WindowId) -> (Vec<Control>, bool);
    /// The window with this handle now, as a control of a listed window; `None` when there
    /// is none.
    fn control(&self, handle: u32) -> Option<Control>;
    /// What UI Automation says about it; `None` when it does not answer.
    fn describe(&self, control: &Control) -> Option<ControlDetails>;
    /// The field, or the field inside a combo box, shows other characters than the typed
    /// ones, or does not say. UI Automation does not report a password character set
    /// without the password style, so this is asked of the control itself.
    fn masks_text(&self, control: &Control) -> bool;
    /// The text a field or combo box holds, at most `max_units` UTF-16 units of it. Never
    /// called for a password field.
    fn text(&self, control: &Control, max_units: usize) -> Option<String>;
    /// The person could act on it now: it and the windows around it are enabled, and no
    /// modal dialog is over its window.
    fn operable(&self, control: &Control) -> bool;
    /// Does what a click on it does, as `how` says, without focusing it. [`ProviderError::TargetGone`] with nothing done,
    /// [`ProviderError::FailedAfterStart`] when it may have happened.
    fn press(&mut self, control: &Control, how: Press) -> Result<(), ProviderError>;
    /// Sets its whole value, never by typing. Errors as [`Backend::press`].
    fn set_value(&mut self, control: &Control, value: &str) -> Result<(), ProviderError>;
    /// Where the person's input went within the last `within_ms`; `None` while it cannot be
    /// told.
    fn person_recent(&self, within_ms: u64) -> Option<PersonRecent>;
    /// What an element lane's backend is made from: a backend of its own for another
    /// thread, which reads and changes elements and shares this one's stop hotkey state and
    /// watch on the person. It registers no hotkey and sends no input. `None`, the default,
    /// where element commands run one at a time.
    fn element_backend(&self) -> Option<ElementBackend<Self>>
    where
        Self: Sized,
    {
        None
    }
}

/// The most child windows of one window looked at.
pub const MAX_CONTROLS: usize = 1_000;
