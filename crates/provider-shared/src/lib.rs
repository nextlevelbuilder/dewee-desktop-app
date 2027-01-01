//! Desktop provider logic shared by the OS providers, with no OS call: where input may land
//! under a command's `FocusConstraint` (the window under the point, the window with keyboard
//! focus), how a capture maps to the session's pixels, the order of a drag, the id of
//! an app that has no stable id of its own, keeping the watch for the person's input
//! running, telling whether they take over while an action runs, and asking a question that
//! a stop need not wait for.

use dewee_desktop_control::{
    AppId, Bounds, CaptureTarget, CaptureTransform, DisplayInfo, FocusConstraint, OsPoint,
    PixelPoint, ProviderError, Region, WindowId, WindowInfo,
};

mod answer;
mod drag;
#[cfg(test)]
mod tests;
mod watch;

pub use answer::{Asker, Unanswered};
pub use drag::{drag, drag_path, on_a_display, Drag, DRAG_STEPS};
pub use watch::{ActionWatch, InputLog, InputSeen, InputWatch, Keeper};

/// The processes whose windows no agent input may reach: this broker and the Dewee
/// Desktop app that started it, which shows the consent and approval dialogs. An agent
/// that could click or type into them could approve its own requests, so a pointer event
/// over one of their windows, and a key event while one of them has keyboard focus, is
/// refused [`ProviderError::OwnWindow`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnProcesses {
    pids: Vec<i32>,
}

impl OwnProcesses {
    /// This process and its parent, the app that started the broker.
    pub fn of_this_process() -> Self {
        let mut pids = Vec::with_capacity(2);
        pids.extend(i32::try_from(std::process::id()).ok());
        #[cfg(unix)]
        pids.extend(i32::try_from(std::os::unix::process::parent_id()).ok());
        Self::new(&pids)
    }

    /// Exactly these processes. Ids of 1 or below (no process, or the init process a
    /// broker whose app has ended is handed to) are left out.
    pub fn new(pids: &[i32]) -> Self {
        Self {
            pids: pids.iter().copied().filter(|p| *p > 1).collect(),
        }
    }

    /// True when `pid` is one of them.
    pub fn contains(&self, pid: i32) -> bool {
        self.pids.contains(&pid)
    }
}

/// One window of the full on-screen stack, any layer: app windows, panels, menus, the
/// Dock, overlays and the system's own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StackedWindow {
    /// Its id.
    pub id: WindowId,
    /// The app owning it, or `None` when its owner cannot be identified as an app.
    pub app: Option<AppId>,
    /// Bounds in global points.
    pub bounds: Bounds,
}

/// Where keyboard input goes now: the frontmost app, and its focused window when that is
/// one the window server lists (a panel or sheet with focus may not be).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyboardFocus {
    /// The app with keyboard focus.
    pub app: AppId,
    /// Its focused window, or `None` when it has none or the window cannot be named.
    pub window: Option<WindowId>,
}

/// What to capture, in the OS's own ids.
#[derive(Debug, Clone, PartialEq)]
pub enum CaptureSource {
    /// One display.
    Display(u32),
    /// One window, on its own.
    Window(u32),
    /// Every display, composed into one image at one pixel per point. Each display with its
    /// bounds in global points.
    Screen(Vec<(u32, OsRect)>),
}

/// A rectangle in points.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct OsRect {
    /// Left.
    pub x: f64,
    /// Top.
    pub y: f64,
    /// Width.
    pub width: f64,
    /// Height.
    pub height: f64,
}

/// A capture worked out from the desktop: what to ask the OS for, and how its pixels map.
#[derive(Debug, Clone, PartialEq)]
pub struct CapturePlan {
    /// What to ask the OS for.
    pub source: CaptureSource,
    /// The part of `source` to show, in points: relative to the display or window, global
    /// for the whole screen.
    pub rect: OsRect,
    /// How the image's pixels map to points.
    pub transform: CaptureTransform,
}

