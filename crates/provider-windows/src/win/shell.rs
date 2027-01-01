//! The window manager: listing app windows, telling which window has focus or lies under a
//! point, noticing permission prompts and bringing a window forward.

use super::{input, monitor, process};
use crate::backend::{InputEvent, Target};
use crate::state::{parse_window_id, webview_host, window_id};
use dewee_desktop_control::{AppId, AppInfo, Bounds, OsPoint, ProviderError, WindowId, WindowInfo};
use dewee_provider_shared::{app_id, is_unbundled};
use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::c_void;
use std::time::Duration;
use windows::Win32::Foundation::{HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::Graphics::Gdi::{
    MonitorFromWindow, MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTONULL,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, EnumWindows, GetAncestor, GetClassNameW, GetForegroundWindow, GetWindowLongW,
    GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
    SetForegroundWindow, ShowWindow, WindowFromPoint, GA_ROOT, GA_ROOTOWNER, GWL_EXSTYLE,
    SW_RESTORE, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
};

/// Processes whose windows are UAC, credential or sign-in prompts. Input is never sent
/// while one is on screen. A UAC prompt normally takes a secure desktop of its own, which
/// is refused without this list; the list covers prompts shown on the person's desktop.
const PROMPT_OWNERS: &[&str] = &[
    "consent.exe",
    "credentialuibroker.exe",
    "logonui.exe",
    "lockapp.exe",
];

/// Window classes of the desktop and taskbar, which are no app's window.
const SHELL_CLASSES: &[&str] = &[
    "Progman",
    "WorkerW",
    "Shell_TrayWnd",
    "Shell_SecondaryTrayWnd",
];

/// An unassigned virtual key: pressing it does nothing in any app.
const NO_KEY: u16 = 0xE8;

/// A window handle as a number. Windows keeps handles within 32 bits.
pub(super) fn number(window: HWND) -> u32 {
    window.0 as usize as u32
}

/// The handle a number names, sign-extended as Windows defines.
pub(super) fn handle(number: u32) -> HWND {
    HWND(number as i32 as isize as *mut c_void)
}

unsafe extern "system" fn collect(window: HWND, data: LPARAM) -> windows::core::BOOL {
    // SAFETY: `data` is the Vec the enumeration was given, alive and not otherwise borrowed
    // while the enumeration calls this on the same thread.
    let list = unsafe { &mut *(data.0 as *mut Vec<HWND>) };
    list.push(window);
    true.into()
}

/// Every top-level window, frontmost first.
pub(super) fn top_level() -> Vec<HWND> {
    let mut list: Vec<HWND> = Vec::new();
    // SAFETY: the callback matches WNDENUMPROC and only pushes to the Vec `data` points to.
    let _ = unsafe { EnumWindows(Some(collect), LPARAM(std::ptr::addr_of_mut!(list) as isize)) };
    list
}

pub(super) fn children(window: HWND) -> Vec<HWND> {
    let mut list: Vec<HWND> = Vec::new();
    // SAFETY: as in `top_level`.
    let _ = unsafe {
        EnumChildWindows(
            Some(window),
            Some(collect),
            LPARAM(std::ptr::addr_of_mut!(list) as isize),
        )
    };
    list
}

pub(super) fn process_of(window: HWND) -> Option<i32> {
    let mut pid = 0u32;
    // SAFETY: `pid` is writable; a window that is gone leaves it 0.
    unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) };
    i32::try_from(pid).ok().filter(|p| *p > 0)
}

pub(super) fn class_of(window: HWND) -> String {
    let mut name = [0u16; 256];
    // SAFETY: the call writes at most the slice's length.
    let n = unsafe { GetClassNameW(window, &mut name) };
    String::from_utf16_lossy(&name[..usize::try_from(n).unwrap_or(0)])
}

fn title_of(window: HWND) -> String {
    let mut title = [0u16; 512];
    // SAFETY: the call writes at most the slice's length. For another process's window it
    // reads the title Windows keeps, without sending the window a message.
    let n = unsafe { GetWindowTextW(window, &mut title) };
    String::from_utf16_lossy(&title[..usize::try_from(n).unwrap_or(0)])
}

