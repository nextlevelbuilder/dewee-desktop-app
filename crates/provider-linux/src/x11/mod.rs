//! The X11 backend: XTest input, the window tree read through the core protocol, RandR
//! displays, `GetImage` captures, the stop hotkey through `XGrabKey` and takeover through
//! XInput2 raw events. It uses x11rb's pure-Rust connection, so it has no `unsafe` code.
//!
//! Every read is made again before each event and nothing is cached across actions, so a
//! window that moved, closed or changed owner is seen as it is now.

mod apps;
mod barrier;
mod capture;
mod clipboard;
mod hotkey;
mod input;
mod picture;
mod ping;
mod spare;
mod takeover;
mod tree;

pub use hotkey::{HotkeyError, StopHotkey, STOP_HOTKEY};
pub use tree::Owner;

use crate::accessibility::Accessibility;
use crate::atspi::AtspiLink;
use crate::backend::{
    Backend, CaptureRequest, ElementBackend, GrabOwner, Hit, InputEvent, KeyboardFocus, Keysym,
    MouseButton, SessionKind,
};
use crate::backend::{DesktopFacts, FocusBus, FocusedApp, ModalWindows};
use crate::image::Rgb;
pub use crate::names::SECURE_OWNERS;
use crate::names::{DesktopEntry, RunningApp};
use dewee_desktop_control::{
    AppId, AppInfo, DisplayInfo, OsPoint, ProviderError, TakeoverSupport, WindowBinding, WindowInfo,
};
use dewee_provider_shared::Keeper;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use x11rb::connection::{Connection, RequestConnection};
use x11rb::protocol::composite::ConnectionExt as _;
use x11rb::protocol::xproto::{ConnectionExt as _, Window};
use x11rb::protocol::{composite, res, screensaver, shape, xtest};
use x11rb::rust_connection::RustConnection;

x11rb::atom_manager! {
    Atoms: AtomsCookie {
        WM_STATE,
        _NET_WM_PID,
        _NET_CLIENT_LIST_STACKING,
        _NET_ACTIVE_WINDOW,
        _NET_SUPPORTED,
        _NET_WM_NAME,
        _NET_WM_STATE,
        _NET_WM_STATE_HIDDEN,
        _NET_WM_STATE_MODAL,
        _NET_SUPPORTING_WM_CHECK,
        _NET_WM_WINDOW_TYPE,
        _NET_WM_WINDOW_TYPE_DROPDOWN_MENU,
        _NET_WM_WINDOW_TYPE_POPUP_MENU,
        _NET_WM_WINDOW_TYPE_MENU,
        _NET_WM_WINDOW_TYPE_COMBO,
        UTF8_STRING,
        CLIPBOARD,
        TARGETS,
        TEXT,
        INCR,
        TEXT_PLAIN: b"text/plain;charset=utf-8",
        DEWEE_CLIPBOARD,
        _DEWEE_SPARE_KEYCODES,
    }
}

/// Why the X11 backend could not start.
#[derive(Debug)]
pub enum X11Error {
    /// No X display could be reached.
    Connect(String),
    /// The server lacks the XTEST extension, so no input can be sent.
    NoXTest,
    /// The connection failed while starting.
    Connection(String),
    /// The PipeWire library is older than the provider runs with.
    PipeWireTooOld(String),
}

impl fmt::Display for X11Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Connect(e) => write!(f, "cannot connect to the X display: {e}"),
            Self::NoXTest => f.write_str("the X server has no XTEST extension"),
            Self::Connection(e) => write!(f, "the X connection failed: {e}"),
            Self::PipeWireTooOld(e) => f.write_str(e),
        }
    }
}

impl std::error::Error for X11Error {}

/// One connection to the X server, with what the backend learned about it.
pub(crate) struct Conn {
    conn: RustConnection,
    screen: usize,
    root: Window,
    atoms: Atoms,
    /// This machine's name, to tell local windows from remote ones.
    hostname: String,
    /// This boot's tag ([`crate::ids::boot_tag`]); without it no owner is identified.
    boot: Option<String>,
    has_shape: bool,
    has_res: bool,
    has_screensaver: bool,
    /// Composite 0.2 or later, which names a window's own backing pixmap.
    has_composite: bool,
}

impl fmt::Debug for Conn {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Conn")
            .field("root", &self.root)
            .field("has_shape", &self.has_shape)
            .field("has_res", &self.has_res)
            .finish_non_exhaustive()
    }
}

