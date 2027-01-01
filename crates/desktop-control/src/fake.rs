//! An in-memory provider for tests. It never touches a real display or input device.

use crate::action::{
    AppId, Button, CaptureTarget, DesktopAction, DisplayId, ImageFormat, Key, Modifier, Region,
    WindowId,
};
use crate::capture::{CaptureTransform, OsPoint};
use crate::elements::{
    BackgroundReason, BackgroundSupport, ElementAction, ElementHandle, ElementNode, ElementQuery,
    ElementRole, FoundElements, SessionType,
};
use crate::provider::{
    topmost_window_at, ActionOutput, AppInfo, Bounds, DesktopProvider, DisplayInfo, ElementLanes,
    FocusConstraint, Frame, Picture, ProviderError, ProviderInfo, TakeoverSupport, WindowBinding,
    WindowInfo,
};
use dewee_device_broker::{Resolved, StopLane, TargetState};
use dewee_device_protocol::TargetId;
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};

/// Something the fake is holding down.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum Held {
    /// A mouse button.
    Button(&'static str),
    /// A key or modifier.
    Key(String),
}

/// Displays a [`FakeProvider`] reports, shared with a test that changes them while the
/// provider runs on another thread. Each change moves the generation on.
#[derive(Debug, Clone, Default)]
pub struct LiveDisplays(Arc<Live>);

#[derive(Debug, Default)]
struct Live {
    displays: Mutex<(u64, Vec<DisplayInfo>)>,
    held: Mutex<bool>,
    released: Condvar,
}

impl LiveDisplays {
    /// Starts at generation 0 with `displays`.
    pub fn new(displays: Vec<DisplayInfo>) -> Self {
        let live = Self::default();
        *live
            .0
            .displays
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = (0, displays);
        live
    }

    /// Replaces the displays and moves the generation on.
    pub fn set(&self, displays: Vec<DisplayInfo>) {
        let mut live = self
            .0
            .displays
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        live.0 += 1;
        live.1 = displays;
    }

    /// Until [`LiveDisplays::release`], reading the displays blocks the provider's thread,
    /// as a slow call into the OS would. Changing them does not block.
    pub fn hold(&self) {
        *self.0.held.lock().unwrap_or_else(PoisonError::into_inner) = true;
    }

    /// Lets reads go on.
    pub fn release(&self) {
        *self.0.held.lock().unwrap_or_else(PoisonError::into_inner) = false;
        self.0.released.notify_all();
    }

    fn read(&self) -> (u64, Vec<DisplayInfo>) {
        let mut held = self.0.held.lock().unwrap_or_else(PoisonError::into_inner);
        while *held {
            held = self
                .0
                .released
                .wait(held)
                .unwrap_or_else(PoisonError::into_inner);
        }
        drop(held);
        self.read_now()
    }

    fn read_now(&self) -> (u64, Vec<DisplayInfo>) {
        self.0
            .displays
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }
}

/// What a [`FakeProvider`] can tell about the person, shared with a test that changes it
/// while the provider runs, as a watch that ends, starts again or sees input would.
#[derive(Debug, Clone, Copy)]
pub struct LiveTakeover {
    /// Takeover support it reports.
    pub support: TakeoverSupport,
    /// Milliseconds since human input that it reports.
    pub human_idle_ms: Option<u64>,
}

/// Something a test does while an input action runs.
pub struct Hook(pub Box<dyn FnOnce() + Send>);

impl std::fmt::Debug for Hook {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Hook")
    }
}

