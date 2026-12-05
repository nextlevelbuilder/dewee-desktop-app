//! An in-memory provider for tests. It never touches a real display or input device.

use crate::action::{
    AppId, Button, CaptureTarget, DesktopAction, DisplayId, ImageFormat, Key, Modifier, Region,
    WindowId,
};
use crate::capture::{CaptureTransform, OsPoint};
use crate::provider::{
    ActionOutput, AppInfo, Bounds, DesktopProvider, DisplayInfo, Frame, ProviderError,
    ProviderInfo, TakeoverSupport, WindowInfo,
};
use dewee_device_broker::{Resolved, StopLane, TargetState};
use dewee_device_protocol::TargetId;
use std::collections::BTreeSet;
use std::sync::Arc;

/// Something the fake is holding down.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum Held {
    /// A mouse button.
    Button(&'static str),
    /// A key or modifier.
    Key(String),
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
    /// Apps.
    pub apps: Vec<AppInfo>,
    /// Cursor position in global OS coordinates.
    pub cursor: (f64, f64),
    /// Text typed into the focused window, per window.
    pub typed: Vec<(WindowId, String)>,
    /// Clipboard text.
    pub clipboard: String,
    /// Keys and buttons currently held.
    pub held: BTreeSet<Held>,
    /// Every action performed, by wire name.
    pub performed: Vec<&'static str>,
    /// How many times `release_all` ran.
    pub releases: usize,
    /// Returned by the next `preflight`, once.
    pub preflight_error: Option<ProviderError>,
    /// When set, the next input action presses its button or keys and then fails after
    /// starting, leaving them held, once.
    pub fail_after_press: bool,
    /// Milliseconds since human input that the fake reports.
    pub human_idle_ms: Option<u64>,
    /// Actions the fake claims to support.
    pub supported: Vec<&'static str>,
    /// Takeover support it reports.
    pub takeover: TakeoverSupport,
    /// Display-configuration generation it reports; tests bump it to change displays.
    pub display_generation: u64,
    /// When set, the next `preflight` stops this lane, once: a stop that lands after the
    /// command was admitted and before its effect.
    pub stop_during_preflight: Option<Arc<StopLane>>,
    /// When set, the next `recapture` stops this lane, once: a stop that lands while a
    /// capture is being fitted within the size limit.
    pub stop_during_recapture: Option<Arc<StopLane>>,
    /// Encoded size in bytes of a capture of `width` by `height` pixels in a format at a
    /// JPEG quality (100 for the first encoding); tests replace it to model large displays.
    pub encoded_size: fn(ImageFormat, u32, u32, u8) -> usize,
    /// Every recapture asked for, as (max width, JPEG quality).
    pub recaptures: Vec<(u32, u8)>,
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
            clipboard: String::new(),
            held: BTreeSet::new(),
            performed: Vec::new(),
            releases: 0,
            preflight_error: None,
            fail_after_press: false,
            human_idle_ms: None,
            supported: DesktopAction::NAMES.to_vec(),
            takeover: TakeoverSupport::Reliable,
            display_generation: 0,
            stop_during_preflight: None,
            stop_during_recapture: None,
            encoded_size: |_, _, _, _| 64,
            recaptures: Vec::new(),
        }
    }
}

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
        self.windows
            .iter()
            .find(|w| w.focused)
            .map(|w| w.id.clone())
    }

    fn press(&mut self, held: Held) -> Result<(), ProviderError> {
        self.held.insert(held);
        if self.fail_after_press {
            self.fail_after_press = false;
            return Err(ProviderError::FailedAfterStart);
        }
        Ok(())
    }

    fn press_modifiers(&mut self, modifiers: &[Modifier]) -> Result<(), ProviderError> {
        for m in modifiers {
            self.press(Held::Key(format!("{m:?}")))?;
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
            takeover: self.takeover,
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
    ) -> Result<ActionOutput, ProviderError> {
        self.performed.push(action.name());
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
                self.move_to(points.first())?;
                ActionOutput::Done
            }
            DesktopAction::PointerClick {
                button, modifiers, ..
            } => {
                self.move_to(points.first())?;
                self.press_modifiers(modifiers)?;
                self.press(Held::Button(button_name(*button)))?;
                self.held.clear();
                ActionOutput::Done
            }
            DesktopAction::PointerDrag { .. } => {
                self.move_to(points.first())?;
                self.press(Held::Button("left"))?;
                self.move_to(points.get(1))?;
                self.held.remove(&Held::Button("left"));
                ActionOutput::Done
            }
            DesktopAction::TypeText { text } => {
                let w = self.focused().ok_or(ProviderError::TargetGone)?;
                self.typed.push((w, text.clone()));
                ActionOutput::Done
            }
            DesktopAction::KeyPress { combo } => {
                self.press_modifiers(&combo.modifiers)?;
                if let Some(Key::Char(c)) = combo.key {
                    let w = self.focused().ok_or(ProviderError::TargetGone)?;
                    self.typed.push((w, format!("<{c}>")));
                }
                self.held.retain(|h| !matches!(h, Held::Key(_)));
                ActionOutput::Done
            }
            DesktopAction::OpenApp { app } => {
                let a = self
                    .apps
                    .iter_mut()
                    .find(|a| &a.id == app)
                    .ok_or(ProviderError::TargetGone)?;
                a.running = true;
                ActionOutput::Done
            }
            DesktopAction::FocusApp { app } => {
                if !self.apps.iter().any(|a| &a.id == app && a.running) {
                    return Err(ProviderError::TargetGone);
                }
                for a in &mut self.apps {
                    a.focused = &a.id == app;
                }
                ActionOutput::Done
            }
            DesktopAction::FocusWindow { window } => {
                self.window(window)?;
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

    fn release_all(&mut self) {
        self.releases += 1;
        self.held.clear();
    }

    fn ms_since_human_input(&mut self) -> Option<u64> {
        self.human_idle_ms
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
        self.display_generation
    }
}
