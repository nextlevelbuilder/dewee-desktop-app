//! The Wayland backend: input through the xdg-desktop-portal RemoteDesktop session the
//! person approved, on the screens they chose to share, with the stop hotkey bound through
//! the GlobalShortcuts portal and the lock state read from logind.
//!
//! The portal shows no windows, no focus and none of the person's own input, so the
//! provider allows input only on the whole computer, and takeover is `None`: the person
//! moving the mouse or typing does not stop the agent; the stop hotkey does. Captures read
//! the shared screens' PipeWire streams (with the `wayland-capture` feature), and the
//! clipboard goes through the portal's Clipboard interface on the same session.
//!
//! [`WaylandSystem`] holds the backend's logic over a [`Portal`], so it is tested on every
//! OS; the D-Bus portal itself is in `dbus` (Linux only).

pub mod clipboard;
#[cfg(target_os = "linux")]
mod dbus;
#[cfg(all(target_os = "linux", feature = "wayland-capture"))]
mod pipewire;
#[cfg(target_os = "linux")]
mod transfer;

#[cfg(target_os = "linux")]
pub use dbus::{connect, ConnectError, DbusPortal, WaylandProvider, STOP_SHORTCUT_TRIGGER};

#[cfg(target_os = "linux")]
use crate::accessibility::Accessibility;
#[cfg(target_os = "linux")]
use crate::backend::DesktopFacts;
#[cfg(target_os = "linux")]
use crate::backend::FocusBus;
use crate::backend::{
    Backend, CaptureRequest, CaptureSource, GrabOwner, Hit, InputEvent, KeyboardFocus, Keysym,
    MouseButton, OsRect, SessionKind,
};
use crate::image::{PixelLayout, Rgb};
use crate::keys::char_keysym;
use dewee_desktop_control::{
    AppId, AppInfo, Bounds, DisplayId, DisplayInfo, OsPoint, Permission, ProviderError,
    TakeoverSupport, WindowInfo,
};
use std::collections::{BTreeSet, HashMap};
use std::fmt;
#[cfg(target_os = "linux")]
use std::sync::Arc;
use std::time::{Duration, Instant};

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

/// One frame of a shared screen as its PipeWire stream delivered it: packed 32-bit pixels,
/// `stride` bytes a row, at the stream's own resolution, which is the screen's physical
/// one and may be larger than its logical size.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawFrame {
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
    /// Bytes from one row to the next.
    pub stride: usize,
    /// How each pixel holds its colours.
    pub layout: PixelLayout,
    /// At least `stride * height` bytes.
    pub data: Vec<u8>,
}

/// A frame to wait for: one numbered above `seq`, until `until`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NewerThan {
    /// The number of the stream's latest frame when the last input was sent.
    pub seq: u64,
    /// When to stop waiting and take the latest frame: the screen did not change.
    pub until: Instant,
}

/// How long after an input a capture waits for the screen to show it. A stream sends a
/// frame only when the screen changes, so no newer frame by then means it did not.
pub const SETTLE_AFTER_INPUT: Duration = Duration::from_millis(300);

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

/// Why the clipboard was not written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClipboardWriteError {
    /// Nothing was asked of the portal, or it answered with an error, which it does only
    /// before passing the call on to the compositor: the clipboard is as it was.
    NotSent(PortalError),
    /// The portal was asked to take the selection and gave no answer: it may have changed
    /// the clipboard, in whole or in part.
    Unknown(PortalError),
}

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
    /// The shared screens' streams can be read: built with `wayland-capture`, and the
    /// portal's PipeWire remote was opened.
    fn can_capture(&self) -> bool;
    /// The latest frame of stream `node`, waiting a short while for the first one, and
    /// with `newer`, until `newer.until` for one numbered above `newer.seq`.
    fn frame(
        &self,
        node: u32,
        newer: Option<NewerThan>,
    ) -> Result<std::sync::Arc<RawFrame>, PortalError>;
    /// The number of stream `node`'s latest frame, counting from 1; 0 before the first.
    fn frame_seq(&self, node: u32) -> u64;
    /// The pixel size of the latest frame of stream `node`, without waiting.
    fn frame_size(&self, node: u32) -> Option<(u32, u32)>;
    /// The person allowed the clipboard with the session (`clipboard_enabled` in
    /// `Start`'s results).
    fn clipboard_enabled(&self) -> bool;
    /// The clipboard's text, `None` when it is empty or holds no text.
    fn clipboard_text(&self) -> Result<Option<String>, PortalError>;
    /// Makes the clipboard hold `text`, served until another client takes it.
    fn set_clipboard_text(&self, text: &str) -> Result<(), ClipboardWriteError>;
}

