//! The real macOS backend, and the stop hotkey. This is the only module of the crate that
//! calls the OS and the only one allowed `unsafe`: every block carries a `// SAFETY:`
//! comment, and everything it exposes is safe to call.
#![allow(unsafe_code)]
#![deny(unsafe_op_in_unsafe_fn)]

mod ax;
mod capture;
mod fixture;
mod hotkey;
mod input;
pub mod permissions;
mod takeover;
mod windows;

pub use fixture::{own_app_id, run_until, FixtureWindow};
pub use hotkey::{HotkeyError, StopHotkey, STOP_HOTKEY};

use crate::ax::{bundled, AxTree, OsRelease};
use crate::backend::{
    Backend, CaptureRequest, ElementBackend, Focused, InputEvent, KeyboardFocus, StackedWindow,
    Unanswered,
};
use crate::provider::{app_id, is_unbundled, pick_window};
use block2::RcBlock;
use dewee_desktop_control::{
    AppId, AppInfo, Bounds, DisplayId, DisplayInfo, OsPoint, ProviderError, TakeoverSupport,
    WindowId, WindowInfo,
};
use dewee_provider_shared::{Asker, InputSeen, Keeper};
use objc2::available;
use objc2::rc::Retained;
use objc2::MainThreadMarker;
use objc2_app_kit::{
    NSApplicationActivationOptions, NSApplicationActivationPolicy, NSPasteboard,
    NSPasteboardTypeString, NSRunningApplication, NSWorkspace, NSWorkspaceOpenConfiguration,
};
use objc2_application_services::AXIsProcessTrusted;
use objc2_core_foundation::CFRetained;
use objc2_core_graphics::{
    CGDisplayBounds, CGDisplayCopyDisplayMode, CGDisplayIsMain, CGDisplayMode, CGEvent,
    CGEventSource, CGEventSourceStateID, CGGetActiveDisplayList, CGPreflightScreenCaptureAccess,
};
use objc2_foundation::{NSError, NSString};
use std::collections::HashMap;
use std::fmt;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::AtomicBool;
use std::sync::{mpsc, Arc};
use std::time::Duration;
use windows::RawWindow;

/// Processes whose windows are OS permission or authentication prompts, as of macOS 14 and
/// 15. Input is never sent while one is on screen. The list is by process name, so a prompt
/// a later macOS draws from another process is not seen: add its name with
/// [`System::with_prompt_owner`].
pub const PROMPT_OWNERS: &[&str] = &[
    "UserNotificationCenter",
    "SecurityAgent",
    "universalAccessAuthWarn",
    "coreautha",
    "CoreServicesUIAgent",
    "LocalAuthenticationRemoteService",
    "TCCUIAgent",
];

/// The most displays listed.
const MAX_DISPLAYS: usize = 32;

/// Longest wait for an app to open.
const OPEN_TIMEOUT: Duration = Duration::from_secs(15);

/// The macOS backend: CoreGraphics events from a private event source, the window server's
/// window list, ScreenCaptureKit, Accessibility, NSWorkspace and NSPasteboard.
pub struct System {
    /// Where input is posted from; `None` for an element lane's backend, which posts none.
    source: Option<CFRetained<CGEventSource>>,
    /// One watch on the person, shared with the element lanes.
    takeover: Arc<Keeper<takeover::Watch>>,
    prompt_owners: Vec<String>,
    last_refusal: Option<String>,
    /// Which applications the input watch saw in front.
    front: Arc<takeover::FrontLog>,
    /// Asks the focused application where keys go, on a thread a stop can leave behind.
    asker: Asker,
    nodes: ax::Nodes,
}

impl fmt::Debug for System {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("System")
    }
}

