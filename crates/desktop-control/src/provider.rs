//! The provider trait: what an OS provider must implement, and how it reports failure.

use crate::action::{AppId, DesktopAction, DisplayId, ImageFormat, PixelPoint, WindowId};
use crate::capture::{CaptureTransform, OsPoint};
use crate::elements::{
    BackgroundSupport, ElementHandle, ElementNode, ElementQuery, ElementView, FoundElements,
};
use crate::CaptureId;
use dewee_device_broker::{StopLane, TargetState};
use dewee_device_protocol::{CommandEnvelope, FailureCode, TargetId};
use std::fmt;
use std::sync::Arc;

/// Where one command's input may land, which the session derives from the command's
/// granted resource and its target. A provider checks it immediately before every key
/// event, every chunk of typed text and every pointer event, against the window that has
/// keyboard focus (for keys and text) or the topmost window under the point (for the
/// pointer, see [`topmost_window_at`]):
///
/// - a `window:<id>` target: exactly that window;
/// - otherwise an `app:<id>` resource: a window of that app;
/// - otherwise (`desktop:<device>`, the whole computer): any window on this device, or
///   none.
///
/// The pointer check must hit-test the OS's full on-screen window list, every layer
/// included: overlays, panels, menus, the Dock and system UI, not only the windows
/// `windows.list` reports. When the topmost window under the point cannot be identified
/// (its owner is unknown, or the list cannot be read), the provider treats it as no
/// allowed window, so a `window:` or `app:` constraint refuses. A click or key with
/// modifiers also sends key events, so the window with keyboard focus is checked before
/// each modifier, as for any key.
///
/// `apps.open`, `apps.focus` and `windows.focus` must name an app or window it allows.
///
/// When the check fails before any input was sent, the action fails with
/// [`ProviderError::TargetGone`] and nothing happened. When it fails after part of the
/// input was sent, the action fails with [`ProviderError::FailedAfterStart`], so the
/// outcome is reported as unknown. Either way every key and button the provider pressed is
/// released first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FocusConstraint {
    /// Exactly this window.
    Window(WindowId),
    /// Any window of this app.
    App(AppId),
    /// Any window on this device.
    Device,
    /// Anywhere on the computer but the windows of these applications, which a rule of the
    /// workspace policy keeps out of whole-desktop access. A window whose application cannot
    /// be named is refused too.
    Except(Vec<AppId>),
}

impl FocusConstraint {
    /// The constraint for `cmd`: `target_unavailable` for a `window:` target whose id is
    /// malformed, `wrong_resource` for a resource that is neither a valid `app:<id>` nor
    /// `desktop:<device>`.
    pub fn for_command(cmd: &CommandEnvelope) -> Result<Self, FailureCode> {
        if let Some(id) = cmd.target_id.as_str().strip_prefix("window:") {
            let window = WindowId::new(id).map_err(|_| FailureCode::TargetUnavailable)?;
            return Ok(Self::Window(window));
        }
        let resource = cmd.resource.as_str();
        if let Some(app) = resource.strip_prefix("app:") {
            return AppId::new(app)
                .map(Self::App)
                .map_err(|_| FailureCode::WrongResource);
        }
        if resource.starts_with("desktop:") {
            return Ok(Self::Device);
        }
        Err(FailureCode::WrongResource)
    }

    /// True when input may land in `window`, or, for `None`, where no window is.
    pub fn allows(&self, window: Option<&WindowInfo>) -> bool {
        match (self, window) {
            (Self::Device, _) => true,
            (Self::Except(_), w) => w.map_or(true, |w| !self.excludes(&w.app)),
            (Self::Window(id), Some(w)) => w.id == *id,
            (Self::App(app), Some(w)) => w.app == *app,
            (Self::Window(_) | Self::App(_), None) => false,
        }
    }

    /// True when `app` may be opened or focused: the constrained app, the app owning the
    /// constrained window (`window_app`), or any app on the whole computer.
    pub fn allows_app(&self, app: &AppId, window_app: Option<&AppId>) -> bool {
        match self {
            Self::Device => true,
            Self::App(allowed) => allowed == app,
            Self::Window(_) => window_app == Some(app),
            Self::Except(_) => !self.excludes(app),
        }
    }

