//! The macOS provider's logic, over a [`Backend`]: what each action sends, where its input
//! may land, what it needs first, and what it must release. Nothing here calls the OS.

use crate::backend::{
    Backend, CaptureRequest, CaptureSource, Flags, InputEvent, KeyboardFocus, MouseButton, OsRect,
    StackedWindow, MAX_UNICODE_UNITS,
};
use crate::keys;
use dewee_desktop_control::{
    ActionOutput, AppId, Bounds, Button, CaptureTarget, CaptureTransform, DesktopAction,
    DesktopProvider, DisplayInfo, FocusConstraint, Frame, ImageFormat, Key, Modifier, OsPoint,
    Permission, PixelPoint, ProviderError, ProviderInfo, Region, TakeoverSupport, WindowInfo,
};
use dewee_device_broker::{LaneState, Resolved, StopLane, TargetState};
use dewee_device_protocol::TargetId;
use std::collections::hash_map::DefaultHasher;
use std::collections::BTreeMap;
use std::hash::{Hash, Hasher};
use std::sync::Arc;

/// The provider's name, as the broker reports it on attach.
pub const PROVIDER_NAME: &str = "macos-native";

/// Steps of a drag between its two ends.
const DRAG_STEPS: u32 = 10;
/// Pause between two steps of a drag, so apps see a movement.
const DRAG_STEP_MS: u64 = 8;
/// Longest single sleep of `observe.wait`, so a stop ends it early.
const WAIT_SLICE_MS: u64 = 50;

/// The macOS provider: ScreenCaptureKit captures, CGEvent input from a private event
/// source, AX window focus. Reach it only through `ControlSession`.
///
/// Input lands only where the command's [`FocusConstraint`] allows: the focused window is
/// checked before every key event, modifier and typed chunk, and the window under the point
/// before every pointer event. Under a `window:` or `app:` constraint, events are also
/// posted to that app's process only, so a focus change between the check and the event
/// cannot carry them elsewhere; only a whole-computer constraint posts to the session.
///
/// A stop of the lane given to [`MacProvider::interrupt_on`] ends an action between two
/// events. The stop hotkey is delivered by the main thread's event loop, so the session
/// must run the provider on another thread: input and waits on the main thread are refused
/// as `unsupported_environment`. Whatever ends an action, every key and button this provider
/// pressed is released.
#[derive(Debug)]
pub struct MacProvider<B: Backend> {
    backend: B,
    /// Keys pressed and not yet released, with the process they were posted to.
    held_keys: BTreeMap<u16, Option<i32>>,
    /// Buttons pressed and not yet released, with the process they were posted to.
    held_buttons: BTreeMap<MouseButton, Option<i32>>,
    interrupt: Option<Arc<StopLane>>,
}

/// Where an action stands: before any input was sent, a refusal means nothing happened.
struct Progress {
    started: bool,
    /// The process every event of the action is posted to; `None` posts to the session.
    to: Option<i32>,
}

impl Progress {
    fn fail(&self) -> ProviderError {
        if self.started {
            ProviderError::FailedAfterStart
        } else {
            ProviderError::TargetGone
        }
    }
}

impl<B: Backend> MacProvider<B> {
    /// A provider over `backend`.
    pub fn new(backend: B) -> Self {
        Self {
            backend,
            held_keys: BTreeMap::new(),
            held_buttons: BTreeMap::new(),
            interrupt: None,
        }
    }

    /// Ends an action between two input events once `lane` is no longer running, for
    /// example when the stop hotkey stops the device lane during a long typed text.
    pub fn interrupt_on(mut self, lane: Arc<StopLane>) -> Self {
        self.interrupt = Some(lane);
        self
    }

    /// The backend.
    pub fn backend(&self) -> &B {
        &self.backend
    }

    fn interrupted(&self) -> bool {
        self.interrupt
            .as_ref()
            .is_some_and(|lane| lane.state() != LaneState::Running)
    }