impl System {
    /// The backend, with its own tagged event source so human input stays told apart from
    /// the events it posts. [`ProviderError::UnsupportedEnvironment`] when CoreGraphics
    /// gives no event source (no window server session).
    pub fn new() -> Result<Self, ProviderError> {
        let source = CGEventSource::new(CGEventSourceStateID::Private)
            .ok_or(ProviderError::UnsupportedEnvironment)?;
        let own_tag = takeover::next_own_tag();
        CGEventSource::set_user_data(Some(&source), own_tag);
        let front = Arc::new(takeover::FrontLog::default());
        let watched = Arc::clone(&front);
        Ok(Self {
            source: Some(source),
            takeover: Arc::new(Keeper::new(move || {
                takeover::Watch::start(own_tag, Arc::clone(&watched))
            })),
            front,
            nodes: ax::Nodes::default(),
            prompt_owners: PROMPT_OWNERS.iter().map(|s| (*s).to_owned()).collect(),
            last_refusal: None,
            asker: Asker::default(),
        })
    }

    /// Also treats windows of process `name` as permission or authentication prompts.
    pub fn with_prompt_owner(mut self, name: impl Into<String>) -> Self {
        self.prompt_owners.push(name.into());
        self
    }

    /// Why the last refused window raise was refused, when it was more than a missing
    /// window, such as several windows with the same frame and title.
    pub fn last_refusal(&self) -> Option<&str> {
        self.last_refusal.as_deref()
    }

    /// What the input watch has counted as the person's so far, for the self-test; `None`
    /// without a watch.
    pub fn input_seen(&self) -> Option<InputSeen> {
        self.takeover.seen()
    }
}

/// When process `pid` started, Unix seconds; `None` when it is gone.
fn process_start_secs(pid: i32) -> Option<u64> {
    Some(process_start_micros(pid)? / 1_000_000)
}

/// When process `pid` started, Unix microseconds, from the kernel; `None` when it is gone.
/// This, not `NSRunningApplication.launchDate`, which is nil for a process LaunchServices did
/// not start (a binary run from Terminal), tells a reused pid apart.
fn process_start_micros(pid: i32) -> Option<u64> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = libc::c_int::try_from(std::mem::size_of::<libc::proc_bsdinfo>()).ok()?;
    // SAFETY: the buffer is a writable proc_bsdinfo of the size passed, which is what the
    // PROC_PIDTBSDINFO flavour fills; the call writes nothing else.
    let written = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    if written != size {
        return None;
    }
    // SAFETY: the kernel filled the whole struct, and it started zeroed, which is a valid
    // proc_bsdinfo (plain integers and byte arrays) in any case.
    let info = unsafe { info.assume_init() };
    Some(
        info.pbi_start_tvsec
            .saturating_mul(1_000_000)
            .saturating_add(info.pbi_start_tvusec),
    )
}

/// Where keyboard input goes: the frontmost app and its `AXFocusedWindow`, named only when
/// exactly one of the app's windows in `snapshot` (or, without one, in a single new listing
/// of the window server) has its frame and title. `None` when focus cannot be read.
fn current_focus(snapshot: Option<&[RawWindow]>) -> Option<Focused> {
    let (app, pid) = front_application()?;
    focused_in(app, pid, snapshot, &AtomicBool::new(false))
}

/// The application in front and its process.
fn front_application() -> Option<(AppId, i32)> {
    let front = NSWorkspace::sharedWorkspace().frontmostApplication()?;
    Some((running_app_id(&front)?, front.processIdentifier()))
}

/// The rest of [`current_focus`] for the application `app`, process `pid`: what that
/// application is asked. Once `left` is set nobody waits, and nothing more is asked.
fn focused_in(
    app: AppId,
    pid: i32,
    snapshot: Option<&[RawWindow]>,
    left: &AtomicBool,
) -> Option<Focused> {
    let window = match windows::focused_window(pid, left).ok()? {
        None => None,
        Some((frame, title)) => frame.and_then(|frame| {
            let listed;
            let list = match snapshot {
                Some(list) => list,
                None => {
                    listed = windows::on_screen()?;
                    &listed
                }
            };
            let own: Vec<&RawWindow> = list.iter().filter(|w| w.pid == pid).collect();
            let candidates: Vec<_> = own
                .iter()
                .map(|w| (Some(w.bounds), w.title.clone()))
                .collect();
            let i = pick_window(&candidates, frame, title.as_deref()).ok()?;
            window_id(own[i])
        }),
    };
    Some(Focused {
        to: KeyboardFocus { app, window },
        pid,
    })
}

