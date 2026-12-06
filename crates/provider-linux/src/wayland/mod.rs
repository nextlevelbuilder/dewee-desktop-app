//! The Wayland backend: input through the xdg-desktop-portal RemoteDesktop session the
//! person approved, on the screens they chose to share, with the stop hotkey bound through
//! the GlobalShortcuts portal and the lock state read from logind.
//!
//! The portal shows no windows, no focus and none of the person's own input, so the
//! provider allows input only on the whole computer, and takeover is `None`: the person
//! moving the mouse or typing does not stop the agent; the stop hotkey does. Captures are
//! not served yet.
//!
//! [`WaylandSystem`] holds the backend's logic over a [`Portal`], so it is tested on every
//! OS; the D-Bus portal itself is in `dbus` (Linux only).

#[cfg(target_os = "linux")]
mod dbus;

#[cfg(target_os = "linux")]
pub use dbus::{connect, ConnectError, DbusPortal, WaylandProvider, STOP_SHORTCUT_TRIGGER};

use crate::backend::{
    Backend, CaptureRequest, GrabOwner, Hit, InputEvent, KeyboardFocus, Keysym, MouseButton,
    SessionKind,
};
use crate::keys::char_keysym;
use dewee_desktop_control::{
    AppId, AppInfo, Bounds, DisplayId, DisplayInfo, OsPoint, ProviderError, TakeoverSupport,
    WindowInfo,
};
use std::collections::BTreeSet;
use std::fmt;

/// The token with which the portal restores the person's earlier approval without asking
/// again. It is handed only to the host, to store; it is never printed or logged, so it
/// has no `Display` and its `Debug` shows nothing of it.
#[derive(Clone, PartialEq, Eq)]
pub struct RestoreToken(String);

impl RestoreToken {
    /// A token the host stored earlier.
    pub fn new(token: impl Into<String>) -> Self {
        Self(token.into())
    }

    /// The token itself, for the host to store.
    pub fn secret(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for RestoreToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("RestoreToken(..)")
    }
}

/// One screen the person shared, as the portal's `Start` reported it: a PipeWire node,
/// with its place and size in the compositor's logical coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stream {
    /// The PipeWire node id, which pointer events name.
    pub node: u32,
    /// The top-left corner.
    pub position: (i32, i32),
    /// Width and height.
    pub size: (i32, i32),
}

impl Stream {
    /// `at` relative to this stream, when it lies on it.
    fn local(&self, at: OsPoint) -> Option<(f64, f64)> {
        let x = at.x - f64::from(self.position.0);
        let y = at.y - f64::from(self.position.1);
        let inside =
            x >= 0.0 && y >= 0.0 && x < f64::from(self.size.0) && y < f64::from(self.size.1);
        inside.then_some((x, y))
    }

    fn bounds(&self) -> Bounds {
        Bounds {
            x: i64::from(self.position.0),
            y: i64::from(self.position.1),
            width: u32::try_from(self.size.0).unwrap_or(0),
            height: u32::try_from(self.size.1).unwrap_or(0),
        }
    }
}

/// The devices the person allowed in the RemoteDesktop session: the portal's bit flags.
pub mod devices {
    /// The keyboard.
    pub const KEYBOARD: u32 = 1;
    /// The pointer.
    pub const POINTER: u32 = 2;
}

/// Why the portal refused or failed a call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortalError(pub String);

impl fmt::Display for PortalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for PortalError {}

/// The calls the Wayland backend makes. Input calls go to the approved RemoteDesktop
/// session; nothing here asks the person anything.
pub trait Portal {
    /// The RemoteDesktop session was closed, by the person or the compositor: no more
    /// input can be sent, and none may be.
    fn session_closed(&self) -> bool;
    /// The stop hotkey's trigger as the compositor reports it, while it is bound through
    /// the GlobalShortcuts portal with a non-empty trigger and its session is open.
    fn stop_hotkey_trigger(&self) -> Option<String>;
    /// logind's `LockedHint` for this session, `None` when it cannot be read.
    fn locked(&self) -> Option<bool>;
    /// `NotifyPointerMotionAbsolute` on stream `node`, at `(x, y)` within it.
    fn pointer_motion_absolute(&self, node: u32, x: f64, y: f64) -> Result<(), PortalError>;
    /// `NotifyPointerButton` with a Linux evdev button code.
    fn pointer_button(&self, button: i32, pressed: bool) -> Result<(), PortalError>;
    /// `NotifyPointerAxisDiscrete`: `axis` 0 is vertical, 1 horizontal.
    fn pointer_axis_discrete(&self, axis: u32, steps: i32) -> Result<(), PortalError>;
    /// `NotifyKeyboardKeysym`.
    fn keyboard_keysym(&self, keysym: u32, pressed: bool) -> Result<(), PortalError>;
}