/// A fake provider with an in-memory desktop: displays, windows, apps, a cursor, a focused
/// window, typed text and a clipboard. Tests script failures, human input and display
/// changes.
#[derive(Debug)]
pub struct FakeProvider {
    /// Displays.
    pub displays: Vec<DisplayInfo>,
    /// Windows; the focused one receives typed text.
    pub windows: Vec<WindowInfo>,
    /// Apps drawing a panel or popup that is not among [`Self::windows`].
    pub panels: Vec<AppId>,
    /// Other ids an application appears under, as (its name in a rule, another id).
    pub aliases: Vec<(AppId, AppId)>,
    /// The document each window shows, as (the window, its path).
    pub documents: Vec<(WindowId, String)>,
    /// Apps.
    pub apps: Vec<AppInfo>,
    /// Cursor position in global OS coordinates.
    pub cursor: (f64, f64),
    /// Text typed, per chunk of at most [`FAKE_TYPE_CHUNK`] characters, with the window
    /// that had focus when it was typed.
    pub typed: Vec<(WindowId, String)>,
    /// Input events sent so far: typed chunks, key and button presses, pointer moves.
    pub input_events: usize,
    /// When set, keyboard focus moves to this window once this many input events have been
    /// sent in total, once: the person or another app switching focus mid-action.
    pub focus_moves: Option<(usize, WindowId)>,
    /// Clipboard text.
    pub clipboard: String,
    /// Keys and buttons currently held.
    pub held: BTreeSet<Held>,
    /// Every action performed, by wire name.
    pub performed: Vec<&'static str>,
    /// How many times a window was resolved: the OS lists the screen for each.
    pub window_lookups: std::sync::atomic::AtomicUsize,
    /// How many times `release_all` ran.
    pub releases: usize,
    /// Returned by the next `preflight`, once.
    pub preflight_error: Option<ProviderError>,
    /// When set, the next input action presses its button or keys and then fails after
    /// starting, leaving them held, once.
    pub fail_after_press: bool,
    /// Milliseconds since human input that the fake reports; by default longer than any
    /// clock has run.
    pub human_idle_ms: Option<u64>,
    /// Run while the next press or new value is being acted on, once, before
    /// [`Self::element_error`] is returned.
    pub during_element_effect: Option<Hook>,
    /// When set, what `human_idle_ms` becomes while the next input action runs, once: the
    /// person using the mouse then, or the watch ending (`None`).
    pub idle_during_input: Option<Option<u64>>,
    /// Returned by the next input action before it sends anything, once.
    pub input_error: Option<ProviderError>,
    /// Run while the next input action runs, once: what happens on another thread then.
    pub during_input: Option<Hook>,
    /// Run while the next action that sends no input runs, once.
    pub during_observation: Option<Hook>,
    /// Actions the fake claims to support.
    pub supported: Vec<&'static str>,
    /// Takeover support it reports.
    pub takeover: TakeoverSupport,
    /// When set, what it reports instead of `takeover` and `human_idle_ms`.
    pub live_takeover: Option<Arc<Mutex<LiveTakeover>>>,
    /// Whether it reports that it can tell whose window input lands in.
    pub reads_window_owners: bool,
    /// Display-configuration generation it reports; tests bump it to change displays.
    pub display_generation: u64,
    /// When set, what `displays` and `display_generation` report instead of the fields
    /// above: a test on another thread changes them while the provider runs.
    pub live_displays: Option<LiveDisplays>,
    /// When set, the next `preflight` stops this lane, once: a stop that lands after the
    /// command was admitted and before its effect.
    pub stop_during_preflight: Option<Arc<StopLane>>,
    /// When set, the next `recapture` stops this lane, once: a stop that lands while a
    /// capture is being fitted within the size limit.
    pub stop_during_recapture: Option<Arc<StopLane>>,
    /// What `element_lanes` reports: by default none.
    pub element_lanes: Option<ElementLanes>,
    /// When set, every element effect is recorded here by its wire name: a test reads it
    /// while the provider runs on another thread.
    pub element_log: Option<Arc<Mutex<Vec<&'static str>>>>,
    /// Run by the next `preflight_elements`, once: a test holds it to model a slow call
    /// into the OS.
    pub during_element_preflight: Option<Hook>,
    /// Takes the place of `during_element_preflight` once that has run, so a test can hold
    /// two calls in turn.
    pub during_next_element_preflight: Option<Hook>,
    /// How many `preflight_elements` calls pass before `during_element_preflight` runs.
    pub element_preflights_before_hook: usize,
    /// When set and true, a prompt the OS reports as its own is on screen: element calls
    /// are refused until it is gone.
    pub os_prompt: Option<Arc<AtomicBool>>,
    /// When set, what `background_support` reports instead of `background`: a test changes
    /// it while the provider runs, as granting a permission would.
    pub live_background: Option<Arc<Mutex<BackgroundSupport>>>,
    /// Encoded size in bytes of a capture of `width` by `height` pixels in a format at a
    /// JPEG quality (100 for the first encoding); tests replace it to model large displays.
    pub encoded_size: fn(ImageFormat, u32, u32, u8) -> usize,
    /// Every recapture asked for, as (max width, JPEG quality).
    pub recaptures: Vec<(u32, u8)>,
    /// What it offers in the background: nothing until a test sets it (see
    /// [`FakeProvider::with_background`]).
    pub background: BackgroundSupport,
    /// The accessibility elements of its windows.
    pub elements: Vec<ElementNode>,
    /// The handles of the elements pressed, in order.
    pub pressed: Vec<String>,
    /// The application the person is using now.
    pub person_app: Option<AppId>,
    /// Returned by the next press or new value instead of its effect, once.
    pub element_error: Option<ProviderError>,
    /// The process every window is reported to belong to, as (pid, start time).
    pub window_process: (u32, u64),
    /// When set, the process id is given to a new process while the next picture is taken.
    pub recycle_during_picture: bool,
    /// Returned by every `bind_window` while set: a missing permission, say.
    pub picture_error: Option<ProviderError>,
    /// Every picture taken, as (window handle, max width, JPEG quality).
    pub pictures: Vec<(u64, Option<u32>, u8)>,
}