/// Works out a capture the way the session's transform expects: a display or window at its
/// display's scale, the whole screen at one pixel per point; a region in the target's
/// full-resolution pixels; then scaled down to `max_width`.
pub fn plan_capture(
    displays: &[DisplayInfo],
    windows: &[WindowInfo],
    target: &CaptureTarget,
    region: Option<Region>,
    max_width: Option<u32>,
) -> Result<CapturePlan, ProviderError> {
    let (source, display, area, scale) = match target {
        CaptureTarget::Screen => {
            let area = union(displays).ok_or(ProviderError::TargetGone)?;
            let parts = displays
                .iter()
                .map(|d| Ok((os_id(d.id.as_str())?, rect(d.bounds))))
                .collect::<Result<Vec<_>, ProviderError>>()?;
            (CaptureSource::Screen(parts), None, area, 1.0)
        }
        CaptureTarget::Display(id) => {
            let d = displays
                .iter()
                .find(|d| d.id == *id)
                .ok_or(ProviderError::TargetGone)?;
            let source = CaptureSource::Display(os_id(id.as_str())?);
            (source, Some(d.id.clone()), d.bounds, d.scale_factor)
        }
        CaptureTarget::Window(id) => {
            let w = windows
                .iter()
                .find(|w| w.id == *id)
                .ok_or(ProviderError::TargetGone)?;
            let d = displays
                .iter()
                .find(|d| d.id == w.display)
                .ok_or(ProviderError::TargetGone)?;
            let source = CaptureSource::Window(os_id(id.as_str())?);
            (source, Some(d.id.clone()), w.bounds, d.scale_factor)
        }
    };
    if !(scale.is_finite() && scale > 0.0) {
        return Err(ProviderError::TargetGone);
    }
    let full_w = px(area.width, scale);
    let full_h = px(area.height, scale);
    // The part shown, in the target's full-resolution pixels.
    let (x, y, w, h) = match region {
        None => (0, 0, full_w, full_h),
        Some(r) => {
            let fits = r.x >= 0
                && r.y >= 0
                && r.x + r.width <= i64::from(full_w)
                && r.y + r.height <= i64::from(full_h);
            let (Ok(rx), Ok(ry), Ok(rw), Ok(rh), true) = (
                u32::try_from(r.x),
                u32::try_from(r.y),
                u32::try_from(r.width),
                u32::try_from(r.height),
                fits,
            ) else {
                return Err(ProviderError::TargetGone);
            };
            (rx, ry, rw, rh)
        }
    };
    if w == 0 || h == 0 {
        return Err(ProviderError::TargetGone);
    }
    // Relative to the display or window, in points; global for the whole screen.
    let mut rect = OsRect {
        x: f64::from(x) / scale,
        y: f64::from(y) / scale,
        width: f64::from(w) / scale,
        height: f64::from(h) / scale,
    };
    let origin_x = area.x as f64 + rect.x;
    let origin_y = area.y as f64 + rect.y;
    if matches!(target, CaptureTarget::Screen) {
        rect.x = origin_x;
        rect.y = origin_y;
    }
    let mut transform = CaptureTransform {
        display,
        origin_x,
        origin_y,
        scale,
        width: w,
        height: h,
    };
    if let Some(max) = max_width.filter(|max| *max > 0) {
        if transform.width > max {
            let k = f64::from(max) / f64::from(transform.width);
            transform.scale *= k;
            transform.height = ((f64::from(transform.height) * k).round() as u32).max(1);
            transform.width = max;
        }
    }
    Ok(CapturePlan {
        source,
        rect,
        transform,
    })
}

fn px(points: u32, scale: f64) -> u32 {
    (f64::from(points) * scale).round() as u32
}

fn rect(b: Bounds) -> OsRect {
    OsRect {
        x: b.x as f64,
        y: b.y as f64,
        width: f64::from(b.width),
        height: f64::from(b.height),
    }
}

/// The bounds covering every display.
fn union(displays: &[DisplayInfo]) -> Option<Bounds> {
    let x0 = displays.iter().map(|d| d.bounds.x).min()?;
    let y0 = displays.iter().map(|d| d.bounds.y).min()?;
    let x1 = displays
        .iter()
        .map(|d| d.bounds.x + i64::from(d.bounds.width))
        .max()?;
    let y1 = displays
        .iter()
        .map(|d| d.bounds.y + i64::from(d.bounds.height))
        .max()?;
    Some(Bounds {
        x: x0,
        y: y0,
        width: u32::try_from(x1 - x0).ok()?,
        height: u32::try_from(y1 - y0).ok()?,
    })
}