impl Conn {
    /// Connects to the display named by `DISPLAY`.
    pub(crate) fn open() -> Result<Self, X11Error> {
        let (conn, screen) = x11rb::connect(None).map_err(|e| X11Error::Connect(e.to_string()))?;
        let failed = |e: &dyn fmt::Display| X11Error::Connection(e.to_string());
        let atoms = Atoms::new(&conn)
            .map_err(|e| failed(&e))?
            .reply()
            .map_err(|e| failed(&e))?;
        let root = conn.setup().roots[screen].root;
        let has = |name: &'static str| {
            conn.extension_information(name)
                .map(|i| i.is_some())
                .map_err(|e| failed(&e))
        };
        let has_shape = has(shape::X11_EXTENSION_NAME)?;
        let has_res = has(res::X11_EXTENSION_NAME)?;
        let has_screensaver = has(screensaver::X11_EXTENSION_NAME)?;
        let has_composite = has(composite::X11_EXTENSION_NAME)?
            && conn
                .composite_query_version(0, 4)
                .ok()
                .and_then(|c| c.reply().ok())
                .is_some_and(|v| (v.major_version, v.minor_version) >= (0, 2));
        if !has(xtest::X11_EXTENSION_NAME)? {
            return Err(X11Error::NoXTest);
        }
        let hostname = std::fs::read_to_string("/proc/sys/kernel/hostname")
            .map(|h| h.trim().to_owned())
            .unwrap_or_default();
        let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
            .ok()
            .and_then(|b| crate::ids::boot_tag(&b));
        Ok(Self {
            conn,
            screen,
            root,
            atoms,
            hostname,
            boot,
            has_shape,
            has_res,
            has_screensaver,
            has_composite,
        })
    }

    /// Waits until the server has handled every request sent so far.
    fn sync(&self) -> bool {
        self.conn
            .get_input_focus()
            .ok()
            .and_then(|c| c.reply().ok())
            .is_some()
    }
}

/// The X11 backend. Build it with [`X11System::connect`], which also registers the stop
/// hotkey and starts takeover detection.
#[derive(Debug)]
pub struct X11System {
    conn: Conn,
    hotkey: Option<StopHotkey>,
    /// An element lane's view of the hotkey the main backend registered.
    hotkey_elsewhere: Option<Arc<AtomicBool>>,
    takeover: Arc<Keeper<takeover::Watch>>,
    /// Keys this backend pressed, with their key code.
    keys_down: BTreeMap<Keysym, u8>,
    /// Buttons this backend pressed.
    buttons_down: BTreeSet<MouseButton>,
    /// The spare key codes typed on.
    typing: input::Typing,
    /// Asked before a button goes down.
    barrier: Option<barrier::Barrier>,
    /// [`SECURE_OWNERS`] and those added.
    secure_owners: Vec<String>,
    /// The accessibility bus, for the background element actions.
    atspi: AtspiLink,
    focus_atspi: AtspiLink,
}

impl X11System {
    /// Connects to the X display and registers the stop hotkey ([`STOP_HOTKEY`]), which
    /// calls `on_stop`. When the hotkey cannot be registered (another client has it), the
    /// backend still observes and captures, but every input is refused.
    pub fn connect(on_stop: impl Fn() + Send + 'static) -> Result<Self, X11Error> {
        // The broker links one PipeWire for both sessions, and supports one minimum.
        #[cfg(feature = "wayland-capture")]
        crate::pipewire_version::require_loaded_library().map_err(X11Error::PipeWireTooOld)?;
        let conn = Conn::open()?;
        let hotkey = StopHotkey::register(on_stop).ok();
        let takeover = Arc::new(Keeper::new(takeover::Watch::start));
        Ok(Self {
            conn,
            hotkey,
            hotkey_elsewhere: None,
            takeover,
            keys_down: BTreeMap::new(),
            buttons_down: BTreeSet::new(),
            typing: input::Typing::default(),
            barrier: barrier::Barrier::open(),
            secure_owners: SECURE_OWNERS.iter().map(|s| (*s).to_owned()).collect(),
            atspi: AtspiLink::default(),
            focus_atspi: AtspiLink::for_focus(),
        })
    }

