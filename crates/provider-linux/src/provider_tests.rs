//! The provider's logic over an in-memory backend: which events each action sends, where
//! they may land, and what is released.

use super::*;
use crate::backend::{CaptureSource, GrabOwner, KeyboardFocus, StackedWindow};
use crate::ids::window_id;
use dewee_desktop_control::TakeoverSupport;
use dewee_desktop_control::{AppInfo, Bounds, DisplayId, DisplayInfo, KeyCombo, PixelPoint};
use dewee_provider_shared::DRAG_STEPS;
use std::cell::RefCell;

pub(crate) const FIXTURE: &str = "dev.dewee.fixture";
pub(crate) const OTHER: &str = "org.example.Other";
/// The boot every test window lives in.
const BOOT: &str = "3f0c9a5e71b2";

/// The fixture's window, X id 0x400001 of process 101.
fn fixture_window() -> WindowId {
    window_id(0x0040_0001, 101, 1_765_000_000, BOOT).unwrap()
}

/// The other app's window, X id 0x600001 of process 202.
fn other_window() -> WindowId {
    window_id(0x0060_0001, 202, 1_765_000_000, BOOT).unwrap()
}

#[derive(Debug)]
pub(crate) struct TestBackend {
    session: SessionKind,
    displays: Vec<DisplayInfo>,
    pub(crate) windows: RefCell<Vec<WindowInfo>>,
    pub(crate) posted: Vec<InputEvent>,
    /// Windows above every app window under the point: menus, panels, docks.
    overlays: Vec<StackedWindow>,
    /// The window tree cannot be read, or another client holds the pointer.
    tree_unreadable: bool,
    /// Keyboard focus cannot be read, another client holds the keyboard, or the focused
    /// window's owner is unknown.
    focus_unreadable: bool,
    /// After this many posted events, keyboard focus moves to this window, once.
    focus_moves: Option<(usize, WindowId)>,
    /// After this many posted events, this window comes on top, once.
    window_appears: Option<(usize, StackedWindow)>,
    /// After this many posted events, this lane stops, once.
    stop_after: Option<(usize, Arc<StopLane>)>,
    /// From this many posted events on, the person has used the mouse just now.
    pub(crate) person_after: Option<usize>,
    /// From this many posted events on, the watch for the person's input has ended.
    pub(crate) watch_ends_after: Option<usize>,
    /// Posts fail from this many posted events on.
    fail_from: Option<usize>,
    /// The post after this many posted events fails, once.
    fail_once_at: Option<usize>,
    /// Keys, with the modifiers held, that another client grabbed on the whole screen.
    global_shortcuts: Vec<(Keysym, Vec<Keysym>)>,
    pub(crate) hotkey: bool,
    capture_granted: bool,
    input_granted: bool,
    pub(crate) locked: bool,
    /// Another client holds the keyboard.
    keyboard_grab: bool,
    /// Another client holds the pointer.
    pointer_grab: bool,
    /// The identified owner of the topmost popup.
    popup: Option<GrabOwner>,
    pub(crate) prompt: bool,
    /// After this many posted events, an authentication prompt comes up, once.
    prompt_after: Option<usize>,
    /// After this many posted events, the screen locks.
    lock_after: Option<usize>,
    captures: Vec<CaptureRequest>,
    /// How often the next character is asked for before it can be typed.
    not_ready: usize,
    /// While the next character is asked for, this lane stops.
    stop_while_waiting: Option<Arc<StopLane>>,
    /// Typed characters may not all have reached the app.
    unconfirmed: bool,
    /// How often a button is asked for before it may go down.
    press_not_ready: usize,
    /// The person uses the mouse while a button is asked for.
    person_while_asked: bool,
    /// This lane stops while the focused application is asked for.
    pub(crate) stop_on_focus: Option<Arc<StopLane>>,
    pub(crate) cursor: Option<OsPoint>,
    pub(crate) clipboard: Option<String>,
    pub(crate) activated: Vec<AppId>,
    pub(crate) opened: Vec<AppId>,
    pub(crate) raised: Vec<WindowId>,
    pub(crate) slept: u64,
    /// The accessibility bus, the focused app and the modal windows the element actions see.
    pub(crate) a11y: Option<std::sync::Arc<dyn crate::accessibility::Accessibility>>,
    pub(crate) focused: Option<crate::backend::FocusedApp>,
    pub(crate) modal: Option<crate::ModalWindows>,
    /// One window's own content can be read, as with the Composite extension.
    pub(crate) pictures: bool,
    /// What the programs do later, each once.
    scheduled: Vec<Scheduled>,
}

/// Something a program does `after_ms` of waiting after the `after_posts`th event was sent.
struct Scheduled {
    after_posts: usize,
    after_ms: u64,
    /// The waiting at which it is due, once the event was sent.
    due: Option<u64>,
    run: Box<dyn FnMut() + Send>,
}

impl std::fmt::Debug for Scheduled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Scheduled({}, {})", self.after_posts, self.after_ms)
    }
}

fn bounds(x: i64, y: i64, width: u32, height: u32) -> Bounds {
    Bounds {
        x,
        y,
        width,
        height,
    }
}

fn window(id: WindowId, app: &str, b: Bounds, display: &str, focused: bool) -> WindowInfo {
    WindowInfo {
        id,
        app: AppId::new(app).unwrap(),
        title: String::new(),
        bounds: b,
        display: DisplayId::new(display).unwrap(),
        focused,
        minimized: false,
    }
}

fn stacked(id: WindowId, app: Option<&str>, b: Bounds) -> StackedWindow {
    StackedWindow {
        id,
        app: app.map(|a| AppId::new(a).unwrap()),
        bounds: b,
    }
}

impl TestBackend {
    pub(crate) fn new(session: SessionKind) -> Self {
        Self {
            session,
            displays: vec![
                DisplayInfo {
                    id: DisplayId::new("70").unwrap(),
                    bounds: bounds(0, 0, 1920, 1080),
                    scale_factor: 1.0,
                    primary: true,
                },
                DisplayInfo {
                    id: DisplayId::new("71").unwrap(),
                    bounds: bounds(1920, 0, 1280, 1024),
                    scale_factor: 1.0,
                    primary: false,
                },
            ],
            windows: RefCell::new(vec![
                window(
                    fixture_window(),
                    FIXTURE,
                    bounds(100, 100, 800, 600),
                    "70",
                    true,
                ),
                window(
                    other_window(),
                    OTHER,
                    bounds(2000, 100, 400, 300),
                    "71",
                    false,
                ),
            ]),
            posted: Vec::new(),
            overlays: Vec::new(),
            tree_unreadable: false,
            focus_unreadable: false,
            focus_moves: None,
            window_appears: None,
            stop_after: None,
            person_after: None,
            watch_ends_after: None,
            fail_from: None,
            fail_once_at: None,
            global_shortcuts: Vec::new(),
            hotkey: true,
            capture_granted: true,
            input_granted: true,
            locked: false,
            keyboard_grab: false,
            pointer_grab: false,
            popup: None,
            prompt: false,
            prompt_after: None,
            lock_after: None,
            captures: Vec::new(),
            not_ready: 0,
            stop_while_waiting: None,
            unconfirmed: false,
            press_not_ready: 0,
            person_while_asked: false,
            stop_on_focus: None,
            cursor: None,
            clipboard: None,
            activated: Vec::new(),
            opened: Vec::new(),
            raised: Vec::new(),
            slept: 0,
            a11y: None,
            focused: None,
            modal: None,
            pictures: false,
            scheduled: Vec::new(),
        }
    }