    /// True when `app` is one of the applications [`Self::Except`] keeps out. Ids are compared
    /// without regard to case, as the desktops compare them, so a rule is not passed by spelling.
    pub fn excludes(&self, app: &AppId) -> bool {
        matches!(self, Self::Except(apps)
            if apps.iter().any(|a| a.as_str().eq_ignore_ascii_case(app.as_str())))
    }
}

/// The topmost window containing `at`, from `windows` listed frontmost first; minimised
/// windows are skipped. A window's bounds include its left and top edges, not its right
/// and bottom ones.
///
/// `windows` must be the OS's full on-screen list across every layer (see
/// [`FocusConstraint`]); a window left out would let input reach whatever lies below it.
pub fn topmost_window_at(windows: &[WindowInfo], at: OsPoint) -> Option<&WindowInfo> {
    windows.iter().find(|w| {
        let b = w.bounds;
        let (x0, y0) = (b.x as f64, b.y as f64);
        !w.minimized
            && at.x >= x0
            && at.y >= y0
            && at.x < x0 + f64::from(b.width)
            && at.y < y0 + f64::from(b.height)
    })
}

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
    /// The OS refused this app access to a file or folder the person picked, such as a
    /// macOS privacy-protected folder or a file whose permissions deny this user.
    FileAccess,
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
    /// The person used the mouse or keyboard after the action began, before it sent any
    /// input: `taken_over`. Once input was sent, a provider answers
    /// [`ProviderError::FailedAfterStart`] instead.
    TakenOver,
    /// The input would land in a window of Dewee Desktop itself, where its consent and
    /// approval dialogs are: `busy`. Only the person's own keyboard and pointer answer
    /// them. Nothing was sent.
    OwnWindow,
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
    /// The path, or the folder itself, would lead outside the folder the person picked: a
    /// link or reparse point at any component, or a folder whose path no longer names the
    /// directory they picked: `wrong_resource`. Nothing happened.
    OutsideFolder,
    /// No entry at the path: `path_not_found`. Nothing happened.
    PathNotFound,
    /// A create names an entry that exists: `path_exists`. Nothing happened.
    PathExists,
    /// The file is larger than the action allows: `file_too_large`. Nothing happened.
    FileTooLarge,
    /// The entry is of the wrong kind for the action: `not_a_file`. Nothing happened.
    NotAFile,
    /// A file operation failed before it changed anything: `provider_failed`, a definite
    /// failure.
    FileFailed,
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
            Self::OutsideFolder => FailureCode::WrongResource,
            Self::PathNotFound => FailureCode::PathNotFound,
            Self::PathExists => FailureCode::PathExists,
            Self::FileTooLarge => FailureCode::FileTooLarge,
            Self::NotAFile => FailureCode::NotAFile,
            Self::FileFailed => FailureCode::ProviderFailed,
            Self::OsPermissionMissing(_) => FailureCode::OsPermissionMissing,
            Self::ScreenLocked => FailureCode::ScreenLocked,
            Self::TakenOver => FailureCode::TakenOver,
            Self::SecureInput => FailureCode::SecureInput,
            Self::UnsupportedEnvironment | Self::UnsupportedAction => {
                FailureCode::UnsupportedEnvironment
            }
            Self::PermissionPrompt | Self::TargetGone => FailureCode::TargetUnavailable,
            Self::OwnWindow => FailureCode::Busy,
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
    /// Human input is being watched and told apart from the provider's own (macOS with an
    /// event tap that skips the provider's tagged events; X11 with XInput device ids). A
    /// provider says so only while its watch runs.
    Reliable,
    /// Only a signal that may miss the person's input or include the provider's own
    /// (Wayland; macOS while its watch does not run, which it may again later). The UI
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
    /// How takeover is detected now; it can change while the provider runs.
    pub takeover: TakeoverSupport,
    /// True when the provider can tell whose window input would land in, and so refuses
    /// input into Dewee Desktop's own windows ([`ProviderError::OwnWindow`]). Where it
    /// cannot (Wayland), an open consent or approval prompt holds every agent's input.
    pub reads_window_owners: bool,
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