fn bounds(x: i64, y: i64, width: u32, height: u32) -> Bounds {
    Bounds {
        x,
        y,
        width,
        height,
    }
}

impl Default for FakeProvider {
    fn default() -> Self {
        let display = |id: &str, x: i64, scale: f64, primary: bool| DisplayInfo {
            id: DisplayId::new(id).unwrap(),
            bounds: bounds(x, 0, 1440, 900),
            scale_factor: scale,
            primary,
        };
        let window = |id: &str, app: &AppId, b: Bounds, display: &str, focused: bool| WindowInfo {
            id: WindowId::new(id).unwrap(),
            app: app.clone(),
            title: id.to_owned(),
            bounds: b,
            display: DisplayId::new(display).unwrap(),
            focused,
            minimized: false,
        };
        let fixture = AppId::new("dev.dewee.fixture").unwrap();
        let other = AppId::new("com.example.other").unwrap();
        Self {
            displays: vec![
                display("main", 0, 2.0, true),
                display("side", 1440, 1.0, false),
            ],
            panels: Vec::new(),
            aliases: Vec::new(),
            documents: Vec::new(),
            windows: vec![
                window(
                    "fixture-1",
                    &fixture,
                    bounds(100, 100, 800, 600),
                    "main",
                    true,
                ),
                window(
                    "fixture-2",
                    &fixture,
                    bounds(1540, 50, 600, 400),
                    "side",
                    false,
                ),
                window(
                    "other-1",
                    &other,
                    bounds(1600, 500, 400, 300),
                    "side",
                    false,
                ),
            ],
            apps: vec![
                AppInfo {
                    id: fixture,
                    name: "Dewee fixture".into(),
                    running: true,
                    focused: true,
                },
                AppInfo {
                    id: other,
                    name: "Other".into(),
                    running: false,
                    focused: false,
                },
            ],
            cursor: (0.0, 0.0),
            typed: Vec::new(),
            input_events: 0,
            focus_moves: None,
            clipboard: String::new(),
            held: BTreeSet::new(),
            performed: Vec::new(),
            window_lookups: Default::default(),
            releases: 0,
            preflight_error: None,
            fail_after_press: false,
            human_idle_ms: Some(u64::MAX),
            idle_during_input: None,
            input_error: None,
            during_input: None,
            during_element_effect: None,
            during_observation: None,
            supported: DesktopAction::NAMES.to_vec(),
            takeover: TakeoverSupport::Reliable,
            live_takeover: None,
            reads_window_owners: true,
            display_generation: 0,
            live_displays: None,
            stop_during_preflight: None,
            stop_during_recapture: None,
            during_element_preflight: None,
            during_next_element_preflight: None,
            element_preflights_before_hook: 0,
            os_prompt: None,
            live_background: None,
            element_lanes: None,
            element_log: None,
            encoded_size: |_, _, _, _| 64,
            recaptures: Vec::new(),
            background: BackgroundSupport::unsupported(BackgroundReason::NotImplemented),
            elements: fake_elements(),
            pressed: Vec::new(),
            person_app: None,
            element_error: None,
            window_process: (4_242, 1),
            recycle_during_picture: false,
            picture_error: None,
            pictures: Vec::new(),
        }
    }
}