/// Linux evdev codes for the mouse buttons (`BTN_LEFT`, `BTN_RIGHT`, `BTN_MIDDLE`).
fn evdev_button(b: MouseButton) -> i32 {
    match b {
        MouseButton::Left => 0x110,
        MouseButton::Right => 0x111,
        MouseButton::Middle => 0x112,
    }
}

/// The Wayland backend over a portal session.
#[derive(Debug)]
pub struct WaylandSystem<P: Portal> {
    portal: P,
    streams: Vec<Stream>,
    devices: u32,
    keys_down: BTreeSet<Keysym>,
    buttons_down: BTreeSet<MouseButton>,
    /// Where this backend last put the pointer; the portal does not tell.
    cursor: Option<OsPoint>,
}

impl<P: Portal> WaylandSystem<P> {
    /// The backend over a started session that granted `devices` on `streams`.
    pub fn new(portal: P, streams: Vec<Stream>, devices: u32) -> Self {
        Self {
            portal,
            streams,
            devices,
            keys_down: BTreeSet::new(),
            buttons_down: BTreeSet::new(),
            cursor: None,
        }
    }

    /// The screens the person shared.
    pub fn streams(&self) -> &[Stream] {
        &self.streams
    }

    /// The portal.
    pub fn portal(&self) -> &P {
        &self.portal
    }

    /// Why the stop hotkey is not active, or `None` when it is.
    pub fn hotkey_problem(&self) -> Option<String> {
        self.stop_hotkey_trigger().is_none().then(|| {
            "the stop hotkey is not bound through the GlobalShortcuts portal with a trigger".into()
        })
    }

    /// The stop hotkey's trigger as the compositor reports it (the person may have picked
    /// another than the one asked for), for the host to show; `None` while it is not
    /// active. It can change or go away at any time.
    pub fn stop_hotkey_trigger(&self) -> Option<String> {
        self.portal.stop_hotkey_trigger()
    }

    fn keysym(&mut self, key: Keysym, pressed: bool) -> Result<(), ProviderError> {
        self.portal
            .keyboard_keysym(key.0, pressed)
            .map_err(|_| ProviderError::FailedAfterStart)?;
        if pressed {
            self.keys_down.insert(key);
        } else {
            self.keys_down.remove(&key);
        }
        Ok(())
    }

    fn button(&mut self, b: MouseButton, pressed: bool) -> Result<(), ProviderError> {
        self.portal
            .pointer_button(evdev_button(b), pressed)
            .map_err(|_| ProviderError::FailedAfterStart)?;
        if pressed {
            self.buttons_down.insert(b);
        } else {
            self.buttons_down.remove(&b);
        }
        Ok(())
    }

    /// Releases every key and button this backend still holds.
    fn release_everything(&mut self) {
        for b in std::mem::take(&mut self.buttons_down) {
            let _ = self.portal.pointer_button(evdev_button(b), false);
        }
        for k in std::mem::take(&mut self.keys_down) {
            let _ = self.portal.keyboard_keysym(k.0, false);
        }
    }
}

impl<P: Portal> Drop for WaylandSystem<P> {
    fn drop(&mut self) {
        self.release_everything();
    }
}

impl<P: Portal> Backend for WaylandSystem<P> {
    fn session(&self) -> SessionKind {
        SessionKind::Wayland
    }

    fn stop_hotkey_active(&self) -> bool {
        self.stop_hotkey_trigger().is_some()
    }

    fn takeover_support(&self) -> TakeoverSupport {
        TakeoverSupport::None
    }

    fn capture_granted(&self) -> bool {
        !self.streams.is_empty() && !self.portal.session_closed()
    }

    fn input_granted(&self) -> bool {
        let both = devices::KEYBOARD | devices::POINTER;
        self.devices & both == both && !self.portal.session_closed()
    }

    fn screen_locked(&self) -> bool {
        self.portal.locked() != Some(false)
    }

    fn keyboard_grabbed(&self) -> bool {
        false
    }

    fn pointer_grabbed(&self) -> bool {
        false
    }

    fn grab_owner(&self) -> Option<GrabOwner> {
        None
    }

    fn permission_prompt_on_screen(&self) -> bool {
        // The portal shows no other window, so a prompt the compositor draws (polkit, a
        // keyring) cannot be detected, and under `desktop:` input can reach it. This is a
        // known limit: a host granting `desktop:` on Wayland must tell the person so.
        false
    }