    /// The start of an action under `focus`: nothing sent yet, and the process its events
    /// go to. [`ProviderError::TargetGone`] when the constrained app is not running.
    fn start(&self, focus: &FocusConstraint) -> Result<Progress, ProviderError> {
        let app = match focus {
            FocusConstraint::Device => None,
            FocusConstraint::App(app) => Some(app.clone()),
            FocusConstraint::Window(_) => Some(
                self.constrained_app(focus)
                    .ok_or(ProviderError::TargetGone)?,
            ),
        };
        let to = match app {
            Some(app) => Some(
                self.backend
                    .app_pid(&app)
                    .ok_or(ProviderError::TargetGone)?,
            ),
            None => None,
        };
        Ok(Progress { started: false, to })
    }

    /// Fails the action, releasing everything held first.
    fn abort(&mut self, progress: &Progress) -> ProviderError {
        self.release_all();
        progress.fail()
    }

    /// Before a key event or typed chunk: no stop, and the focused window allowed.
    fn guard_keys(
        &mut self,
        focus: &FocusConstraint,
        progress: &Progress,
    ) -> Result<(), ProviderError> {
        let allowed = match focus {
            FocusConstraint::Device => true,
            _ => self
                .backend
                .keyboard_focus()
                .is_some_and(|f| keys_allowed(focus, &f)),
        };
        if (progress.started && self.interrupted()) || !allowed {
            return Err(self.abort(progress));
        }
        Ok(())
    }

    /// Before a pointer event at `at`: no stop, and the topmost window under it, across
    /// every layer, allowed.
    fn guard_point(
        &mut self,
        focus: &FocusConstraint,
        at: OsPoint,
        progress: &Progress,
    ) -> Result<(), ProviderError> {
        let allowed = match focus {
            FocusConstraint::Device => true,
            _ => self
                .backend
                .window_stack()
                .is_some_and(|stack| hit_allowed(focus, topmost_at(&stack, at))),
        };
        if (progress.started && self.interrupted()) || !allowed {
            return Err(self.abort(progress));
        }
        Ok(())
    }

    /// Posts one event and tracks what it holds. A failure after any input was sent is an
    /// unknown outcome.
    fn post(&mut self, event: InputEvent, progress: &mut Progress) -> Result<(), ProviderError> {
        if let Err(e) = self.backend.post(&event, progress.to) {
            if progress.started {
                return Err(self.abort(progress));
            }
            self.release_all();
            return Err(e);
        }
        progress.started = true;
        match event {
            InputEvent::MouseDown { button, .. } => {
                self.held_buttons.insert(button, progress.to);
            }
            InputEvent::MouseUp { button, .. } => {
                self.held_buttons.remove(&button);
            }
            InputEvent::KeyDown { code, .. } => {
                self.held_keys.insert(code, progress.to);
            }
            InputEvent::KeyUp { code, .. } => {
                self.held_keys.remove(&code);
            }
            InputEvent::MouseMove { .. }
            | InputEvent::MouseDrag { .. }
            | InputEvent::Scroll { .. }
            | InputEvent::Unicode { .. } => {}
        }
        Ok(())
    }

    /// Presses `code` and releases it, under `flags`.
    fn tap(
        &mut self,
        code: u16,
        flags: Flags,
        progress: &mut Progress,
    ) -> Result<(), ProviderError> {
        self.post(InputEvent::KeyDown { code, flags }, progress)?;
        self.post(InputEvent::KeyUp { code, flags }, progress)
    }

    /// Presses `modifiers` in order, checking `guard` before each; returns the flags held.
    fn press_modifiers(
        &mut self,
        modifiers: &[Modifier],
        progress: &mut Progress,
        guard: &mut dyn FnMut(&mut Self, &Progress) -> Result<(), ProviderError>,
    ) -> Result<(Flags, Vec<u16>), ProviderError> {
        let mut flags = Flags::default();
        let mut codes = Vec::new();
        for m in modifiers {
            let (code, bit) = keys::modifier(*m).ok_or(ProviderError::UnsupportedAction)?;
            guard(self, progress)?;
            flags.0 |= bit;
            self.post(InputEvent::KeyDown { code, flags }, progress)?;
            codes.push(code);
        }
        Ok((flags, codes))
    }