/// A button, a text field, a password field, and a button of another application.
fn fake_elements() -> Vec<ElementNode> {
    let node = |handle: &str, window: &str, role: ElementRole, name: &str| ElementNode {
        handle: ElementHandle(handle.to_owned()),
        window: WindowId::new(window).unwrap(),
        role,
        name: name.to_owned(),
        value: None,
        enabled: true,
        press: role == ElementRole::Button,
        set_value: role == ElementRole::TextField,
        secure: false,
    };
    let mut title = node("h-title", "fixture-1", ElementRole::TextField, "Title");
    title.value = Some("Quarterly report".into());
    let mut password = node(
        "h-password",
        "fixture-1",
        ElementRole::TextField,
        "Password",
    );
    password.secure = true;
    password.set_value = false;
    vec![
        node("h-save", "fixture-1", ElementRole::Button, "Save"),
        title,
        password,
        node("h-other", "other-1", ElementRole::Button, "Send"),
    ]
}

/// The most characters the fake types as one input event.
pub const FAKE_TYPE_CHUNK: usize = 20;

fn button_name(b: Button) -> &'static str {
    match b {
        Button::Left => "left",
        Button::Right => "right",
        Button::Middle => "middle",
    }
}

fn px(points: u32, scale: f64) -> u32 {
    (f64::from(points) * scale).round() as u32
}

impl FakeProvider {
    /// A fake that offers every element action in the background.
    pub fn with_background() -> Self {
        Self {
            background: BackgroundSupport {
                actions: ElementAction::NAMES.to_vec(),
                reason: None,
                os_version: Some("1.0".into()),
                os_build: None,
                session: SessionType::X11,
                compositor: Some("fake".into()),
            },
            ..Self::default()
        }
    }

    fn log_effect(&self, name: &'static str) {
        if let Some(log) = &self.element_log {
            log.lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(name);
        }
    }

    fn check_os_prompt(&self) -> Result<(), ProviderError> {
        let up = self.os_prompt.as_ref();
        if up.is_some_and(|p| p.load(Ordering::SeqCst)) {
            return Err(ProviderError::PermissionPrompt);
        }
        Ok(())
    }

    fn element_at(&mut self, handle: &ElementHandle) -> Result<&mut ElementNode, ProviderError> {
        self.elements
            .iter_mut()
            .find(|e| e.handle == *handle)
            .ok_or(ProviderError::TargetGone)
    }

    fn live_takeover(&self) -> LiveTakeover {
        match &self.live_takeover {
            Some(live) => *live.lock().unwrap_or_else(PoisonError::into_inner),
            None => LiveTakeover {
                support: self.takeover,
                human_idle_ms: self.human_idle_ms,
            },
        }
    }

    fn display(&self, id: &DisplayId) -> Result<&DisplayInfo, ProviderError> {
        self.displays
            .iter()
            .find(|d| &d.id == id)
            .ok_or(ProviderError::TargetGone)
    }

    fn window(&self, id: &WindowId) -> Result<&WindowInfo, ProviderError> {
        self.windows
            .iter()
            .find(|w| &w.id == id)
            .ok_or(ProviderError::TargetGone)
    }

    fn focused(&self) -> Option<WindowId> {
        self.focused_window().map(|w| w.id.clone())
    }

    fn focused_window(&self) -> Option<&WindowInfo> {
        self.windows.iter().find(|w| w.focused)
    }

    /// Counts one input event sent, and moves focus when the script says so.
    fn sent(&mut self) {
        self.input_events += 1;
        if let Some((after, _)) = &self.focus_moves {
            if self.input_events >= *after {
                if let Some((_, to)) = self.focus_moves.take() {
                    for w in &mut self.windows {
                        w.focused = w.id == to;
                    }
                }
            }
        }
    }

    /// Fails unless `allowed`, releasing everything held: nothing happened yet unless
    /// `started`.
    fn check(&mut self, allowed: bool, started: bool) -> Result<(), ProviderError> {
        if allowed {
            return Ok(());
        }
        self.held.clear();
        Err(if started {
            ProviderError::FailedAfterStart
        } else {
            ProviderError::TargetGone
        })
    }

    /// Checks that keyboard input may land in the focused window now.
    fn check_focus(&mut self, focus: &FocusConstraint, started: bool) -> Result<(), ProviderError> {
        let allowed = focus.allows(self.focused_window());
        self.check(allowed, started)
    }