    /// `run` happens `after_ms` of waiting after the `after_posts`th event was sent; at once
    /// when both have already passed.
    pub(crate) fn later(
        &mut self,
        after_posts: usize,
        after_ms: u64,
        run: impl FnMut() + Send + 'static,
    ) {
        self.scheduled.push(Scheduled {
            after_posts,
            after_ms,
            due: None,
            run: Box::new(run),
        });
    }

    fn run_due(&mut self) {
        let (sent, now) = (self.posted.len(), self.slept);
        self.scheduled.retain_mut(|s| {
            if sent >= s.after_posts && s.due.is_none() {
                s.due = Some(now + s.after_ms);
            }
            let due = s.due.is_some_and(|due| now >= due);
            if due {
                (s.run)();
            }
            !due
        });
    }

    fn focus(&self, id: &WindowId) {
        for w in self.windows.borrow_mut().iter_mut() {
            w.focused = w.id == *id;
        }
    }
}

impl Backend for TestBackend {
    fn element_backend(&self) -> Option<crate::backend::ElementBackend<Self>> {
        let a11y = self.a11y.clone()?;
        let (session, focused, cursor) = (self.session, self.focused.clone(), self.cursor);
        Some(Box::new(move || {
            let mut lane = TestBackend::new(session);
            lane.a11y = Some(a11y.clone());
            lane.focused = focused.clone();
            lane.cursor = cursor;
            Some(lane)
        }))
    }
    fn session(&self) -> SessionKind {
        self.session
    }
    fn stop_hotkey_active(&self) -> bool {
        self.hotkey
    }
    fn takeover_support(&self) -> TakeoverSupport {
        match self.session {
            SessionKind::X11 => TakeoverSupport::Reliable,
            SessionKind::Wayland => TakeoverSupport::None,
        }
    }
    fn key_grabbed_elsewhere(&self, key: Keysym, held: &[Keysym]) -> bool {
        self.global_shortcuts
            .iter()
            .any(|(k, h)| *k == key && h == held)
    }
    fn capture_granted(&self) -> bool {
        self.capture_granted
    }
    fn input_granted(&self) -> bool {
        self.input_granted
    }
    fn screen_locked(&self) -> bool {
        self.locked
    }
    fn keyboard_grabbed(&self) -> bool {
        self.keyboard_grab
    }
    fn pointer_grabbed(&self) -> bool {
        self.pointer_grab
    }
    fn grab_owner(&self) -> Option<GrabOwner> {
        self.popup.clone()
    }
    fn permission_prompt_on_screen(&self) -> bool {
        self.prompt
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
    fn window_at(&self, at: OsPoint) -> Hit {
        if self.tree_unreadable {
            return Hit::Unreadable;
        }
        let windows = self.windows.borrow();
        let apps = windows
            .iter()
            .map(|w| stacked(w.id.clone(), Some(w.app.as_str()), w.bounds));
        let stack: Vec<StackedWindow> = self.overlays.iter().cloned().chain(apps).collect();
        match dewee_provider_shared::topmost_at(&stack, at) {
            Some(w) => Hit::Window(w.clone()),
            None => Hit::Nothing,
        }
    }
    fn keyboard_focus(&self) -> Option<KeyboardFocus> {
        if self.focus_unreadable {
            return None;
        }
        let windows = self.windows.borrow();
        let w = windows.iter().find(|w| w.focused)?;
        Some(KeyboardFocus {
            app: w.app.clone(),
            window: Some(w.id.clone()),
        })
    }
    fn apps(&self) -> Vec<AppInfo> {
        Vec::new()
    }
    fn cursor(&self) -> Option<OsPoint> {
        self.cursor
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
            // They last did 1.5 s before the test began.
            Some((1_500 + self.slept) as f64 / 1_000.0)
        }
    }
    fn capture(&mut self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError> {
        self.captures.push(request.clone());
        Ok(vec![1, 2, 3])
    }
    fn post(&mut self, event: &InputEvent) -> Result<(), ProviderError> {
        if self.fail_from.is_some_and(|n| self.posted.len() >= n) {
            return Err(ProviderError::FailedAfterStart);
        }
        if self.fail_once_at == Some(self.posted.len()) {
            self.fail_once_at = None;
            return Err(ProviderError::FailedAfterStart);
        }
        self.posted.push(event.clone());
        let n = self.posted.len();
        if let Some((after, to)) = self.focus_moves.clone() {
            if n >= after {
                self.focus_moves = None;
                self.focus(&to);
            }
        }
        if let Some((after, w)) = self.window_appears.clone() {
            if n >= after {
                self.window_appears = None;
                self.overlays.push(w);
            }
        }
        if self.prompt_after.is_some_and(|after| n >= after) {
            self.prompt_after = None;
            self.prompt = true;
        }
        if self.lock_after.is_some_and(|after| n >= after) {
            self.lock_after = None;
            self.locked = true;
        }
        if let Some((after, lane)) = self.stop_after.clone() {
            if n >= after {
                self.stop_after = None;
                lane.stop();
            }
        }
        self.run_due();
        Ok(())
    }
    fn ready_to_press(&mut self) -> bool {
        if self.person_while_asked {
            self.person_after = Some(0);
        }
        if self.press_not_ready > 0 {
            if let Some(lane) = &self.stop_while_waiting {
                lane.stop();
            }
        }
        match self.press_not_ready.checked_sub(1) {
            Some(left) => {
                self.press_not_ready = left;
                false
            }
            None => true,
        }
    }
    fn ready_to_type(&mut self, c: char) -> Result<bool, ProviderError> {
        if c != '\u{1ebf}' {
            return Ok(true);
        }
        if let Some(lane) = &self.stop_while_waiting {
            lane.stop();
        }
        match self.not_ready.checked_sub(1) {
            Some(left) => {
                self.not_ready = left;
                Ok(false)
            }
            None => Ok(true),
        }
    }
    fn typing_unconfirmed(&mut self) -> bool {
        // Only what a character typed left behind.
        !self.posted.is_empty() && std::mem::take(&mut self.unconfirmed)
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
        self.run_due();
    }

    fn accessibility(&self) -> Option<std::sync::Arc<dyn crate::accessibility::Accessibility>> {
        self.a11y.clone()
    }

    fn now_ms(&self) -> u64 {
        self.slept
    }

    fn focused_app(&self) -> crate::backend::FocusedApp {
        if let Some(lane) = &self.stop_on_focus {
            lane.stop();
        }
        self.focused
            .clone()
            .unwrap_or(crate::backend::FocusedApp::Unknown)
    }

    fn modal_windows(&self, _pid: i32) -> Option<crate::ModalWindows> {
        self.modal
    }

    fn pictures_windows(&self) -> bool {
        self.pictures
    }

    fn bind_window(
        &self,
        window: &WindowInfo,
    ) -> Result<dewee_desktop_control::WindowBinding, ProviderError> {
        let owner = crate::window_owner(&window.id).ok_or(ProviderError::TargetGone)?;
        Ok(dewee_desktop_control::WindowBinding {
            pid: u32::try_from(owner.pid).unwrap(),
            started: owner.start,
            handle: u64::from(crate::window_xid(&window.id).unwrap()),
        })
    }
}

fn provider() -> LinuxProvider<TestBackend> {
    LinuxProvider::new(TestBackend::new(SessionKind::X11))
}

fn wayland() -> LinuxProvider<TestBackend> {
    LinuxProvider::new(TestBackend::new(SessionKind::Wayland))
}

fn on_window(id: WindowId) -> FocusConstraint {
    FocusConstraint::Window(id)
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

fn drag() -> DesktopAction {
    DesktopAction::PointerDrag {
        capture: capture_id(),
        from: PixelPoint { x: 0, y: 0 },
        to: PixelPoint { x: 1, y: 1 },
    }
}

fn move_to() -> DesktopAction {
    DesktopAction::PointerMove {
        capture: capture_id(),
        at: PixelPoint { x: 0, y: 0 },
    }
}

const IN_FIXTURE: OsPoint = OsPoint { x: 200.0, y: 200.0 };
const ALSO_IN_FIXTURE: OsPoint = OsPoint { x: 300.0, y: 300.0 };
const IN_OTHER: OsPoint = OsPoint {
    x: 2100.0,
    y: 200.0,
};
const ON_DESKTOP: OsPoint = OsPoint {
    x: 1000.0,
    y: 900.0,
};

fn held_nothing(p: &LinuxProvider<TestBackend>) -> bool {
    p.held_keys.is_empty() && p.held_buttons.is_empty()
}

fn ch(c: char) -> InputEvent {
    InputEvent::Char { c }
}

fn down(k: Keysym) -> InputEvent {
    InputEvent::KeyDown { key: k }
}

fn up(k: Keysym) -> InputEvent {
    InputEvent::KeyUp { key: k }
}

const CONTROL: Keysym = Keysym(0xffe3);
const SHIFT: Keysym = Keysym(0xffe1);
const META: Keysym = Keysym(0xffe7);
const HYPER: Keysym = Keysym(0xffed);

#[test]
fn text_is_typed_a_character_at_a_time_with_line_breaks_and_tabs_as_keys() {
    let mut p = provider();
    p.perform(&type_text("a\tb\né"), &[], &on_app(FIXTURE))
        .unwrap();
    assert_eq!(
        p.backend.posted,
        [
            ch('a'),
            down(keys::TAB),
            up(keys::TAB),
            ch('b'),
            down(keys::RETURN),
            up(keys::RETURN),
            ch('é'),
        ]
    );
    assert!(held_nothing(&p));
}

#[test]
fn typing_stops_when_focus_moves_to_another_app_and_the_outcome_is_unknown() {
    let mut p = provider();
    p.backend.focus_moves = Some((2, other_window()));
    let r = p.perform(&type_text("abcd"), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted, [ch('a'), ch('b')]);
}

#[test]
fn nothing_is_typed_when_focus_is_elsewhere_or_cannot_be_read() {
    let mut p = provider();
    p.backend.focus(&other_window());
    let r = p.perform(&type_text("x"), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::TargetGone));
    let r = p.perform(&type_text("x"), &[], &on_window(fixture_window()));
    assert_eq!(r, Err(ProviderError::TargetGone));
    // An unreadable focus, a keyboard grabbed by another client or a focused window with
    // an unknown owner refuses too.
    let mut p = provider();
    p.backend.focus_unreadable = true;
    let r = p.perform(&type_text("x"), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::TargetGone));
    assert!(p.backend.posted.is_empty());
    // The whole computer does not look at focus.
    p.perform(&type_text("x"), &[], &FocusConstraint::Device)
        .unwrap();
    assert_eq!(p.backend.posted, [ch('x')]);
}