    /// Releases modifiers pressed by [`MacProvider::press_modifiers`], last first.
    fn release_modifiers(
        &mut self,
        mut flags: Flags,
        codes: &[u16],
        progress: &mut Progress,
    ) -> Result<(), ProviderError> {
        for code in codes.iter().rev() {
            let bit = modifier_bit(*code);
            flags.0 &= !bit;
            self.post(InputEvent::KeyUp { code: *code, flags }, progress)?;
        }
        Ok(())
    }

    fn type_text(&mut self, text: &str, focus: &FocusConstraint) -> Result<(), ProviderError> {
        let mut progress = self.start(focus)?;
        for piece in typing_pieces(text) {
            self.guard_keys(focus, &progress)?;
            match piece {
                Piece::Key(code) => self.tap(code, Flags::default(), &mut progress)?,
                Piece::Text(text) => self.post(InputEvent::Unicode { text }, &mut progress)?,
            }
        }
        Ok(())
    }

    fn key_press(
        &mut self,
        modifiers: &[Modifier],
        key: Option<Key>,
        focus: &FocusConstraint,
    ) -> Result<(), ProviderError> {
        let code = match key {
            Some(k) => Some(keys::key(k).ok_or(ProviderError::UnsupportedAction)?),
            None => None,
        };
        let mut progress = self.start(focus)?;
        let (flags, codes) = self.press_modifiers(modifiers, &mut progress, &mut |p, pr| {
            p.guard_keys(focus, pr)
        })?;
        if let Some(code) = code {
            self.guard_keys(focus, &progress)?;
            self.tap(code, flags, &mut progress)?;
        }
        self.release_modifiers(flags, &codes, &mut progress)
    }

    fn click(
        &mut self,
        at: OsPoint,
        button: Button,
        count: u8,
        modifiers: &[Modifier],
        focus: &FocusConstraint,
    ) -> Result<(), ProviderError> {
        let button = mouse_button(button);
        let mut progress = self.start(focus)?;
        self.guard_point(focus, at, &progress)?;
        if !modifiers.is_empty() {
            self.guard_keys(focus, &progress)?;
        }
        self.post(InputEvent::MouseMove { at }, &mut progress)?;
        // A modifier is a key event: it goes to the window with keyboard focus, so that
        // window is checked, as is the one the click lands on.
        let (flags, codes) = self.press_modifiers(modifiers, &mut progress, &mut |p, pr| {
            p.guard_keys(focus, pr)?;
            p.guard_point(focus, at, pr)
        })?;
        for clicks in 1..=count {
            self.guard_point(focus, at, &progress)?;
            self.post(
                InputEvent::MouseDown {
                    button,
                    at,
                    clicks,
                    flags,
                },
                &mut progress,
            )?;
            self.post(
                InputEvent::MouseUp {
                    button,
                    at,
                    clicks,
                    flags,
                },
                &mut progress,
            )?;
        }
        self.release_modifiers(flags, &codes, &mut progress)
    }

    fn drag(
        &mut self,
        from: OsPoint,
        to: OsPoint,
        focus: &FocusConstraint,
    ) -> Result<(), ProviderError> {
        let mut progress = self.start(focus)?;
        // Both ends first: a drop on another app's window is input there.
        self.guard_point(focus, from, &progress)?;
        self.guard_point(focus, to, &progress)?;
        self.post(InputEvent::MouseMove { at: from }, &mut progress)?;
        let down = InputEvent::MouseDown {
            button: MouseButton::Left,
            at: from,
            clicks: 1,
            flags: Flags::default(),
        };
        self.post(down, &mut progress)?;
        for step in 1..=DRAG_STEPS {
            let t = f64::from(step) / f64::from(DRAG_STEPS);
            let at = OsPoint {
                x: from.x + (to.x - from.x) * t,
                y: from.y + (to.y - from.y) * t,
            };
            if self.interrupted() {
                return Err(self.abort(&progress));
            }
            self.backend.sleep_ms(DRAG_STEP_MS);
            self.post(InputEvent::MouseDrag { at }, &mut progress)?;
        }
        self.guard_point(focus, to, &progress)?;
        let up = InputEvent::MouseUp {
            button: MouseButton::Left,
            at: to,
            clicks: 1,
            flags: Flags::default(),
        };
        self.post(up, &mut progress)
    }