    /// Also treats windows of class, instance or app `name` (a prefix when it ends in `*`)
    /// as a lock screen or an authentication prompt.
    pub fn with_secure_owner(mut self, name: impl Into<String>) -> Self {
        self.secure_owners.push(name.into());
        self
    }

    /// Why the stop hotkey is not active, or `None` when it is.
    pub fn hotkey_problem(&self) -> Option<String> {
        match &self.hotkey {
            None => Some("the stop hotkey could not be registered".into()),
            Some(h) if !h.is_active() => Some("the stop hotkey was lost".into()),
            Some(_) => None,
        }
    }

    /// The process owning an X window, when it can be identified.
    pub fn owner_of(&self, window: u32) -> Option<Owner> {
        self.conn.owner(window)
    }
}

impl Backend for X11System {
    fn session(&self) -> SessionKind {
        SessionKind::X11
    }

    fn stop_hotkey_active(&self) -> bool {
        self.hotkey.as_ref().is_some_and(StopHotkey::is_active)
            || self
                .hotkey_elsewhere
                .as_ref()
                .is_some_and(|active| active.load(Ordering::SeqCst))
    }

    fn takeover_support(&self) -> TakeoverSupport {
        match self.takeover.support() {
            TakeoverSupport::Reliable => TakeoverSupport::Reliable,
            // The server has no XInput 2, or its device list cannot be read.
            _ => TakeoverSupport::None,
        }
    }

    fn capture_granted(&self) -> bool {
        true
    }

    fn input_granted(&self) -> bool {
        true
    }

    fn screen_locked(&self) -> bool {
        if !self.conn.has_screensaver {
            return false;
        }
        use x11rb::protocol::screensaver::ConnectionExt as _;
        match self
            .conn
            .conn
            .screensaver_query_info(self.conn.root)
            .ok()
            .and_then(|c| c.reply().ok())
        {
            // ScreenSaverOn; a disabled saver or one off is not a lock.
            Some(info) => info.state == 1,
            None => true,
        }
    }

    fn keyboard_grabbed(&self) -> bool {
        !self.conn.keyboard_free()
    }

    fn pointer_grabbed(&self) -> bool {
        // A button this backend holds makes an implicit grab of its own, not another
        // client's.
        self.buttons_down.is_empty() && !self.conn.pointer_free()
    }

    fn grab_owner(&self) -> Option<GrabOwner> {
        self.conn.grab_owner(&self.secure_owners)
    }

    fn permission_prompt_on_screen(&self) -> bool {
        self.conn.prompt_on_screen(&self.secure_owners)
    }

    fn displays(&self) -> Vec<DisplayInfo> {
        self.conn.displays()
    }

    fn windows(&self) -> Vec<WindowInfo> {
        self.conn.windows()
    }

    fn drawn_apps(&self) -> Option<Vec<AppId>> {
        self.conn.drawn_apps()
    }

    fn app_names(&self) -> (Vec<DesktopEntry>, Vec<RunningApp>) {
        (apps::installed(), self.conn.running_apps())
    }

    fn window_at(&self, at: OsPoint) -> Hit {
        self.conn.window_at(at)
    }

    fn keyboard_focus(&self) -> Option<KeyboardFocus> {
        self.conn.keyboard_focus()
    }

    fn apps(&self) -> Vec<AppInfo> {
        let mut apps: Vec<AppInfo> = Vec::new();
        for w in self.conn.windows() {
            match apps.iter_mut().find(|a| a.id == w.app) {
                Some(a) => a.focused |= w.focused,
                None => apps.push(AppInfo {
                    name: w.app.as_str().to_owned(),
                    id: w.app,
                    running: true,
                    focused: w.focused,
                }),
            }
        }
        apps
    }

    fn cursor(&self) -> Option<OsPoint> {
        let p = self
            .conn
            .conn
            .query_pointer(self.conn.root)
            .ok()?
            .reply()
            .ok()?;
        Some(OsPoint {
            x: f64::from(p.root_x),
            y: f64::from(p.root_y),
        })
    }

    fn seconds_since_human_input(&self) -> Option<f64> {
        self.takeover.seconds_since_human_input()
    }