#[test]
fn a_key_combination_presses_modifiers_then_the_key_and_releases_in_reverse() {
    let mut p = provider();
    p.perform(&key(&["cmd", "shift", "t"]), &[], &on_app(FIXTURE))
        .unwrap();
    let t = Keysym(0x74);
    assert_eq!(
        p.backend.posted,
        [
            down(CONTROL),
            down(SHIFT),
            down(t),
            up(t),
            up(SHIFT),
            up(CONTROL)
        ]
    );
    assert!(held_nothing(&p));
}

#[test]
fn a_key_another_client_grabbed_as_a_global_shortcut_is_not_pressed() {
    let mut p = provider();
    let t = Keysym(0x74);
    p.backend.global_shortcuts = vec![(t, vec![CONTROL])];
    let r = p.perform(&key(&["ctrl", "t"]), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted, [down(CONTROL), up(CONTROL)]);
    assert!(held_nothing(&p));
    // Without the modifier it is no shortcut; on the whole computer shortcuts are allowed.
    let mut p = provider();
    p.backend.global_shortcuts = vec![(t, vec![CONTROL])];
    p.perform(&key(&["t"]), &[], &on_app(FIXTURE)).unwrap();
    p.perform(&key(&["ctrl", "t"]), &[], &FocusConstraint::Device)
        .unwrap();
    // A typed character is checked the same way.
    let mut p = provider();
    p.backend.global_shortcuts = vec![(Keysym(0x78), vec![])];
    let r = p.perform(&type_text("x"), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::TargetGone));
}

#[test]
fn a_modifier_held_when_focus_moves_is_released_and_the_key_is_not_sent() {
    let mut p = provider();
    p.backend.focus_moves = Some((1, other_window()));
    let r = p.perform(&key(&["ctrl", "c"]), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted, [down(CONTROL), up(CONTROL)]);
    assert!(held_nothing(&p));
}