    fn pointer(
        &mut self,
        at: OsPoint,
        scroll: Option<(i32, i32)>,
        focus: &FocusConstraint,
    ) -> Result<(), ProviderError> {
        let mut progress = self.start(focus)?;
        self.guard_point(focus, at, &progress)?;
        self.post(InputEvent::MouseMove { at }, &mut progress)?;
        if let Some((dx, dy)) = scroll {
            self.guard_point(focus, at, &progress)?;
            self.post(InputEvent::Scroll { dx, dy }, &mut progress)?;
        }
        Ok(())
    }

    fn wait(&mut self, ms: u64) {
        let mut left = ms;
        while left > 0 && !self.interrupted() {
            let slice = left.min(WAIT_SLICE_MS);
            self.backend.sleep_ms(slice);
            left -= slice;
        }
    }

    /// The app owning the window `focus` names, if it exists.
    fn constrained_app(&self, focus: &FocusConstraint) -> Option<AppId> {
        match focus {
            FocusConstraint::Window(id) => self
                .backend
                .windows()
                .into_iter()
                .find(|w| w.id == *id)
                .map(|w| w.app),
            _ => None,
        }
    }

    fn capture(
        &mut self,
        target: &CaptureTarget,
        region: Option<Region>,
        max_width: Option<u32>,
        format: ImageFormat,
        quality: u8,
    ) -> Result<Frame, ProviderError> {
        let displays = self.backend.displays();
        let plan = plan_capture(
            &displays,
            &self.backend.windows(),
            target,
            region,
            max_width,
        )?;
        let request = CaptureRequest {
            source: plan.source,
            rect: plan.rect,
            width: plan.transform.width,
            height: plan.transform.height,
            format,
            quality,
        };
        let data = self.backend.capture(&request)?;
        let cursor = self
            .backend
            .cursor()
            .and_then(|c| cursor_pixel(&plan.transform, c));
        Ok(Frame {
            format,
            data,
            transform: plan.transform,
            cursor,
        })
    }
}

/// One step of typing: a key for a line break or tab, or text for one Unicode event.
#[derive(Debug, Clone, PartialEq)]
enum Piece {
    Key(u16),
    Text(String),
}

/// Splits text into Unicode events of at most [`MAX_UNICODE_UNITS`] UTF-16 units, never
/// inside a character, with `\n` and `\t` sent as the Return and Tab keys.
fn typing_pieces(text: &str) -> Vec<Piece> {
    let mut pieces = Vec::new();
    let mut chunk = String::new();
    let mut units = 0;
    for c in text.chars() {
        let key = match c {
            '\n' | '\r' => Some(keys::RETURN),
            '\t' => Some(keys::TAB),
            _ => None,
        };
        if (key.is_some() || units + c.len_utf16() > MAX_UNICODE_UNITS) && !chunk.is_empty() {
            pieces.push(Piece::Text(std::mem::take(&mut chunk)));
            units = 0;
        }
        match key {
            Some(code) => pieces.push(Piece::Key(code)),
            None => {
                chunk.push(c);
                units += c.len_utf16();
            }
        }
    }
    if !chunk.is_empty() {
        pieces.push(Piece::Text(chunk));
    }
    pieces
}

fn modifier_bit(code: u16) -> u64 {
    match code {
        0x37 => Flags::COMMAND,
        0x38 => Flags::SHIFT,
        0x3A => Flags::OPTION,
        0x3B => Flags::CONTROL,
        0x3F => Flags::FUNCTION,
        _ => 0,
    }
}

fn mouse_button(b: Button) -> MouseButton {
    match b {
        Button::Left => MouseButton::Left,
        Button::Right => MouseButton::Right,
        Button::Middle => MouseButton::Middle,
    }
}