    /// Checks that pointer input at `p` lands in a window `focus` allows.
    fn check_point(
        &mut self,
        focus: &FocusConstraint,
        p: Option<&OsPoint>,
        started: bool,
    ) -> Result<(), ProviderError> {
        let p = p.ok_or(ProviderError::TargetGone)?;
        let allowed = focus.allows(topmost_window_at(&self.windows, *p));
        self.check(allowed, started)
    }

    /// The app owning the window `focus` names, if it names one that exists.
    fn constrained_app(&self, focus: &FocusConstraint) -> Option<AppId> {
        match focus {
            FocusConstraint::Window(id) => self.window(id).ok().map(|w| w.app.clone()),
            _ => None,
        }
    }

    fn press(&mut self, held: Held) -> Result<(), ProviderError> {
        self.held.insert(held);
        if self.fail_after_press {
            self.fail_after_press = false;
            return Err(ProviderError::FailedAfterStart);
        }
        Ok(())
    }

    /// Presses each modifier, checking keyboard focus before each one; `started` says
    /// whether input was already sent.
    fn press_modifiers(
        &mut self,
        focus: &FocusConstraint,
        modifiers: &[Modifier],
        started: bool,
    ) -> Result<(), ProviderError> {
        for (i, m) in modifiers.iter().enumerate() {
            self.check_focus(focus, started || i > 0)?;
            self.press(Held::Key(format!("{m:?}")))?;
            self.sent();
        }
        Ok(())
    }

    fn move_to(&mut self, p: Option<&OsPoint>) -> Result<(), ProviderError> {
        let p = p.ok_or(ProviderError::TargetGone)?;
        self.cursor = (p.x, p.y);
        Ok(())
    }

    /// Captures `target` the way a real provider reports it: a display or window at its
    /// display's scale, the whole screen composed at one pixel per point.
    fn capture(
        &self,
        target: &CaptureTarget,
        region: Option<Region>,
        max_width: Option<u32>,
        format: ImageFormat,
        quality: u8,
    ) -> Result<Frame, ProviderError> {
        let (display, area, scale) = match target {
            CaptureTarget::Screen => {
                let min_x = self.displays.iter().map(|d| d.bounds.x).min();
                let min_y = self.displays.iter().map(|d| d.bounds.y).min();
                let max_x = self
                    .displays
                    .iter()
                    .map(|d| d.bounds.x + i64::from(d.bounds.width))
                    .max();
                let max_y = self
                    .displays
                    .iter()
                    .map(|d| d.bounds.y + i64::from(d.bounds.height))
                    .max();
                let (Some(x0), Some(y0), Some(x1), Some(y1)) = (min_x, min_y, max_x, max_y) else {
                    return Err(ProviderError::TargetGone);
                };
                let size = |v: i64| u32::try_from(v).map_err(|_| ProviderError::TargetGone);
                (None, bounds(x0, y0, size(x1 - x0)?, size(y1 - y0)?), 1.0)
            }
            CaptureTarget::Display(id) => {
                let d = self.display(id)?;
                (Some(d.id.clone()), d.bounds, d.scale_factor)
            }
            CaptureTarget::Window(id) => {
                let w = self.window(id)?;
                let d = self.display(&w.display)?;
                (Some(d.id.clone()), w.bounds, d.scale_factor)
            }
        };
        let mut t = CaptureTransform {
            display,
            origin_x: area.x as f64,
            origin_y: area.y as f64,
            scale,
            width: px(area.width, scale),
            height: px(area.height, scale),
        };
        if let Some(r) = region {
            let fits = r.x + r.width <= i64::from(t.width) && r.y + r.height <= i64::from(t.height);
            let (Ok(w), Ok(h), true) = (u32::try_from(r.width), u32::try_from(r.height), fits)
            else {
                return Err(ProviderError::TargetGone);
            };
            t.origin_x += r.x as f64 / scale;
            t.origin_y += r.y as f64 / scale;
            t.width = w;
            t.height = h;
        }
        if let Some(max) = max_width {
            if t.width > max {
                let k = f64::from(max) / f64::from(t.width);
                t.scale *= k;
                t.height = ((f64::from(t.height) * k).round() as u32).max(1);
                t.width = max;
            }
        }
        Ok(Frame {
            format,
            data: vec![0; (self.encoded_size)(format, t.width, t.height, quality)],
            transform: t,
            cursor: None,
        })
    }
}

