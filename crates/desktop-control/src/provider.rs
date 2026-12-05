//! The provider trait: what an OS provider must implement, and how it reports failure.

use crate::action::{AppId, DesktopAction, DisplayId, ImageFormat, PixelPoint, WindowId};
use crate::capture::{CaptureTransform, OsPoint};
use crate::CaptureId;
use dewee_device_broker::TargetState;
use dewee_device_protocol::{FailureCode, TargetId};
use std::fmt;

/// An OS permission a provider may need. The person grants it in the OS; nothing in
/// Dewee approves it automatically, and a permission prompt is never driven.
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

/// Why a provider could not act. Each maps to a contract failure code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProviderError {
    /// An OS permission is missing: `os_permission_missing`. The person is told which one.
    OsPermissionMissing(Permission),
    /// The session is locked, the screen saver or login window is active:
    /// `screen_locked`.
    ScreenLocked,
    /// A secure input field or password prompt has focus: `secure_input`.
    SecureInput,
    /// An OS permission prompt is in front: `target_unavailable`. It is never driven.
    PermissionPrompt,
    /// The compositor or session type has no supported path, for example Wayland without
    /// the RemoteDesktop portal: `unsupported_environment`.
    UnsupportedEnvironment,
    /// This provider does not implement the action here: `unsupported_environment`.
    UnsupportedAction,
    /// The display, window or app named by the action does not exist (any more):
    /// `target_unavailable`.
    TargetGone,
    /// A capture could not be brought within the image size limit, even as a small JPEG:
    /// `provider_failed`. Capture only observes, so nothing happened.
    CaptureTooLarge,
    /// The provider started the action and it failed. Whether part of it took effect is
    /// unknown, so the command's outcome is unknown until the screen is observed again.
    FailedAfterStart,
}

impl ProviderError {
    /// True when part of the action may have happened.
    pub fn effect_possible(&self) -> bool {
        matches!(self, Self::FailedAfterStart)
    }

    /// The contract failure code. [`ProviderError::FailedAfterStart`] maps to
    /// [`FailureCode::ProviderFailed`], but callers report it as an unknown outcome.
    pub fn code(&self) -> FailureCode {
        match self {
            Self::OsPermissionMissing(_) => FailureCode::OsPermissionMissing,
            Self::ScreenLocked => FailureCode::ScreenLocked,
            Self::SecureInput => FailureCode::SecureInput,
            Self::UnsupportedEnvironment | Self::UnsupportedAction => {
                FailureCode::UnsupportedEnvironment
            }
            Self::PermissionPrompt | Self::TargetGone => FailureCode::TargetUnavailable,
            Self::CaptureTooLarge | Self::FailedAfterStart => FailureCode::ProviderFailed,
        }
    }
}

impl fmt::Display for ProviderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::OsPermissionMissing(p) => write!(f, "os permission missing: {p:?}"),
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
    /// Wire names of the actions it supports; others fail as `unsupported_environment`,
    /// never silently. This is the `actions` list the broker reports on attach.
    pub actions: Vec<&'static str>,
    /// How takeover is detected.
    pub takeover: TakeoverSupport,
}

/// A rectangle in global OS coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Bounds {
    /// Left edge.
    pub x: i64,
    /// Top edge.
    pub y: i64,
    /// Width.
    pub width: u32,
    /// Height.
    pub height: u32,
}

/// One display, as `displays.list` reports it.
#[derive(Debug, Clone, PartialEq)]
pub struct DisplayInfo {
    /// Provider's id.
    pub id: DisplayId,
    /// Bounds in global OS coordinates.
    pub bounds: Bounds,
    /// Physical pixels per OS point (2.0 on a typical Retina display).
    pub scale_factor: f64,
    /// True for the main display.
    pub primary: bool,
}

/// One window, as `windows.list` reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowInfo {
    /// Provider's id.
    pub id: WindowId,
    /// Owning app.
    pub app: AppId,
    /// Title, if the OS exposes it.
    pub title: String,
    /// Bounds in global OS coordinates.
    pub bounds: Bounds,
    /// Display it is mostly on.
    pub display: DisplayId,
    /// True when it has keyboard focus.
    pub focused: bool,
    /// True when minimised.
    pub minimized: bool,
}

/// One running or installed app, as `apps.list` reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppInfo {
    /// Provider's id.
    pub id: AppId,
    /// Display name.
    pub name: String,
    /// True when running.
    pub running: bool,
    /// True when frontmost.
    pub focused: bool,
}

/// A captured image, held in memory only, with how its pixels map to the OS.
#[derive(Clone, PartialEq)]
pub struct Frame {
    /// Encoded image format.
    pub format: ImageFormat,
    /// Encoded image bytes.
    pub data: Vec<u8>,
    /// How the image's pixels map to OS coordinates; also its size.
    pub transform: CaptureTransform,
    /// The cursor, in the image's pixels, when it is over the image.
    pub cursor: Option<PixelPoint>,
}

impl fmt::Debug for Frame {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Pixels can show anything on screen; never print them.
        f.debug_struct("Frame")
            .field("format", &self.format)
            .field("data", &format_args!("[{} bytes]", self.data.len()))
            .field("transform", &self.transform)
            .field("cursor", &self.cursor)
            .finish()
    }
}