/// A capture worked out from the desktop: what to ask the OS for, and how its pixels map.
#[derive(Debug, Clone, PartialEq)]
struct CapturePlan {
    source: CaptureSource,
    rect: OsRect,
    transform: CaptureTransform,
}

/// Works out a capture the way the session's transform expects: a display or window at its
/// display's scale, the whole screen at one pixel per point; a region in the target's
/// full-resolution pixels; then scaled down to `max_width`.
fn plan_capture(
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
fn topmost_at(stack: &[StackedWindow], at: OsPoint) -> Option<&StackedWindow> {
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
fn keys_allowed(focus: &FocusConstraint, to: &KeyboardFocus) -> bool {
    match focus {
        FocusConstraint::Device => true,
        FocusConstraint::Window(id) => to.window.as_ref() == Some(id),
        FocusConstraint::App(app) => to.app == *app,
    }
}

/// Why a window to raise could not be told apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowMatch {
    /// No Accessibility window has its frame (and title).
    NoMatch,
    /// This many windows have the same frame and title; raising any could raise the wrong
    /// one.
    Ambiguous(usize),
}

impl std::fmt::Display for WindowMatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoMatch => f.write_str("no Accessibility window has the window's frame"),
            Self::Ambiguous(n) => write!(
                f,
                "{n} Accessibility windows have the window's frame and title; none is raised"
            ),
        }
    }
}

/// Picks the one candidate (Accessibility windows, as frame and title) that is the window
/// with `bounds` and `title`: by frame, then, among several, by title when it is known.
pub fn pick_window(
    candidates: &[(Option<Bounds>, Option<String>)],
    bounds: Bounds,
    title: Option<&str>,
) -> Result<usize, WindowMatch> {
    let mut found: Vec<usize> = (0..candidates.len())
        .filter(|&i| candidates[i].0 == Some(bounds))
        .collect();
    if found.len() > 1 {
        if let Some(title) = title {
            found.retain(|&i| candidates[i].1.as_deref() == Some(title));
        }
    }
    match found.as_slice() {
        [one] => Ok(*one),
        [] => Err(WindowMatch::NoMatch),
        many => Err(WindowMatch::Ambiguous(many.len())),
    }
}

/// True when pointer input may land on `hit` under `focus`: the constrained window, or a
/// window of the constrained app. Nothing, or a window whose owner is unknown, is allowed
/// only on the whole computer.
fn hit_allowed(focus: &FocusConstraint, hit: Option<&StackedWindow>) -> bool {
    match (focus, hit) {
        (FocusConstraint::Device, _) => true,
        (FocusConstraint::Window(id), Some(w)) => w.id == *id,
        (FocusConstraint::App(app), Some(w)) => w.app.as_ref() == Some(app),
        (_, None) => false,
    }
}

/// The OS id behind a display or window id: the decimal `CGDirectDisplayID` or
/// `CGWindowID`.
fn os_id(id: &str) -> Result<u32, ProviderError> {
    id.parse().map_err(|_| ProviderError::TargetGone)
}

