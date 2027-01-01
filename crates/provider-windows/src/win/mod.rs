//! The real Windows backend, and the stop hotkey. This is the only module of the crate that
//! calls the OS and the only one allowed `unsafe`: every block carries a `// SAFETY:`
//! comment, and everything it exposes is safe to call.
//!
//! All coordinates are physical pixels: each call that reads or uses them first makes the
//! calling thread per-monitor DPI aware.
#![allow(unsafe_code)]
#![deny(unsafe_op_in_unsafe_fn)]

mod capture;
mod clipboard;
mod credential;
mod desktop;
mod elements;
#[cfg(feature = "selftest")]
mod fixture;
mod guard;
mod hooks;
mod hotkey;
mod input;
mod password;
mod process;
mod shell;

pub use credential::keep_credential_on_this_computer;
#[cfg(feature = "selftest")]
pub use fixture::{
    act_as_person, background, close_window, control_checked, control_text, desktop_sample,
    foreground_lock_timeout, key_is_down, post, post_value, run_background_fixture,
    run_cover_fixture, run_until, screen_colour, set_foreground_lock_timeout, set_minimized,
    wait_idle, window_frame, window_label, DesktopSample, FixtureWindow, KillJob, PadCounts,
    COVER_COLOUR,
};
pub use guard::release_held_on_eof;
pub use hotkey::{HotkeyError, StopHotkey, STOP_HOTKEY};

use crate::backend::{
    Backend, CaptureRequest, Control, ControlDetails, Desktop, ElementBackend, FocusReport,
    HeldInput, InputEvent, PersonRecent, Press, Target,
};
use crate::guard::Teller;
use crate::image::Rgb;
use crate::state::{parse_window_id, Activity};
use dewee_desktop_control::{
    AppId, AppInfo, Bounds, DisplayId, DisplayInfo, OsPoint, ProviderError, TakeoverSupport,
    WindowId, WindowInfo,
};
use dewee_provider_shared::{Asker, Keeper, Unanswered};
use std::fmt;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{LPARAM, POINT, RECT};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW,
};
use windows::Win32::UI::HiDpi::{
    SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, SystemParametersInfoW, MONITORINFOF_PRIMARY, MOUSEWHEEL_ROUTING_MOUSE_POS,
    SPI_GETMOUSEWHEELROUTING, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS,
};

/// Makes the calling thread per-monitor DPI aware, so Windows neither scales nor rounds the
/// coordinates it is given and gives back.
fn dpi_aware() {
    // SAFETY: the argument is one of the documented awareness contexts; the call affects
    // only the calling thread.
    unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
}

/// Asks UI Automation about what a click is about to land on, on a thread a stop can leave
/// behind. One for the process, so that the thread and its client are made once, and anew
/// only after a stop left one behind.
fn click_asker() -> MutexGuard<'static, Asker> {
    static ASKER: OnceLock<Mutex<Asker>> = OnceLock::new();
    ASKER
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

/// The value every input event this backend sends carries, so the input hooks tell them
/// apart from the person's: non-zero and distinct per instance.
fn next_own_tag() -> usize {
    static NEXT: AtomicUsize = AtomicUsize::new(1);
    let seq = NEXT.fetch_add(1, Ordering::Relaxed);
    // ASCII "DWEE", with the process and instance mixed in.
    let tag = 0x4457_4545_usize ^ (std::process::id() as usize).rotate_left(8) ^ seq;
    tag.max(1)
}

/// A monitor's bounds, id and whether it is the primary one.
fn monitor(handle: HMONITOR) -> Option<DisplayInfo> {
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = u32::try_from(std::mem::size_of::<MONITORINFOEXW>()).ok()?;
    // SAFETY: `info` is a writable MONITORINFOEXW whose cbSize says so, which is how the
    // call knows it may fill the device name after the MONITORINFO it starts with.
    let ok =
        unsafe { GetMonitorInfoW(handle, (std::ptr::addr_of_mut!(info)).cast::<MONITORINFO>()) };
    if !ok.as_bool() {
        return None;
    }
    // `\\.\DISPLAY1`: the number names the display as long as the configuration stands.
    let end = info
        .szDevice
        .iter()
        .position(|&c| c == 0)
        .unwrap_or(info.szDevice.len());
    let name = String::from_utf16_lossy(&info.szDevice[..end]);
    let number: String = name.chars().filter(char::is_ascii_digit).collect();
    let r = info.monitorInfo.rcMonitor;
    Some(DisplayInfo {
        id: DisplayId::new(number).ok()?,
        bounds: bounds_of(r)?,
        // OS coordinates are physical pixels.
        scale_factor: 1.0,
        primary: info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY != 0,
    })
}