/// The kind of a folder entry, as `files.list` reports it. A link is never followed, so
/// it is `Other`, as is anything that is neither a regular file nor a directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntryKind {
    /// A regular file.
    File,
    /// A directory.
    Dir,
    /// A link, a reparse point, a device, a pipe or a socket.
    Other,
}

impl EntryKind {
    /// The wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::File => "file",
            Self::Dir => "dir",
            Self::Other => "other",
        }
    }
}

/// One entry of a folder listing.
#[derive(Clone, PartialEq, Eq)]
pub struct FolderEntry {
    /// Its name: one valid path component.
    pub name: String,
    /// Its kind.
    pub kind: EntryKind,
    /// Its size, for a regular file.
    pub size_bytes: Option<u64>,
}

impl fmt::Debug for FolderEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // File names are the person's; only the kind is shown.
        write!(f, "FolderEntry([name], {:?})", self.kind)
    }
}

/// Which window a picture is of: the process that owns it, when that process started, and
/// the window's own handle. The session reads it before and after a picture, and keeps no
/// picture of a window whose binding changed, so a recycled process id or window handle is
/// never pictured as the granted application.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowBinding {
    /// The owning process.
    pub pid: u32,
    /// When it started, in the platform's own unit.
    pub started: u64,
    /// The window's handle (X11 window, `HWND` or `CGWindowID`).
    pub handle: u64,
}

/// A picture of one window's own content, held in memory only. It has no transform: nothing
/// can point into it.
#[derive(Clone, PartialEq, Eq)]
pub struct Picture {
    /// Encoded image format.
    pub format: ImageFormat,
    /// Encoded image bytes.
    pub data: Vec<u8>,
    /// Width of the image in pixels.
    pub width: u32,
    /// Height of the image in pixels.
    pub height: u32,
}

impl fmt::Debug for Picture {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Pixels show what the window shows; never print them.
        write!(
            f,
            "Picture({:?}, {}x{}, [{} bytes])",
            self.format,
            self.width,
            self.height,
            self.data.len()
        )
    }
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
    /// `files.list`: the entries of a directory, at most
    /// [`dewee_device_protocol::MAX_FILE_LIST_ENTRIES`].
    FolderEntries {
        /// The entries, in the order read.
        entries: Vec<FolderEntry>,
        /// True when the directory has entries not listed.
        truncated: bool,
    },
    /// `files.read`: part or all of a regular file.
    FileContent {
        /// The bytes read, at most the command's `max_bytes`.
        content: Vec<u8>,
        /// The file's whole size.
        size_bytes: u64,
        /// True when the file continues after `content`.
        truncated: bool,
    },
    /// `files.write`: the file now holds exactly what was written.
    Written {
        /// How many bytes it holds.
        bytes_written: u64,
    },
    /// `elements.find`: the elements found, under the broker's ids.
    Elements {
        /// The elements.
        elements: Vec<ElementView>,
        /// True when more elements match than are listed.
        truncated: bool,
    },
    /// `elements.read`: one element.
    Element(ElementView),
    /// `elements.capture`: the picture of one window.
    WindowPicture {
        /// The window shown.
        window: WindowId,
        /// The image.
        picture: Picture,
    },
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
            Self::FolderEntries { entries, truncated } => write!(
                f,
                "FolderEntries([{} entries], truncated: {truncated})",
                entries.len()
            ),
            Self::FileContent {
                content,
                size_bytes,
                truncated,
            } => write!(
                f,
                "FileContent([redacted; {} bytes], size {size_bytes}, truncated: {truncated})",
                content.len()
            ),
            Self::Written { bytes_written } => write!(f, "Written({bytes_written})"),
            Self::Elements {
                elements,
                truncated,
            } => write!(
                f,
                "Elements([{} elements], truncated: {truncated})",
                elements.len()
            ),
            Self::Element(e) => f.debug_tuple("Element").field(e).finish(),
            Self::WindowPicture { picture, .. } => {
                f.debug_tuple("WindowPicture").field(picture).finish()
            }
            Self::Done => f.write_str("Done"),
        }
    }
}

/// The most element lanes one broker runs: the Gateway's bound on an installation's
/// `max_concurrent`.
pub const MAX_ELEMENT_LANES: usize = 8;

