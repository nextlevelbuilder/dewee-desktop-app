//! The provider trait: what an OS provider must implement, and how it reports failure.

use crate::action::{AppId, DesktopAction, DisplayId, Point, WindowId};
use dewee_device_protocol::FailureCode;
use std::fmt;

/// An OS permission a provider may need. The person grants it in the OS; nothing in
/// Dewee approves it automatically.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Permission {
    /// macOS Screen Recording (ScreenCaptureKit).
    ScreenRecording,
    /// macOS Accessibility (posting input events, AX).
    Accessibility,
    /// The xdg-desktop-portal ScreenCast session on Wayland.
    ScreenCastPortal,
    /// The xdg-desktop-portal RemoteDesktop session on Wayland.
    RemoteDesktopPortal,
    /// Dewee's own on-device consent, required on X11, which has no permission model.
    InAppConsent,
}

/// Why a provider could not act. Each maps to a stable, explained failure code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProviderError {
    /// A permission is missing.
    PermissionMissing(Permission),
    /// The session is locked or not the active console session.
    ScreenLocked,
    /// Secure input, a permission prompt or another protected surface is in front.
    SecureInput,
    /// The compositor or display server has no supported path for this action.
    UnsupportedCompositor,
    /// This provider does not implement the action.
    UnsupportedAction,
    /// The display, window or app named by the action does not exist (any more).
    TargetGone,
    /// The provider refused before any effect, for another reason.
    Refused,
    /// The provider started the action and it failed. Whether part of it took effect is
    /// unknown, so the command's outcome is unknown until the screen is observed again.
    FailedAfterStart,
}

impl ProviderError {
    /// True when part of the action may have happened.
    pub fn effect_possible(&self) -> bool {
        matches!(self, Self::FailedAfterStart)
    }

    /// The stable failure code. [`ProviderError::FailedAfterStart`] maps to
    /// [`FailureCode::ProviderFailed`], but callers report it as an unknown outcome.
    pub fn code(&self) -> FailureCode {
        match self {
            Self::PermissionMissing(_) => FailureCode::PermissionMissing,
            Self::ScreenLocked => FailureCode::ScreenLocked,
            Self::SecureInput => FailureCode::SecureInput,
            Self::UnsupportedCompositor => FailureCode::UnsupportedCompositor,
            Self::UnsupportedAction => FailureCode::UnsupportedAction,
            Self::TargetGone | Self::Refused => FailureCode::TargetUnavailable,
            Self::FailedAfterStart => FailureCode::ProviderFailed,
        }
    }
}

impl fmt::Display for ProviderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PermissionMissing(p) => write!(f, "permission missing: {p:?}"),
            other => f.write_str(other.code().as_str()),
        }
    }
}

impl std::error::Error for ProviderError {}

/// How reliably a provider can tell that the person touched the mouse or keyboard.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TakeoverSupport {
    /// Human input is told apart from the provider's own (macOS HID idle time with a
    /// private event source; X11 with XInput device ids).
    Reliable,
    /// Only a signal that may miss or include the provider's own input (Wayland). The UI
    /// labels takeover as best effort; stop rests on the hotkey and the indicator.
    BestEffort,
    /// No signal.
    None,
}

/// What a provider is and can do on this device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderInfo {
    /// Provider name, such as `macos-native` or `linux-portal`.
    pub name: &'static str,
    /// Wire names of the actions it supports; others fail as unsupported, never silently.
    pub actions: Vec<&'static str>,
    /// How takeover is detected.
    pub takeover: TakeoverSupport,
}

/// One display. Pixels are what a capture returns; points are what the OS input APIs use.
#[derive(Debug, Clone, PartialEq)]
pub struct DisplayInfo {
    /// Provider's id.
    pub id: DisplayId,
    /// Origin in global OS coordinates (points).
    pub origin_x: f64,
    /// Origin in global OS coordinates (points).
    pub origin_y: f64,
    /// Size in captured pixels.
    pub width_px: u32,
    /// Size in captured pixels.
    pub height_px: u32,
    /// Captured pixels per OS point (2.0 on a typical Retina display).
    pub scale: f64,
    /// True for the main display.
    pub primary: bool,
}

impl DisplayInfo {
    /// Maps a point in this display's captured pixels to global OS coordinates, or
    /// `None` when it lies outside the display or the display has no valid scale.
    pub fn to_os(&self, p: &Point) -> Option<(f64, f64)> {
        if p.display != self.id || !(self.scale.is_finite() && self.scale > 0.0) {
            return None;
        }
        let inside = (0..i64::from(self.width_px)).contains(&p.x)
            && (0..i64::from(self.height_px)).contains(&p.y);
        if !inside {
            return None;
        }
        Some((
            self.origin_x + p.x as f64 / self.scale,
            self.origin_y + p.y as f64 / self.scale,
        ))
    }
}

/// One window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowInfo {
    /// Provider's id.
    pub id: WindowId,
    /// Owning app.
    pub app: AppId,
    /// Title, if the OS exposes it.
    pub title: String,
    /// Display it is mostly on.
    pub display: DisplayId,
    /// True when it has keyboard focus.
    pub focused: bool,
}

/// One running or installed app.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppInfo {
    /// Provider's id.
    pub id: AppId,
    /// Display name.
    pub name: String,
    /// True when running.
    pub running: bool,
}