impl DesktopProvider for FakeProvider {
    fn info(&self) -> ProviderInfo {
        ProviderInfo {
            name: "fake",
            actions: self.supported.clone(),
            takeover: self.live_takeover().support,
            reads_window_owners: self.reads_window_owners,
        }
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
        self.recaptures.push((max_width, quality));
        if let Some(lane) = self.stop_during_recapture.take() {
            lane.stop();
        }
        self.capture(target, *region, Some(max_width), ImageFormat::Jpeg, quality)
    }

    fn preflight(&mut self, _action: &DesktopAction) -> Result<(), ProviderError> {
        if let Some(lane) = self.stop_during_preflight.take() {
            lane.stop();
        }
        self.preflight_error.take().map_or(Ok(()), Err)
    }

    fn perform(
        &mut self,
        action: &DesktopAction,
        points: &[OsPoint],
        focus: &FocusConstraint,
    ) -> Result<ActionOutput, ProviderError> {
        self.performed.push(action.name());
        if action.uses_input() {
            if let Some(idle) = self.idle_during_input.take() {
                self.human_idle_ms = idle;
            }
            if let Some(hook) = self.during_input.take() {
                (hook.0)();
            }
            if let Some(error) = self.input_error.take() {
                return Err(error);
            }
        } else if let Some(hook) = self.during_observation.take() {
            (hook.0)();
        }
        Ok(match action {
            DesktopAction::ListDisplays => ActionOutput::Displays(self.displays.clone()),
            DesktopAction::Capture {
                target,
                region,
                max_width,
                format,
            } => ActionOutput::Frame(self.capture(target, *region, *max_width, *format, 100)?),
            DesktopAction::ListApps => ActionOutput::Apps(self.apps.clone()),
            DesktopAction::ListWindows { app } => ActionOutput::Windows(
                self.windows
                    .iter()
                    .filter(|w| match app {
                        Some(a) => &w.app == a,
                        None => true,
                    })
                    .cloned()
                    .collect(),
            ),
            DesktopAction::Wait { .. } => ActionOutput::Done,
            DesktopAction::ClipboardRead => ActionOutput::Text(self.clipboard.clone()),
            DesktopAction::PointerMove { .. } | DesktopAction::PointerScroll { .. } => {
                self.check_point(focus, points.first(), false)?;
                self.move_to(points.first())?;
                self.sent();
                ActionOutput::Done
            }
            DesktopAction::PointerClick {
                button, modifiers, ..
            } => {
                self.check_point(focus, points.first(), false)?;
                if !modifiers.is_empty() {
                    self.check_focus(focus, false)?;
                }
                self.move_to(points.first())?;
                self.sent();
                self.press_modifiers(focus, modifiers, true)?;
                self.check_point(focus, points.first(), true)?;
                self.press(Held::Button(button_name(*button)))?;
                self.sent();
                self.held.clear();
                ActionOutput::Done
            }
            DesktopAction::PointerDrag { .. } => {
                // Both ends first: a drop on another app's window is input there.
                self.check_point(focus, points.first(), false)?;
                self.check_point(focus, points.get(1), false)?;
                self.move_to(points.first())?;
                self.sent();
                self.press(Held::Button("left"))?;
                self.sent();
                self.check_point(focus, points.get(1), true)?;
                self.move_to(points.get(1))?;
                self.sent();
                self.held.remove(&Held::Button("left"));
                ActionOutput::Done
            }
            DesktopAction::TypeText { text } => {
                if self.focused().is_none() {
                    return Err(ProviderError::TargetGone);
                }
                let chars: Vec<char> = text.chars().collect();
                for (i, chunk) in chars.chunks(FAKE_TYPE_CHUNK).enumerate() {
                    self.check_focus(focus, i > 0)?;
                    let w = self.focused().ok_or(ProviderError::FailedAfterStart)?;
                    self.typed.push((w, chunk.iter().collect()));
                    self.sent();
                }
                ActionOutput::Done
            }
            DesktopAction::KeyPress { combo } => {
                self.check_focus(focus, false)?;
                self.press_modifiers(focus, &combo.modifiers, false)?;
                if let Some(key) = combo.key {
                    self.check_focus(focus, !combo.modifiers.is_empty())?;
                    if let Key::Char(c) = key {
                        let w = self.focused().ok_or(ProviderError::TargetGone)?;
                        self.typed.push((w, format!("<{c}>")));
                    }
                    self.sent();
                }
                self.held.retain(|h| !matches!(h, Held::Key(_)));
                ActionOutput::Done
            }
            DesktopAction::OpenApp { app } => {
                if !focus.allows_app(app, self.constrained_app(focus).as_ref()) {
                    return Err(ProviderError::TargetGone);
                }
                let a = self
                    .apps
                    .iter_mut()
                    .find(|a| &a.id == app)
                    .ok_or(ProviderError::TargetGone)?;
                a.running = true;
                ActionOutput::Done
            }
            DesktopAction::FocusApp { app } => {
                let allowed = focus.allows_app(app, self.constrained_app(focus).as_ref());
                if !allowed || !self.apps.iter().any(|a| &a.id == app && a.running) {
                    return Err(ProviderError::TargetGone);
                }
                for a in &mut self.apps {
                    a.focused = &a.id == app;
                }
                ActionOutput::Done
            }
            DesktopAction::FocusWindow { window } => {
                if !focus.allows(Some(self.window(window)?)) {
                    return Err(ProviderError::TargetGone);
                }
                for w in &mut self.windows {
                    w.focused = &w.id == window;
                }
                ActionOutput::Done
            }
            DesktopAction::ClipboardWrite { text } => {
                self.clipboard = text.clone();
                ActionOutput::Done
            }
        })
    }

