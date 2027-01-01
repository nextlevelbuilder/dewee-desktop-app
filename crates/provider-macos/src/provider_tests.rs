//! The provider's logic over an in-memory backend: which events each action sends, where
//! they may land, and what is released.

use super::*;
use crate::backend::{CaptureSource, Focused, KeyboardFocus, StackedWindow, Unanswered};
use dewee_desktop_control::{
    DisplayId, DisplayInfo, KeyCombo, PixelPoint, TakeoverSupport, WindowId, WindowInfo,
};
use dewee_provider_shared::DRAG_STEPS;
use std::cell::{Cell, RefCell};

const FIXTURE: &str = "dev.dewee.fixture";
const OTHER: &str = "com.example.other";
const FIXTURE_PID: i32 = 101;
const OTHER_PID: i32 = 202;

#[derive(Debug, Default)]
pub(super) struct TestBackend {
    /// One window can be captured alone, as on macOS 14.2 and later.
    pub(super) pictures: bool,
    /// Screen Recording is not granted.
    pub(super) no_screen_recording: bool,
    /// Added to every process's start time, as after a pid was used again.
    pub(super) restarted: u64,
    /// What a picture answers instead, for a window that draws nothing.
    pub(super) picture_error: Option<ProviderError>,
    /// The pictures asked for.
    pub(super) pictured: Vec<CaptureRequest>,
    /// The accessibility tree, for background element actions.
    pub(super) tree: Option<super::element_tests::FakeTree>,
    /// What an element lane's backend reads; `None` for a backend that makes none.
    pub(super) lane_tree: Option<fn() -> super::element_tests::FakeTree>,
    displays: Vec<DisplayInfo>,
    windows: RefCell<Vec<WindowInfo>>,
    pub(super) posted: Vec<InputEvent>,
    /// The process each posted event went to, in step with `posted`.
    delivered: Vec<Option<i32>>,
    /// Apps that are not running.
    stopped_apps: Vec<AppId>,
    /// Windows above every app window: menus, panels, system overlays.
    overlays: Vec<StackedWindow>,
    /// Optional explicit hit-test result for `window_at`, overriding `window_stack()`.
    hit_override: Option<Option<StackedWindow>>,
    /// The window stack cannot be read.
    stack_unreadable: bool,
    /// A panel of this app, which the window server does not list, has keyboard focus.
    panel_focus: Option<AppId>,
    /// Keyboard focus cannot be read.
    focus_unreadable: bool,
    /// The focused application does not answer before the action is stopped.
    focus_unanswered: bool,
    /// Calls come from the main thread.
    pub(super) main_thread: bool,
    /// After this many posted events, keyboard focus moves to this window, once.
    focus_moves: Option<(usize, WindowId)>,
    /// After this many posted events, this lane stops, once.
    stop_after: Option<(usize, Arc<StopLane>)>,
    /// This lane stops while keyboard focus is asked for.
    stops_on_focus: Option<Arc<StopLane>>,
    /// How often keyboard focus, an app's process and the window under a point were asked
    /// for.
    focus_queries: Cell<usize>,
    pid_queries: Cell<usize>,
    hit_queries: Cell<usize>,
    /// From this many posted events on, the person has used the mouse just now.
    person_after: Option<usize>,
    /// From this many posted events on, the watch for the person's input has ended.
    pub(super) watch_ends_after: Option<usize>,
    /// Posts fail from this many posted events on.
    fail_from: Option<usize>,
    /// The post after this many posted events fails, once.
    fail_once_at: Option<usize>,
    screen_recording: bool,
    pub(super) accessibility: bool,
    pub(super) locked: bool,
    secure: bool,
    pub(super) prompt: bool,
    /// After this many posted events, a permission prompt comes up.
    prompt_after: Option<usize>,
    /// After this many posted events, the screen locks.
    lock_after: Option<usize>,
    /// After this many posted events, secure input comes on.
    secure_after: Option<usize>,
    /// A Tab or Return moves the focus into a password field, whose program turns secure
    /// input on only this much waiting later.
    password_field_lag_ms: Option<u64>,
    /// The event after this many posted ones (a click, a key, a typed piece) moves the
    /// focus into a password field, whose program turns secure input on only this much
    /// waiting later.
    moves_to_password: Option<(usize, u64)>,
    /// How much must have been waited for that secure input to be on.
    pub(super) secure_from: Option<u64>,
    captures: Vec<CaptureRequest>,
    /// The cursor. Mouse events posted to the session move it.
    pub(super) cursor: Option<OsPoint>,
    /// Posted events do not move the cursor.
    cursor_stuck: bool,
    /// After this many posted events, this window lies above every other.
    covers_after: Option<(usize, StackedWindow)>,
    pub(super) clipboard: Option<String>,
    pub(super) activated: Vec<AppId>,
    pub(super) opened: Vec<AppId>,
    pub(super) raised: Vec<WindowId>,
    pub(super) slept: u64,
    /// The watch for the person's input does not run.
    unwatched: bool,
    /// Windows owned by another process than [`Backend::app_pid`] names for their app.
    window_pids: std::collections::BTreeMap<&'static str, i32>,
}

fn bounds(x: i64, y: i64, width: u32, height: u32) -> Bounds {
    Bounds {
        x,
        y,
        width,
        height,
    }
}

fn window(id: &str, app: &str, b: Bounds, display: &str, focused: bool) -> WindowInfo {
    WindowInfo {
        id: WindowId::new(id).unwrap(),
        app: AppId::new(app).unwrap(),
        title: String::new(),
        bounds: b,
        display: DisplayId::new(display).unwrap(),
        focused,
        minimized: false,
    }
}

fn fixture_pid(app: &AppId) -> Option<i32> {
    match app.as_str() {
        FIXTURE => Some(FIXTURE_PID),
        OTHER => Some(OTHER_PID),
        _ => None,
    }
}

impl TestBackend {
    /// Keyboard focus as the operating system answers it, the process with it.
    fn focused(&self, app: AppId, window: Option<WindowId>) -> Focused {
        // A panel's process may be one no test names; it is nobody's own.
        let pid = fixture_pid(&app).unwrap_or(1);
        Focused {
            to: KeyboardFocus { app, window },
            pid,
        }
    }

    pub(super) fn new() -> Self {
        Self {
            displays: vec![
                DisplayInfo {
                    id: DisplayId::new("1").unwrap(),
                    bounds: bounds(0, 0, 1440, 900),
                    scale_factor: 2.0,
                    primary: true,
                },
                DisplayInfo {
                    id: DisplayId::new("2").unwrap(),
                    bounds: bounds(1440, 0, 1280, 800),
                    scale_factor: 1.0,
                    primary: false,
                },
            ],
            windows: RefCell::new(vec![
                window("10", FIXTURE, bounds(100, 100, 800, 600), "1", true),
                window("20", OTHER, bounds(1600, 100, 400, 300), "2", false),
            ]),
            screen_recording: true,
            accessibility: true,
            ..Self::default()
        }
    }