/// The whole pixels `rect` touches once scaled by `kx` and `ky`: scaled as real numbers,
/// the top left corner rounded down and the bottom right one up. `None` when the area is
/// empty or not a finite size.
fn pixel_area(rect: OsRect, kx: f64, ky: f64) -> Option<Bounds> {
    let (x0, y0) = (snap(rect.x * kx).floor(), snap(rect.y * ky).floor());
    let x1 = snap((rect.x + rect.width) * kx).ceil();
    let y1 = snap((rect.y + rect.height) * ky).ceil();
    let finite = [x0, y0, x1, y1].iter().all(|v| v.is_finite());
    if !finite || x1 <= x0 || y1 <= y0 || rect.width <= 0.0 || rect.height <= 0.0 {
        return None;
    }
    Some(Bounds {
        x: x0 as i64,
        y: y0 as i64,
        width: u32::try_from((x1 - x0) as i64).ok()?,
        height: u32::try_from((y1 - y0) as i64).ok()?,
    })
}

/// How far from a whole pixel an edge may land and still count as on it.
const PIXEL_EPSILON: f64 = 1e-6;

/// `v`, or the whole number it is within [`PIXEL_EPSILON`] of: an edge that floating point
/// puts at 7.000000000000001 is on pixel 7, and rounding it out would take one more.
fn snap(v: f64) -> f64 {
    let whole = v.round();
    if (v - whole).abs() < PIXEL_EPSILON {
        whole
    } else {
        v
    }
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
    /// Each stream's latest frame number when the last input was sent, and when that was.
    last_input: Option<(HashMap<u32, u64>, Instant)>,
    /// The accessibility bus, for the background element actions.
    #[cfg(target_os = "linux")]
    atspi: crate::atspi::AtspiLink,
    /// The same bus, with the short calls of the checks before typing.
    #[cfg(target_os = "linux")]
    focus_atspi: crate::atspi::AtspiLink,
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
            last_input: None,
            #[cfg(target_os = "linux")]
            atspi: Default::default(),
            #[cfg(target_os = "linux")]
            focus_atspi: crate::atspi::AtspiLink::for_focus(),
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

    /// The clipboard may be used: the person allowed it, and the session is open.
    fn clipboard_usable(&self) -> Result<(), ProviderError> {
        if !self.portal.clipboard_enabled() {
            return Err(ProviderError::UnsupportedEnvironment);
        }
        if self.portal.session_closed() {
            return Err(ProviderError::OsPermissionMissing(
                Permission::RemoteDesktopPortal,
            ));
        }
        Ok(())
    }

    /// Physical pixels per logical point of stream `s`, from its latest frame; 1 before
    /// the first.
    fn scale(&self, s: &Stream) -> f64 {
        self.portal
            .frame_size(s.node)
            .map(|(w, _)| f64::from(w) / f64::from(s.size.0))
            .filter(|k| k.is_finite() && *k > 0.0)
            .unwrap_or(1.0)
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

    /// The pixels of `area`, in logical points relative to stream `s`, at the resolution
    /// of its frames, black where it lies off the stream.
    fn read(&self, s: &Stream, area: OsRect) -> Result<Rgb, ProviderError> {
        // After an input, a frame that shows it, if the screen changes in time.
        let newer = self.last_input.as_ref().map(|(seqs, at)| NewerThan {
            seq: seqs.get(&s.node).copied().unwrap_or(0),
            until: *at + SETTLE_AFTER_INPUT,
        });
        let f = self
            .portal
            .frame(s.node, newer)
            .map_err(|_| ProviderError::TargetGone)?;
        let mut image = Rgb::black(f.width, f.height);
        image
            .put_packed(0, f.height, f.stride, &f.data, f.layout)
            .ok_or(ProviderError::TargetGone)?;
        if f.width == 0 || f.height == 0 || s.size.0 <= 0 || s.size.1 <= 0 {
            return Err(ProviderError::TargetGone);
        }
        let kx = f64::from(f.width) / f64::from(s.size.0);
        let ky = f64::from(f.height) / f64::from(s.size.1);
        let p = pixel_area(area, kx, ky).ok_or(ProviderError::TargetGone)?;
        Ok(image.crop(p.x, p.y, p.width, p.height))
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

impl<P: Portal + 'static> Backend for WaylandSystem<P> {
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
                    scale_factor: self.scale(s),
                    primary: i == 0,
                })
            })
            .collect()
    }

    fn windows(&self) -> Vec<WindowInfo> {
        Vec::new()
    }

    fn drawn_apps(&self) -> Option<Vec<AppId>> {
        None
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

    fn capture(&mut self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError> {
        if !self.portal.can_capture() {
            return Err(ProviderError::UnsupportedEnvironment);
        }
        if self.portal.session_closed() {
            return Err(ProviderError::OsPermissionMissing(
                Permission::ScreenCastPortal,
            ));
        }
        let image = match &request.source {
            CaptureSource::Display(node) => {
                let s = self
                    .streams
                    .iter()
                    .find(|s| s.node == *node)
                    .ok_or(ProviderError::TargetGone)?;
                self.read(s, request.rect)?
            }
            // Every shared screen at one pixel per point, each at its place; black where
            // none is.
            CaptureSource::Screen(_) => {
                let area = pixel_area(request.rect, 1.0, 1.0).ok_or(ProviderError::TargetGone)?;
                let mut out = Rgb::black(area.width, area.height);
                for s in &self.streams {
                    let b = s.bounds();
                    let x0 = area.x.max(b.x);
                    let y0 = area.y.max(b.y);
                    let x1 = (area.x + i64::from(area.width)).min(b.x + i64::from(b.width));
                    let y1 = (area.y + i64::from(area.height)).min(b.y + i64::from(b.height));
                    if x1 <= x0 || y1 <= y0 {
                        continue;
                    }
                    let (w, h) = ((x1 - x0) as u32, (y1 - y0) as u32);
                    let local = OsRect {
                        x: (x0 - b.x) as f64,
                        y: (y0 - b.y) as f64,
                        width: f64::from(w),
                        height: f64::from(h),
                    };
                    let part = self.read(s, local)?.scaled(w, h);
                    out.paste(&part, (x0 - area.x) as u32, (y0 - area.y) as u32);
                }
                out
            }
            CaptureSource::Window(_) => return Err(ProviderError::UnsupportedEnvironment),
        };
        image
            .scaled(request.width, request.height)
            .encode(request.format, request.quality)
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
        // Taken before the event goes out, so any frame after it counts as newer.
        let seqs = self
            .streams
            .iter()
            .map(|s| (s.node, self.portal.frame_seq(s.node)))
            .collect();
        self.last_input = Some((seqs, Instant::now()));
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
        self.clipboard_usable()?;
        self.portal
            .clipboard_text()
            .map_err(|_| ProviderError::TargetGone)
    }

    fn set_clipboard_text(&mut self, text: &str) -> Result<(), ProviderError> {
        self.clipboard_usable()?;
        self.portal.set_clipboard_text(text).map_err(|e| match e {
            ClipboardWriteError::NotSent(_) => ProviderError::TargetGone,
            // Reported as an unknown outcome: the clipboard may have changed.
            ClipboardWriteError::Unknown(_) => ProviderError::FailedAfterStart,
        })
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

    // AT-SPI does not go through the compositor, so it needs no portal.
    #[cfg(target_os = "linux")]
    fn accessibility(&self) -> Option<Arc<dyn Accessibility>> {
        self.atspi.get()
    }

    #[cfg(target_os = "linux")]
    fn focus_bus(&self) -> FocusBus {
        self.focus_atspi.focus_bus()
    }

    #[cfg(target_os = "linux")]
    fn desktop_facts(&self) -> DesktopFacts {
        let (os_version, os_build) = crate::identity::system();
        DesktopFacts {
            os_version,
            os_build,
            compositor: std::env::var("XDG_CURRENT_DESKTOP")
                .ok()
                .filter(|d| !d.is_empty()),
        }
    }
}

#[cfg(test)]
mod tests;