/// The cursor in a capture's pixels, when it lies inside the image.
fn cursor_pixel(t: &CaptureTransform, c: OsPoint) -> Option<PixelPoint> {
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

/// What an action needs from macOS before it runs.
fn needs(action: &DesktopAction) -> (bool, bool) {
    let screen = matches!(action, DesktopAction::Capture { .. });
    let accessibility = matches!(
        action,
        DesktopAction::PointerMove { .. }
            | DesktopAction::PointerClick { .. }
            | DesktopAction::PointerDrag { .. }
            | DesktopAction::PointerScroll { .. }
            | DesktopAction::TypeText { .. }
            | DesktopAction::KeyPress { .. }
            | DesktopAction::FocusWindow { .. }
    );
    (screen, accessibility)
}

/// True when every key and modifier of the action exists on macOS.
fn keys_supported(action: &DesktopAction) -> bool {
    match action {
        DesktopAction::KeyPress { combo } => {
            combo.modifiers.iter().all(|m| keys::modifier(*m).is_some())
                && combo.key.map_or(true, |k| keys::key(k).is_some())
        }
        DesktopAction::PointerClick { modifiers, .. } => {
            modifiers.iter().all(|m| keys::modifier(*m).is_some())
        }
        _ => true,
    }
}

impl<B: Backend> DesktopProvider for MacProvider<B> {
    fn info(&self) -> ProviderInfo {
        ProviderInfo {
            name: PROVIDER_NAME,
            actions: DesktopAction::NAMES.to_vec(),
            takeover: TakeoverSupport::Reliable,
        }
    }

    fn preflight(&mut self, action: &DesktopAction) -> Result<(), ProviderError> {
        let stoppable = action.uses_input() || matches!(action, DesktopAction::Wait { .. });
        if stoppable && self.backend.on_main_thread() {
            return Err(ProviderError::UnsupportedEnvironment);
        }
        if matches!(action, DesktopAction::Wait { .. }) {
            return Ok(());
        }
        if !keys_supported(action) {
            return Err(ProviderError::UnsupportedAction);
        }
        if self.backend.screen_locked() {
            return Err(ProviderError::ScreenLocked);
        }
        let (screen, accessibility) = needs(action);
        if screen && !self.backend.screen_recording_granted() {
            return Err(ProviderError::OsPermissionMissing(
                Permission::ScreenRecording,
            ));
        }
        if accessibility && !self.backend.accessibility_granted() {
            return Err(ProviderError::OsPermissionMissing(
                Permission::Accessibility,
            ));
        }
        if action.uses_input() {
            if self.backend.permission_prompt_on_screen() {
                return Err(ProviderError::PermissionPrompt);
            }
            let keyboard = matches!(
                action,
                DesktopAction::TypeText { .. } | DesktopAction::KeyPress { .. }
            );
            if keyboard && self.backend.secure_input() {
                return Err(ProviderError::SecureInput);
            }
        }
        Ok(())
    }

    fn perform(
        &mut self,
        action: &DesktopAction,
        points: &[OsPoint],
        focus: &FocusConstraint,
    ) -> Result<ActionOutput, ProviderError> {
        let point = |i: usize| points.get(i).copied().ok_or(ProviderError::TargetGone);
        Ok(match action {
            DesktopAction::ListDisplays => ActionOutput::Displays(self.backend.displays()),
            DesktopAction::Capture {
                target,
                region,
                max_width,
                format,
            } => ActionOutput::Frame(self.capture(target, *region, *max_width, *format, 100)?),
            DesktopAction::ListApps => ActionOutput::Apps(self.backend.apps()),
            DesktopAction::ListWindows { app } => ActionOutput::Windows(
                self.backend
                    .windows()
                    .into_iter()
                    .filter(|w| app.as_ref().map_or(true, |a| w.app == *a))
                    .collect(),
            ),
            DesktopAction::Wait { ms } => {
                self.wait(*ms);
                ActionOutput::Done
            }
            DesktopAction::ClipboardRead => {
                ActionOutput::Text(self.backend.clipboard_text()?.unwrap_or_default())
            }
            DesktopAction::ClipboardWrite { text } => {
                self.backend.set_clipboard_text(text)?;
                ActionOutput::Done
            }
            DesktopAction::PointerMove { .. } => {
                self.pointer(point(0)?, None, focus)?;
                ActionOutput::Done
            }
            DesktopAction::PointerScroll { dx, dy, .. } => {
                self.pointer(point(0)?, Some((*dx, *dy)), focus)?;
                ActionOutput::Done
            }
            DesktopAction::PointerClick {
                button,
                count,
                modifiers,
                ..
            } => {
                self.click(point(0)?, *button, *count, modifiers, focus)?;
                ActionOutput::Done
            }
            DesktopAction::PointerDrag { .. } => {
                self.drag(point(0)?, point(1)?, focus)?;
                ActionOutput::Done
            }
            DesktopAction::TypeText { text } => {
                self.type_text(text, focus)?;
                ActionOutput::Done
            }
            DesktopAction::KeyPress { combo } => {
                self.key_press(&combo.modifiers, combo.key, focus)?;
                ActionOutput::Done
            }
            DesktopAction::OpenApp { app } => {
                if !focus.allows_app(app, self.constrained_app(focus).as_ref()) {
                    return Err(ProviderError::TargetGone);
                }
                self.backend.open_app(app)?;
                ActionOutput::Done
            }
            DesktopAction::FocusApp { app } => {
                if !focus.allows_app(app, self.constrained_app(focus).as_ref()) {
                    return Err(ProviderError::TargetGone);
                }
                self.backend.activate_app(app)?;
                ActionOutput::Done
            }
            DesktopAction::FocusWindow { window } => {
                let w = self
                    .backend
                    .windows()
                    .into_iter()
                    .find(|w| w.id == *window)
                    .ok_or(ProviderError::TargetGone)?;
                if !focus.allows(Some(&w)) {
                    return Err(ProviderError::TargetGone);
                }
                self.backend.raise_window(&w)?;
                ActionOutput::Done
            }
        })
    }

    fn recapture(
        &mut self,
        action: &DesktopAction,
        max_width: u32,
        quality: u8,
    ) -> Result<Frame, ProviderError> {
        let DesktopAction::Capture { target, region, .. } = action else {
            return Err(ProviderError::UnsupportedAction);
        };
        self.capture(target, *region, Some(max_width), ImageFormat::Jpeg, quality)
    }

    fn release_all(&mut self) {
        let at = self.backend.cursor().unwrap_or(OsPoint { x: 0.0, y: 0.0 });
        for (button, to) in std::mem::take(&mut self.held_buttons) {
            let up = InputEvent::MouseUp {
                button,
                at,
                clicks: 1,
                flags: Flags::default(),
            };
            // Best effort, where it was pressed: one failure must not keep the rest held.
            let _ = self.backend.post(&up, to);
        }
        for (code, to) in std::mem::take(&mut self.held_keys) {
            let up = InputEvent::KeyUp {
                code,
                flags: Flags::default(),
            };
            let _ = self.backend.post(&up, to);
        }
    }

    fn ms_since_human_input(&mut self) -> Option<u64> {
        let secs = self.backend.seconds_since_human_input()?;
        (secs.is_finite() && secs >= 0.0).then_some((secs * 1000.0) as u64)
    }

    fn resolve(&self, target: &TargetId) -> TargetState {
        let id = target.as_str();
        let resolved = if id == "screen" {
            if self.backend.displays().is_empty() {
                Resolved::Missing
            } else {
                Resolved::Screen
            }
        } else if let Some(d) = id.strip_prefix("display:") {
            if self.backend.displays().iter().any(|x| x.id.as_str() == d) {
                Resolved::Display
            } else {
                Resolved::Missing
            }
        } else if let Some(w) = id.strip_prefix("window:") {
            match self
                .backend
                .windows()
                .into_iter()
                .find(|x| x.id.as_str() == w)
            {
                Some(x) => Resolved::Window {
                    app_id: x.app.as_str().to_owned(),
                },
                None => Resolved::Missing,
            }
        } else {
            Resolved::Missing
        };
        TargetState {
            target_id: target.clone(),
            resolved,
        }
    }

    fn display_generation(&self) -> u64 {
        let mut h = DefaultHasher::new();
        for d in self.backend.displays() {
            d.id.as_str().hash(&mut h);
            d.bounds.x.hash(&mut h);
            d.bounds.y.hash(&mut h);
            d.bounds.width.hash(&mut h);
            d.bounds.height.hash(&mut h);
            d.scale_factor.to_bits().hash(&mut h);
            d.primary.hash(&mut h);
        }
        h.finish()
    }
}

impl<B: Backend> Drop for MacProvider<B> {
    fn drop(&mut self) {
        self.release_all();
    }
}

#[cfg(test)]
#[path = "provider_tests.rs"]
mod tests;