/// The topmost window of `stack` (frontmost first) containing `at`; a window's bounds
/// include its left and top edges, not its right and bottom ones.
pub fn topmost_at(stack: &[StackedWindow], at: OsPoint) -> Option<&StackedWindow> {
    stack.iter().find(|w| {
        let b = w.bounds;
        let (x0, y0) = (b.x as f64, b.y as f64);
        at.x >= x0
            && at.y >= y0
            && at.x < x0 + f64::from(b.width)
            && at.y < y0 + f64::from(b.height)
    })
}

/// True when key input may go to `to` under `focus`: the constrained window itself, or any
/// window of the constrained app (a panel or sheet included).
pub fn keys_allowed(focus: &FocusConstraint, to: &KeyboardFocus) -> bool {
    match focus {
        FocusConstraint::Device => true,
        FocusConstraint::Window(id) => to.window.as_ref() == Some(id),
        FocusConstraint::App(app) => to.app == *app,
        FocusConstraint::Except(_) => !focus.excludes(&to.app),
    }
}

/// True when pointer input may land on `hit` under `focus`: the constrained window, or a
/// window of the constrained app. Nothing, or a window whose owner is unknown, is allowed
/// only on the whole computer.
pub fn hit_allowed(focus: &FocusConstraint, hit: Option<&StackedWindow>) -> bool {
    match (focus, hit) {
        (FocusConstraint::Device, _) => true,
        (FocusConstraint::Window(id), Some(w)) => w.id == *id && w.app.is_some(),
        (FocusConstraint::App(app), Some(w)) => w.app.as_ref() == Some(app),
        (FocusConstraint::Except(_), Some(w)) => w.app.as_ref().is_some_and(|a| !focus.excludes(a)),
        (_, None) => false,
    }
}

/// The OS id behind a display or window id, in decimal (on macOS, the `CGDirectDisplayID`
/// or `CGWindowID`).
fn os_id(id: &str) -> Result<u32, ProviderError> {
    id.parse().map_err(|_| ProviderError::TargetGone)
}

/// The cursor in a capture's pixels, when it lies inside the image.
pub fn cursor_pixel(t: &CaptureTransform, c: OsPoint) -> Option<PixelPoint> {
    let x = ((c.x - t.origin_x) * t.scale).floor();
    let y = ((c.y - t.origin_y) * t.scale).floor();
    let inside = x >= 0.0 && y >= 0.0 && x < f64::from(t.width) && y < f64::from(t.height);
    inside.then_some(PixelPoint {
        x: x as i64,
        y: y as i64,
    })
}

/// The id of a running app: its bundle id, or [`unbundled_app_id`] when it has none, when
/// the bundle id is not a valid contract app id, or when it starts with `pid.` (in any
/// case), so that no bundle id can pass for, or collide with, a generated id.
/// `started_at_secs` gives the process's start time, asked only for a generated id; with
/// none, the app has no id.
pub fn app_id(
    bundle: Option<&str>,
    pid: i32,
    started_at_secs: impl FnOnce() -> Option<u64>,
) -> Option<AppId> {
    let generated_prefix = |b: &str| b.get(..4).is_some_and(|p| p.eq_ignore_ascii_case("pid."));
    match bundle
        .filter(|b| !generated_prefix(b))
        .and_then(|b| AppId::new(b).ok())
    {
        Some(id) => Some(id),
        None if pid > 0 => unbundled_app_id(pid, started_at_secs()?),
        None => None,
    }
}

/// True when `app` is a generated id, which names a process, not an installed app.
pub fn is_unbundled(app: &AppId) -> bool {
    app.as_str().starts_with("pid.")
}

/// The id an app with no bundle id gets: `pid.<pid>.<launch time in Unix seconds>`. It is
/// valid only while that process lives. A later process that reuses the pid was launched
/// later, so it gets another id and inherits no grant made for this one.
pub fn unbundled_app_id(pid: i32, launched_at_secs: u64) -> Option<AppId> {
    AppId::new(format!("pid.{pid}.{launched_at_secs}")).ok()
}