fn attribute<T: Default>(
    window: HWND,
    which: windows::Win32::Graphics::Dwm::DWMWINDOWATTRIBUTE,
) -> Option<T> {
    let mut value = T::default();
    // SAFETY: each caller names the type the attribute holds, and the size passed is its.
    unsafe {
        DwmGetWindowAttribute(
            window,
            which,
            (std::ptr::addr_of_mut!(value)).cast(),
            std::mem::size_of::<T>() as u32,
        )
    }
    .ok()?;
    Some(value)
}

/// The window's visible frame, without the invisible resize borders around it.
pub(super) fn frame_of(window: HWND) -> Option<RECT> {
    attribute::<RECT>(window, DWMWA_EXTENDED_FRAME_BOUNDS).or_else(|| {
        let mut rect = RECT::default();
        // SAFETY: `rect` is writable.
        unsafe { GetWindowRect(window, &mut rect) }.ok()?;
        Some(rect)
    })
}

/// Visible to the person: shown, not cloaked (another virtual desktop, a suspended app)
/// and with an area.
fn on_screen(window: HWND) -> bool {
    // SAFETY: a query that accepts any handle value.
    let visible = unsafe { IsWindowVisible(window) }.as_bool();
    visible
        && attribute::<u32>(window, DWMWA_CLOAKED).unwrap_or(0) == 0
        && frame_of(window).is_some_and(|r| r.right > r.left && r.bottom > r.top)
}

/// A window `windows.list` reports: one the person would see in the task switcher.
fn listed(window: HWND) -> bool {
    // SAFETY: a query that accepts any handle value.
    let style = unsafe { GetWindowLongW(window, GWL_EXSTYLE) } as u32;
    let tool = style & WS_EX_TOOLWINDOW.0 != 0 && style & WS_EX_APPWINDOW.0 == 0;
    on_screen(window)
        && !tool
        && !title_of(window).is_empty()
        && !SHELL_CLASSES.contains(&class_of(window).as_str())
}

/// The process whose app the window shows. A packaged app is drawn in a frame window of
/// the frame host's process, with its own window as a child.
fn app_process(window: HWND) -> Option<i32> {
    let own = process_of(window)?;
    if class_of(window) == "ApplicationFrameWindow" {
        let hosted = children(window)
            .into_iter()
            .filter_map(process_of)
            .find(|pid| *pid != own);
        if let Some(pid) = hosted {
            return Some(pid);
        }
    }
    Some(own)
}

/// One look at the desktop: the processes read once, with each one's app id.
pub(super) struct Shell {
    processes: HashMap<i32, (i32, String)>,
    ids: RefCell<HashMap<i32, Option<(AppId, u64)>>>,
    integrity: Option<u32>,
}

impl Shell {
    pub(super) fn new(integrity: Option<u32>) -> Self {
        Self {
            processes: process::snapshot(),
            ids: RefCell::default(),
            integrity,
        }
    }

    /// The app id of process `pid` (its executable's name) and its start time.
    fn identity(&self, pid: i32) -> Option<(AppId, u64)> {
        self.ids
            .borrow_mut()
            .entry(pid)
            .or_insert_with(|| {
                let name = self.processes.get(&pid).map(|(_, name)| name.as_str());
                let started = process::started_secs(pid);
                let app = app_id(name, pid, || started)?;
                Some((app, started.unwrap_or(0)))
            })
            .clone()
    }