/// What a successful action returns.
#[derive(Clone, PartialEq)]
pub enum ActionOutput {
    /// What a provider returns for `screen.capture`. The session records it and returns
    /// [`ActionOutput::Capture`] instead.
    Frame(Frame),
    /// A recorded capture: its id, which pointer actions name, and the image.
    Capture {
        /// The id pointer actions use.
        capture_id: CaptureId,
        /// The image.
        frame: Frame,
    },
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
            Self::Frame(v) => f.debug_tuple("Frame").field(v).finish(),
            Self::Capture { capture_id, frame } => f
                .debug_struct("Capture")
                .field("capture_id", capture_id)
                .field("frame", frame)
                .finish(),
            Self::Displays(v) => f.debug_tuple("Displays").field(v).finish(),
            Self::Windows(v) => write!(f, "Windows([{} windows])", v.len()),
            Self::Apps(v) => write!(f, "Apps([{} apps])", v.len()),
            Self::Text(t) => write!(f, "Text([redacted; {} chars])", t.chars().count()),
            Self::Done => f.write_str("Done"),
        }
    }
}

/// An OS provider. The broker owns every authority, scope and stop check; a provider only
/// carries out an action it is handed, on the OS's public, consented APIs.
///
/// A provider must never drive the lock screen, secure input or an OS permission prompt:
/// it returns [`ProviderError::ScreenLocked`], [`ProviderError::SecureInput`] or
/// [`ProviderError::PermissionPrompt`] instead. It must leave no key or button held when an
/// action returns, and [`DesktopProvider::release_all`] must release anything still held,
/// from any state.
pub trait DesktopProvider {
    /// What this provider is and supports.
    fn info(&self) -> ProviderInfo;

    /// Checks permissions, lock state, secure input and permission prompts before an
    /// action, with no effect.
    fn preflight(&mut self, action: &DesktopAction) -> Result<(), ProviderError>;

    /// Carries out the action. For a pointer action, `points` are its capture coordinates
    /// already mapped to OS coordinates, in argument order (one point for move, click and
    /// scroll; `from` then `to` for a drag); for every other action it is empty. A capture
    /// returns [`ActionOutput::Frame`].
    fn perform(
        &mut self,
        action: &DesktopAction,
        points: &[OsPoint],
    ) -> Result<ActionOutput, ProviderError>;

    /// Captures again, for a capture whose image was empty or over
    /// [`dewee_device_protocol::MAX_CAPTURE_IMAGE_BYTES`]: the same target and region of
    /// `action` (a [`DesktopAction::Capture`]), as JPEG at `quality` (1 to 100), at most
    /// `max_width` pixels wide. Capture only observes, so trying again has no effect.
    ///
    /// The default captures again as JPEG at `max_width` and ignores `quality`.
    fn recapture(
        &mut self,
        action: &DesktopAction,
        max_width: u32,
        quality: u8,
    ) -> Result<Frame, ProviderError> {
        let _ = quality;
        let DesktopAction::Capture { target, region, .. } = action else {
            return Err(ProviderError::UnsupportedAction);
        };
        let jpeg = DesktopAction::Capture {
            target: target.clone(),
            region: *region,
            max_width: Some(max_width),
            format: ImageFormat::Jpeg,
        };
        match self.perform(&jpeg, &[])? {
            ActionOutput::Frame(frame) => Ok(frame),
            _ => Err(ProviderError::FailedAfterStart),
        }
    }

    /// Releases every key and button the provider may hold. Safe to call at any time and
    /// more than once.
    fn release_all(&mut self);

    /// Milliseconds since the person last used the mouse or keyboard, not counting the
    /// provider's own input; `None` when the provider cannot tell (see
    /// [`ProviderInfo::takeover`]).
    fn ms_since_human_input(&mut self) -> Option<u64>;

    /// What `target` (`screen`, `display:<id>` or `window:<id>`) is on the desktop right
    /// now, with a window's owning app. Anything else, or a target that does not exist, is
    /// [`dewee_device_broker::Resolved::Missing`].
    fn resolve(&self, target: &TargetId) -> TargetState;

    /// A number that changes whenever displays are added, removed, moved or rescaled.
    /// Captures taken under an earlier value are stale.
    fn display_generation(&self) -> u64;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_codes_follow_the_contract_and_only_a_started_failure_is_uncertain() {
        use FailureCode as F;
        let cases = [
            (
                ProviderError::OsPermissionMissing(Permission::ScreenRecording),
                F::OsPermissionMissing,
            ),
            (ProviderError::ScreenLocked, F::ScreenLocked),
            (ProviderError::SecureInput, F::SecureInput),
            (ProviderError::PermissionPrompt, F::TargetUnavailable),
            (
                ProviderError::UnsupportedEnvironment,
                F::UnsupportedEnvironment,
            ),
            (ProviderError::UnsupportedAction, F::UnsupportedEnvironment),
            (ProviderError::TargetGone, F::TargetUnavailable),
            (ProviderError::FailedAfterStart, F::ProviderFailed),
        ];
        for (err, code) in cases {
            assert_eq!(err.code(), code, "{err:?}");
            assert_eq!(err.effect_possible(), code == F::ProviderFailed);
        }
        let too_large = ProviderError::CaptureTooLarge;
        assert_eq!(too_large.code(), F::ProviderFailed);
        assert!(!too_large.effect_possible());
    }

    #[test]
    fn debug_never_prints_pixels_or_clipboard_text() {
        let f = Frame {
            format: ImageFormat::Png,
            data: vec![1, 2, 3, 4],
            transform: CaptureTransform {
                display: None,
                origin_x: 0.0,
                origin_y: 0.0,
                scale: 1.0,
                width: 1,
                height: 1,
            },
            cursor: None,
        };
        assert!(format!("{f:?}").contains("[4 bytes]"));
        let t = format!("{:?}", ActionOutput::Text("secret".into()));
        assert!(!t.contains("secret"));
    }
}