    /// Puts the windows `ids` of `app`, run by process `pid`, on screen.
    pub(super) fn show(&mut self, app: &str, pid: i32, ids: &[&'static str]) {
        for id in ids {
            self.windows
                .get_mut()
                .push(window(id, app, bounds(200, 200, 400, 300), "2", false));
            self.window_pids.insert(id, pid);
        }
    }

    fn focus(&self, id: &WindowId) {
        for w in self.windows.borrow_mut().iter_mut() {
            w.focused = w.id == *id;
        }
    }
}

impl Backend for TestBackend {
    fn element_backend(&self) -> Option<crate::backend::ElementBackend<Self>> {
        let build = self.lane_tree?;
        Some(Box::new(move || {
            let mut lane = TestBackend::new();
            lane.tree = Some(build());
            // Their pointer is away from the application.
            lane.cursor = Some(OsPoint { x: 5.0, y: 5.0 });
            Some(lane)
        }))
    }
    fn os_release(&self) -> Option<crate::ax::OsRelease> {
        self.tree.as_ref().map(|_| crate::ax::OsRelease {
            version: Some("15.0".into()),
            build: Some("24A335".into()),
        })
    }
    fn accessibility(&mut self) -> Option<&mut dyn crate::ax::AxTree> {
        self.tree.as_mut().map(|t| t as &mut dyn crate::ax::AxTree)
    }
    fn screen_recording_granted(&self) -> bool {
        self.screen_recording && !self.no_screen_recording
    }
    fn pictures_windows(&self) -> bool {
        self.pictures
    }
    fn process_start(&self, pid: i32) -> Option<u64> {
        Some(u64::try_from(pid).unwrap() * 1_000 + self.restarted)
    }
    fn picture_window(&mut self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError> {
        if let Some(error) = &self.picture_error {
            return Err(error.clone());
        }
        self.pictured.push(request.clone());
        Ok(vec![1, 2, 3])
    }
    fn accessibility_granted(&self) -> bool {
        self.accessibility
    }
    fn screen_locked(&self) -> bool {
        self.locked
    }
    fn secure_input(&self) -> bool {
        self.secure || self.secure_from.is_some_and(|at| self.slept >= at)
    }
    fn permission_prompt_on_screen(&self) -> bool {
        self.prompt || self.tree.as_ref().is_some_and(|t| t.prompt_came.get())
    }
    fn displays(&self) -> Vec<DisplayInfo> {
        self.displays.clone()
    }
    fn windows(&self) -> Vec<WindowInfo> {
        self.windows.borrow().clone()
    }
    fn drawn_apps(&self) -> Option<Vec<AppId>> {
        Some(
            self.windows
                .borrow()
                .iter()
                .map(|w| w.app.clone())
                .collect(),
        )
    }
    fn window_stack(&self) -> Option<Vec<StackedWindow>> {
        if self.stack_unreadable {
            return None;
        }
        let windows = self.windows.borrow();
        let apps = windows
            .iter()
            .filter(|w| !w.minimized)
            .map(|w| StackedWindow {
                id: w.id.clone(),
                app: Some(w.app.clone()),
                bounds: w.bounds,
            });
        let stack = self.overlays.iter().cloned().chain(apps).collect();
        Some(stack)
    }
    fn window_at(&self, at: OsPoint) -> Option<StackedWindow> {
        self.hit_queries.set(self.hit_queries.get() + 1);
        if let Some(overridden) = &self.hit_override {
            return overridden.clone();
        }
        self.window_stack()
            .and_then(|stack| dewee_provider_shared::topmost_at(&stack, at).cloned())
    }
    fn keyboard_focus_unless(
        &mut self,
        give_up: &dyn Fn() -> bool,
    ) -> Result<Option<Focused>, Unanswered> {
        if self.focus_unanswered {
            if let Some(lane) = &self.stops_on_focus {
                lane.stop();
                assert!(give_up(), "the stop is what the wait looks at");
            }
            return Err(Unanswered);
        }
        Ok(self.keyboard_focus())
    }
    fn keyboard_focus(&self) -> Option<Focused> {
        self.focus_queries.set(self.focus_queries.get() + 1);
        if let Some(lane) = &self.stops_on_focus {
            lane.stop();
        }
        if self.focus_unreadable {
            return None;
        }
        if let Some(app) = &self.panel_focus {
            return Some(self.focused(app.clone(), None));
        }
        let windows = self.windows.borrow();
        let w = windows.iter().find(|w| w.focused)?;
        Some(self.focused(w.app.clone(), Some(w.id.clone())))
    }
    fn on_main_thread(&self) -> bool {
        self.main_thread
    }
    fn apps(&self) -> Vec<dewee_desktop_control::AppInfo> {
        Vec::new()
    }
    fn cursor(&self) -> Option<OsPoint> {
        self.cursor
    }
    fn takeover_support(&self) -> TakeoverSupport {
        if self.unwatched {
            TakeoverSupport::BestEffort
        } else {
            TakeoverSupport::Reliable
        }
    }
    fn seconds_since_human_input(&self) -> Option<f64> {
        let sent = self.posted.len();
        if self.watch_ends_after.is_some_and(|n| sent >= n) {
            None
        } else if self.person_after.is_some_and(|n| sent >= n) {
            // After the action began, however coarse the clock.
            std::thread::sleep(std::time::Duration::from_millis(1));
            Some(0.0)
        } else {
            Some(1.5)
        }
    }
    fn capture(&mut self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError> {
        self.captures.push(request.clone());
        Ok(vec![1, 2, 3])
    }
    fn app_pid(&self, app: &AppId) -> Option<i32> {
        self.pid_queries.set(self.pid_queries.get() + 1);
        if self.stopped_apps.contains(app) {
            return None;
        }
        fixture_pid(app)
    }
    fn window_pid(&self, id: &WindowId) -> Option<i32> {
        if let Some(pid) = self.window_pids.get(id.as_str()) {
            return Some(*pid);
        }
        let app = self.windows().into_iter().find(|w| w.id == *id)?.app;
        self.app_pid(&app)
    }
    fn post(&mut self, event: &InputEvent, to: Option<i32>) -> Result<(), ProviderError> {
        if self.fail_from.is_some_and(|n| self.posted.len() >= n) {
            return Err(ProviderError::FailedAfterStart);
        }
        if self.fail_once_at == Some(self.posted.len()) {
            self.fail_once_at = None;
            return Err(ProviderError::FailedAfterStart);
        }
        self.posted.push(event.clone());
        self.delivered.push(to);
        let n = self.posted.len();
        if let (None, false) = (to, self.cursor_stuck) {
            if let InputEvent::MouseMove { at }
            | InputEvent::MouseDrag { at }
            | InputEvent::MouseDown { at, .. }
            | InputEvent::MouseUp { at, .. } = event
            {
                self.cursor = Some(*at);
            }
        }
        if let Some((after, window)) = self.covers_after.clone() {
            if n >= after {
                self.covers_after = None;
                self.overlays.push(window);
            }
        }
        if let Some((after, to)) = self.focus_moves.clone() {
            if n >= after {
                self.focus_moves = None;
                self.focus(&to);
            }
        }
        if self.prompt_after.is_some_and(|after| n >= after) {
            self.prompt = true;
        }
        if self.lock_after.is_some_and(|after| n >= after) {
            self.locked = true;
        }
        if self.secure_after.is_some_and(|after| n >= after) {
            self.secure = true;
        }
        if let InputEvent::KeyDown { code, .. } = event {
            if *code == crate::keys::RETURN || *code == crate::keys::TAB {
                let lag = self.password_field_lag_ms;
                self.secure_from = lag.map(|lag| self.slept + lag);
            }
        }
        if let Some((after, lag)) = self.moves_to_password {
            if n >= after {
                self.moves_to_password = None;
                self.secure_from = Some(self.slept + lag);
            }
        }
        if let Some((after, lane)) = self.stop_after.clone() {
            if n >= after {
                self.stop_after = None;
                lane.stop();
            }
        }
        Ok(())
    }
    fn clipboard_text(&self) -> Result<Option<String>, ProviderError> {
        Ok(self.clipboard.clone())
    }
    fn set_clipboard_text(&mut self, text: &str) -> Result<(), ProviderError> {
        self.clipboard = Some(text.to_owned());
        Ok(())
    }
    fn open_app(&mut self, app: &AppId) -> Result<(), ProviderError> {
        self.opened.push(app.clone());
        Ok(())
    }
    fn activate_app(&mut self, app: &AppId) -> Result<(), ProviderError> {
        self.activated.push(app.clone());
        Ok(())
    }
    fn raise_window(&mut self, window: &WindowInfo) -> Result<(), ProviderError> {
        self.raised.push(window.id.clone());
        Ok(())
    }
    fn sleep_ms(&mut self, ms: u64) {
        self.slept += ms;
    }
}

fn provider() -> MacProvider<TestBackend> {
    MacProvider::new(TestBackend::new())
}

fn on_window(id: &str) -> FocusConstraint {
    FocusConstraint::Window(WindowId::new(id).unwrap())
}

fn on_app(app: &str) -> FocusConstraint {
    FocusConstraint::App(AppId::new(app).unwrap())
}

fn type_text(text: &str) -> DesktopAction {
    DesktopAction::TypeText { text: text.into() }
}

fn key(names: &[&str]) -> DesktopAction {
    let names: Vec<String> = names.iter().map(|n| (*n).to_owned()).collect();
    DesktopAction::KeyPress {
        combo: KeyCombo::parse(&names).unwrap(),
    }
}

fn capture_id() -> dewee_desktop_control::CaptureId {
    dewee_desktop_control::CaptureId::new("cap-1").unwrap()
}

fn click(button: Button, count: u8, modifiers: Vec<Modifier>) -> DesktopAction {
    DesktopAction::PointerClick {
        capture: capture_id(),
        at: PixelPoint { x: 0, y: 0 },
        button,
        count,
        modifiers,
    }
}

const IN_FIXTURE: OsPoint = OsPoint { x: 200.0, y: 200.0 };
const IN_OTHER: OsPoint = OsPoint {
    x: 1700.0,
    y: 200.0,
};

fn held_nothing(p: &MacProvider<TestBackend>) -> bool {
    p.held_keys.is_empty() && p.held_buttons.is_empty()
}

#[test]
fn text_is_typed_in_bounded_pieces_with_line_breaks_and_tabs_as_keys() {
    let long = "a".repeat(45);
    let pieces = typing_pieces(&long);
    assert_eq!(
        pieces,
        [
            Piece::Text("a".repeat(20)),
            Piece::Text("a".repeat(20)),
            Piece::Text("a".repeat(5)),
        ]
    );
    // A character outside the BMP is two UTF-16 units and is never split.
    let emoji = format!("{}\u{1F600}", "b".repeat(19));
    assert_eq!(
        typing_pieces(&emoji),
        [Piece::Text("b".repeat(19)), Piece::Text("\u{1F600}".into())]
    );
    assert_eq!(
        typing_pieces("hi\nthere\tx"),
        [
            Piece::Text("hi".into()),
            Piece::Key(keys::RETURN),
            Piece::Text("there".into()),
            Piece::Key(keys::TAB),
            Piece::Text("x".into()),
        ]
    );
}

#[test]
fn typing_stops_when_focus_moves_to_another_app_and_the_outcome_is_unknown() {
    let mut p = provider();
    p.backend.focus_moves = Some((1, WindowId::new("20").unwrap()));
    let r = p.perform(&type_text(&"a".repeat(45)), &[], &on_window("10"));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted.len(), 1, "{:?}", p.backend.posted);
    assert!(held_nothing(&p));
}

#[test]
fn nothing_is_typed_when_another_app_has_focus_at_the_start() {
    let mut p = provider();
    p.backend.focus(&WindowId::new("20").unwrap());
    for focus in [on_window("10"), on_app(FIXTURE)] {
        assert_eq!(
            p.perform(&type_text("hi"), &[], &focus),
            Err(ProviderError::TargetGone)
        );
        assert_eq!(
            p.perform(&key(&["cmd", "v"]), &[], &focus),
            Err(ProviderError::TargetGone)
        );
    }
    assert!(p.backend.posted.is_empty());
    // The whole computer may type wherever focus is.
    p.perform(&type_text("hi"), &[], &FocusConstraint::Device)
        .unwrap();
    assert_eq!(p.backend.posted.len(), 1);
}

#[test]
fn a_modifier_held_when_focus_moves_is_released_and_the_key_is_not_sent() {
    let mut p = provider();
    p.backend.focus_moves = Some((1, WindowId::new("20").unwrap()));
    let r = p.perform(&key(&["ctrl", "s"]), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    let control = keys::modifier(Modifier::Ctrl).unwrap().0;
    let s = keys::key(Key::Char('s')).unwrap();
    assert!(matches!(
        p.backend.posted.as_slice(),
        [
            InputEvent::KeyDown { code: down, .. },
            InputEvent::KeyUp { code: up, .. },
        ] if *down == control && *up == control
    ));
    assert!(!p
        .backend
        .posted
        .iter()
        .any(|e| matches!(e, InputEvent::KeyDown { code, .. } if *code == s)));
    assert!(held_nothing(&p));
}

#[test]
fn a_key_combination_presses_modifiers_then_the_key_and_releases_in_reverse() {
    let mut p = provider();
    p.perform(&key(&["cmd", "shift", "4"]), &[], &on_app(FIXTURE))
        .unwrap();
    let cmd = Flags::COMMAND;
    let both = Flags::COMMAND | Flags::SHIFT;
    assert_eq!(
        p.backend.posted,
        [
            InputEvent::KeyDown {
                code: 0x37,
                flags: Flags(cmd)
            },
            InputEvent::KeyDown {
                code: 0x38,
                flags: Flags(both)
            },
            InputEvent::KeyDown {
                code: 0x15,
                flags: Flags(both)
            },
            InputEvent::KeyUp {
                code: 0x15,
                flags: Flags(both)
            },
            InputEvent::KeyUp {
                code: 0x38,
                flags: Flags(cmd)
            },
            InputEvent::KeyUp {
                code: 0x37,
                flags: Flags(0)
            },
        ]
    );
    assert!(held_nothing(&p));
}

#[test]
fn a_click_on_another_app_s_window_is_refused_with_nothing_sent() {
    let mut p = provider();
    for focus in [on_window("10"), on_app(FIXTURE)] {
        let r = p.perform(&click(Button::Left, 1, vec![]), &[IN_OTHER], &focus);
        assert_eq!(r, Err(ProviderError::TargetGone));
    }
    // Nor where no window is, under an app or window grant.
    let empty = OsPoint { x: 50.0, y: 850.0 };
    let r = p.perform(&click(Button::Left, 1, vec![]), &[empty], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::TargetGone));
    assert!(p.backend.posted.is_empty());
    p.perform(
        &click(Button::Left, 1, vec![]),
        &[IN_OTHER],
        &FocusConstraint::Device,
    )
    .unwrap();
    assert_eq!(p.backend.posted.len(), 3);
}

#[test]
fn a_double_click_with_a_modifier_counts_its_clicks_and_releases_everything() {
    let mut p = provider();
    p.perform(
        &click(Button::Right, 2, vec![Modifier::Shift]),
        &[IN_FIXTURE],
        &on_app(FIXTURE),
    )
    .unwrap();
    let shift = Flags(Flags::SHIFT);
    let b = MouseButton::Right;
    let at = IN_FIXTURE;
    assert_eq!(
        p.backend.posted,
        [
            InputEvent::MouseMove { at },
            InputEvent::KeyDown {
                code: 0x38,
                flags: shift
            },
            InputEvent::MouseDown {
                button: b,
                at,
                clicks: 1,
                flags: shift
            },
            InputEvent::MouseUp {
                button: b,
                at,
                clicks: 1,
                flags: shift
            },
            InputEvent::MouseDown {
                button: b,
                at,
                clicks: 2,
                flags: shift
            },
            InputEvent::MouseUp {
                button: b,
                at,
                clicks: 2,
                flags: shift
            },
            InputEvent::KeyUp {
                code: 0x38,
                flags: Flags(0)
            },
        ]
    );
    assert!(held_nothing(&p));
}

#[test]
fn a_drag_onto_another_app_s_window_is_refused_before_it_starts() {
    let mut p = provider();
    let drag = DesktopAction::PointerDrag {
        capture: capture_id(),
        from: PixelPoint { x: 0, y: 0 },
        to: PixelPoint { x: 1, y: 1 },
    };
    let r = p.perform(&drag, &[IN_FIXTURE, IN_OTHER], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::TargetGone));
    assert!(p.backend.posted.is_empty());
    let to = OsPoint { x: 300.0, y: 300.0 };
    p.perform(&drag, &[IN_FIXTURE, to], &on_app(FIXTURE))
        .unwrap();
    let posted = &p.backend.posted;
    assert_eq!(posted.len(), 2 + DRAG_STEPS as usize + 1);
    assert!(matches!(
        posted.last(),
        Some(InputEvent::MouseUp { at, .. }) if *at == to
    ));
    assert!(held_nothing(&p));
}

fn drag_action() -> DesktopAction {
    DesktopAction::PointerDrag {
        capture: capture_id(),
        from: PixelPoint { x: 0, y: 0 },
        to: PixelPoint { x: 1, y: 1 },
    }
}

#[test]
fn a_drag_is_refused_before_anything_is_sent_unless_every_step_is_on_a_display() {
    let mut p = provider();
    let at = |x, y| OsPoint { x, y };
    // From the first display to the second, which is shorter: the steps cross the gap
    // below the second display's bottom edge.
    for (from, to) in [
        (at(1400.0, 890.0), at(1480.0, 790.0)),
        // A drop point on no display.
        (at(200.0, 200.0), at(5000.0, 200.0)),
    ] {
        let r = p.perform(&drag_action(), &[from, to], &FocusConstraint::Device);
        assert_eq!(r, Err(ProviderError::TargetGone));
        assert!(p.backend.posted.is_empty());
    }
}

#[test]
fn a_drag_step_that_fails_after_the_press_drops_back_where_it_started() {
    let mut p = provider();
    // The move, the press and two steps go out; the third step fails.
    p.backend.fail_once_at = Some(4);
    let to = OsPoint { x: 300.0, y: 300.0 };
    let r = p.perform(&drag_action(), &[IN_FIXTURE, to], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    let posted = &p.backend.posted;
    assert_eq!(posted.len(), 6);
    assert!(matches!(
        posted[4],
        InputEvent::MouseDrag { at } if at == IN_FIXTURE
    ));
    assert!(matches!(
        posted[5],
        InputEvent::MouseUp {
            button: MouseButton::Left,
            at,
            ..
        } if at == IN_FIXTURE
    ));
    assert!(held_nothing(&p));
}

/// The last event posted, which must be the left button's release; where it was released.
fn released_at(p: &MacProvider<TestBackend>) -> OsPoint {
    match p.backend.posted.last() {
        Some(InputEvent::MouseUp {
            button: MouseButton::Left,
            at,
            ..
        }) => *at,
        other => panic!("not a release: {other:?}"),
    }
}

#[test]
fn a_stop_during_a_drag_releases_where_the_provider_last_put_the_pointer() {
    let lane = Arc::new(StopLane::new());
    let mut p = MacProvider::new(TestBackend::new()).interrupt_on(Arc::clone(&lane));
    // The person holds the mouse elsewhere: the events leave the cursor there.
    p.backend.cursor = Some(OsPoint { x: 5.0, y: 5.0 });
    p.backend.cursor_stuck = true;
    // Stopped after the move, the press and two steps.
    p.backend.stop_after = Some((4, Arc::clone(&lane)));
    let to = OsPoint { x: 300.0, y: 300.0 };
    let r = p.perform(&drag_action(), &[IN_FIXTURE, to], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    let second_step = OsPoint {
        x: IN_FIXTURE.x + (to.x - IN_FIXTURE.x) * 0.2,
        y: IN_FIXTURE.y + (to.y - IN_FIXTURE.y) * 0.2,
    };
    // Released in place: no move back after a stop.
    assert_eq!(p.backend.posted.len(), 5);
    assert_eq!(released_at(&p), second_step);
    assert!(held_nothing(&p));
}

#[test]
fn a_prompt_during_a_drag_drops_back_where_it_started() {
    let mut p = provider();
    p.backend.cursor = Some(OsPoint { x: 5.0, y: 5.0 });
    p.backend.prompt_after = Some(3);
    let to = OsPoint { x: 300.0, y: 300.0 };
    let r = p.perform(&drag_action(), &[IN_FIXTURE, to], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    let posted = &p.backend.posted;
    assert!(matches!(
        posted[posted.len() - 2],
        InputEvent::MouseDrag { at } if at == IN_FIXTURE
    ));
    assert_eq!(released_at(&p), IN_FIXTURE);
}

#[test]
fn a_screen_that_locks_during_a_drag_drops_back_where_it_started() {
    // After the move, and after the button is down.
    for after in [1, 3] {
        let mut p = provider();
        p.backend.cursor = Some(OsPoint { x: 5.0, y: 5.0 });
        p.backend.lock_after = Some(after);
        let to = OsPoint { x: 300.0, y: 300.0 };
        let r = p.perform(&drag_action(), &[IN_FIXTURE, to], &on_app(FIXTURE));
        assert_eq!(r, Err(ProviderError::FailedAfterStart));
        let dragged_to_the_end =
            |e: &InputEvent| matches!(e, InputEvent::MouseDrag { at } if *at == to);
        assert!(!p.backend.posted.iter().any(dragged_to_the_end));
        let pressed = |e: &InputEvent| matches!(e, InputEvent::MouseDown { .. });
        assert_eq!(p.backend.posted.iter().any(pressed), after > 1);
        assert!(held_nothing(&p));
    }
}

#[test]
fn a_lock_a_prompt_or_secure_input_that_begins_while_typing_ends_it() {
    let set: [fn(&mut TestBackend); 3] = [
        |b| b.lock_after = Some(1),
        |b| b.prompt_after = Some(1),
        |b| b.secure_after = Some(1),
    ];
    for set in set {
        let mut p = provider();
        set(&mut p.backend);
        let r = p.perform(&type_text(&"a".repeat(45)), &[], &FocusConstraint::Device);
        assert_eq!(r, Err(ProviderError::FailedAfterStart));
        assert_eq!(p.backend.posted.len(), 1, "{:?}", p.backend.posted);
        assert!(held_nothing(&p));
    }
}

#[test]
fn text_after_a_tab_or_return_never_reaches_the_password_field_it_moved_to() {
    for text in ["name\tsecret", "name\nsecret"] {
        let mut p = provider();
        p.backend.password_field_lag_ms = Some(100);
        let r = p.perform(&type_text(text), &[], &on_app(FIXTURE));
        assert_eq!(r, Err(ProviderError::FailedAfterStart), "{text:?}");
        // The name and the key, nothing of what follows.
        assert_eq!(p.backend.posted.len(), 3, "{:?}", p.backend.posted);
        assert!(held_nothing(&p));
    }
}

#[test]
fn the_command_after_a_click_a_key_or_text_sees_the_password_field_it_moved_to() {
    let cases = [
        // A click: the move, the press and the release.
        (click(Button::Left, 1, Vec::new()), vec![IN_FIXTURE], 3),
        // A key that is neither Tab nor Return.
        (key(&["down"]), Vec::new(), 2),
        // Text that a program answers by moving on, as from one digit's field to the next.
        (type_text("1234"), Vec::new(), 1),
    ];
    for (action, points, events) in cases {
        let mut p = provider();
        p.backend.moves_to_password = Some((events, 100));
        p.perform(&action, &points, &on_app(FIXTURE)).unwrap();
        let posted = p.backend.posted.len();
        assert_eq!(
            p.perform(&type_text("secret"), &[], &on_app(FIXTURE)),
            Err(ProviderError::SecureInput),
            "{action:?}"
        );
        assert_eq!(p.backend.posted.len(), posted, "{action:?}");
    }
}

#[test]
fn a_program_that_moves_to_a_password_field_while_text_is_typed_gets_time_to_say_so() {
    let mut p = provider();
    p.backend.moves_to_password = Some((2, 3));
    assert_eq!(
        p.perform(&type_text(&"a".repeat(70)), &[], &on_app(FIXTURE)),
        Err(ProviderError::FailedAfterStart)
    );
    assert_eq!(p.backend.posted.len(), 2, "{:?}", p.backend.posted);
    assert!(held_nothing(&p));
}

#[test]
fn the_command_after_a_tab_or_return_sees_the_password_field_it_moved_to() {
    let tab = DesktopAction::KeyPress {
        combo: KeyCombo::parse(&["tab".to_owned()]).unwrap(),
    };
    for action in [tab, type_text("name\n")] {
        let mut p = provider();
        p.backend.password_field_lag_ms = Some(100);
        p.perform(&action, &[], &on_app(FIXTURE)).unwrap();
        assert_eq!(
            p.preflight(&type_text("secret")),
            Err(ProviderError::SecureInput),
            "{action:?}"
        );
    }
}

#[test]
fn a_prompt_opened_by_the_first_click_gets_no_second_one() {
    let mut p = provider();
    // The move and the first click.
    p.backend.prompt_after = Some(3);
    let double = click(Button::Left, 2, vec![]);
    let r = p.perform(&double, &[IN_FIXTURE], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted.len(), 3, "{:?}", p.backend.posted);
    assert!(held_nothing(&p));
}

#[test]
fn a_stop_that_lands_before_the_first_event_sends_nothing() {
    for action in [type_text("abc"), drag_action()] {
        let lane = Arc::new(StopLane::new());
        let mut p = MacProvider::new(TestBackend::new()).interrupt_on(Arc::clone(&lane));
        lane.pause();
        let to = OsPoint { x: 300.0, y: 300.0 };
        let r = p.perform(&action, &[IN_FIXTURE, to], &on_app(FIXTURE));
        assert_eq!(r, Err(ProviderError::TargetGone));
        assert!(p.backend.posted.is_empty());
    }
}

#[test]
fn no_query_starts_once_a_stop_has_landed() {
    // Before the next typed piece: keyboard focus is not asked for again.
    let lane = Arc::new(StopLane::new());
    let mut p = MacProvider::new(TestBackend::new()).interrupt_on(Arc::clone(&lane));
    p.backend.stop_after = Some((1, lane));
    let r = p.perform(&type_text(&"a".repeat(45)), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.focus_queries.get(), 1);

    // Landed during the focus query: the focused app's process is not looked up after it.
    let lane = Arc::new(StopLane::new());
    let mut p = MacProvider::new(TestBackend::new()).interrupt_on(Arc::clone(&lane));
    p.backend.stops_on_focus = Some(lane);
    let r = p.perform(&type_text("a"), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::TargetGone));
    assert!(p.backend.posted.is_empty());
    // The one lookup is of the constrained app, before the action.
    assert_eq!(p.backend.pid_queries.get(), 1);

    // Before a pointer event: the window under the point is not asked for.
    let lane = Arc::new(StopLane::new());
    let mut p = MacProvider::new(TestBackend::new()).interrupt_on(Arc::clone(&lane));
    lane.stop();
    let action = click(Button::Left, 1, vec![]);
    let r = p.perform(&action, &[IN_FIXTURE], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::TargetGone));
    assert_eq!(p.backend.hit_queries.get(), 0);
    assert!(p.backend.posted.is_empty());
}

#[test]
fn a_focus_question_left_unanswered_sends_nothing_even_on_the_whole_computer() {
    // A focus that cannot be read lets a whole-computer command type; one nobody waited
    // for decides nothing.
    let mut p = MacProvider::new(TestBackend::new());
    p.backend.focus_unanswered = true;
    for focus in [FocusConstraint::Device, on_app(FIXTURE), on_window("10")] {
        let r = p.perform(&type_text("a"), &[], &focus);
        assert_eq!(r, Err(ProviderError::TargetGone));
        assert!(p.backend.posted.is_empty());
        assert_eq!(p.cut_short(), Some(&CutShort::FocusUnanswered));
    }
    // The stop the wait gives up for is seen by the wait itself.
    let lane = Arc::new(StopLane::new());
    let mut p = MacProvider::new(TestBackend::new()).interrupt_on(Arc::clone(&lane));
    p.backend.focus_unanswered = true;
    p.backend.stops_on_focus = Some(lane);
    let r = p.perform(&key(&["cmd", "s"]), &[], &FocusConstraint::Device);
    assert!(r.is_err(), "{r:?}");
    assert!(p
        .backend
        .posted
        .iter()
        .all(|e| matches!(e, InputEvent::KeyDown { .. } | InputEvent::KeyUp { .. })));
    assert!(held_nothing(&p));
}

#[test]
fn an_action_cut_short_says_why() {
    let mut p = MacProvider::new(TestBackend::new());
    p.perform(&type_text("a"), &[], &on_app(FIXTURE)).unwrap();
    assert_eq!(p.cut_short(), None);

    p.backend.focus(&WindowId::new("20").unwrap());
    assert!(p.perform(&type_text("a"), &[], &on_app(FIXTURE)).is_err());
    assert_eq!(p.cut_short(), Some(&CutShort::FocusElsewhere));

    // The next action starts without the last one's reason.
    p.backend.focus(&WindowId::new("10").unwrap());
    p.perform(&type_text("a"), &[], &on_app(FIXTURE)).unwrap();
    assert_eq!(p.cut_short(), None);

    let lane = Arc::new(StopLane::new());
    let mut p = MacProvider::new(TestBackend::new()).interrupt_on(Arc::clone(&lane));
    p.backend.stop_after = Some((1, lane));
    assert!(p
        .perform(&type_text(&"a".repeat(45)), &[], &on_app(FIXTURE))
        .is_err());
    assert_eq!(p.cut_short(), Some(&CutShort::Stopped));
}

#[test]
fn typing_asks_no_application_for_its_process_per_piece() {
    let mut p = MacProvider::new(TestBackend::new());
    let r = p.perform(&type_text(&"a".repeat(200)), &[], &on_app(FIXTURE));
    assert!(r.is_ok(), "{r:?}");
    assert!(p.backend.focus_queries.get() > 1);
    // The one lookup is of the constrained app, before the action.
    assert_eq!(p.backend.pid_queries.get(), 1);
}

#[test]
fn a_stop_ends_typing_between_two_pieces_and_releases_the_button_of_a_drag() {
    let lane = Arc::new(StopLane::new());
    let mut p = MacProvider::new(TestBackend::new()).interrupt_on(Arc::clone(&lane));
    p.backend.stop_after = Some((1, Arc::clone(&lane)));
    let r = p.perform(&type_text(&"a".repeat(45)), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted.len(), 1);

    let lane = Arc::new(StopLane::new());
    let mut p = MacProvider::new(TestBackend::new()).interrupt_on(Arc::clone(&lane));
    // Stopped right after the button goes down.
    p.backend.stop_after = Some((2, Arc::clone(&lane)));
    let drag = DesktopAction::PointerDrag {
        capture: capture_id(),
        from: PixelPoint { x: 0, y: 0 },
        to: PixelPoint { x: 1, y: 1 },
    };
    let to = OsPoint { x: 300.0, y: 300.0 };
    let r = p.perform(&drag, &[IN_FIXTURE, to], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert!(matches!(
        p.backend.posted.last(),
        Some(InputEvent::MouseUp {
            button: MouseButton::Left,
            ..
        })
    ));
    assert!(held_nothing(&p));
}

#[test]
fn the_person_taking_over_ends_typing_between_two_pieces() {
    let mut p = provider();
    p.backend.person_after = Some(1);
    let r = p.perform(&type_text(&"a".repeat(45)), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted.len(), 1, "{:?}", p.backend.posted);
    assert!(held_nothing(&p));
}

#[test]
fn input_the_person_made_first_sends_nothing() {
    let actions = [
        (type_text("hello"), vec![]),
        (click(Button::Left, 1, vec![]), vec![IN_FIXTURE]),
        (drag_action(), vec![IN_FIXTURE, IN_FIXTURE]),
    ];
    for (action, points) in actions {
        let mut p = provider();
        p.backend.person_after = Some(0);
        let r = p.perform(&action, &points, &on_app(FIXTURE));
        assert_eq!(r, Err(ProviderError::TakenOver), "{action:?}");
        assert!(p.backend.posted.is_empty(), "{action:?}");
    }
}

#[test]
fn the_person_taking_over_a_drag_releases_without_moving_back() {
    let mut p = provider();
    // The move, the press and two steps go out; then the person moves the mouse.
    p.backend.person_after = Some(4);
    let to = OsPoint { x: 300.0, y: 300.0 };
    let r = p.perform(&drag_action(), &[IN_FIXTURE, to], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    let posted = &p.backend.posted;
    assert_eq!(posted.len(), 5, "{posted:?}");
    let InputEvent::MouseDrag { at: reached } = posted[3] else {
        panic!("not a drag step: {posted:?}");
    };
    assert_eq!(released_at(&p), reached);
    assert!(held_nothing(&p));
}

#[test]
fn a_watch_that_ends_during_an_action_ends_it_like_the_person() {
    let mut p = provider();
    p.backend.watch_ends_after = Some(1);
    let r = p.perform(&type_text(&"a".repeat(45)), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted.len(), 1);
    assert!(held_nothing(&p));
}

#[test]
fn a_failed_post_after_a_press_releases_it_and_the_outcome_is_unknown() {
    let mut p = provider();
    // The button goes down, then every post fails.
    p.backend.fail_from = Some(2);
    let r = p.perform(
        &click(Button::Left, 1, vec![]),
        &[IN_FIXTURE],
        &on_app(FIXTURE),
    );
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert!(held_nothing(&p));
    // A failure before anything was sent keeps the backend's own error.
    let mut p = provider();
    p.backend.fail_from = Some(0);
    let r = p.perform(&type_text("x"), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert!(p.backend.posted.is_empty());
}

#[test]
fn release_all_lets_go_of_what_is_held_even_when_dropped() {
    let mut p = provider();
    p.held_buttons.insert(MouseButton::Left);
    p.held_keys.insert(0x37, Some(FIXTURE_PID));
    p.release_all();
    assert!(held_nothing(&p));
    assert_eq!(p.backend.posted.len(), 2);
    // Each is released where it was pressed: a button in the session, a key in its process.
    assert_eq!(p.backend.delivered, [None, Some(FIXTURE_PID)]);
    p.release_all();
    assert_eq!(p.backend.posted.len(), 2);
}

#[test]
fn preflight_refuses_with_the_contract_s_codes_and_never_needs_more_than_it_uses() {
    let capture = DesktopAction::Capture {
        target: CaptureTarget::Screen,
        region: None,
        max_width: None,
        format: ImageFormat::Png,
    };
    let wait = DesktopAction::Wait { ms: 10 };
    let pointer = click(Button::Left, 1, vec![]);
    let mut p = provider();
    p.backend.locked = true;
    assert_eq!(p.preflight(&capture), Err(ProviderError::ScreenLocked));
    assert_eq!(p.preflight(&wait), Ok(()));
    let mut p = provider();
    p.backend.screen_recording = false;
    assert_eq!(
        p.preflight(&capture),
        Err(ProviderError::OsPermissionMissing(
            Permission::ScreenRecording
        ))
    );
    assert_eq!(p.preflight(&pointer), Ok(()));
    assert_eq!(
        p.preflight(&DesktopAction::ListWindows { app: None }),
        Ok(())
    );
    let mut p = provider();
    p.backend.accessibility = false;
    assert_eq!(
        p.preflight(&pointer),
        Err(ProviderError::OsPermissionMissing(
            Permission::Accessibility
        ))
    );
    assert_eq!(p.preflight(&capture), Ok(()));
    assert_eq!(p.preflight(&DesktopAction::ClipboardRead), Ok(()));
    let mut p = provider();
    p.backend.secure = true;
    assert_eq!(
        p.preflight(&type_text("x")),
        Err(ProviderError::SecureInput)
    );
    assert_eq!(
        p.preflight(&key(&["enter"])),
        Err(ProviderError::SecureInput)
    );
    assert_eq!(p.preflight(&pointer), Ok(()));
    let mut p = provider();
    p.backend.prompt = true;
    assert_eq!(p.preflight(&pointer), Err(ProviderError::PermissionPrompt));
    assert_eq!(p.preflight(&capture), Ok(()));
    let mut p = provider();
    assert_eq!(
        p.preflight(&key(&["super", "a"])),
        Err(ProviderError::UnsupportedAction)
    );
    assert_eq!(
        p.preflight(&key(&["f21"])),
        Err(ProviderError::UnsupportedAction)
    );
    assert_eq!(
        p.preflight(&click(Button::Left, 1, vec![Modifier::Super])),
        Err(ProviderError::UnsupportedAction)
    );
}

#[test]
fn a_capture_maps_its_pixels_to_points_like_the_session_expects() {
    let b = TestBackend::new();
    let displays = b.displays();
    let windows = b.windows();
    let display = |id: &str| CaptureTarget::Display(DisplayId::new(id).unwrap());
    // A Retina display, whole, at full resolution.
    let plan = plan_capture(&displays, &windows, &display("1"), None, None).unwrap();
    assert_eq!(plan.source, CaptureSource::Display(1));
    assert_eq!((plan.transform.width, plan.transform.height), (2880, 1800));
    assert_eq!(plan.transform.scale, 2.0);
    assert_eq!(plan.rect.width, 1440.0);
    // A region of it, in its pixels, then scaled down to 100 pixels wide.
    let region = Region {
        x: 200,
        y: 100,
        width: 400,
        height: 300,
    };
    let plan = plan_capture(&displays, &windows, &display("1"), Some(region), Some(100)).unwrap();
    assert_eq!((plan.rect.x, plan.rect.y), (100.0, 50.0));
    assert_eq!((plan.rect.width, plan.rect.height), (200.0, 150.0));
    assert_eq!(
        (plan.transform.origin_x, plan.transform.origin_y),
        (100.0, 50.0)
    );
    assert_eq!((plan.transform.width, plan.transform.height), (100, 75));
    assert_eq!(plan.transform.scale, 0.5);
    // A pixel maps back to the point it shows.
    let p = plan.transform.to_os(PixelPoint { x: 50, y: 10 }).unwrap();
    assert_eq!((p.x, p.y), (200.0, 70.0));
    // A window on the second display, relative to the window.
    let w = CaptureTarget::Window(WindowId::new("20").unwrap());
    let plan = plan_capture(&displays, &windows, &w, None, None).unwrap();
    assert_eq!(plan.source, CaptureSource::Window(20));
    assert_eq!((plan.rect.x, plan.rect.y), (0.0, 0.0));
    assert_eq!(
        (plan.transform.origin_x, plan.transform.origin_y),
        (1600.0, 100.0)
    );
    // The whole screen, every display at one pixel per point.
    let plan = plan_capture(&displays, &windows, &CaptureTarget::Screen, None, None).unwrap();
    assert_eq!((plan.transform.width, plan.transform.height), (2720, 900));
    assert!(matches!(&plan.source, CaptureSource::Screen(parts) if parts.len() == 2));
    // A region outside the target, a missing display or a non-numeric id is gone.
    let outside = Region {
        x: 2800,
        y: 0,
        width: 100,
        height: 10,
    };
    for (target, region) in [
        (display("1"), Some(outside)),
        (display("9"), None),
        (CaptureTarget::Window(WindowId::new("nope").unwrap()), None),
    ] {
        assert_eq!(
            plan_capture(&displays, &windows, &target, region, None),
            Err(ProviderError::TargetGone)
        );
    }
}

#[test]
fn a_capture_reports_the_cursor_only_inside_the_image_and_asks_for_the_planned_pixels() {
    let mut p = provider();
    p.backend.cursor = Some(OsPoint { x: 10.0, y: 20.0 });
    let action = DesktopAction::Capture {
        target: CaptureTarget::Display(DisplayId::new("1").unwrap()),
        region: None,
        max_width: Some(1440),
        format: ImageFormat::Jpeg,
    };
    let ActionOutput::Frame(frame) = p.perform(&action, &[], &FocusConstraint::Device).unwrap()
    else {
        panic!("a capture returns a frame");
    };
    assert_eq!(frame.cursor, Some(PixelPoint { x: 10, y: 20 }));
    assert_eq!(frame.data, [1, 2, 3]);
    let asked = &p.backend.captures[0];
    assert_eq!((asked.width, asked.height), (1440, 900));
    assert_eq!(asked.format, ImageFormat::Jpeg);
    p.backend.cursor = Some(OsPoint { x: 2000.0, y: 20.0 });
    let frame = p.recapture(&action, 720, 60).unwrap();
    assert_eq!(frame.cursor, None);
    assert_eq!(p.backend.captures[1].quality, 60);
    assert_eq!(p.backend.captures[1].width, 720);
}

#[test]
fn targets_resolve_to_what_is_on_the_desktop_and_display_changes_are_seen() {
    let mut p = provider();
    let state =
        |p: &MacProvider<TestBackend>, id: &str| p.resolve(&TargetId::new(id).unwrap()).resolved;
    assert_eq!(state(&p, "screen"), Resolved::Screen);
    assert_eq!(state(&p, "display:2"), Resolved::Display);
    assert_eq!(state(&p, "display:3"), Resolved::Missing);
    assert_eq!(
        state(&p, "window:20"),
        Resolved::Window {
            app_id: OTHER.into()
        }
    );
    assert_eq!(state(&p, "window:21"), Resolved::Missing);
    let before = p.display_generation();
    assert_eq!(p.display_generation(), before);
    p.backend.displays[1].scale_factor = 2.0;
    assert_ne!(p.display_generation(), before);
}

#[test]
fn app_and_window_focus_stay_inside_the_constraint() {
    let mut p = provider();
    let other = AppId::new(OTHER).unwrap();
    let fixture = AppId::new(FIXTURE).unwrap();
    let focus_other = DesktopAction::FocusApp { app: other.clone() };
    assert_eq!(
        p.perform(&focus_other, &[], &on_app(FIXTURE)),
        Err(ProviderError::TargetGone)
    );
    assert_eq!(
        p.perform(
            &DesktopAction::OpenApp { app: other },
            &[],
            &on_window("10")
        ),
        Err(ProviderError::TargetGone)
    );
    p.perform(
        &DesktopAction::OpenApp {
            app: fixture.clone(),
        },
        &[],
        &on_window("10"),
    )
    .unwrap();
    let raise_other = DesktopAction::FocusWindow {
        window: WindowId::new("20").unwrap(),
    };
    assert_eq!(
        p.perform(&raise_other, &[], &on_app(FIXTURE)),
        Err(ProviderError::TargetGone)
    );
    p.perform(&focus_other, &[], &FocusConstraint::Device)
        .unwrap();
    assert_eq!(p.backend.opened, [fixture]);
    assert_eq!(p.backend.activated.len(), 1);
    assert!(p.backend.raised.is_empty());
}

#[test]
fn a_wait_sleeps_in_slices_and_ends_early_on_a_stop() {
    let mut p = provider();
    p.perform(
        &DesktopAction::Wait { ms: 120 },
        &[],
        &FocusConstraint::Device,
    )
    .unwrap();
    assert_eq!(p.backend.slept, 120);
    let lane = Arc::new(StopLane::new());
    lane.stop();
    let mut p = MacProvider::new(TestBackend::new()).interrupt_on(lane);
    p.perform(
        &DesktopAction::Wait { ms: 5_000 },
        &[],
        &FocusConstraint::Device,
    )
    .unwrap();
    assert_eq!(p.backend.slept, 0);
}

#[test]
fn keys_and_text_under_an_app_or_window_constraint_go_to_that_app_s_process_only() {
    let mut p = provider();
    p.perform(&key(&["cmd", "s"]), &[], &on_app(FIXTURE))
        .unwrap();
    p.perform(&type_text("hi"), &[], &on_window("10")).unwrap();
    assert!(!p.backend.posted.is_empty());
    assert!(p
        .backend
        .delivered
        .iter()
        .all(|to| *to == Some(FIXTURE_PID)));
    // The whole computer posts to the session.
    let before = p.backend.delivered.len();
    p.perform(&type_text("hi"), &[], &FocusConstraint::Device)
        .unwrap();
    assert!(p.backend.delivered[before..].iter().all(Option::is_none));
}

/// Every kind of pointer action, with the points it takes.
fn pointer_actions() -> [(DesktopAction, Vec<OsPoint>); 4] {
    let to = OsPoint { x: 300.0, y: 300.0 };
    let scroll = DesktopAction::PointerScroll {
        capture: capture_id(),
        at: PixelPoint { x: 0, y: 0 },
        dx: 0,
        dy: 3,
    };
    let moved = DesktopAction::PointerMove {
        capture: capture_id(),
        at: PixelPoint { x: 0, y: 0 },
    };
    [
        (moved, vec![IN_FIXTURE]),
        (click(Button::Right, 2, vec![]), vec![IN_FIXTURE]),
        (scroll, vec![IN_FIXTURE]),
        (drag_action(), vec![IN_FIXTURE, to]),
    ]
}

/// Another app's window over `b`, above every other.
fn other_window_over(b: Bounds) -> StackedWindow {
    StackedWindow {
        id: WindowId::new("900").unwrap(),
        app: Some(AppId::new(OTHER).unwrap()),
        bounds: b,
    }
}

#[test]
fn pointer_events_under_a_constraint_go_to_the_session_where_a_view_receives_them() {
    for focus in [on_window("10"), on_app(FIXTURE)] {
        for (action, points) in pointer_actions() {
            let mut p = provider();
            p.perform(&action, &points, &focus).unwrap();
            assert!(!p.backend.posted.is_empty(), "{action:?}");
            assert!(
                p.backend.delivered.iter().all(Option::is_none),
                "{action:?}"
            );
            assert!(held_nothing(&p));
        }
    }
    // A modifier of a click is a key event, which goes to the app's process.
    let mut p = provider();
    let shift_click = click(Button::Left, 1, vec![Modifier::Shift]);
    p.perform(&shift_click, &[IN_FIXTURE], &on_window("10"))
        .unwrap();
    for (event, to) in p.backend.posted.iter().zip(&p.backend.delivered) {
        let key = matches!(event, InputEvent::KeyDown { .. } | InputEvent::KeyUp { .. });
        assert_eq!(*to, key.then_some(FIXTURE_PID), "{event:?}");
    }
}

#[test]
fn a_covered_target_receives_no_pointer_event_at_all() {
    for focus in [on_window("10"), on_app(FIXTURE)] {
        for (action, points) in pointer_actions() {
            let mut p = provider();
            p.backend.overlays = vec![other_window_over(bounds(0, 0, 1440, 900))];
            let r = p.perform(&action, &points, &focus);
            assert_eq!(r, Err(ProviderError::TargetGone), "{action:?}");
            assert!(p.backend.posted.is_empty(), "{action:?}");
        }
    }
    // Another window of the same app over the point: the grant names one window.
    let mut p = provider();
    let mut sibling = other_window_over(bounds(0, 0, 1440, 900));
    sibling.app = Some(AppId::new(FIXTURE).unwrap());
    p.backend.overlays = vec![sibling];
    let left = click(Button::Left, 1, vec![]);
    let r = p.perform(&left, &[IN_FIXTURE], &on_window("10"));
    assert_eq!(r, Err(ProviderError::TargetGone));
    assert!(p.backend.posted.is_empty());
}

#[test]
fn a_window_that_appears_between_two_clicks_is_not_clicked() {
    let mut p = provider();
    // The move, the first press and release go out; then a window covers the point.
    p.backend.covers_after = Some((3, other_window_over(bounds(0, 0, 1440, 900))));
    let double = click(Button::Left, 2, vec![]);
    let r = p.perform(&double, &[IN_FIXTURE], &on_window("10"));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted.len(), 3, "{:?}", p.backend.posted);
    assert!(held_nothing(&p));
}

#[test]
fn a_window_the_move_raised_is_not_pressed_on() {
    let mut p = provider();
    p.backend.covers_after = Some((1, other_window_over(bounds(0, 0, 1440, 900))));
    let to = OsPoint { x: 300.0, y: 300.0 };
    let r = p.perform(&drag_action(), &[IN_FIXTURE, to], &on_window("10"));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted, [InputEvent::MouseMove { at: IN_FIXTURE }]);
}

#[test]
fn a_constrained_drag_whose_path_crosses_another_window_is_not_started() {
    // Both ends are on the fixture window; another app's window lies on the way.
    let crossing = other_window_over(bounds(240, 240, 20, 20));
    let to = OsPoint { x: 300.0, y: 300.0 };
    let mut p = provider();
    p.backend.overlays = vec![crossing];
    for focus in [on_window("10"), on_app(FIXTURE)] {
        let r = p.perform(&drag_action(), &[IN_FIXTURE, to], &focus);
        assert_eq!(r, Err(ProviderError::TargetGone));
        assert!(p.backend.posted.is_empty());
    }
    // The whole computer drags over whatever is there.
    p.perform(&drag_action(), &[IN_FIXTURE, to], &FocusConstraint::Device)
        .unwrap();
}

#[test]
fn a_scroll_waits_for_the_cursor_and_is_not_sent_elsewhere() {
    let (scroll, points) = pointer_actions()[2].clone();
    for cursor in [None, Some(IN_OTHER)] {
        let mut p = provider();
        p.backend.cursor = cursor;
        p.backend.cursor_stuck = true;
        let r = p.perform(&scroll, &points, &on_window("10"));
        assert_eq!(r, Err(ProviderError::FailedAfterStart));
        assert_eq!(p.backend.posted, [InputEvent::MouseMove { at: IN_FIXTURE }]);
        assert!(p.backend.slept > 0);
    }
    let mut p = provider();
    p.perform(&scroll, &points, &on_window("10")).unwrap();
    assert_eq!(
        p.backend.posted.last(),
        Some(&InputEvent::Scroll {
            at: IN_FIXTURE,
            dx: 0,
            dy: 3
        })
    );
}

#[test]
fn keys_under_a_window_constraint_go_to_the_process_that_owns_the_window() {
    // A second process of the fixture app owns window 10.
    const SECOND_PID: i32 = FIXTURE_PID + 1000;
    let mut p = provider();
    p.backend.window_pids.insert("10", SECOND_PID);
    p.perform(&type_text("a"), &[], &on_window("10")).unwrap();
    p.perform(&key(&["cmd", "s"]), &[], &on_window("10"))
        .unwrap();
    assert!(!p.backend.delivered.is_empty());
    assert!(p.backend.delivered.iter().all(|to| *to == Some(SECOND_PID)));
}

#[test]
fn input_for_an_app_that_is_not_running_is_refused_with_nothing_sent() {
    let mut p = provider();
    p.backend.stopped_apps.push(AppId::new(FIXTURE).unwrap());
    for focus in [on_app(FIXTURE), on_window("10"), on_window("99")] {
        let r = p.perform(&type_text("hi"), &[], &focus);
        assert_eq!(r, Err(ProviderError::TargetGone));
        let r = p.perform(&click(Button::Left, 1, vec![]), &[IN_FIXTURE], &focus);
        assert_eq!(r, Err(ProviderError::TargetGone));
    }
    assert!(p.backend.posted.is_empty());
}

#[test]
fn a_click_with_a_modifier_needs_keyboard_focus_inside_the_constraint() {
    let mut p = provider();
    p.backend.focus(&WindowId::new("20").unwrap());
    let shift_click = click(Button::Left, 1, vec![Modifier::Shift]);
    let r = p.perform(&shift_click, &[IN_FIXTURE], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::TargetGone));
    assert!(p.backend.posted.is_empty());
    // Focus moves away once the pointer moved: the modifier is not sent.
    p.backend.focus(&WindowId::new("10").unwrap());
    p.backend.focus_moves = Some((1, WindowId::new("20").unwrap()));
    let r = p.perform(&shift_click, &[IN_FIXTURE], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted, [InputEvent::MouseMove { at: IN_FIXTURE }]);
    assert!(held_nothing(&p));
    // A plain click sends no key, so keyboard focus does not matter.
    p.perform(
        &click(Button::Left, 1, vec![]),
        &[IN_FIXTURE],
        &on_app(FIXTURE),
    )
    .unwrap();
}

#[test]
fn a_click_under_an_overlay_is_refused_unless_the_overlay_is_the_app_s_own() {
    let mut p = provider();
    let overlay = |app: Option<&str>| StackedWindow {
        id: WindowId::new("900").unwrap(),
        app: app.map(|a| AppId::new(a).unwrap()),
        bounds: bounds(0, 0, 1440, 900),
    };
    let plain = click(Button::Left, 1, vec![]);
    // An overlay whose owner is unknown, or another app's, covers the fixture window.
    for o in [overlay(None), overlay(Some(OTHER))] {
        p.backend.overlays = vec![o];
        for focus in [on_app(FIXTURE), on_window("10")] {
            assert_eq!(
                p.perform(&plain, &[IN_FIXTURE], &focus),
                Err(ProviderError::TargetGone)
            );
        }
    }
    assert!(p.backend.posted.is_empty());
    // The app's own panel is the app.
    p.backend.overlays = vec![overlay(Some(FIXTURE))];
    p.perform(&plain, &[IN_FIXTURE], &on_app(FIXTURE)).unwrap();
    // The whole computer clicks whatever is there.
    p.backend.overlays = vec![overlay(None)];
    p.perform(&plain, &[IN_FIXTURE], &FocusConstraint::Device)
        .unwrap();
}

#[test]
fn a_window_stack_that_cannot_be_read_refuses_constrained_pointer_input() {
    let mut p = provider();
    p.backend.stack_unreadable = true;
    let plain = click(Button::Left, 1, vec![]);
    assert_eq!(
        p.perform(&plain, &[IN_FIXTURE], &on_app(FIXTURE)),
        Err(ProviderError::TargetGone)
    );
    assert!(p.backend.posted.is_empty());
    p.perform(&plain, &[IN_FIXTURE], &FocusConstraint::Device)
        .unwrap();
}

#[test]
fn keys_follow_the_os_focused_window_and_fail_closed_when_it_cannot_be_read() {
    let mut p = provider();
    // A panel of the fixture app has focus: it is the app, but not the target window.
    p.backend.panel_focus = Some(AppId::new(FIXTURE).unwrap());
    assert_eq!(
        p.perform(&type_text("hi"), &[], &on_window("10")),
        Err(ProviderError::TargetGone)
    );
    assert!(p.backend.posted.is_empty());
    p.perform(&type_text("hi"), &[], &on_app(FIXTURE)).unwrap();
    // Focus that cannot be read refuses every constrained key, before anything is sent.
    p.backend.panel_focus = None;
    p.backend.focus_unreadable = true;
    let sent = p.backend.posted.len();
    for focus in [on_app(FIXTURE), on_window("10")] {
        assert_eq!(
            p.perform(&key(&["cmd", "s"]), &[], &focus),
            Err(ProviderError::TargetGone)
        );
    }
    assert_eq!(p.backend.posted.len(), sent);
    p.perform(&type_text("hi"), &[], &FocusConstraint::Device)
        .unwrap();
}

#[test]
fn input_and_waits_are_refused_on_the_main_thread_where_a_stop_cannot_reach_them() {
    let mut p = provider();
    p.backend.main_thread = true;
    for action in [
        type_text("hi"),
        click(Button::Left, 1, vec![]),
        DesktopAction::Wait { ms: 10 },
    ] {
        assert_eq!(
            p.preflight(&action),
            Err(ProviderError::UnsupportedEnvironment)
        );
    }
    // Observing has no effect to stop.
    assert_eq!(p.preflight(&DesktopAction::ListDisplays), Ok(()));
}

#[test]
fn a_window_to_raise_is_picked_by_frame_then_title_and_never_guessed() {
    let b = bounds(10, 20, 300, 200);
    let other = bounds(0, 0, 50, 50);
    let c = |bounds: Bounds, title: &str| (Some(bounds), Some(title.to_owned()));
    assert_eq!(pick_window(&[c(other, "a"), c(b, "b")], b, None), Ok(1));
    let twins = [c(b, "Notes"), c(b, "Draft"), (None, None)];
    assert_eq!(pick_window(&twins, b, Some("Draft")), Ok(1));
    // Same frame and no title to tell them apart, or the same title too: refused, saying why.
    assert_eq!(pick_window(&twins, b, None), Err(WindowMatch::Ambiguous(2)));
    let same = [c(b, "Notes"), c(b, "Notes")];
    let e = pick_window(&same, b, Some("Notes")).unwrap_err();
    assert_eq!(e, WindowMatch::Ambiguous(2));
    assert!(e.to_string().contains("2 Accessibility windows"));
    assert_eq!(
        pick_window(&[c(other, "a")], b, None),
        Err(WindowMatch::NoMatch)
    );
}

/// The other app stands for Dewee Desktop: its process is one of the own processes.
fn beside_dewee() -> MacProvider<TestBackend> {
    provider().own_processes(OwnProcesses::new(&[OTHER_PID]))
}

#[test]
fn no_input_reaches_a_window_of_dewee_desktop_itself() {
    // A click over its window, even on the whole computer, sends nothing.
    let left = click(Button::Left, 1, vec![]);
    let mut p = beside_dewee();
    let r = p.perform(&left, &[IN_OTHER], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::OwnWindow));
    assert!(p.backend.posted.is_empty());
    // A drag that would drop on it does not start.
    let r = p.perform(
        &drag_action(),
        &[IN_FIXTURE, IN_OTHER],
        &FocusConstraint::Device,
    );
    assert_eq!(r, Err(ProviderError::OwnWindow));
    assert!(p.backend.posted.is_empty());
    // Elsewhere on screen it clicks as before.
    p.perform(&left, &[IN_FIXTURE], &FocusConstraint::Device)
        .unwrap();
    // Keys while it has keyboard focus are refused, with nothing typed.
    let mut p = beside_dewee();
    let other = p
        .backend
        .windows
        .borrow()
        .iter()
        .find(|w| w.app.as_str() == OTHER)
        .map(|w| w.id.clone())
        .unwrap();
    p.backend.focus(&other);
    let r = p.perform(&type_text("y"), &[], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::OwnWindow));
    assert!(p.backend.posted.is_empty());
    assert!(held_nothing(&p));
    // Nor can a grant name it as the app to send events to.
    let mut p = beside_dewee();
    let r = p.perform(&type_text("y"), &[], &on_app(OTHER));
    assert_eq!(r, Err(ProviderError::OwnWindow));
    assert!(p.backend.posted.is_empty());
}