    /// The listed window a top-level window is, with its app.
    fn info(&self, window: HWND, focused: Option<HWND>) -> Option<WindowInfo> {
        if !listed(window) {
            return None;
        }
        let pid = app_process(window)?;
        let (app, started) = self.identity(pid)?;
        // SAFETY: a query that accepts any handle value.
        let minimized = unsafe { IsIconic(window) }.as_bool();
        let r = frame_of(window)?;
        // SAFETY: returns the nearest monitor for any handle value.
        let screen = unsafe { MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST) };
        Some(WindowInfo {
            id: window_id(number(window), pid, started)?,
            app,
            title: title_of(window),
            bounds: Bounds {
                x: i64::from(r.left),
                y: i64::from(r.top),
                width: u32::try_from(r.right - r.left).ok()?,
                height: u32::try_from(r.bottom - r.top).ok()?,
            },
            display: monitor(screen)?.id,
            focused: focused == Some(window),
            minimized,
        })
    }

    /// Whether `child`, a window inside `window`, is drawn by `window`'s application: by
    /// its process, the frame hosting it, a process it started (such as its web engine) or
    /// another process of the same executable.
    pub(super) fn belongs(&self, child: HWND, window: HWND) -> bool {
        let (Some(app), Some(mut pid)) = (app_process(window), process_of(child)) else {
            return false;
        };
        let name = |pid: i32| self.processes.get(&pid).map(|(_, name)| name.as_str());
        if pid == app || process_of(window) == Some(pid) {
            return true;
        }
        if name(pid).is_some() && name(pid) == name(app) {
            return true;
        }
        for _ in 0..16 {
            let Some(parent) = self.processes.get(&pid).map(|(parent, _)| *parent) else {
                return false;
            };
            // A parent id outlives its process and may name a later one: that one started
            // after its supposed child.
            let older = process::started_secs(parent)
                .zip(process::started_secs(pid))
                .is_some_and(|(parent, child)| parent <= child);
            if !older {
                return false;
            }
            if parent == app {
                return true;
            }
            pid = parent;
        }
        false
    }

    /// The app of process `pid`.
    pub(super) fn app_of(&self, pid: i32) -> Option<AppId> {
        self.identity(pid).map(|(app, _)| app)
    }

    /// The id `windows.list` gives a top-level window, when it lists it.
    pub(super) fn listed_id(&self, window: HWND) -> Option<WindowId> {
        self.info(window, None).map(|w| w.id)
    }

    pub(super) fn windows(&self) -> Vec<WindowInfo> {
        // SAFETY: a query with no arguments and no precondition.
        let front = unsafe { GetForegroundWindow() };
        top_level()
            .into_iter()
            .filter_map(|w| self.info(w, Some(front)))
            .collect()
    }

    /// The apps with any window drawn on a monitor, tool windows and untitled popups
    /// included. The shell's desktop and taskbar are not an application's content.
    pub(super) fn drawn_apps(&self) -> Vec<AppId> {
        top_level()
            .into_iter()
            .filter(|w| on_screen(*w) && !SHELL_CLASSES.contains(&class_of(*w).as_str()))
            .filter(|w| {
                // SAFETY: queries that accept any handle value.
                unsafe {
                    !IsIconic(*w).as_bool()
                        && !MonitorFromWindow(*w, MONITOR_DEFAULTTONULL).is_invalid()
                }
            })
            .filter_map(app_process)
            .filter_map(|pid| self.identity(pid).map(|(app, _)| app))
            .collect()
    }

    pub(super) fn apps(&self) -> Vec<AppInfo> {
        let mut apps: Vec<AppInfo> = Vec::new();
        for w in self.windows() {
            if let Some(app) = apps.iter_mut().find(|a| a.id == w.app) {
                app.focused |= w.focused;
                continue;
            }
            let name = w.app.as_str().trim_end_matches(".exe").to_owned();
            apps.push(AppInfo {
                id: w.app,
                name,
                running: true,
                focused: w.focused,
            });
        }
        apps
    }

    pub(super) fn app_pid(&self, app: &AppId) -> Option<i32> {
        if let Some(w) = self.windows().into_iter().find(|w| w.app == *app) {
            return parse_window_id(&w.id).map(|(_, pid, _)| pid);
        }
        // A running app with no window: named by its executable, or by a generated id.
        self.processes
            .iter()
            .find(|(pid, (_, name))| {
                if is_unbundled(app) {
                    self.identity(**pid).is_some_and(|(id, _)| id == *app)
                } else {
                    name == app.as_str()
                }
            })
            .map(|(pid, _)| *pid)
    }

    /// The window input into `window` (or a child of it) reaches.
    fn target(&self, window: HWND) -> Option<Target> {
        // SAFETY: GetAncestor accepts any handle value and returns null for a bad one.
        let (root, owner) = unsafe {
            (
                GetAncestor(window, GA_ROOT),
                GetAncestor(window, GA_ROOTOWNER),
            )
        };
        if root.is_invalid() {
            return None;
        }
        let pid = app_process(root)?;
        // The app, the frame around it and whatever child was hit: none may be elevated.
        let elevated = [Some(pid), process_of(root), process_of(window)]
            .into_iter()
            .flatten()
            .any(|p| process::above(p, self.integrity));
        let owner_pid = if owner.is_invalid() {
            pid
        } else {
            app_process(owner)?
        };
        let owner_pid = webview_host(&self.processes, owner_pid).unwrap_or(owner_pid);
        let identity = self.identity(pid);
        let id = identity
            .as_ref()
            .filter(|_| listed(root))
            .and_then(|(_, started)| window_id(number(root), pid, *started));
        Some(Target {
            pid,
            owner_pid,
            app: identity.map(|(app, _)| app),
            window: id,
            elevated,
        })
    }

    pub(super) fn window_target(&self, id: &WindowId) -> Option<Target> {
        let (window, pid, _) = parse_window_id(id)?;
        let target = self.target(handle(window))?;
        (target.pid == pid && target.window.as_ref() == Some(id)).then_some(target)
    }

    pub(super) fn keyboard_focus(&self) -> Option<Target> {
        // SAFETY: a query with no arguments and no precondition.
        let front = unsafe { GetForegroundWindow() };
        if front.is_invalid() {
            return None;
        }
        self.target(front)
    }

    pub(super) fn window_at(&self, at: OsPoint) -> Option<Target> {
        let point = POINT {
            x: at.x.floor() as i32,
            y: at.y.floor() as i32,
        };
        // SAFETY: a query on plain values. It skips hidden, disabled and click-through
        // windows, which do not receive the pointer.
        let window = unsafe { WindowFromPoint(point) };
        if window.is_invalid() {
            return None;
        }
        self.target(window)
    }
}