#[test]
fn a_click_lands_only_on_the_constrained_app_s_window() {
    let mut p = provider();
    let left = click(Button::Left, 1, vec![]);
    let r = p.perform(&left, &[IN_OTHER], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::TargetGone));
    // The desktop background is no window of the app.
    let r = p.perform(&left, &[ON_DESKTOP], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::TargetGone));
    assert!(p.backend.posted.is_empty());
    p.perform(&left, &[IN_FIXTURE], &on_window(fixture_window()))
        .unwrap();
    assert_eq!(
        p.backend.posted,
        [
            InputEvent::PointerMove { at: IN_FIXTURE },
            InputEvent::ButtonDown {
                button: MouseButton::Left
            },
            InputEvent::ButtonUp {
                button: MouseButton::Left
            },
        ]
    );
}

#[test]
fn a_double_click_with_a_modifier_needs_focus_inside_and_releases_everything() {
    let mut p = provider();
    p.backend.focus(&other_window());
    let shift_double = click(Button::Right, 2, vec![Modifier::Shift]);
    let r = p.perform(&shift_double, &[IN_FIXTURE], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::TargetGone));
    assert!(p.backend.posted.is_empty());
    p.backend.focus(&fixture_window());
    p.perform(&shift_double, &[IN_FIXTURE], &on_app(FIXTURE))
        .unwrap();
    let right = MouseButton::Right;
    assert_eq!(
        p.backend.posted,
        [
            InputEvent::PointerMove { at: IN_FIXTURE },
            down(SHIFT),
            InputEvent::ButtonDown { button: right },
            InputEvent::ButtonUp { button: right },
            InputEvent::ButtonDown { button: right },
            InputEvent::ButtonUp { button: right },
            up(SHIFT),
        ]
    );
    assert_eq!(p.backend.slept, CLICK_GAP_MS);
    assert!(held_nothing(&p));
}

#[test]
fn a_click_under_a_menu_or_window_of_unknown_owner_is_refused() {
    let id = |xid| window_id(xid, 303, 5, BOOT).unwrap();
    let mut p = provider();
    // A menu of another app over the fixture.
    p.backend.overlays = vec![stacked(id(1), Some(OTHER), bounds(150, 150, 100, 100))];
    let left = click(Button::Left, 1, vec![]);
    let r = p.perform(&left, &[IN_FIXTURE], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::TargetGone));
    // An override-redirect window whose owner cannot be identified.
    p.backend.overlays = vec![stacked(id(2), None, bounds(150, 150, 100, 100))];
    let r = p.perform(&left, &[IN_FIXTURE], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::TargetGone));
    // Even when it carries the constrained window's own id.
    p.backend.overlays = vec![stacked(fixture_window(), None, bounds(150, 150, 100, 100))];
    let r = p.perform(&left, &[IN_FIXTURE], &on_window(fixture_window()));
    assert_eq!(r, Err(ProviderError::TargetGone));
    // An unreadable tree, or a pointer grabbed by another client, refuses too.
    p.backend.overlays.clear();
    p.backend.tree_unreadable = true;
    let r = p.perform(&left, &[IN_FIXTURE], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::TargetGone));
    assert!(p.backend.posted.is_empty());
    // The app's own menu is the app.
    p.backend.tree_unreadable = false;
    p.backend.overlays = vec![stacked(id(3), Some(FIXTURE), bounds(150, 150, 100, 100))];
    p.perform(&left, &[IN_FIXTURE], &on_app(FIXTURE)).unwrap();
}

#[test]
fn a_reused_x_window_id_of_another_app_is_not_the_constrained_window() {
    // The fixture's window closed and the X server gave its id to a window of another
    // process, which now lies under the point and has focus.
    let reused = window_id(0x0040_0001, 404, 1_765_000_500, BOOT).unwrap();
    let mut p = provider();
    p.backend.windows.borrow_mut()[0].id = reused.clone();
    p.backend.windows.borrow_mut()[0].app = AppId::new(OTHER).unwrap();
    let constraint = on_window(fixture_window());
    let r = p.perform(&click(Button::Left, 1, vec![]), &[IN_FIXTURE], &constraint);
    assert_eq!(r, Err(ProviderError::TargetGone));
    let r = p.perform(&type_text("x"), &[], &constraint);
    assert_eq!(r, Err(ProviderError::TargetGone));
    assert!(p.backend.posted.is_empty());
    // Nor can it be captured, raised or resolved under the old id.
    let target = CaptureTarget::Window(fixture_window());
    let capture = DesktopAction::Capture {
        target,
        region: None,
        max_width: None,
        format: ImageFormat::Png,
    };
    let r = p.perform(&capture, &[], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::TargetGone));
    let raise = DesktopAction::FocusWindow {
        window: fixture_window(),
    };
    let r = p.perform(&raise, &[], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::TargetGone));
    let old = TargetId::new(format!("window:{}", fixture_window())).unwrap();
    assert_eq!(p.resolve(&old).resolved, Resolved::Missing);
}

#[test]
fn a_drag_is_refused_before_anything_is_sent_unless_every_step_is_on_a_monitor() {
    let mut p = provider();
    let at = |x, y| OsPoint { x, y };
    // From the first monitor to the second, which is shorter: the steps cross the gap
    // below the second monitor's bottom edge.
    for (from, to) in [
        (at(1900.0, 1070.0), at(1940.0, 1000.0)),
        // A drop point on no monitor.
        (at(200.0, 200.0), at(5000.0, 200.0)),
    ] {
        let r = p.perform(&drag(), &[from, to], &FocusConstraint::Device);
        assert_eq!(r, Err(ProviderError::TargetGone));
        assert!(p.backend.posted.is_empty());
    }
}