/// A captured image, held in memory only.
#[derive(Clone, PartialEq, Eq)]
pub struct Frame {
    /// Display the capture belongs to (for a window, the display it is on).
    pub display: DisplayId,
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
    /// Tightly packed RGBA8 rows.
    pub rgba: Vec<u8>,
}

impl fmt::Debug for Frame {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Pixels can show anything on screen; never print them.
        f.debug_struct("Frame")
            .field("display", &self.display)
            .field("width", &self.width)
            .field("height", &self.height)
            .field("rgba", &format_args!("[{} bytes]", self.rgba.len()))
            .finish()
    }
}

/// What a successful action returns.
#[derive(Clone, PartialEq)]
pub enum ActionOutput {
    /// Captures, one per display for a screen capture.
    Frames(Vec<Frame>),
    /// Displays.
    Displays(Vec<DisplayInfo>),
    /// Windows.
    Windows(Vec<WindowInfo>),
    /// Apps.
    Apps(Vec<AppInfo>),
    /// Clipboard text.
    Text(String),
    /// The action ran; observe again to see its effect.
    Done,
}

impl fmt::Debug for ActionOutput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Frames(v) => f.debug_tuple("Frames").field(v).finish(),
            Self::Displays(v) => f.debug_tuple("Displays").field(v).finish(),
            Self::Windows(v) => write!(f, "Windows([{} windows])", v.len()),
            Self::Apps(v) => write!(f, "Apps([{} apps])", v.len()),
            Self::Text(t) => write!(f, "Text([redacted; {} chars])", t.chars().count()),
            Self::Done => f.write_str("Done"),
        }
    }
}

/// PROPOSAL: an OS provider. The broker owns every authority, scope and stop check; a
/// provider only carries out an action it is handed, on the OS's public, consented APIs.
///
/// A provider must never drive the lock screen, secure input or a permission prompt: it
/// returns [`ProviderError::ScreenLocked`] or [`ProviderError::SecureInput`] instead. It
/// must leave no key or button held when an action returns, and [`DesktopProvider::release_all`]
/// must release anything still held, from any state.
pub trait DesktopProvider {
    /// What this provider is and supports.
    fn info(&self) -> ProviderInfo;

    /// Checks permissions, lock state and secure input before an action, with no effect.
    fn preflight(&mut self, action: &DesktopAction) -> Result<(), ProviderError>;

    /// Carries out the action.
    fn perform(&mut self, action: &DesktopAction) -> Result<ActionOutput, ProviderError>;

    /// Releases every key and button the provider may hold. Safe to call at any time and
    /// more than once.
    fn release_all(&mut self);

    /// Milliseconds since the person last used the mouse or keyboard, not counting the
    /// provider's own input; `None` when the provider cannot tell (see
    /// [`ProviderInfo::takeover`]).
    fn ms_since_human_input(&mut self) -> Option<u64>;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn display(scale: f64) -> DisplayInfo {
        DisplayInfo {
            id: DisplayId::new("d1").unwrap(),
            origin_x: 100.0,
            origin_y: -50.0,
            width_px: 2880,
            height_px: 1800,
            scale,
            primary: false,
        }
    }

    fn at(x: i64, y: i64) -> Point {
        Point {
            display: DisplayId::new("d1").unwrap(),
            x,
            y,
        }
    }

    #[test]
    fn hidpi_pixels_map_to_points_on_the_right_display() {
        let d = display(2.0);
        assert_eq!(d.to_os(&at(0, 0)), Some((100.0, -50.0)));
        assert_eq!(
            d.to_os(&at(2879, 1799)),
            Some((100.0 + 1439.5, -50.0 + 899.5))
        );
        assert_eq!(display(1.0).to_os(&at(10, 20)), Some((110.0, -30.0)));
        assert_eq!(display(1.5).to_os(&at(30, 30)), Some((120.0, -30.0)));
    }

    #[test]
    fn points_outside_or_on_another_display_do_not_map() {
        let d = display(2.0);
        assert_eq!(d.to_os(&at(2880, 0)), None);
        assert_eq!(d.to_os(&at(0, 1800)), None);
        let other = Point {
            display: DisplayId::new("d2").unwrap(),
            x: 1,
            y: 1,
        };
        assert_eq!(d.to_os(&other), None);
        assert_eq!(display(0.0).to_os(&at(1, 1)), None);
        assert_eq!(display(f64::NAN).to_os(&at(1, 1)), None);
    }

    #[test]
    fn error_codes_are_explained_and_only_a_started_failure_is_uncertain() {
        assert_eq!(
            ProviderError::PermissionMissing(Permission::ScreenRecording).code(),
            FailureCode::PermissionMissing
        );
        assert_eq!(
            ProviderError::ScreenLocked.code(),
            FailureCode::ScreenLocked
        );
        assert_eq!(ProviderError::SecureInput.code(), FailureCode::SecureInput);
        assert_eq!(
            ProviderError::UnsupportedCompositor.code(),
            FailureCode::UnsupportedCompositor
        );
        assert!(ProviderError::FailedAfterStart.effect_possible());
        assert!(!ProviderError::TargetGone.effect_possible());
    }

    #[test]
    fn debug_never_prints_pixels_or_clipboard_text() {
        let f = Frame {
            display: DisplayId::new("d1").unwrap(),
            width: 1,
            height: 1,
            rgba: vec![1, 2, 3, 4],
        };
        assert!(format!("{f:?}").contains("[4 bytes]"));
        let t = format!("{:?}", ActionOutput::Text("secret".into()));
        assert!(!t.contains("secret"));
    }
}
