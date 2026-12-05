//! An in-memory provider for tests. It never touches a real display or input device.

use crate::action::{AppId, Button, CaptureScope, DesktopAction, DisplayId, Key, WindowId};
use crate::provider::{
    ActionOutput, AppInfo, DesktopProvider, DisplayInfo, Frame, ProviderError, ProviderInfo,
    TakeoverSupport, WindowInfo,
};
use std::collections::BTreeSet;

/// Something the fake is holding down.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum Held {
    /// A mouse button.
    Button(&'static str),
    /// A key or modifier.
    Key(String),
}

/// PROPOSAL: a fake provider with an in-memory screen: displays, windows, a cursor, a
/// focused window, typed text and a clipboard. Tests script failures and human input.
#[derive(Debug)]
pub struct FakeProvider {
    /// Displays.
    pub displays: Vec<DisplayInfo>,
    /// Windows; the first focused one has keyboard focus.
    pub windows: Vec<WindowInfo>,
    /// Apps.
    pub apps: Vec<AppInfo>,
    /// Cursor position in global OS points.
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
}

impl Default for FakeProvider {
    fn default() -> Self {
        let display = |id: &str, x: f64, scale: f64, primary: bool| DisplayInfo {
            id: DisplayId::new(id).unwrap(),
            origin_x: x,
            origin_y: 0.0,
            width_px: (1440.0 * scale) as u32,
            height_px: (900.0 * scale) as u32,
            scale,
            primary,
        };
        let app = AppId::new("dev.dewee.fixture").unwrap();
        Self {
            displays: vec![
                display("main", 0.0, 2.0, true),
                display("side", 1440.0, 1.0, false),
            ],
            windows: vec![
                WindowInfo {
                    id: WindowId::new("fixture-1").unwrap(),
                    app: app.clone(),
                    title: "Fixture".into(),
                    display: DisplayId::new("main").unwrap(),
                    focused: true,
                },
                WindowInfo {
                    id: WindowId::new("fixture-2").unwrap(),
                    app: app.clone(),
                    title: "Fixture 2".into(),
                    display: DisplayId::new("side").unwrap(),
                    focused: false,
                },
            ],
            apps: vec![AppInfo {
                id: app,
                name: "Dewee fixture".into(),
                running: true,
            }],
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

impl FakeProvider {
    fn display(&self, id: &DisplayId) -> Result<&DisplayInfo, ProviderError> {
        self.displays
            .iter()
            .find(|d| &d.id == id)
            .ok_or(ProviderError::TargetGone)
    }

    fn move_to(&mut self, p: &crate::action::Point) -> Result<(), ProviderError> {
        self.cursor = self
            .display(&p.display)?
            .to_os(p)
            .ok_or(ProviderError::TargetGone)?;
        Ok(())
    }

    fn focused(&self) -> Option<WindowId> {
        self.windows
            .iter()
            .find(|w| w.focused)
            .map(|w| w.id.clone())
    }

    fn frame(&self, d: &DisplayInfo) -> Frame {
        Frame {
            display: d.id.clone(),
            width: d.width_px,
            height: d.height_px,
            rgba: Vec::new(),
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
}

impl DesktopProvider for FakeProvider {
    fn info(&self) -> ProviderInfo {
        ProviderInfo {
            name: "fake",
            actions: self.supported.clone(),
            takeover: self.takeover,
        }
    }

    fn preflight(&mut self, _action: &DesktopAction) -> Result<(), ProviderError> {
        self.preflight_error.take().map_or(Ok(()), Err)
    }

    fn perform(&mut self, action: &DesktopAction) -> Result<ActionOutput, ProviderError> {
        self.performed.push(action.name());
        Ok(match action {
            DesktopAction::Capture { scope, region } => {
                let mut frames: Vec<Frame> = match scope {
                    CaptureScope::Screen => self.displays.iter().map(|d| self.frame(d)).collect(),
                    CaptureScope::Display { id } => vec![self.frame(self.display(id)?)],
                    CaptureScope::Window { id } => {
                        let w = self
                            .windows
                            .iter()
                            .find(|w| &w.id == id)
                            .ok_or(ProviderError::TargetGone)?;
                        vec![self.frame(self.display(&w.display)?)]
                    }
                };
                if let Some(r) = region {
                    for f in &mut frames {
                        f.width = r.w.min(i64::from(f.width)) as u32;
                        f.height = r.h.min(i64::from(f.height)) as u32;
                    }
                }
                ActionOutput::Frames(frames)
            }
            DesktopAction::ListDisplays => ActionOutput::Displays(self.displays.clone()),
            DesktopAction::MouseMove { to } => {
                self.move_to(to)?;
                ActionOutput::Done
            }
            DesktopAction::Click { at, button, .. } => {
                self.move_to(at)?;
                self.press(Held::Button(button_name(*button)))?;
                self.held.remove(&Held::Button(button_name(*button)));
                ActionOutput::Done
            }
            DesktopAction::Drag { from, to, button } => {
                self.move_to(from)?;
                self.press(Held::Button(button_name(*button)))?;
                self.move_to(to)?;
                self.held.remove(&Held::Button(button_name(*button)));
                ActionOutput::Done
            }
            DesktopAction::Scroll { at, .. } => {
                self.move_to(at)?;
                ActionOutput::Done
            }
            DesktopAction::TypeText { text } => {
                let w = self.focused().ok_or(ProviderError::TargetGone)?;
                self.typed.push((w, text.clone()));
                ActionOutput::Done
            }
            DesktopAction::Keys { combo } => {
                for m in &combo.modifiers {
                    self.press(Held::Key(format!("{m:?}")))?;
                }
                if let Some(Key::Char(c)) = combo.key {
                    let w = self.focused().ok_or(ProviderError::TargetGone)?;
                    self.typed.push((w, format!("<{c}>")));
                }
                self.held.retain(|h| !matches!(h, Held::Key(_)));
                ActionOutput::Done
            }
            DesktopAction::ListApps => ActionOutput::Apps(self.apps.clone()),
            DesktopAction::ListWindows => ActionOutput::Windows(self.windows.clone()),
            DesktopAction::FocusWindow { window } => {
                if !self.windows.iter().any(|w| &w.id == window) {
                    return Err(ProviderError::TargetGone);
                }
                for w in &mut self.windows {
                    w.focused = &w.id == window;
                }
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
            DesktopAction::ClipboardRead => ActionOutput::Text(self.clipboard.clone()),
            DesktopAction::ClipboardWrite { text } => {
                self.clipboard = text.clone();
                ActionOutput::Done
            }
            DesktopAction::Wait { .. } => ActionOutput::Done,
        })
    }

    fn release_all(&mut self) {
        self.releases += 1;
        self.held.clear();
    }

    fn ms_since_human_input(&mut self) -> Option<u64> {
        self.human_idle_ms
    }
}