fn bounds_of(r: RECT) -> Option<Bounds> {
    Some(Bounds {
        x: i64::from(r.left),
        y: i64::from(r.top),
        width: u32::try_from(r.right.checked_sub(r.left)?).ok()?,
        height: u32::try_from(r.bottom.checked_sub(r.top)?).ok()?,
    })
}

unsafe extern "system" fn collect_monitor(
    handle: HMONITOR,
    _dc: HDC,
    _rect: *mut RECT,
    data: LPARAM,
) -> windows::core::BOOL {
    // SAFETY: `data` is the Vec `displays` passes, alive and not otherwise borrowed while
    // EnumDisplayMonitors calls this on the same thread.
    let list = unsafe { &mut *(data.0 as *mut Vec<HMONITOR>) };
    list.push(handle);
    true.into()
}

fn displays() -> Vec<DisplayInfo> {
    dpi_aware();
    let mut handles: Vec<HMONITOR> = Vec::new();
    // SAFETY: the callback matches MONITORENUMPROC and only pushes to the Vec `data` points
    // to, which outlives the call.
    let ok = unsafe {
        EnumDisplayMonitors(
            None,
            None,
            Some(collect_monitor),
            LPARAM(std::ptr::addr_of_mut!(handles) as isize),
        )
    };
    if !ok.as_bool() {
        return Vec::new();
    }
    handles.into_iter().filter_map(monitor).collect()
}

/// For the self-test: told of each event sent.
#[cfg(feature = "selftest")]
type Observer = Box<dyn Fn(&InputEvent) + Send>;

/// The longest a press waits for the guard to be told of it.
const GUARD_WAIT: Duration = Duration::from_secs(1);

/// What this backend has down, and who tells the guard of it.
#[derive(Default)]
struct Held {
    input: HeldInput,
    guard: Option<Teller>,
    /// How often the stop hotkey released everything.
    releases: u64,
}

impl Held {
    fn lock(held: &Mutex<Self>) -> std::sync::MutexGuard<'_, Self> {
        held.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn tell_guard(&self) {
        if let Some(guard) = &self.guard {
            guard.tell();
        }
    }
}

/// Releases what a [`System`] holds, from any thread, without waiting for the thread that
/// runs the provider: the stop hotkey uses it.
#[derive(Clone)]
pub struct Releaser {
    held: Arc<Mutex<Held>>,
    tag: usize,
}

impl fmt::Debug for Releaser {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Releaser")
    }
}

impl Releaser {
    /// Releases every key and button the backend has down.
    pub fn release(&self) {
        let events = {
            let mut held = Held::lock(&self.held);
            held.releases += 1;
            held.input.release_events()
        };
        for event in events {
            // Best effort: one failure must not keep the rest held.
            let _ = input::send(&event, self.tag);
        }
        // Only now: a process killed in between leaves the guard to release them.
        Held::lock(&self.held).tell_guard();
    }
}

/// The Windows backend: `SendInput`, the window manager, GDI and `PrintWindow` captures, the
/// clipboard, UI Automation for password fields and low-level hooks for the person's input.
pub struct System {
    /// One watch on the person, shared with the element lanes.
    takeover: Arc<Keeper<hooks::Watch>>,
    /// Counts the person's input, and each time the watch for it started or was lost.
    marks: Arc<AtomicU64>,
    /// Which application was in front when the person used the mouse or keyboard lately.
    activity: Arc<Mutex<Activity>>,
    held: Arc<Mutex<Held>>,
    hotkeys: Arc<AtomicUsize>,
    tag: usize,
    own: Vec<i32>,
    integrity: Option<u32>,
    elevated_by_uac: bool,
    /// The backend of an element lane, which sends no input.
    lane: bool,
    /// For the self-test's measurements: told of each event sent.
    #[cfg(feature = "selftest")]
    observer: Option<Observer>,
}

impl fmt::Debug for System {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("System")
    }
}