/// A running app's id: its bundle id, or a generated one from its pid and start time.
fn running_app_id(app: &NSRunningApplication) -> Option<AppId> {
    let bundle = app.bundleIdentifier().map(|b| b.to_string());
    let pid = app.processIdentifier();
    app_id(bundle.as_deref(), pid, || process_start_secs(pid))
}

fn running_apps() -> Vec<Retained<NSRunningApplication>> {
    NSWorkspace::sharedWorkspace()
        .runningApplications()
        .iter()
        .filter(|a| !a.isTerminated())
        .collect()
}

/// The running applications that go by `app`. A bundle id is asked for by itself: listing
/// every application and asking each for its id takes long enough to hold a stop.
fn running_with(app: &AppId) -> Vec<Retained<NSRunningApplication>> {
    let candidates = if is_unbundled(app) {
        running_apps()
    } else {
        NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(
            app.as_str(),
        ))
        .iter()
        .filter(|a| !a.isTerminated())
        .collect()
    };
    candidates
        .into_iter()
        .filter(|a| running_app_id(a).as_ref() == Some(app))
        .collect()
}

fn find_running(app: &AppId) -> Option<Retained<NSRunningApplication>> {
    running_with(app).into_iter().next()
}

fn is_regular(app: &NSRunningApplication) -> bool {
    app.activationPolicy() == NSApplicationActivationPolicy::Regular
}

/// The display a window is mostly on.
fn display_of(b: Bounds, displays: &[DisplayInfo]) -> Option<DisplayId> {
    let overlap = |d: &DisplayInfo| {
        let x0 = b.x.max(d.bounds.x);
        let y0 = b.y.max(d.bounds.y);
        let x1 = (b.x + i64::from(b.width)).min(d.bounds.x + i64::from(d.bounds.width));
        let y1 = (b.y + i64::from(b.height)).min(d.bounds.y + i64::from(d.bounds.height));
        (x1 - x0).max(0) * (y1 - y0).max(0)
    };
    displays
        .iter()
        .max_by_key(|d| overlap(d))
        .map(|d| d.id.clone())
}

fn window_id(w: &RawWindow) -> Option<WindowId> {
    WindowId::new(w.number.to_string()).ok()
}

impl Backend for System {
    fn screen_recording_granted(&self) -> bool {
        CGPreflightScreenCaptureAccess()
    }

    fn pictures_windows(&self) -> bool {
        // The first release that can leave a window's child windows out of its capture.
        available!(macos = 14.2)
    }

    fn process_start(&self, pid: i32) -> Option<u64> {
        process_start_micros(pid)
    }