#[test]
fn no_input_reaches_a_system_alert_such_as_the_consent_prompt() {
    // The alert's process is no own process, but its alerts are never an agent's to answer.
    let mut p = provider();
    let alert = AppId::new("com.apple.UserNotificationCenter").unwrap();
    p.backend.panel_focus = Some(alert);
    let r = p.perform(&type_text("y"), &[], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::OwnWindow));
    assert!(p.backend.posted.is_empty());
}

#[test]
fn hit_test_override_allows_through_click_through_overlays_and_still_fails_closed() {
    let mut p = provider();
    // Simulate a full-screen click-through overlay (such as Dock or Magnet) sitting above
    // every window in `window_stack()`.
    p.backend.overlays.push(StackedWindow {
        id: WindowId::new("28").unwrap(),
        app: Some(AppId::new("com.apple.dock").unwrap()),
        bounds: bounds(0, 0, 1440, 900),
    });
    let plain = click(Button::Left, 1, vec![]);
    // Without hit-test override, the overlay blocks the click.
    assert_eq!(
        p.perform(&plain, &[IN_FIXTURE], &on_window("10")),
        Err(ProviderError::TargetGone)
    );
    // When OS hit-testing resolves through the click-through overlay to the fixture window,
    // the click is allowed.
    p.backend.hit_override = Some(Some(StackedWindow {
        id: WindowId::new("10").unwrap(),
        app: Some(AppId::new(FIXTURE).unwrap()),
        bounds: bounds(100, 100, 800, 600),
    }));
    p.perform(&plain, &[IN_FIXTURE], &on_window("10")).unwrap();
    // When OS hit-testing returns None (failed or ambiguous), constrained clicks fail closed.
    p.backend.hit_override = Some(None);
    assert_eq!(
        p.perform(&plain, &[IN_FIXTURE], &on_window("10")),
        Err(ProviderError::TargetGone)
    );
    // When OS hit-testing hits another app's interactive window, clicks are refused.
    p.backend.hit_override = Some(Some(StackedWindow {
        id: WindowId::new("20").unwrap(),
        app: Some(AppId::new(OTHER).unwrap()),
        bounds: bounds(100, 100, 800, 600),
    }));
    assert_eq!(
        p.perform(&plain, &[IN_FIXTURE], &on_app(FIXTURE)),
        Err(ProviderError::TargetGone)
    );
}

#[test]
fn takeover_is_reliable_only_while_the_persons_input_is_watched() {
    let mut p = provider();
    assert_eq!(p.info().takeover, TakeoverSupport::Reliable);
    p.backend.unwatched = true;
    assert_eq!(p.info().takeover, TakeoverSupport::BestEffort);
}