#[test]
fn a_drag_step_that_fails_after_the_press_drops_back_where_it_started() {
    let mut p = provider();
    // The move, the press and two steps go out; the third step fails.
    p.backend.fail_once_at = Some(4);
    let r = p.perform(&drag(), &[IN_FIXTURE, ALSO_IN_FIXTURE], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    let posted = &p.backend.posted;
    assert_eq!(posted.len(), 6);
    assert_eq!(posted[4], InputEvent::PointerMove { at: IN_FIXTURE });
    assert_eq!(
        posted[5],
        InputEvent::ButtonUp {
            button: MouseButton::Left
        }
    );
    assert!(held_nothing(&p));
}

#[test]
fn a_drag_checks_both_ends_and_releases_where_it_started_if_the_drop_is_covered() {
    let mut p = provider();
    let r = p.perform(&drag(), &[IN_FIXTURE, IN_OTHER], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::TargetGone));
    assert!(p.backend.posted.is_empty());
    p.perform(&drag(), &[IN_FIXTURE, ALSO_IN_FIXTURE], &on_app(FIXTURE))
        .unwrap();
    assert_eq!(p.backend.posted.len(), 2 + DRAG_STEPS as usize + 1);
    assert_eq!(
        p.backend.posted.last(),
        Some(&InputEvent::ButtonUp {
            button: MouseButton::Left
        })
    );
    assert!(held_nothing(&p));
    // Another app's window comes over the drop point once the button is down.
    let mut p = provider();
    let cover = stacked(
        window_id(9, 303, 5, BOOT).unwrap(),
        Some(OTHER),
        bounds(250, 250, 100, 100),
    );
    p.backend.window_appears = Some((2, cover));
    let r = p.perform(&drag(), &[IN_FIXTURE, ALSO_IN_FIXTURE], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    let n = p.backend.posted.len();
    assert_eq!(
        p.backend.posted[n - 2..],
        [
            InputEvent::PointerMove { at: IN_FIXTURE },
            InputEvent::ButtonUp {
                button: MouseButton::Left
            }
        ]
    );
    assert!(held_nothing(&p));
}

#[test]
fn a_constrained_drag_whose_path_crosses_another_window_is_not_started() {
    // Both ends are on the fixture window; another app's window lies on the way.
    let crossing = stacked(
        window_id(9, 303, 5, BOOT).unwrap(),
        Some(OTHER),
        bounds(240, 240, 20, 20),
    );
    let mut p = provider();
    p.backend.overlays = vec![crossing];
    for focus in [on_window(fixture_window()), on_app(FIXTURE)] {
        let r = p.perform(&drag(), &[IN_FIXTURE, ALSO_IN_FIXTURE], &focus);
        assert_eq!(r, Err(ProviderError::TargetGone));
        assert!(p.backend.posted.is_empty());
    }
    // The whole computer drags over whatever is there.
    let points = [IN_FIXTURE, ALSO_IN_FIXTURE];
    p.perform(&drag(), &points, &FocusConstraint::Device)
        .unwrap();
}

#[test]
fn a_stop_that_lands_before_the_first_event_sends_nothing() {
    for action in [type_text("abc"), drag()] {
        let lane = Arc::new(StopLane::new());
        let mut p =
            LinuxProvider::new(TestBackend::new(SessionKind::X11)).interrupt_on(Arc::clone(&lane));
        lane.pause();
        let r = p.perform(&action, &[IN_FIXTURE, ALSO_IN_FIXTURE], &on_app(FIXTURE));
        assert_eq!(r, Err(ProviderError::TargetGone));
        assert!(p.backend.posted.is_empty());
    }
}

#[test]
fn a_stop_ends_typing_between_two_characters_and_releases_the_button_of_a_drag() {
    let lane = Arc::new(StopLane::new());
    let mut p =
        LinuxProvider::new(TestBackend::new(SessionKind::X11)).interrupt_on(Arc::clone(&lane));
    p.backend.stop_after = Some((1, Arc::clone(&lane)));
    let r = p.perform(&type_text("abc"), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted, [ch('a')]);

    let lane = Arc::new(StopLane::new());
    let mut p =
        LinuxProvider::new(TestBackend::new(SessionKind::X11)).interrupt_on(Arc::clone(&lane));
    p.backend.stop_after = Some((2, Arc::clone(&lane)));
    let r = p.perform(&drag(), &[IN_FIXTURE, ALSO_IN_FIXTURE], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(
        p.backend.posted.last(),
        Some(&InputEvent::ButtonUp {
            button: MouseButton::Left
        })
    );
    assert!(held_nothing(&p));
}

#[test]
fn the_person_taking_over_ends_typing_between_two_characters() {
    let mut p = provider();
    p.backend.person_after = Some(1);
    let r = p.perform(&type_text("abc"), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted, [ch('a')]);
    assert!(held_nothing(&p));
}

#[test]
fn typing_waits_until_the_next_character_can_be_typed_and_a_stop_ends_the_wait() {
    let text = type_text("a\u{1ebf}b");
    let mut p = provider();
    p.backend.not_ready = 3;
    p.perform(&text, &[], &on_app(FIXTURE)).unwrap();
    assert_eq!(p.backend.posted, [ch('a'), ch('\u{1ebf}'), ch('b')]);
    assert_eq!(p.backend.slept, 30);

    let lane = Arc::new(StopLane::new());
    let mut p =
        LinuxProvider::new(TestBackend::new(SessionKind::X11)).interrupt_on(Arc::clone(&lane));
    p.backend.not_ready = 1_000;
    p.backend.stop_while_waiting = Some(Arc::clone(&lane));
    let r = p.perform(&text, &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted, [ch('a')]);
}

#[test]
fn text_that_may_not_all_have_arrived_is_an_unknown_outcome() {
    let mut p = provider();
    p.backend.unconfirmed = true;
    let r = p.perform(&type_text("ab"), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted, [ch('a'), ch('b')]);
    assert!(held_nothing(&p));
}

#[test]
fn input_the_person_made_first_sends_nothing() {
    let actions = [
        (type_text("hello"), vec![]),
        (click(Button::Left, 1, vec![]), vec![IN_FIXTURE]),
        (drag(), vec![IN_FIXTURE, ALSO_IN_FIXTURE]),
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
    let r = p.perform(&drag(), &[IN_FIXTURE, ALSO_IN_FIXTURE], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    let posted = &p.backend.posted;
    assert_eq!(posted.len(), 5, "{posted:?}");
    assert!(matches!(posted[3], InputEvent::PointerMove { at } if at != IN_FIXTURE));
    assert_eq!(
        posted[4],
        InputEvent::ButtonUp {
            button: MouseButton::Left
        }
    );
    assert!(held_nothing(&p));
}

#[test]
fn a_watch_that_ends_during_an_action_ends_it_like_the_person() {
    let mut p = provider();
    p.backend.watch_ends_after = Some(1);
    let r = p.perform(&type_text("abc"), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted, [ch('a')]);
    assert!(held_nothing(&p));
}

#[test]
fn a_failed_send_after_a_press_releases_it_and_the_outcome_is_unknown() {
    let mut p = provider();
    p.backend.fail_from = Some(2);
    let r = p.perform(
        &click(Button::Left, 1, vec![]),
        &[IN_FIXTURE],
        &on_app(FIXTURE),
    );
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert!(held_nothing(&p));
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
    p.held_keys.insert(CONTROL);
    p.release_all();
    assert!(held_nothing(&p));
    assert_eq!(
        p.backend.posted,
        [
            InputEvent::ButtonUp {
                button: MouseButton::Left
            },
            up(CONTROL)
        ]
    );
}

#[test]
fn input_needs_the_stop_hotkey_and_preflight_uses_the_contract_s_codes() {
    let mut p = provider();
    p.backend.hotkey = false;
    for action in [type_text("x"), move_to(), key(&["enter"])] {
        assert_eq!(
            p.preflight(&action),
            Err(ProviderError::UnsupportedEnvironment)
        );
    }
    // Observing and waiting do not need it.
    assert_eq!(p.preflight(&DesktopAction::ListDisplays), Ok(()));
    assert_eq!(p.preflight(&DesktopAction::Wait { ms: 10 }), Ok(()));

    let mut p = provider();
    p.backend.locked = true;
    assert_eq!(p.preflight(&move_to()), Err(ProviderError::ScreenLocked));
    let mut p = provider();
    p.backend.keyboard_grab = true;
    assert_eq!(
        p.preflight(&type_text("x")),
        Err(ProviderError::SecureInput)
    );
    assert_eq!(p.preflight(&move_to()), Ok(()));
    let mut p = provider();
    p.backend.prompt = true;
    assert_eq!(
        p.preflight(&move_to()),
        Err(ProviderError::PermissionPrompt)
    );
    // `fn` has no key on Linux.
    let mut p = provider();
    assert_eq!(
        p.preflight(&key(&["fn", "f1"])),
        Err(ProviderError::UnsupportedAction)
    );
    assert_eq!(p.info().takeover, TakeoverSupport::Reliable);
}

#[test]
fn wayland_allows_input_only_on_the_whole_computer_and_shows_no_windows() {
    let mut p = wayland();
    assert_eq!(p.info().takeover, TakeoverSupport::None);
    for action in [
        DesktopAction::ListWindows { app: None },
        DesktopAction::ListApps,
        DesktopAction::OpenApp {
            app: AppId::new(FIXTURE).unwrap(),
        },
        DesktopAction::FocusApp {
            app: AppId::new(FIXTURE).unwrap(),
        },
        DesktopAction::FocusWindow {
            window: fixture_window(),
        },
    ] {
        assert_eq!(
            p.preflight(&action),
            Err(ProviderError::UnsupportedEnvironment)
        );
        assert_eq!(
            p.perform(&action, &[], &FocusConstraint::Device),
            Err(ProviderError::UnsupportedEnvironment)
        );
    }
    // Every input under an app or window constraint is refused, before anything is sent.
    for focus in [on_app(FIXTURE), on_window(fixture_window())] {
        let r = p.perform(&type_text("x"), &[], &focus);
        assert_eq!(r, Err(ProviderError::UnsupportedEnvironment));
        let r = p.perform(&click(Button::Left, 1, vec![]), &[IN_FIXTURE], &focus);
        assert_eq!(r, Err(ProviderError::UnsupportedEnvironment));
    }
    assert!(p.backend.posted.is_empty());
    p.perform(&type_text("x"), &[], &FocusConstraint::Device)
        .unwrap();
    assert_eq!(p.backend.posted, [ch('x')]);
    // Window captures are unsupported; the portal grants.
    let capture = DesktopAction::Capture {
        target: CaptureTarget::Window(fixture_window()),
        region: None,
        max_width: None,
        format: ImageFormat::Png,
    };
    let r = p.perform(&capture, &[], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::UnsupportedEnvironment));
    p.backend.capture_granted = false;
    p.backend.input_granted = false;
    assert_eq!(
        p.preflight(&capture),
        Err(ProviderError::OsPermissionMissing(
            Permission::ScreenCastPortal
        ))
    );
    assert_eq!(
        p.preflight(&move_to()),
        Err(ProviderError::OsPermissionMissing(
            Permission::RemoteDesktopPortal
        ))
    );
}

#[test]
fn a_window_capture_asks_for_the_x_window_alone_at_its_place() {
    let mut p = provider();
    p.backend.cursor = Some(OsPoint { x: 110.0, y: 120.0 });
    let capture = DesktopAction::Capture {
        target: CaptureTarget::Window(fixture_window()),
        region: None,
        max_width: Some(400),
        format: ImageFormat::Png,
    };
    let ActionOutput::Frame(frame) = p.perform(&capture, &[], &FocusConstraint::Device).unwrap()
    else {
        panic!("a capture returns a frame");
    };
    let asked = &p.backend.captures[0];
    assert_eq!(asked.source, CaptureSource::Window(0x0040_0001));
    assert_eq!((asked.width, asked.height), (400, 300));
    assert_eq!(
        (frame.transform.origin_x, frame.transform.origin_y),
        (100.0, 100.0)
    );
    assert_eq!(frame.cursor, Some(PixelPoint { x: 5, y: 10 }));
    let screen = DesktopAction::Capture {
        target: CaptureTarget::Screen,
        region: None,
        max_width: None,
        format: ImageFormat::Jpeg,
    };
    p.perform(&screen, &[], &FocusConstraint::Device).unwrap();
    let asked = &p.backend.captures[1];
    assert_eq!((asked.width, asked.height), (3200, 1080));
    assert!(matches!(&asked.source, CaptureSource::Screen(parts) if parts.len() == 2));
}

#[test]
fn app_and_window_focus_stay_inside_the_constraint() {
    let mut p = provider();
    let other = AppId::new(OTHER).unwrap();
    let focus_other = DesktopAction::FocusApp { app: other.clone() };
    let r = p.perform(&focus_other, &[], &on_window(fixture_window()));
    assert_eq!(r, Err(ProviderError::TargetGone));
    let open_other = DesktopAction::OpenApp { app: other.clone() };
    let r = p.perform(&open_other, &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::TargetGone));
    let raise_other = DesktopAction::FocusWindow {
        window: other_window(),
    };
    let r = p.perform(&raise_other, &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::TargetGone));
    assert!(p.backend.activated.is_empty() && p.backend.opened.is_empty());
    assert!(p.backend.raised.is_empty());
    p.perform(&focus_other, &[], &FocusConstraint::Device)
        .unwrap();
    p.perform(&raise_other, &[], &on_app(OTHER)).unwrap();
    assert_eq!(p.backend.activated, [other]);
    assert_eq!(p.backend.raised, [other_window()]);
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
    let mut p =
        LinuxProvider::new(TestBackend::new(SessionKind::X11)).interrupt_on(Arc::clone(&lane));
    lane.stop();
    p.perform(
        &DesktopAction::Wait { ms: 120 },
        &[],
        &FocusConstraint::Device,
    )
    .unwrap();
    assert_eq!(p.backend.slept, 0);
}

#[test]
fn targets_resolve_with_their_owner_and_display_changes_are_seen() {
    let mut p = provider();
    let state =
        |p: &LinuxProvider<TestBackend>, id: &str| p.resolve(&TargetId::new(id).unwrap()).resolved;
    assert_eq!(state(&p, "screen"), Resolved::Screen);
    assert_eq!(state(&p, "display:71"), Resolved::Display);
    assert_eq!(state(&p, "display:72"), Resolved::Missing);
    assert_eq!(
        state(&p, &format!("window:{}", other_window())),
        Resolved::Window {
            app_id: OTHER.into()
        }
    );
    let before = p.display_generation();
    p.backend.displays[1].bounds.x = 1900;
    assert_ne!(p.display_generation(), before);
    assert_eq!(p.ms_since_human_input(), Some(1500));
}

#[test]
fn the_clipboard_is_read_and_written_as_plain_text() {
    let mut p = provider();
    let read = p
        .perform(&DesktopAction::ClipboardRead, &[], &FocusConstraint::Device)
        .unwrap();
    assert_eq!(read, ActionOutput::Text(String::new()));
    let write = DesktopAction::ClipboardWrite { text: "hi".into() };
    p.perform(&write, &[], &FocusConstraint::Device).unwrap();
    assert_eq!(p.backend.clipboard.as_deref(), Some("hi"));
}

/// A menu holding the keyboard and pointer, owned by process `pid` running `app`.
fn grab_by(p: &mut LinuxProvider<TestBackend>, pid: i32, app: &str) {
    p.backend.keyboard_grab = true;
    p.backend.pointer_grab = true;
    p.backend.popup = Some(GrabOwner {
        window: window_id(0x0090_0001, pid, 1_765_000_000, BOOT).unwrap(),
        app: AppId::new(app).unwrap(),
        menu: true,
        secure: false,
    });
}

fn popup(p: &mut LinuxProvider<TestBackend>) -> &mut GrabOwner {
    p.backend.popup.as_mut().unwrap()
}

#[test]
fn under_a_grab_input_goes_only_to_a_menu_of_the_focused_constrained_app_or_window() {
    let left = click(Button::Left, 1, vec![]);
    // The fixture's own menu, while the fixture has focus: its process (101) holds the grab.
    let mut p = provider();
    grab_by(&mut p, 101, FIXTURE);
    for focus in [
        on_app(FIXTURE),
        on_window(fixture_window()),
        FocusConstraint::Device,
    ] {
        p.perform(&left, &[IN_FIXTURE], &focus).unwrap();
        p.perform(&type_text("x"), &[], &focus).unwrap();
    }
    assert_eq!(p.preflight(&type_text("x")), Ok(()));
    // Even where the window under the point is another app's: the grab takes the click.
    p.perform(&left, &[IN_OTHER], &on_app(FIXTURE)).unwrap();

    // Another app's menu holds the grab while the fixture has focus: whose grab it is
    // cannot be told, so it is refused under every constraint, keys as secure input.
    let mut p = provider();
    grab_by(&mut p, 202, OTHER);
    for focus in [
        on_app(FIXTURE),
        on_window(fixture_window()),
        FocusConstraint::Device,
    ] {
        let r = p.perform(&left, &[IN_FIXTURE], &focus);
        assert_eq!(r, Err(ProviderError::TargetGone));
        let r = p.perform(&type_text("x"), &[], &focus);
        assert_eq!(r, Err(ProviderError::SecureInput));
    }
    assert!(p.backend.posted.is_empty());
    // With that app focused, its menu is allowed on the whole computer only.
    p.backend.focus(&other_window());
    for focus in [on_app(FIXTURE), on_window(fixture_window())] {
        let r = p.perform(&type_text("x"), &[], &focus);
        assert_eq!(r, Err(ProviderError::SecureInput));
    }
    assert!(p.backend.posted.is_empty());
    p.perform(&type_text("x"), &[], &FocusConstraint::Device)
        .unwrap();

    // A menu of another process of the same app, while the fixture's process has focus.
    let mut p = provider();
    grab_by(&mut p, 303, FIXTURE);
    for focus in [on_app(FIXTURE), on_window(fixture_window())] {
        let r = p.perform(&left, &[IN_FIXTURE], &focus);
        assert_eq!(r, Err(ProviderError::TargetGone));
    }
    assert!(p.backend.posted.is_empty());
}

#[test]
fn a_tooltip_of_another_app_on_top_while_another_client_holds_the_keyboard_is_refused() {
    // Another client holds the keyboard, and the topmost override-redirect window is a
    // tooltip of another app: no menu says whose grab it is.
    let mut p = provider();
    grab_by(&mut p, 202, OTHER);
    p.backend.pointer_grab = false;
    popup(&mut p).menu = false;
    p.backend.focus(&other_window());
    assert_eq!(
        p.preflight(&type_text("x")),
        Err(ProviderError::SecureInput)
    );
    for focus in [on_app(FIXTURE), on_app(OTHER), FocusConstraint::Device] {
        let r = p.perform(&type_text("x"), &[], &focus);
        assert_eq!(r, Err(ProviderError::SecureInput));
        let r = p.perform(&key(&["enter"]), &[], &focus);
        assert_eq!(r, Err(ProviderError::SecureInput));
    }
    assert!(p.backend.posted.is_empty());
    // Not even the focused app's own tooltip says whose grab it is.
    let mut p = provider();
    grab_by(&mut p, 101, FIXTURE);
    popup(&mut p).menu = false;
    let r = p.perform(&type_text("x"), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::SecureInput));
    let r = p.perform(
        &click(Button::Left, 1, vec![]),
        &[IN_FIXTURE],
        &on_app(FIXTURE),
    );
    assert_eq!(r, Err(ProviderError::TargetGone));
    assert!(p.backend.posted.is_empty());
}