    fn element_lanes(&self) -> Option<ElementLanes> {
        self.element_lanes.clone()
    }

    fn window_document(&self, _app: &AppId, window: &WindowId) -> Option<String> {
        self.documents
            .iter()
            .find(|(shown, _)| shown == window)
            .map(|(_, path)| path.clone())
    }

    fn app_identity(&self, app: &AppId) -> Option<Vec<String>> {
        let ids = std::iter::once(app).chain(
            self.aliases
                .iter()
                .filter(|(name, _)| name == app)
                .map(|(_, other)| other),
        );
        self.apps
            .iter()
            .any(|a| &a.id == app && a.running)
            .then(|| ids.map(|id| format!("app:{}", id.as_str())).collect())
    }

    fn background_support(&self) -> BackgroundSupport {
        match &self.live_background {
            Some(live) => live.lock().unwrap_or_else(PoisonError::into_inner).clone(),
            None => self.background.clone(),
        }
    }

    fn preflight_elements(&mut self, _app: &AppId) -> Result<(), ProviderError> {
        match self.element_preflights_before_hook.checked_sub(1) {
            Some(left) => self.element_preflights_before_hook = left,
            None => {
                if let Some(Hook(during)) = self.during_element_preflight.take() {
                    during();
                    self.during_element_preflight = self.during_next_element_preflight.take();
                }
            }
        }
        if let Some(lane) = self.stop_during_preflight.take() {
            lane.stop();
        }
        self.check_os_prompt()?;
        self.preflight_error.take().map_or(Ok(()), Err)
    }

    fn bind_window(
        &mut self,
        app: &AppId,
        window: &WindowId,
    ) -> Result<WindowBinding, ProviderError> {
        self.check_os_prompt()?;
        if let Some(refused) = self.picture_error.clone() {
            return Err(refused);
        }
        let handle = self
            .windows
            .iter()
            .position(|w| &w.id == window && &w.app == app && !w.minimized)
            .ok_or(ProviderError::TargetGone)?;
        Ok(WindowBinding {
            pid: self.window_process.0,
            started: self.window_process.1,
            handle: handle as u64,
        })
    }

    fn picture_window(
        &mut self,
        _app: &AppId,
        binding: &WindowBinding,
        max_width: Option<u32>,
        format: ImageFormat,
        quality: u8,
    ) -> Result<Picture, ProviderError> {
        self.performed.push("elements.capture");
        self.pictures.push((binding.handle, max_width, quality));
        let window = self
            .windows
            .get(binding.handle as usize)
            .ok_or(ProviderError::TargetGone)?;
        let scale = self.display(&window.display)?.scale_factor;
        let (mut width, mut height) = (
            px(window.bounds.width, scale),
            px(window.bounds.height, scale),
        );
        if let Some(max) = max_width.filter(|max| *max < width) {
            height =
                ((f64::from(height) * f64::from(max) / f64::from(width)).round() as u32).max(1);
            width = max;
        }
        if std::mem::take(&mut self.recycle_during_picture) {
            self.window_process.1 += 1;
        }
        Ok(Picture {
            format,
            data: vec![0; (self.encoded_size)(format, width, height, quality)],
            width,
            height,
        })
    }