    fn capture(&mut self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError> {
        self.conn.capture(request)
    }

    fn pictures_windows(&self) -> bool {
        self.conn.has_composite
    }

    fn bind_window(&self, window: &WindowInfo) -> Result<WindowBinding, ProviderError> {
        let xid = crate::ids::window_xid(&window.id).ok_or(ProviderError::TargetGone)?;
        let binding = self.conn.bind_picture(xid)?;
        // The window is still the one that id named: a reused id of another process is not.
        let owner = crate::ids::window_owner(&window.id).ok_or(ProviderError::TargetGone)?;
        if u32::try_from(owner.pid) != Ok(binding.pid) || owner.start != binding.started {
            return Err(ProviderError::TargetGone);
        }
        Ok(binding)
    }

    fn picture_window(&mut self, binding: &WindowBinding) -> Result<Rgb, ProviderError> {
        self.conn.picture(binding)
    }

    fn key_grabbed_elsewhere(&self, key: Keysym, held: &[Keysym]) -> bool {
        self.conn.key_grabbed_elsewhere(key, held)
    }

    fn post(&mut self, event: &InputEvent) -> Result<(), ProviderError> {
        input::post(
            &self.conn,
            &mut self.keys_down,
            &mut self.buttons_down,
            &mut self.typing,
            event,
        )
    }

    fn ready_to_press(&mut self) -> bool {
        self.barrier.as_mut().map_or(true, barrier::Barrier::ready)
    }

    fn ready_to_type(&mut self, c: char) -> Result<bool, ProviderError> {
        self.typing.ready(&self.conn, &self.keys_down, c)
    }

    fn typing_unconfirmed(&mut self) -> bool {
        self.typing.take_unconfirmed()
    }

    fn clipboard_text(&self) -> Result<Option<String>, ProviderError> {
        clipboard::read()
    }

    fn set_clipboard_text(&mut self, text: &str) -> Result<(), ProviderError> {
        clipboard::write(text)
    }

    fn open_app(&mut self, app: &AppId) -> Result<(), ProviderError> {
        apps::open(app)
    }

    fn activate_app(&mut self, app: &AppId) -> Result<(), ProviderError> {
        let front = self
            .conn
            .windows()
            .into_iter()
            .find(|w| w.app == *app)
            .ok_or(ProviderError::TargetGone)?;
        self.raise_window(&front)
    }

    fn raise_window(&mut self, window: &WindowInfo) -> Result<(), ProviderError> {
        self.conn.raise(window)
    }

    fn sleep_ms(&mut self, ms: u64) {
        std::thread::sleep(std::time::Duration::from_millis(ms));
    }

    fn accessibility(&self) -> Option<Arc<dyn Accessibility>> {
        self.atspi.get()
    }

    fn focus_bus(&self) -> FocusBus {
        self.focus_atspi.focus_bus()
    }

    /// A lane reads the X server and the accessibility bus over connections of its own, so
    /// a call it waits on holds up no other lane. It registers no hotkey, sends no input
    /// and holds nothing.
    fn element_backend(&self) -> Option<ElementBackend<Self>> {
        let hotkey = self.hotkey.as_ref().map(StopHotkey::active_flag);
        let takeover = Arc::clone(&self.takeover);
        let secure_owners = self.secure_owners.clone();
        Some(Box::new(move || {
            Some(X11System {
                conn: Conn::open().ok()?,
                hotkey: None,
                hotkey_elsewhere: hotkey.clone(),
                takeover: Arc::clone(&takeover),
                keys_down: BTreeMap::new(),
                buttons_down: BTreeSet::new(),
                typing: input::Typing::default(),
                barrier: None,
                secure_owners: secure_owners.clone(),
                atspi: AtspiLink::default(),
                focus_atspi: AtspiLink::for_focus(),
            })
        }))
    }

    fn focused_app(&self) -> FocusedApp {
        self.conn.focused_app()
    }

    fn modal_windows(&self, pid: i32) -> Option<ModalWindows> {
        Some(self.conn.modal_windows(pid))
    }

    fn secure_owners(&self) -> Vec<String> {
        self.secure_owners.clone()
    }

    fn desktop_facts(&self) -> DesktopFacts {
        let (os_version, os_build) = crate::identity::system();
        DesktopFacts {
            os_version,
            os_build,
            compositor: self.conn.window_manager(),
        }
    }
}

impl Drop for X11System {
    fn drop(&mut self) {
        // Whatever the provider did not release is released here, and spare key codes are
        // unmapped.
        input::release_everything(
            &self.conn,
            &mut self.keys_down,
            &mut self.buttons_down,
            &mut self.typing,
        );
    }
}