/// Makes the provider one element lane works with. It is called on the lane's own thread,
/// with the stop lane that ends that provider's actions between two input events.
pub type ElementLaneFactory =
    dyn Fn(Arc<StopLane>) -> Result<Box<dyn DesktopProvider>, ProviderError> + Send + Sync;

/// How a provider runs element commands on threads of their own.
#[derive(Clone)]
pub struct ElementLanes {
    /// How many commands, each on a different application, may run at once: 1 to
    /// [`MAX_ELEMENT_LANES`].
    pub count: usize,
    /// Makes one lane's provider.
    pub factory: Arc<ElementLaneFactory>,
}

impl fmt::Debug for ElementLanes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ElementLanes")
            .field("count", &self.count)
            .finish_non_exhaustive()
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

    /// What it can do in the background (ADR-039 §13), with no effect and no permission
    /// prompt. A provider that offers nothing here has every element action refused as
    /// `unsupported_environment`; none ever falls back to the pointer, the keyboard or the
    /// foreground.
    ///
    /// The methods below work only through the platform's accessibility interface. None of
    /// them may activate, raise or focus an application or window, move the pointer, send a
    /// key, or touch the clipboard; an element that can only be driven that way is refused.
    /// Each refuses Dewee Desktop's own windows ([`ProviderError::OwnWindow`]), OS
    /// permission prompts and the lock screen, and acts only on elements of `app`. The
    /// session calls them only after its grant, policy and stop checks.
    ///
    /// An [`ElementHandle`] names one object, not a place: once that object is gone the
    /// provider answers [`ProviderError::TargetGone`], never whatever took its position. An
    /// element that a modal dialog or sheet blocks is reported as not enabled and is not
    /// acted on, although the accessibility interface would still reach it.
    ///
    /// No element method has a default: a wrapper around a provider that did not pass one
    /// through would lose it without a word.
    fn background_support(&self) -> BackgroundSupport;

    /// Checks the accessibility permission, the lock screen and permission prompts before
    /// an element action on `app`, with no effect. Refuses `app` when it is Dewee Desktop.
    fn preflight_elements(&mut self, app: &AppId) -> Result<(), ProviderError>;

    /// The elements of `app` matching `query`, at most `query.limit` of them, read without
    /// changing anything. A secure element is reported as one, with no value.
    fn find_elements(
        &mut self,
        app: &AppId,
        query: &ElementQuery,
    ) -> Result<FoundElements, ProviderError>;

    /// The element `handle` names, as it is now; [`ProviderError::TargetGone`] when it no
    /// longer exists. The session reads it before every effect and refuses one whose
    /// window, role or name changed.
    fn read_element(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
    ) -> Result<ElementNode, ProviderError>;

    /// Presses the element through its accessibility action, once.
    /// [`ProviderError::FailedAfterStart`] when it may have happened.
    fn press_element(&mut self, app: &AppId, handle: &ElementHandle) -> Result<(), ProviderError>;

    /// Sets the element's whole value through its accessibility interface, never by typing.
    /// [`ProviderError::FailedAfterStart`] when it may have changed.
    fn set_element_value(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
        value: &str,
    ) -> Result<(), ProviderError>;

    /// The binding of `window`, one of `app`'s windows, when a picture of its own content
    /// can be taken now, with no effect and no permission prompt. Refuses a window that is
    /// not `app`'s, is closed, minimised, hidden or cannot be rendered
    /// ([`ProviderError::TargetGone`]), a protected surface, Dewee Desktop's own windows
    /// ([`ProviderError::OwnWindow`]), and a missing screen recording permission
    /// ([`ProviderError::OsPermissionMissing`]), which stops pictures only.
    ///
    fn bind_window(
        &mut self,
        app: &AppId,
        window: &WindowId,
    ) -> Result<WindowBinding, ProviderError>;

    /// A picture of the window `binding` names, at most `max_width` pixels wide, encoded as
    /// `format` (`quality` 1 to 100 for JPEG). It is made from that window's own content,
    /// never cut out of the screen, so nothing lying over it appears; it does not activate,
    /// raise, move or focus anything. A window that renders blank or not at all is
    /// [`ProviderError::TargetGone`], never a picture of what is behind or above it.
    fn picture_window(
        &mut self,
        app: &AppId,
        binding: &WindowBinding,
        max_width: Option<u32>,
        format: ImageFormat,
        quality: u8,
    ) -> Result<Picture, ProviderError>;

    /// Whether the person is using `app` now: it is in front, or has had their pointer or
    /// keys in the last moments. The session refuses a background control action on it as
    /// the retryable `busy`, so the person comes first. A provider that cannot tell answers
    /// true.
    fn person_using(&mut self, app: &AppId) -> bool;

    /// Checks permissions, lock state, secure input and permission prompts before an
    /// action, with no effect.
    fn preflight(&mut self, action: &DesktopAction) -> Result<(), ProviderError>;

    /// Carries out the action. For a pointer action, `points` are its capture coordinates
    /// already mapped to OS coordinates, in argument order (one point for move, click and
    /// scroll; `from` then `to` for a drag); for every other action it is empty. A capture
    /// returns [`ActionOutput::Frame`]. Input must land only where `focus` allows, checked
    /// immediately before each event (see [`FocusConstraint`]).
    fn perform(
        &mut self,
        action: &DesktopAction,
        points: &[OsPoint],
        focus: &FocusConstraint,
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
        // A capture sends no input, so no focus constraint applies.
        match self.perform(&jpeg, &[], &FocusConstraint::Device)? {
            ActionOutput::Frame(frame) => Ok(frame),
            _ => Err(ProviderError::FailedAfterStart),
        }
    }

    /// Releases every key and button the provider may hold. Safe to call at any time and
    /// more than once.
    fn release_all(&mut self);

    /// Milliseconds since the person last used the mouse or keyboard, not counting the
    /// provider's own input. Time in which it could not see their input counts as input.
    /// `None` whenever it cannot tell now (see [`ProviderInfo::takeover`]): it is asked
    /// immediately before input is sent, and input under a promised takeover is then refused.
    fn ms_since_human_input(&mut self) -> Option<u64>;

    /// What `target` (`screen`, `display:<id>` or `window:<id>`) is on the desktop right
    /// now, with a window's owning app. Anything else, or a target that does not exist, is
    /// [`dewee_device_broker::Resolved::Missing`].
    fn resolve(&self, target: &TargetId) -> TargetState;

    /// A number that changes whenever displays are added, removed, moved or rescaled.
    /// Captures taken under an earlier value are stale.
    fn display_generation(&self) -> u64;

    /// The displays as `displays.list` reports them, outside any command and with no
    /// effect: listing them must never raise a permission prompt. Where the OS lets the
    /// person choose what to share (the Wayland portal), only the shared screens count.
    fn displays(&self) -> Vec<DisplayInfo>;

    /// The apps that draw anything on screen now, with the panels, popups and tool windows
    /// `windows.list` leaves out, so a capture can be kept from an application a workspace
    /// rule restricts. No effect. `None` when it cannot be told.
    fn drawn_apps(&self) -> Option<Vec<AppId>>;

    /// For each of `apps`, in order, every other id that application may appear under:
    /// where an app's id depends on how it was started, a workspace rule naming one of
    /// them reaches the others too. Only ever used to restrict. No effect. Empty where an
    /// application has one id.
    fn app_aliases(&self, apps: &[AppId]) -> Vec<Vec<AppId>>;

    /// Every key the application `app` goes by now, so that two commands which would reach
    /// the same application never run at once: `app:<id>` for each id it appears under and
    /// `pid:<n>` for each of its processes and theirs that could be acted on by another
    /// name. Read without a call into the application. `None` when it cannot be told: its
    /// command then runs alone.
    fn app_identity(&self, app: &AppId) -> Option<Vec<String>>;

    /// The path of the document the window `window` of `app` shows, so that element writes
    /// to one document never run at once, whatever application they go through. Read from
    /// what the system holds, without waiting on the application. `None` when it cannot
    /// be told: the write is then held to its window.
    fn window_document(&self, app: &AppId, window: &WindowId) -> Option<String>;

    /// How element commands on different applications can run at the same time: each lane
    /// gets a provider of its own, made on its own thread. `None` runs them
    /// one at a time on the broker's thread. A provider returns lanes only where a slow or
    /// hung application was shown not to hold the others back, and every one of its calls
    /// into an application is bounded in time.
    fn element_lanes(&self) -> Option<ElementLanes>;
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
            (ProviderError::OwnWindow, F::Busy),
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

    fn window(id: &str, app: &str, x: i64, minimized: bool) -> WindowInfo {
        WindowInfo {
            id: WindowId::new(id).unwrap(),
            app: AppId::new(app).unwrap(),
            title: String::new(),
            bounds: Bounds {
                x,
                y: 0,
                width: 100,
                height: 100,
            },
            display: crate::DisplayId::new("main").unwrap(),
            focused: false,
            minimized,
        }
    }

    fn cmd(resource: &str, target: &str) -> CommandEnvelope {
        let json = serde_json::json!({
            "v": 1, "command_id": "cmd-1", "trace_id": "trace-1", "tenant_id": "ws-1",
            "principal_id": "user-1", "device_id": "dev-1", "target_id": target,
            "grant_id": "grant-1", "agent_id": "agent-1", "session_id": "sess-1",
            "mode": {"access": "control", "presence": "foreground"},
            "resource": resource, "action": "keyboard.type", "args": {"text": "x"},
            "policy_epoch": 1, "lease_generation": 0, "issued_at_ms": 1000,
            "deadline_ms": 2000
        });
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn the_focus_constraint_comes_from_the_target_then_the_resource() {
        let window = |id: &str| FocusConstraint::Window(WindowId::new(id).unwrap());
        let app = FocusConstraint::App(AppId::new("com.example.editor").unwrap());
        let cases = [
            ("app:com.example.editor", "window:w-1", Ok(window("w-1"))),
            ("desktop:dev-1", "window:w-2", Ok(window("w-2"))),
            ("app:com.example.editor", "screen", Ok(app)),
            ("desktop:dev-1", "screen", Ok(FocusConstraint::Device)),
            ("desktop:dev-1", "display:main", Ok(FocusConstraint::Device)),
        ];
        for (resource, target, want) in cases {
            assert_eq!(
                FocusConstraint::for_command(&cmd(resource, target)),
                want,
                "{resource} {target}"
            );
        }
    }

    #[test]
    fn the_focus_constraint_allows_only_its_window_or_app() {
        let mine = window("w-1", "com.example.editor", 0, false);
        let sibling = window("w-2", "com.example.editor", 0, false);
        let other = window("w-3", "com.example.other", 0, false);
        let exact = FocusConstraint::Window(mine.id.clone());
        let app = FocusConstraint::App(mine.app.clone());
        assert!(exact.allows(Some(&mine)));
        assert!(!exact.allows(Some(&sibling)));
        assert!(app.allows(Some(&sibling)));
        assert!(!app.allows(Some(&other)));
        // No window under the point or with focus: only the whole computer allows it.
        assert!(!exact.allows(None));
        assert!(!app.allows(None));
        assert!(FocusConstraint::Device.allows(None));
        assert!(FocusConstraint::Device.allows(Some(&other)));
        assert!(app.allows_app(&mine.app, None));
        assert!(!app.allows_app(&other.app, None));
        assert!(exact.allows_app(&mine.app, Some(&mine.app)));
        assert!(!exact.allows_app(&other.app, Some(&mine.app)));
        assert!(!exact.allows_app(&mine.app, None));
    }

    #[test]
    fn the_topmost_window_at_a_point_skips_minimised_ones_and_excludes_far_edges() {
        let windows = [
            window("min", "com.example.a", 0, true),
            window("front", "com.example.b", 50, false),
            window("back", "com.example.c", 0, false),
        ];
        let at =
            |x: f64| topmost_window_at(&windows, OsPoint { x, y: 10.0 }).map(|w| w.id.as_str());
        assert_eq!(at(10.0), Some("back"));
        assert_eq!(at(50.0), Some("front"));
        assert_eq!(at(149.9), Some("front"));
        assert_eq!(at(150.0), None);
        assert_eq!(at(-0.1), None);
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