impl System {
    /// The backend, watching for the person's input from now on.
    pub fn new() -> Self {
        dpi_aware();
        let tag = next_own_tag();
        let marks = Arc::new(AtomicU64::new(0));
        let watch_marks = Arc::clone(&marks);
        let activity = Arc::new(Mutex::new(Activity::default()));
        let watch_activity = Arc::clone(&activity);
        let own = [
            i32::try_from(std::process::id()).ok(),
            process::parent_pid(),
        ];
        Self {
            takeover: Arc::new(Keeper::new(move || {
                hooks::Watch::start(tag, Arc::clone(&watch_marks), Arc::clone(&watch_activity))
            })),
            marks,
            activity,
            held: Arc::default(),
            hotkeys: Arc::default(),
            tag,
            own: own.into_iter().flatten().collect(),
            integrity: process::own_integrity(),
            elevated_by_uac: process::elevated_by_uac(),
            lane: false,
            #[cfg(feature = "selftest")]
            observer: None,
        }
    }

    /// Starts the guard process `command` names, which runs [`release_held_on_eof`], and
    /// keeps it told of what is held, so a key or button down when this process is killed is
    /// still released. A guard that ends is started again at the next event it is told of.
    pub fn guard_held_input(
        &self,
        command: impl Fn() -> std::process::Command + Send + 'static,
    ) -> std::io::Result<()> {
        let mut guard = guard::Guard::start(Box::new(command))?;
        // Weak: the telling thread ends, and the guard's input with it, once nothing else
        // holds this state.
        let state = Arc::downgrade(&self.held);
        let teller = Teller::start(
            move || {
                state
                    .upgrade()
                    .map(|held| crate::guard::snapshot(&Held::lock(&held).input))
                    .unwrap_or_default()
            },
            move |line| guard.tell(line),
        )?;
        let mut held = Held::lock(&self.held);
        held.guard = Some(teller);
        held.tell_guard();
        Ok(())
    }

    /// For the self-test: calls `observer` after each event the backend sent, its releases on
    /// the stop hotkey aside.
    #[cfg(feature = "selftest")]
    pub fn observe_sends(&mut self, observer: impl Fn(&InputEvent) + Send + 'static) {
        self.observer = Some(Box::new(observer));
    }

    /// Registers the global stop hotkey ([`STOP_HOTKEY`]) on a thread of its own. On each
    /// press `on_press` runs (the host stops its lanes there) and then everything this
    /// backend holds is released. The provider sends input only while one is registered.
    pub fn register_stop_hotkey(
        &self,
        on_press: impl Fn() + Send + 'static,
    ) -> Result<StopHotkey, HotkeyError> {
        StopHotkey::register(on_press, self.releaser(), Arc::clone(&self.hotkeys))
    }

    /// Releases what this backend holds, from any thread.
    pub fn releaser(&self) -> Releaser {
        Releaser {
            held: Arc::clone(&self.held),
            tag: self.tag,
        }
    }

    /// What Windows reports about the session, for the self-test's log: the input desktop's
    /// name, whether the session is locked and whether it is active.
    pub fn session_report(&self) -> String {
        desktop::report()
    }
}

impl Default for System {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for System {
    fn drop(&mut self) {
        self.releaser().release();
    }
}

impl Backend for System {
    fn desktop(&self) -> Desktop {
        desktop::state()
    }

    fn permission_prompt_on_screen(&self) -> bool {
        dpi_aware();
        shell::prompt_on_screen()
    }

    fn broker_elevated(&self) -> bool {
        self.elevated_by_uac
    }

    fn stop_hotkey_armed(&self) -> bool {
        self.hotkeys.load(Ordering::SeqCst) > 0
    }

    fn own_processes(&self) -> Vec<i32> {
        self.own.clone()
    }

    fn displays(&self) -> Vec<DisplayInfo> {
        displays()
    }

    fn windows(&self) -> Vec<WindowInfo> {
        dpi_aware();
        shell::Shell::new(self.integrity).windows()
    }

    fn drawn_apps(&self) -> Option<Vec<AppId>> {
        dpi_aware();
        Some(shell::Shell::new(self.integrity).drawn_apps())
    }

    fn apps(&self) -> Vec<AppInfo> {
        dpi_aware();
        shell::Shell::new(self.integrity).apps()
    }

    fn app_pid(&self, app: &AppId) -> Option<i32> {
        dpi_aware();
        shell::Shell::new(self.integrity).app_pid(app)
    }