#[test]
fn under_a_grab_a_secure_popup_is_refused_everywhere() {
    // A lock screen, a polkit agent or a passphrase prompt: refused everywhere, and key
    // input is secure input.
    let left = click(Button::Left, 1, vec![]);
    let mut p = provider();
    grab_by(&mut p, 101, FIXTURE);
    popup(&mut p).secure = true;
    assert_eq!(
        p.preflight(&type_text("x")),
        Err(ProviderError::SecureInput)
    );
    for focus in [FocusConstraint::Device, on_app(FIXTURE)] {
        let r = p.perform(&left, &[IN_FIXTURE], &focus);
        assert_eq!(r, Err(ProviderError::TargetGone));
        let r = p.perform(&type_text("x"), &[], &focus);
        assert_eq!(r, Err(ProviderError::SecureInput));
    }
    assert!(p.backend.posted.is_empty());
}

#[test]
fn a_grab_with_no_popup_or_an_unknown_owner_refuses_as_before() {
    let left = click(Button::Left, 1, vec![]);
    let mut p = provider();
    p.backend.keyboard_grab = true;
    p.backend.pointer_grab = true;
    assert_eq!(
        p.preflight(&type_text("x")),
        Err(ProviderError::SecureInput)
    );
    for focus in [FocusConstraint::Device, on_app(FIXTURE)] {
        let r = p.perform(&left, &[IN_FIXTURE], &focus);
        assert_eq!(r, Err(ProviderError::TargetGone));
        let r = p.perform(&type_text("x"), &[], &focus);
        assert_eq!(r, Err(ProviderError::SecureInput));
    }
    assert!(p.backend.posted.is_empty());
    // A grab that appears while typing stops it.
    let mut p = provider();
    p.perform(&type_text("ab"), &[], &on_app(FIXTURE)).unwrap();
    p.backend.keyboard_grab = true;
    let r = p.perform(&type_text("ab"), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::SecureInput));
}