/// True when a prompt window is visible.
pub(super) fn prompt_on_screen() -> bool {
    let processes = process::snapshot();
    top_level().into_iter().filter(|w| on_screen(*w)).any(|w| {
        process_of(w)
            .and_then(|pid| processes.get(&pid))
            .is_some_and(|(_, name)| PROMPT_OWNERS.contains(&name.as_str()))
    })
}

fn is_front(window: HWND) -> bool {
    // The change of foreground is not instant.
    (0..25).any(|_| {
        // SAFETY: a query with no arguments and no precondition.
        let front = unsafe { GetForegroundWindow() } == window;
        if !front {
            std::thread::sleep(Duration::from_millis(20));
        }
        front
    })
}

/// Brings the window `id` names to the front, restoring it when minimised.
pub(super) fn raise(id: &WindowId, tag: usize) -> Result<(), ProviderError> {
    let (window, pid, _) = parse_window_id(id).ok_or(ProviderError::TargetGone)?;
    let window = handle(window);
    if app_process(window) != Some(pid) {
        return Err(ProviderError::TargetGone);
    }
    // SAFETY: both accept any handle value.
    unsafe {
        if IsIconic(window).as_bool() {
            let _ = ShowWindow(window, SW_RESTORE);
        }
        let _ = SetForegroundWindow(window);
    }
    // SAFETY: a query with no arguments and no precondition.
    if unsafe { GetForegroundWindow() } != window {
        // Windows lets the process that sent the last input change the foreground.
        let (vk, extended) = (NO_KEY, false);
        input::send(&InputEvent::KeyDown { vk, extended }, tag)?;
        input::send(&InputEvent::KeyUp { vk, extended }, tag)?;
        // SAFETY: accepts any handle value.
        let _ = unsafe { SetForegroundWindow(window) };
    }
    if is_front(window) {
        Ok(())
    } else {
        // It may have been restored, or flash in the taskbar.
        Err(ProviderError::FailedAfterStart)
    }
}