    fn displays(&self) -> Vec<DisplayInfo> {
        self.streams
            .iter()
            .enumerate()
            .filter_map(|(i, s)| {
                Some(DisplayInfo {
                    id: DisplayId::new(s.node.to_string()).ok()?,
                    bounds: s.bounds(),
                    // TODO(wayland-capture): the portal gives no scale; set it from the
                    // ratio of a captured frame's pixels to the stream's logical size.
                    scale_factor: 1.0,
                    primary: i == 0,
                })
            })
            .collect()
    }

    fn windows(&self) -> Vec<WindowInfo> {
        Vec::new()
    }

    fn reachable(&self, at: OsPoint) -> bool {
        self.streams.iter().any(|s| s.local(at).is_some())
    }

    fn window_at(&self, _at: OsPoint) -> Hit {
        Hit::Unreadable
    }

    fn keyboard_focus(&self) -> Option<KeyboardFocus> {
        None
    }

    fn apps(&self) -> Vec<AppInfo> {
        Vec::new()
    }

    fn cursor(&self) -> Option<OsPoint> {
        self.cursor
    }

    fn seconds_since_human_input(&self) -> Option<f64> {
        None
    }

    fn capture(&mut self, _request: &CaptureRequest) -> Result<Vec<u8>, ProviderError> {
        Err(ProviderError::UnsupportedEnvironment)
    }

    fn key_grabbed_elsewhere(&self, _key: Keysym, _held: &[Keysym]) -> bool {
        // Global shortcuts cannot be seen; only the whole computer is allowed anyway.
        true
    }

    fn post(&mut self, event: &InputEvent) -> Result<(), ProviderError> {
        let release = matches!(
            event,
            InputEvent::KeyUp { .. } | InputEvent::ButtonUp { .. }
        );
        if !release && !self.input_granted() {
            return Err(ProviderError::OsPermissionMissing(
                dewee_desktop_control::Permission::RemoteDesktopPortal,
            ));
        }
        match event {
            InputEvent::PointerMove { at } => {
                let (node, (x, y)) = self
                    .streams
                    .iter()
                    .find_map(|s| Some((s.node, s.local(*at)?)))
                    .ok_or(ProviderError::TargetGone)?;
                self.portal
                    .pointer_motion_absolute(node, x, y)
                    .map_err(|_| ProviderError::FailedAfterStart)?;
                self.cursor = Some(*at);
                Ok(())
            }
            InputEvent::ButtonDown { button } => self.button(*button, true),
            InputEvent::ButtonUp { button } => {
                if self.buttons_down.contains(button) {
                    self.button(*button, false)
                } else {
                    Ok(())
                }
            }
            InputEvent::Scroll { dx, dy } => {
                for (axis, steps) in [(0, *dy), (1, *dx)] {
                    if steps != 0 {
                        self.portal
                            .pointer_axis_discrete(axis, steps)
                            .map_err(|_| ProviderError::FailedAfterStart)?;
                    }
                }
                Ok(())
            }
            InputEvent::KeyDown { key } => self.keysym(*key, true),
            InputEvent::KeyUp { key } => {
                if self.keys_down.contains(key) {
                    self.keysym(*key, false)
                } else {
                    Ok(())
                }
            }
            InputEvent::Char { c } => {
                let key = char_keysym(*c).ok_or(ProviderError::UnsupportedAction)?;
                self.keysym(key, true)?;
                self.keysym(key, false)
            }
        }
    }

    fn clipboard_text(&self) -> Result<Option<String>, ProviderError> {
        Err(ProviderError::UnsupportedEnvironment)
    }

    fn set_clipboard_text(&mut self, _text: &str) -> Result<(), ProviderError> {
        Err(ProviderError::UnsupportedEnvironment)
    }

    fn open_app(&mut self, _app: &AppId) -> Result<(), ProviderError> {
        Err(ProviderError::UnsupportedEnvironment)
    }

    fn activate_app(&mut self, _app: &AppId) -> Result<(), ProviderError> {
        Err(ProviderError::UnsupportedEnvironment)
    }

    fn raise_window(&mut self, _window: &WindowInfo) -> Result<(), ProviderError> {
        Err(ProviderError::UnsupportedEnvironment)
    }

    fn sleep_ms(&mut self, ms: u64) {
        std::thread::sleep(std::time::Duration::from_millis(ms));
    }
}

#[cfg(test)]
mod tests;