    fn picture_window(&mut self, handle: u32) -> Result<Rgb, ProviderError> {
        dpi_aware();
        let shell = shell::Shell::new(self.integrity);
        let window = shell::handle(handle);
        capture::picture(window, |child| shell.belongs(child, window))
    }

    fn window_target(&self, window: &WindowId) -> Option<Target> {
        dpi_aware();
        shell::Shell::new(self.integrity).window_target(window)
    }

    fn keyboard_focus(&self) -> Option<Target> {
        dpi_aware();
        shell::Shell::new(self.integrity).keyboard_focus()
    }

    fn window_at(&self, at: OsPoint) -> Option<Target> {
        dpi_aware();
        shell::Shell::new(self.integrity).window_at(at)
    }

    fn wheel_follows_pointer(&self) -> bool {
        let mut routing = 0u32;
        // SAFETY: for SPI_GETMOUSEWHEELROUTING the pointer is a writable DWORD.
        let asked = unsafe {
            SystemParametersInfoW(
                SPI_GETMOUSEWHEELROUTING,
                0,
                Some((std::ptr::addr_of_mut!(routing)).cast()),
                SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
            )
        };
        // When it cannot be told, the focused window is checked as well.
        asked.is_ok() && routing == MOUSEWHEEL_ROUTING_MOUSE_POS
    }

    fn focus_report(&self) -> FocusReport {
        password::report()
    }

    fn focus_report_unless(
        &mut self,
        give_up: &dyn Fn() -> bool,
    ) -> Result<FocusReport, Unanswered> {
        click_asker().ask(|_| password::report(), give_up)
    }

    fn keeps_focus(&self, vk: u16) -> bool {
        password::keeps_focus(vk)
    }

    fn password_at(&self, at: OsPoint) -> Option<bool> {
        dpi_aware();
        password::at(at)
    }

    fn password_at_unless(
        &mut self,
        at: OsPoint,
        give_up: &dyn Fn() -> bool,
    ) -> Result<Option<bool>, Unanswered> {
        click_asker().ask(
            move |_| {
                // The helper thread is given physical coordinates too.
                dpi_aware();
                password::at(at)
            },
            give_up,
        )
    }

    fn now_ms(&self) -> u64 {
        static STARTED: OnceLock<Instant> = OnceLock::new();
        let elapsed = STARTED.get_or_init(Instant::now).elapsed();
        u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
    }

    fn cursor(&self) -> Option<OsPoint> {
        dpi_aware();
        let mut p = POINT::default();
        // SAFETY: `p` is a valid, writable POINT for the call.
        unsafe { GetCursorPos(&mut p) }.ok()?;
        Some(OsPoint {
            x: f64::from(p.x),
            y: f64::from(p.y),
        })
    }

    fn takeover_support(&self) -> TakeoverSupport {
        self.takeover.support()
    }

    fn seconds_since_human_input(&self) -> Option<f64> {
        self.takeover.seconds_since_human_input()
    }

    fn human_input_mark(&self) -> Option<u64> {
        // Asking the keeper first checks the hooks still see input, and starts them again
        // when they do not, which changes the mark.
        match self.takeover.support() {
            TakeoverSupport::Reliable => Some(self.marks.load(Ordering::SeqCst)),
            TakeoverSupport::BestEffort | TakeoverSupport::None => None,
        }
    }