#[test]
fn a_screen_that_locks_during_an_action_stops_it_before_the_next_event() {
    for action in [type_text("abc"), drag()] {
        let mut p = provider();
        p.backend.lock_after = Some(2);
        let points = [IN_FIXTURE, ALSO_IN_FIXTURE];
        let r = p.perform(&action, &points, &FocusConstraint::Device);
        assert_eq!(r, Err(ProviderError::FailedAfterStart), "{action:?}");
        // At most what was already down is let go, and for a drag the way back.
        assert!(p.backend.posted.len() <= 4, "{:?}", p.backend.posted);
        assert!(held_nothing(&p));
    }
}

#[test]
fn a_prompt_that_comes_up_during_an_action_stops_it_before_the_next_event() {
    // Before anything is sent, even without preflight.
    let mut p = provider();
    p.backend.prompt = true;
    let r = p.perform(&type_text("ab"), &[], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::PermissionPrompt));
    assert!(p.backend.posted.is_empty());
    // Between two typed characters.
    let mut p = provider();
    p.backend.prompt_after = Some(1);
    let r = p.perform(&type_text("abc"), &[], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted, [ch('a')]);
    // Between a click's move and its press: nothing is pressed.
    let mut p = provider();
    p.backend.prompt_after = Some(1);
    let r = p.perform(
        &click(Button::Left, 1, vec![]),
        &[IN_FIXTURE],
        &on_app(FIXTURE),
    );
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(
        p.backend.posted,
        [InputEvent::PointerMove { at: IN_FIXTURE }]
    );
    assert!(held_nothing(&p));
    // During a key combination: the modifier already down is released.
    let mut p = provider();
    p.backend.prompt_after = Some(1);
    let r = p.perform(&key(&["ctrl", "c"]), &[], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted, [down(CONTROL), up(CONTROL)]);
    assert!(held_nothing(&p));
    // During a drag: the button goes back to where the drag started and is released
    // there, not under the prompt.
    let mut p = provider();
    p.backend.prompt_after = Some(2);
    let r = p.perform(&drag(), &[IN_FIXTURE, ALSO_IN_FIXTURE], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(
        p.backend.posted,
        [
            InputEvent::PointerMove { at: IN_FIXTURE },
            InputEvent::ButtonDown {
                button: MouseButton::Left
            },
            InputEvent::PointerMove { at: IN_FIXTURE },
            InputEvent::ButtonUp {
                button: MouseButton::Left
            }
        ]
    );
    assert!(held_nothing(&p));
}