    fn picture_window(&mut self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError> {
        capture::picture(request)
    }

    fn accessibility_granted(&self) -> bool {
        // SAFETY: a query with no arguments and no precondition; it never prompts.
        unsafe { AXIsProcessTrusted() }
    }

    fn screen_locked(&self) -> bool {
        windows::session_locked()
    }

    fn secure_input(&self) -> bool {
        hotkey::secure_input()
    }

    fn permission_prompt_on_screen(&self) -> bool {
        // When the window list cannot be read, a prompt cannot be ruled out.
        windows::on_screen().map_or(true, |list| {
            list.iter().any(|w| self.prompt_owners.contains(&w.owner))
        })
    }

    fn displays(&self) -> Vec<DisplayInfo> {
        let mut ids = [0u32; MAX_DISPLAYS];
        let mut count = 0u32;
        // SAFETY: `ids` has room for the maximum passed, and `count` is a valid place for
        // the number written.
        let err =
            unsafe { CGGetActiveDisplayList(MAX_DISPLAYS as u32, ids.as_mut_ptr(), &mut count) };
        if err.0 != 0 {
            return Vec::new();
        }
        ids.iter()
            .take(count as usize)
            .filter_map(|&id| {
                let b = CGDisplayBounds(id);
                let mode = CGDisplayCopyDisplayMode(id)?;
                let (px, pt) = (
                    CGDisplayMode::pixel_width(Some(&mode)),
                    CGDisplayMode::width(Some(&mode)),
                );
                let scale = if pt > 0 { px as f64 / pt as f64 } else { 1.0 };
                Some(DisplayInfo {
                    id: DisplayId::new(id.to_string()).ok()?,
                    bounds: Bounds {
                        x: b.origin.x.round() as i64,
                        y: b.origin.y.round() as i64,
                        width: b.size.width.round() as u32,
                        height: b.size.height.round() as u32,
                    },
                    scale_factor: scale,
                    primary: CGDisplayIsMain(id),
                })
            })
            .collect()
    }

    fn windows(&self) -> Vec<WindowInfo> {
        let Some(list) = windows::on_screen() else {
            return Vec::new();
        };
        let apps: HashMap<i32, (AppId, bool)> = running_apps()
            .iter()
            .filter(|a| is_regular(a))
            .filter_map(|a| Some((a.processIdentifier(), (running_app_id(a)?, a.isActive()))))
            .collect();
        let displays = self.displays();
        // The same snapshot names the focused window: one listing per call.
        let focused_id = current_focus(Some(&list)).and_then(|f| f.to.window);
        list.iter()
            .filter(|w| w.layer == 0)
            .filter_map(|w| {
                let (app, _) = apps.get(&w.pid)?;
                let id = window_id(w)?;
                let focused = focused_id.as_ref() == Some(&id);
                Some(WindowInfo {
                    id,
                    app: app.clone(),
                    title: w.title.clone().unwrap_or_default(),
                    bounds: w.bounds,
                    display: display_of(w.bounds, &displays)?,
                    focused,
                    minimized: false,
                })
            })
            .collect()
    }

    fn drawn_apps(&self) -> Option<Vec<AppId>> {
        // The menu bar and its status items are not an application's content, and below
        // layer 0 lies the desktop itself.
        const MENU_BAR: [i64; 2] = [24, 25];
        let list = windows::on_screen()?;
        let apps: HashMap<i32, AppId> = running_apps()
            .iter()
            .filter_map(|a| Some((a.processIdentifier(), running_app_id(a)?)))
            .collect();
        Some(
            list.iter()
                .filter(|w| w.layer >= 0 && !MENU_BAR.contains(&w.layer))
                .filter_map(|w| apps.get(&w.pid).cloned())
                .collect(),
        )
    }

    fn keyboard_focus(&self) -> Option<Focused> {
        current_focus(None)
    }

    fn keyboard_focus_unless(
        &mut self,
        give_up: &dyn Fn() -> bool,
    ) -> Result<Option<Focused>, Unanswered> {
        // Which application is in front needs no answer from it; its focused window does.
        let Some((app, pid)) = front_application() else {
            return Ok(None);
        };
        self.asker.ask(
            move |left| objc2::rc::autoreleasepool(|_| focused_in(app, pid, None, left)),
            give_up,
        )
    }

    fn on_main_thread(&self) -> bool {
        MainThreadMarker::new().is_some()
    }

    fn window_stack(&self) -> Option<Vec<StackedWindow>> {
        let list = windows::on_screen()?;
        let apps: HashMap<i32, AppId> = running_apps()
            .iter()
            .filter_map(|a| Some((a.processIdentifier(), running_app_id(a)?)))
            .collect();
        list.iter()
            .map(|w| {
                Some(StackedWindow {
                    id: window_id(w)?,
                    app: apps.get(&w.pid).cloned(),
                    bounds: w.bounds,
                })
            })
            .collect()
    }

    fn window_at(&self, at: OsPoint) -> Option<StackedWindow> {
        let list = windows::on_screen()?;
        let contains = |b: Bounds| {
            let (x0, y0) = (b.x as f64, b.y as f64);
            at.x >= x0
                && at.y >= y0
                && at.x < x0 + f64::from(b.width)
                && at.y < y0 + f64::from(b.height)
        };
        let may_hit_self = i32::try_from(std::process::id())
            .ok()
            .is_some_and(|own_pid| list.iter().any(|w| w.pid == own_pid));
        let (hit_pid, (frame, title)) = windows::hit_test(at.x, at.y, may_hit_self)?;
        let frame = frame?;
        let own: Vec<&RawWindow> = list.iter().filter(|w| w.pid == hit_pid).collect();
        let candidates: Vec<_> = own
            .iter()
            .map(|w| (Some(w.bounds), w.title.clone()))
            .collect();
        let idx = pick_window(&candidates, frame, title.as_deref()).ok()?;
        let matched = own[idx];
        if !contains(matched.bounds) {
            return None;
        }
        let app = NSRunningApplication::runningApplicationWithProcessIdentifier(hit_pid)
            .and_then(|a| running_app_id(&a));
        Some(StackedWindow {
            id: window_id(matched)?,
            app,
            bounds: matched.bounds,
        })
    }

    fn apps(&self) -> Vec<AppInfo> {
        running_apps()
            .iter()
            .filter(|a| is_regular(a))
            .filter_map(|a| {
                Some(AppInfo {
                    id: running_app_id(a)?,
                    name: a.localizedName().map(|n| n.to_string()).unwrap_or_default(),
                    running: true,
                    focused: a.isActive(),
                })
            })
            .collect()
    }

    fn app_pid(&self, app: &AppId) -> Option<i32> {
        find_running(app).map(|a| a.processIdentifier())
    }

    fn window_app(&self, window: &str) -> Option<AppId> {
        let found = windows::on_screen()?
            .into_iter()
            .find(|w| w.layer == 0 && window_id(w).is_some_and(|id| id.as_str() == window))?;
        // As `windows` lists it: of a regular app, and on a display.
        let app = running_apps()
            .into_iter()
            .find(|a| a.processIdentifier() == found.pid && is_regular(a))?;
        display_of(found.bounds, &self.displays())?;
        running_app_id(&app)
    }

    fn app_keys(&self, app: &AppId) -> Option<Vec<String>> {
        // Asked on the broker's own thread for each command: only the helpers found are
        // asked for their ids.
        let own = running_with(app);
        if own.is_empty() {
            return None;
        }
        let executables: Vec<String> = own
            .iter()
            .filter_map(|a| ax::executable(a.processIdentifier()))
            .collect();
        let mut keys = vec![format!("app:{}", app.as_str())];
        keys.extend(own.iter().map(|a| format!("pid:{}", a.processIdentifier())));
        // A helper application inside this one's bundle shows views the elements of this
        // one reach into, and is an application of its own by another id.
        for helper in running_apps() {
            let pid = helper.processIdentifier();
            if own.iter().any(|a| a.processIdentifier() == pid) {
                continue;
            }
            let inside = ax::executable(pid)
                .is_some_and(|other| executables.iter().any(|a| bundled(a, &other)));
            if inside {
                keys.push(format!("pid:{pid}"));
                keys.extend(running_app_id(&helper).map(|id| format!("app:{}", id.as_str())));
            }
        }
        Some(keys)
    }

    fn element_backend(&self) -> Option<ElementBackend<Self>> {
        let takeover = Arc::clone(&self.takeover);
        let front = Arc::clone(&self.front);
        let nodes = self.nodes.clone();
        let prompt_owners = self.prompt_owners.clone();
        Some(Box::new(move || {
            Some(System {
                source: None,
                takeover: Arc::clone(&takeover),
                front: Arc::clone(&front),
                nodes: nodes.clone(),
                prompt_owners: prompt_owners.clone(),
                last_refusal: None,
                asker: Asker::default(),
            })
        }))
    }

    fn window_pid(&self, window: &WindowId) -> Option<i32> {
        windows::on_screen()?
            .iter()
            .find(|w| window_id(w).as_ref() == Some(window))
            .map(|w| w.pid)
    }

    fn cursor(&self) -> Option<OsPoint> {
        let event = CGEvent::new(None)?;
        let p = CGEvent::location(Some(&event));
        Some(OsPoint { x: p.x, y: p.y })
    }

    fn takeover_support(&self) -> TakeoverSupport {
        self.takeover.support()
    }

    fn seconds_since_human_input(&self) -> Option<f64> {
        self.takeover.seconds_since_human_input()
    }

    fn capture(&mut self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError> {
        capture::capture(request)
    }

    fn post(&mut self, event: &InputEvent, to: Option<i32>) -> Result<(), ProviderError> {
        let source = self
            .source
            .as_deref()
            .ok_or(ProviderError::UnsupportedAction)?;
        input::post(source, event, to)
    }

    fn clipboard_text(&self) -> Result<Option<String>, ProviderError> {
        // SAFETY: NSPasteboardTypeString is an immutable AppKit string constant,
        // initialised when AppKit loads.
        let kind = unsafe { NSPasteboardTypeString };
        Ok(NSPasteboard::generalPasteboard()
            .stringForType(kind)
            .map(|s| s.to_string()))
    }

    fn set_clipboard_text(&mut self, text: &str) -> Result<(), ProviderError> {
        // SAFETY: as in `clipboard_text`.
        let kind = unsafe { NSPasteboardTypeString };
        let board = NSPasteboard::generalPasteboard();
        board.clearContents();
        if board.setString_forType(&NSString::from_str(text), kind) {
            Ok(())
        } else {
            Err(ProviderError::FailedAfterStart)
        }
    }

    fn open_app(&mut self, app: &AppId) -> Result<(), ProviderError> {
        if is_unbundled(app) {
            // A generated id names a process, not an installed app.
            return Err(ProviderError::TargetGone);
        }
        let workspace = NSWorkspace::sharedWorkspace();
        let url = workspace
            .URLForApplicationWithBundleIdentifier(&NSString::from_str(app.as_str()))
            .ok_or(ProviderError::TargetGone)?;
        let (tx, rx) = mpsc::channel::<bool>();
        let done = RcBlock::new(
            move |opened: *mut NSRunningApplication, _error: *mut NSError| {
                // A panic must not unwind into AppKit.
                let _ = catch_unwind(AssertUnwindSafe(|| tx.send(!opened.is_null())));
            },
        );
        workspace.openApplicationAtURL_configuration_completionHandler(
            &url,
            &NSWorkspaceOpenConfiguration::configuration(),
            Some(&done),
        );
        match rx.recv_timeout(OPEN_TIMEOUT) {
            Ok(true) => Ok(()),
            // Asked to open; whether it did is unknown.
            _ => Err(ProviderError::FailedAfterStart),
        }
    }

    fn activate_app(&mut self, app: &AppId) -> Result<(), ProviderError> {
        let running = find_running(app).ok_or(ProviderError::TargetGone)?;
        if running.activateWithOptions(NSApplicationActivationOptions::ActivateAllWindows) {
            Ok(())
        } else {
            Err(ProviderError::FailedAfterStart)
        }
    }

    fn raise_window(&mut self, window: &WindowInfo) -> Result<(), ProviderError> {
        let number: u32 = window
            .id
            .as_str()
            .parse()
            .map_err(|_| ProviderError::TargetGone)?;
        let found = windows::on_screen()
            .and_then(|list| list.into_iter().find(|w| w.number == number))
            .ok_or(ProviderError::TargetGone)?;
        let pid = found.pid;
        self.last_refusal = None;
        match windows::raise(pid, found.bounds, found.title.as_deref()) {
            Ok(()) => {}
            Err(windows::RaiseError::Provider(e)) => return Err(e),
            Err(windows::RaiseError::Match(m)) => {
                self.last_refusal = Some(format!("window {number} not raised: {m}"));
                return Err(ProviderError::TargetGone);
            }
        }
        let app = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
            .ok_or(ProviderError::FailedAfterStart)?;
        if app.activateWithOptions(NSApplicationActivationOptions::empty()) {
            Ok(())
        } else {
            Err(ProviderError::FailedAfterStart)
        }
    }

    fn os_release(&self) -> Option<OsRelease> {
        Some(ax::os_release())
    }

    fn accessibility(&mut self) -> Option<&mut dyn AxTree> {
        Some(self)
    }

    fn sleep_ms(&mut self, ms: u64) {
        std::thread::sleep(Duration::from_millis(ms));
    }
}