    fn capture(&mut self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError> {
        dpi_aware();
        capture::capture(request, &displays())
    }

    fn send(&mut self, event: &InputEvent) -> Result<(), ProviderError> {
        if self.lane {
            return Err(ProviderError::UnsupportedAction);
        }
        dpi_aware();
        // Noted before it is sent, so the stop hotkey cannot miss a press in flight.
        let press = matches!(
            event,
            InputEvent::KeyDown { .. } | InputEvent::MouseDown { .. }
        );
        // Returns who is to be told, when what is held changed.
        let note = || {
            let mut held = Held::lock(&self.held);
            let before = held.input.clone();
            held.input.note(event);
            let guard = held.guard.clone().filter(|_| held.input != before);
            (guard, held.releases)
        };
        if press {
            let (guard, releases) = note();
            // And the guard told first, so it cannot miss the press if this process is
            // killed. The wait holds no lock, and a guard that takes nothing gets no
            // press sent behind it.
            if guard.is_some_and(|g| !g.tell_and_wait(GUARD_WAIT)) {
                return Err(ProviderError::UnsupportedEnvironment);
            }
            // A stop that released everything meanwhile would be followed by this press.
            if Held::lock(&self.held).releases != releases {
                return Err(ProviderError::TargetGone);
            }
            input::send(event, self.tag)?;
        } else {
            input::send(event, self.tag)?;
            if let (Some(guard), _) = note() {
                guard.tell();
            }
        }
        #[cfg(feature = "selftest")]
        if let Some(observer) = &self.observer {
            observer(event);
        }
        Ok(())
    }

    fn clipboard_text(&self) -> Result<Option<String>, ProviderError> {
        clipboard::read()
    }

    fn set_clipboard_text(&mut self, text: &str) -> Result<(), ProviderError> {
        clipboard::write(text)
    }

    fn open_app(&mut self, app: &AppId) -> Result<(), ProviderError> {
        process::open_app(app)
    }

    fn raise_window(&mut self, window: &WindowId) -> Result<(), ProviderError> {
        dpi_aware();
        shell::raise(window, self.tag)
    }

    fn sleep_ms(&mut self, ms: u64) {
        std::thread::sleep(Duration::from_millis(ms));
    }

    fn automation_available(&self) -> bool {
        elements::available()
    }

    fn os_version(&self) -> (Option<String>, Option<String>) {
        process::os_version()
    }

    fn window_control(&self, window: &WindowId) -> Option<Control> {
        dpi_aware();
        let (handle, pid, _) = parse_window_id(window)?;
        elements::control_of(shell::handle(handle), window).filter(|c| c.pid == pid)
    }

    fn controls(&self, window: &WindowId) -> (Vec<Control>, bool) {
        dpi_aware();
        match parse_window_id(window) {
            Some((handle, ..)) => elements::children(shell::handle(handle), window),
            None => (Vec::new(), false),
        }
    }

    fn control(&self, handle: u32) -> Option<Control> {
        dpi_aware();
        let window = shell::handle(handle);
        let root = elements::root_of(window)?;
        // The id `windows.list` gives the window it is in now.
        let top = shell::Shell::new(self.integrity).listed_id(root)?;
        elements::control_of(window, &top)
    }

    fn describe(&self, control: &Control) -> Option<ControlDetails> {
        elements::describe(shell::handle(control.handle))
    }

    fn masks_text(&self, control: &Control) -> bool {
        elements::masks_text(shell::handle(control.handle))
    }

    fn text(&self, control: &Control, max_units: usize) -> Option<String> {
        elements::text(shell::handle(control.handle), max_units)
    }

    fn operable(&self, control: &Control) -> bool {
        elements::operable(shell::handle(control.handle))
    }

    fn press(&mut self, control: &Control, how: Press) -> Result<(), ProviderError> {
        elements::press(shell::handle(control.handle), how)
    }

    fn set_value(&mut self, control: &Control, value: &str) -> Result<(), ProviderError> {
        elements::set_value(shell::handle(control.handle), value)
    }

    fn element_backend(&self) -> Option<ElementBackend<Self>> {
        let takeover = Arc::clone(&self.takeover);
        let marks = Arc::clone(&self.marks);
        let activity = Arc::clone(&self.activity);
        let hotkeys = Arc::clone(&self.hotkeys);
        let own = self.own.clone();
        let (tag, integrity, elevated_by_uac) = (self.tag, self.integrity, self.elevated_by_uac);
        Some(Box::new(move || {
            dpi_aware();
            Some(System {
                takeover: Arc::clone(&takeover),
                marks: Arc::clone(&marks),
                activity: Arc::clone(&activity),
                // It sends nothing, so it holds nothing to release.
                held: Arc::default(),
                hotkeys: Arc::clone(&hotkeys),
                tag,
                own: own.clone(),
                integrity,
                elevated_by_uac,
                lane: true,
                #[cfg(feature = "selftest")]
                observer: None,
            })
        }))
    }

    fn person_recent(&self, within_ms: u64) -> Option<PersonRecent> {
        // Without a running watch their input cannot be placed.
        if self.takeover.support() != TakeoverSupport::Reliable {
            return None;
        }
        let (fronts, mouse) = self
            .activity
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .within(Duration::from_millis(within_ms), Instant::now());
        dpi_aware();
        let shell = shell::Shell::new(self.integrity);
        Some(PersonRecent {
            apps: fronts.into_iter().filter_map(|p| shell.app_of(p)).collect(),
            mouse,
        })
    }
}