#[test]
fn text_is_not_typed_while_a_shortcut_modifier_is_held_and_it_is_released() {
    for held in [CONTROL, META, HYPER] {
        let mut p = provider();
        p.held_keys.insert(held);
        let r = p.perform(&type_text("c"), &[], &on_app(FIXTURE));
        assert_eq!(r, Err(ProviderError::UnsupportedAction));
        assert_eq!(p.backend.posted, [up(held)]);
        assert!(held_nothing(&p));
    }
    // Shift is no shortcut modifier.
    let mut p = provider();
    p.held_keys.insert(SHIFT);
    p.perform(&type_text("c"), &[], &on_app(FIXTURE)).unwrap();
}

/// The other app stands for Dewee Desktop: its process, 202, is one of the own processes.
fn beside_dewee() -> LinuxProvider<TestBackend> {
    provider().own_processes(OwnProcesses::new(&[202]))
}

#[test]
fn no_input_reaches_a_window_of_dewee_desktop_itself() {
    // A click over its window, even on the whole computer, sends nothing.
    let left = click(Button::Left, 1, vec![]);
    let mut p = beside_dewee();
    let r = p.perform(&left, &[IN_OTHER], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::OwnWindow));
    assert!(p.backend.posted.is_empty());
    // Elsewhere on screen it clicks as before.
    p.perform(&left, &[IN_FIXTURE], &FocusConstraint::Device)
        .unwrap();
    // Keys while its window has focus are refused, with nothing typed.
    let mut p = beside_dewee();
    p.backend.focus(&other_window());
    let r = p.perform(&type_text("y"), &[], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::OwnWindow));
    let r = p.perform(&key(&["ctrl", "t"]), &[], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::OwnWindow));
    assert!(p.backend.posted.is_empty());
    // A menu of its own holding the pointer is refused as well.
    let mut p = beside_dewee();
    p.backend.pointer_grab = true;
    p.backend.popup = Some(GrabOwner {
        window: other_window(),
        app: AppId::new(OTHER).unwrap(),
        menu: true,
        secure: false,
    });
    let r = p.perform(&left, &[IN_FIXTURE], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::OwnWindow));
    assert!(p.backend.posted.is_empty());
}

#[test]
fn focus_moving_into_dewee_desktop_mid_text_ends_it_as_unknown() {
    let mut p = beside_dewee();
    p.backend.focus_moves = Some((1, other_window()));
    let r = p.perform(&type_text("ab"), &[], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(p.backend.posted, [ch('a')]);
}

#[test]
fn only_x11_reports_that_it_reads_whose_window_input_lands_in() {
    assert!(provider().info().reads_window_owners);
    assert!(!wayland().info().reads_window_owners);
}

#[test]
fn a_button_waits_until_it_can_be_released_and_a_stop_ends_the_wait() {
    let left = click(Button::Left, 1, vec![]);
    let mut p = provider();
    p.backend.press_not_ready = 3;
    p.perform(&left, &[IN_FIXTURE], &on_app(FIXTURE)).unwrap();
    assert_eq!(p.backend.posted.len(), 3);
    assert_eq!(p.backend.slept, 30);

    let lane = Arc::new(StopLane::new());
    let mut p =
        LinuxProvider::new(TestBackend::new(SessionKind::X11)).interrupt_on(Arc::clone(&lane));
    p.backend.press_not_ready = 1_000;
    p.backend.stop_while_waiting = Some(Arc::clone(&lane));
    let r = p.perform(&left, &[IN_FIXTURE], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(
        p.backend.posted,
        [InputEvent::PointerMove { at: IN_FIXTURE }],
        "the button never went down"
    );
    assert!(held_nothing(&p));
}

#[test]
fn a_person_who_takes_over_while_the_button_is_asked_for_is_not_clicked_over() {
    let mut p = provider();
    p.backend.person_while_asked = true;
    let left = click(Button::Left, 1, vec![]);
    let r = p.perform(&left, &[IN_FIXTURE], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(
        p.backend.posted,
        [InputEvent::PointerMove { at: IN_FIXTURE }],
        "the button never went down"
    );
    assert!(held_nothing(&p));
}

#[path = "focus_tests.rs"]
mod focus;