    fn find_elements(
        &mut self,
        app: &AppId,
        query: &ElementQuery,
    ) -> Result<FoundElements, ProviderError> {
        self.performed.push("elements.find");
        if !self.apps.iter().any(|a| &a.id == app && a.running) {
            return Err(ProviderError::TargetGone);
        }
        let wanted = query.name.as_ref().map(|n| n.to_lowercase());
        let mut elements: Vec<ElementNode> = self
            .elements
            .iter()
            .filter(|e| self.window(&e.window).is_ok_and(|w| &w.app == app))
            .filter(|e| query.window.as_ref().map_or(true, |w| e.window == *w))
            .filter(|e| query.role.map_or(true, |r| e.role == r))
            .filter(|e| {
                wanted
                    .as_ref()
                    .map_or(true, |n| e.name.to_lowercase().contains(n))
            })
            .cloned()
            .collect();
        let truncated = elements.len() > query.limit;
        elements.truncate(query.limit);
        Ok(FoundElements {
            elements,
            truncated,
        })
    }

    fn read_element(
        &mut self,
        _app: &AppId,
        handle: &ElementHandle,
    ) -> Result<ElementNode, ProviderError> {
        self.performed.push("elements.read");
        self.element_at(handle).map(|e| e.clone())
    }

    fn press_element(&mut self, _app: &AppId, handle: &ElementHandle) -> Result<(), ProviderError> {
        self.performed.push("elements.press");
        self.check_os_prompt()?;
        if let Some(hook) = self.during_element_effect.take() {
            (hook.0)();
        }
        if let Some(error) = self.element_error.take() {
            return Err(error);
        }
        self.element_at(handle)?;
        self.pressed.push(handle.0.clone());
        self.log_effect("elements.press");
        Ok(())
    }

    fn set_element_value(
        &mut self,
        _app: &AppId,
        handle: &ElementHandle,
        value: &str,
    ) -> Result<(), ProviderError> {
        self.performed.push("elements.set_value");
        self.check_os_prompt()?;
        if let Some(hook) = self.during_element_effect.take() {
            (hook.0)();
        }
        if let Some(error) = self.element_error.take() {
            return Err(error);
        }
        self.element_at(handle)?.value = Some(value.to_owned());
        self.log_effect("elements.set_value");
        Ok(())
    }

    fn person_using(&mut self, app: &AppId) -> bool {
        self.person_app.as_ref() == Some(app)
    }

    fn release_all(&mut self) {
        self.releases += 1;
        self.held.clear();
    }

    fn ms_since_human_input(&mut self) -> Option<u64> {
        self.live_takeover().human_idle_ms
    }

    fn resolve(&self, target: &TargetId) -> TargetState {
        let id = target.as_str();
        let resolved = if id == "screen" {
            Resolved::Screen
        } else if let Some(d) = id.strip_prefix("display:") {
            if self.displays.iter().any(|x| x.id.as_str() == d) {
                Resolved::Display
            } else {
                Resolved::Missing
            }
        } else if let Some(w) = id.strip_prefix("window:") {
            self.window_lookups
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            match self.windows.iter().find(|x| x.id.as_str() == w) {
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
        match &self.live_displays {
            Some(live) => live.read().0,
            None => self.display_generation,
        }
    }

    fn displays(&self) -> Vec<DisplayInfo> {
        match &self.live_displays {
            Some(live) => live.read().1,
            None => self.displays.clone(),
        }
    }

    fn drawn_apps(&self) -> Option<Vec<AppId>> {
        let shown = self.windows.iter().filter(|w| !w.minimized);
        Some(
            shown
                .map(|w| w.app.clone())
                .chain(self.panels.iter().cloned())
                .collect(),
        )
    }

    fn app_aliases(&self, apps: &[AppId]) -> Vec<Vec<AppId>> {
        apps.iter()
            .map(|app| {
                self.aliases
                    .iter()
                    .filter(|(name, _)| name == app)
                    .map(|(_, other)| other.clone())
                    .collect()
            })
            .collect()
    }
}
