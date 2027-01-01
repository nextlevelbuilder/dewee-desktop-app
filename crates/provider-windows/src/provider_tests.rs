//! The provider's logic over an in-memory backend: which events each action sends, where
//! they may land, what is refused, and what is released.

use super::*;
use crate::backend::FocusReport;
use crate::{Control, ControlDetails, PersonRecent, Press};
use dewee_desktop_control::{
    AppInfo, Bounds, CaptureId, DisplayId, KeyCombo, PixelPoint, TakeoverSupport,
};
use dewee_provider_shared::Unanswered;
use dewee_provider_shared::{CaptureSource, DRAG_STEPS};
use std::cell::{Cell, RefCell};

const EDITOR: &str = "editor.exe";
const OTHER: &str = "other.exe";
const BROKER_PID: i32 = 7;
const APP_PID: i32 = 8;
const EDITOR_PID: i32 = 101;
const OTHER_PID: i32 = 202;

/// What happens once this many events were sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Then {
    /// Keyboard focus moves to the other app's window.
    FocusMoves,
    /// The focused field is a password field.
    PasswordField,
    /// A UAC prompt takes the desktop.
    SecureDesktop,
    /// A credential prompt appears on the desktop.
    Prompt,
    /// The focused window is elevated.
    Elevated,
    /// The person uses the mouse.
    PersonActs,
    /// The stop lane stops.
    Stop,
    /// Sending fails.
    SendFails,
}

struct TestBackend {
    displays: Vec<DisplayInfo>,
    windows: Vec<WindowInfo>,
    focused: Option<usize>,
    sent: Vec<InputEvent>,
    then: Option<(usize, Then)>,
    lane: Arc<StopLane>,
    desktop: Desktop,
    prompt: bool,
    broker_elevated: bool,
    hotkey_armed: bool,
    elevated: Vec<i32>,
    /// The process of the window that owns each listed window, by pid of the window.
    owned_by: Option<i32>,
    password: Option<bool>,
    /// This many asks about a password field get no answer before `password` is given.
    password_unanswered: Cell<u32>,
    /// A Tab moves the focus into a password field, reported only this much waiting later.
    tab_reported_after_ms: Option<u64>,
    /// Which release of which key makes that move: the key, and how many releases of it
    /// kept the focus before this one.
    moving_key: (u16, usize),
    /// A click makes that move instead of a key.
    moving_click: bool,
    /// The program moves the focus on its own once this many events were sent: to another
    /// field at once, and on to a password field after this much waiting.
    moves_itself: Option<(usize, u64)>,
    /// The focused element takes Tab and Enter as text, as an editor or console does.
    keeps: bool,
    /// The element here is a password field.
    password_field: Option<OsPoint>,
    /// Each click puts the focus on another element.
    click_moves_focus: bool,
    /// Whether what is at a point takes a password cannot be told.
    hit_test_unanswered: bool,
    /// A stop lands while this many more asks of the program are being answered: the
    /// first of them that reaches zero is left unanswered.
    stop_during_hit_test: bool,
    stop_during_focus_ask: Cell<Option<u32>>,
    /// What the next asks about the focus are answered, before the usual answer is given.
    reports: RefCell<VecDeque<FocusReport>>,
    /// How long each ask about the focus takes, and how much longer than asked each pause,
    /// as on a busy computer.
    ask_ms: u64,
    oversleep_ms: u64,
    /// While that move is not reported yet, which element has focus cannot be told.
    unreadable_while_moving: bool,
    /// No element can be told from another, before the move or during it.
    no_element_ids: bool,
    focus_unreadable: bool,
    wheel_to_focus: bool,
    mark: Option<u64>,
    /// The person acts just after the mark is first read, before anything is sent.
    acts_after_start: bool,
    mark_reads: Cell<u32>,
    captures: Vec<CaptureRequest>,
    clipboard: Option<String>,
    opened: Vec<AppId>,
    raised: Vec<WindowId>,
    slept: Cell<u64>,
    /// Events sent before each sleep, and its length.
    sleeps: Vec<(usize, u64)>,
    ui: elements::Ui,
    /// The controls an element lane's backend finds; `None` for a backend that makes none.
    lane_controls: Option<fn() -> Vec<elements::Fake>>,
    /// The windows a picture was asked of.
    pictured: Vec<u32>,
    /// What a picture answers instead, for a window that cannot be rendered.
    picture_error: Option<ProviderError>,
}

fn bounds(x: i64, y: i64, width: u32, height: u32) -> Bounds {
    Bounds {
        x,
        y,
        width,
        height,
    }
}

fn window(handle: u32, pid: i32, app: &str, b: Bounds) -> WindowInfo {
    WindowInfo {
        id: crate::window_id(handle, pid, 1_700_000_000).unwrap(),
        app: AppId::new(app).unwrap(),
        title: String::new(),
        bounds: b,
        display: DisplayId::new("1").unwrap(),
        focused: false,
        minimized: false,
    }
}

impl TestBackend {
    fn new() -> Self {
        let display = |id: &str, b: Bounds, primary| DisplayInfo {
            id: DisplayId::new(id).unwrap(),
            bounds: b,
            scale_factor: 1.0,
            primary,
        };
        Self {
            displays: vec![
                display("1", bounds(0, 0, 1920, 1080), true),
                display("2", bounds(-1280, 0, 1280, 1024), false),
            ],
            windows: vec![
                window(10, EDITOR_PID, EDITOR, bounds(100, 100, 800, 600)),
                window(20, OTHER_PID, OTHER, bounds(1000, 100, 400, 300)),
            ],
            focused: Some(0),
            sent: Vec::new(),
            then: None,
            lane: Arc::new(StopLane::new()),
            desktop: Desktop::Normal,
            prompt: false,
            broker_elevated: false,
            hotkey_armed: true,
            elevated: Vec::new(),
            owned_by: None,
            password: Some(false),
            password_unanswered: Cell::new(0),
            tab_reported_after_ms: None,
            moving_key: (keys::TAB, 0),
            moving_click: false,
            moves_itself: None,
            keeps: false,
            password_field: None,
            click_moves_focus: false,
            hit_test_unanswered: false,
            stop_during_hit_test: false,
            stop_during_focus_ask: Cell::new(None),
            reports: RefCell::default(),
            ask_ms: 0,
            oversleep_ms: 0,
            unreadable_while_moving: false,
            no_element_ids: false,
            focus_unreadable: false,
            wheel_to_focus: false,
            mark: Some(0),
            acts_after_start: false,
            mark_reads: Cell::new(0),
            captures: Vec::new(),
            clipboard: None,
            opened: Vec::new(),
            raised: Vec::new(),
            slept: Cell::new(0),
            sleeps: Vec::new(),
            lane_controls: None,
            ui: elements::Ui::default(),
            pictured: Vec::new(),
            picture_error: None,
        }
    }

    fn pid_of(&self, app: &str) -> Option<i32> {
        match app {
            EDITOR => Some(EDITOR_PID),
            OTHER => Some(OTHER_PID),
            _ => None,
        }
    }

    fn target(&self, w: &WindowInfo) -> Target {
        let pid = self.pid_of(w.app.as_str()).unwrap_or(999);
        Target {
            pid,
            owner_pid: self.owned_by.unwrap_or(pid),
            app: Some(w.app.clone()),
            window: Some(w.id.clone()),
            elevated: self.elevated.contains(&pid),
        }
    }
}

impl Backend for TestBackend {
    fn element_backend(&self) -> Option<crate::backend::ElementBackend<Self>> {
        let controls = self.lane_controls?;
        Some(Box::new(move || {
            let mut lane = TestBackend::new();
            // The other application is in front.
            lane.focused = Some(1);
            lane.ui.controls = controls();
            Some(lane)
        }))
    }
    fn desktop(&self) -> Desktop {
        self.desktop
    }
    fn permission_prompt_on_screen(&self) -> bool {
        self.prompt || self.read_brought(elements::DuringRead::Prompt)
    }
    fn broker_elevated(&self) -> bool {
        self.broker_elevated
    }
    fn stop_hotkey_armed(&self) -> bool {
        self.hotkey_armed
    }
    fn own_processes(&self) -> Vec<i32> {
        vec![BROKER_PID, APP_PID]
    }
    fn displays(&self) -> Vec<DisplayInfo> {
        self.displays.clone()
    }
    fn windows(&self) -> Vec<WindowInfo> {
        self.windows.clone()
    }
    fn drawn_apps(&self) -> Option<Vec<AppId>> {
        Some(self.windows.iter().map(|w| w.app.clone()).collect())
    }
    fn apps(&self) -> Vec<AppInfo> {
        Vec::new()
    }
    fn app_pid(&self, app: &AppId) -> Option<i32> {
        self.pid_of(app.as_str())
    }
    fn picture_window(&mut self, handle: u32) -> Result<crate::image::Rgb, ProviderError> {
        if let Some(error) = &self.picture_error {
            return Err(error.clone());
        }
        self.pictured.push(handle);
        Ok(crate::image::Rgb {
            width: 8,
            height: 4,
            data: (0..96).collect(),
        })
    }
    fn window_target(&self, id: &WindowId) -> Option<Target> {
        let w = self.windows.iter().find(|w| w.id == *id)?;
        Some(self.target(w))
    }
    fn keyboard_focus(&self) -> Option<Target> {
        if self.focus_unreadable {
            return None;
        }
        Some(self.target(&self.windows[self.focused?]))
    }
    fn window_at(&self, at: OsPoint) -> Option<Target> {
        let w = dewee_desktop_control::topmost_window_at(&self.windows, at)?;
        Some(self.target(w))
    }
    fn wheel_follows_pointer(&self) -> bool {
        !self.wheel_to_focus
    }
    fn focus_report(&self) -> FocusReport {
        if let Some(asks) = self.stop_during_focus_ask.get() {
            self.stop_during_focus_ask.set(asks.checked_sub(1));
            if asks == 0 {
                self.lane.stop();
            }
        }
        self.slept.set(self.slept.get() + self.ask_ms);
        if let (Some(after), Some(at)) = (self.ui.password_reported_after_ms, self.ui.acted_at) {
            if self.slept.get().saturating_sub(at) >= after {
                return FocusReport {
                    element: Some(900),
                    password: Some(true),
                };
            }
        }
        if let Some(report) = self.reports.borrow_mut().pop_front() {
            return report;
        }
        FocusReport {
            element: self.element(),
            password: self.password_answer(),
        }
    }
    fn keeps_focus(&self, _vk: u16) -> bool {
        self.keeps
    }
    fn password_at(&self, at: OsPoint) -> Option<bool> {
        (!self.hit_test_unanswered).then_some(self.password_field == Some(at))
    }
    fn password_at_unless(
        &mut self,
        at: OsPoint,
        give_up: &dyn Fn() -> bool,
    ) -> Result<Option<bool>, Unanswered> {
        if self.stop_during_hit_test {
            self.lane.stop();
            assert!(give_up(), "a stop ends the wait for the program");
            return Err(Unanswered);
        }
        Ok(self.password_at(at))
    }
    fn now_ms(&self) -> u64 {
        self.slept.get()
    }
    fn cursor(&self) -> Option<OsPoint> {
        self.ui.cursor
    }
    fn takeover_support(&self) -> TakeoverSupport {
        match self.mark {
            Some(_) => TakeoverSupport::Reliable,
            None => TakeoverSupport::BestEffort,
        }
    }
    fn seconds_since_human_input(&self) -> Option<f64> {
        self.mark.map(|_| 1.5)
    }
    fn human_input_mark(&self) -> Option<u64> {
        let reads = self.mark_reads.replace(self.mark_reads.get() + 1);
        self.mark
            .map(|m| m + u64::from(self.acts_after_start && reads > 0))
    }
    fn capture(&mut self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError> {
        self.captures.push(request.clone());
        Ok(vec![1, 2, 3])
    }
    fn send(&mut self, event: &InputEvent) -> Result<(), ProviderError> {
        if self.then == Some((self.sent.len(), Then::SendFails)) {
            self.then = None;
            return Err(ProviderError::TargetGone);
        }
        self.sent.push(event.clone());
        let Some((after, then)) = self.then else {
            return Ok(());
        };
        if self.sent.len() == after {
            self.then = None;
            match then {
                Then::FocusMoves => self.focused = Some(1),
                Then::PasswordField => self.password = Some(true),
                Then::SecureDesktop => self.desktop = Desktop::Secure,
                Then::Prompt => self.prompt = true,
                Then::Elevated => self.elevated = vec![EDITOR_PID],
                Then::PersonActs => self.mark = self.mark.map(|m| m + 1),
                Then::Stop => self.lane.stop(),
                Then::SendFails => self.then = Some((after, then)),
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
    fn raise_window(&mut self, window: &WindowId) -> Result<(), ProviderError> {
        self.raised.push(window.clone());
        Ok(())
    }
    fn sleep_ms(&mut self, ms: u64) {
        self.slept.set(self.slept.get() + ms + self.oversleep_ms);
        self.sleeps.push((self.sent.len(), ms));
    }
    fn automation_available(&self) -> bool {
        !self.ui.no_automation
    }
    fn os_version(&self) -> (Option<String>, Option<String>) {
        (Some("10.0".into()), Some("26100.1".into()))
    }
    fn window_control(&self, id: &WindowId) -> Option<Control> {
        let w = self.windows.iter().find(|w| w.id == *id)?;
        let (handle, pid, _) = crate::parse_window_id(&w.id)?;
        Some(elements::top_control(handle, pid, id.clone()))
    }
    fn controls(&self, id: &WindowId) -> (Vec<Control>, bool) {
        let controls = self.ui.controls.iter().map(|c| c.control.clone());
        (controls.filter(|c| c.window == *id).collect(), false)
    }
    fn control(&self, handle: u32) -> Option<Control> {
        self.ui.get(handle).map(|c| c.control.clone())
    }
    fn describe(&self, control: &Control) -> Option<ControlDetails> {
        self.ui.read_happened.set(true);
        match self.ui.get(control.handle) {
            Some(c) => c.details.clone(),
            None => Some(ControlDetails {
                name: "Editor".into(),
                framework: "Win32".into(),
                password: Some(false),
                ..Default::default()
            }),
        }
    }
    fn masks_text(&self, control: &Control) -> bool {
        self.ui.get(control.handle).is_some_and(|c| c.masked)
    }
    fn text(&self, control: &Control, max_units: usize) -> Option<String> {
        self.ui.texts_read.borrow_mut().push(control.handle);
        let text = &self.ui.get(control.handle)?.text;
        Some(text.chars().take(max_units).collect())
    }
    fn operable(&self, control: &Control) -> bool {
        !self.ui.modal && self.ui.get(control.handle).map_or(true, |c| !c.disabled)
    }
    fn press(&mut self, control: &Control, how: Press) -> Result<(), ProviderError> {
        self.ui.pressed.push((control.handle, how));
        self.ui.acted_at = Some(self.slept.get());
        if self.ui.activates {
            self.focused = Some(0);
        }
        self.ui.act_error.take().map_or(Ok(()), Err)
    }
    fn set_value(&mut self, control: &Control, value: &str) -> Result<(), ProviderError> {
        self.ui.values.push((control.handle, value.to_owned()));
        self.ui.acted_at = Some(self.slept.get());
        self.ui.act_error.take().map_or(Ok(()), Err)
    }
    fn person_recent(&self, _within_ms: u64) -> Option<PersonRecent> {
        self.mark?;
        let mut person = self.ui.person.clone();
        if self.read_brought(elements::DuringRead::PersonArrives) {
            person.apps.push(AppId::new(EDITOR).unwrap());
        }
        Some(person)
    }
}

impl TestBackend {
    fn password_answer(&self) -> Option<bool> {
        if self.tab_reported() || self.moved_itself() == Some(true) {
            return Some(true);
        }
        if let Some(left) = self.password_unanswered.get().checked_sub(1) {
            self.password_unanswered.set(left);
            return None;
        }
        self.password
    }

    fn element(&self) -> Option<u64> {
        let clicks = self
            .sent
            .iter()
            .filter(|e| matches!(e, InputEvent::MouseUp { .. }))
            .count();
        if self.click_moves_focus && clicks > 0 {
            return Some(100 + clicks as u64);
        }
        match self.moved_itself() {
            Some(false) => return Some(3),
            Some(true) => return Some(4),
            None => {}
        }
        if self.no_element_ids && !self.tab_reported() {
            return None;
        }
        match (self.tab_reported(), self.waited_since_move()) {
            (true, _) => Some(2),
            (false, Some(_)) if self.unreadable_while_moving => None,
            _ => Some(1),
        }
    }

    /// Whether `what` has come about, an element having been read since it was set up.
    fn read_brought(&self, what: elements::DuringRead) -> bool {
        self.ui.read_happened.get() && self.ui.during_read == Some(what)
    }

    /// Whether the focus move of a sent Tab shows by now.
    fn tab_reported(&self) -> bool {
        self.tab_reported_after_ms
            .zip(self.waited_since_move())
            .is_some_and(|(after, waited)| waited >= after)
    }

    /// How long was waited since the key that moves the focus was released, once it was.
    fn waited_since_move(&self) -> Option<u64> {
        self.tab_reported_after_ms?;
        let (key, kept) = self.moving_key;
        let click = self.moving_click;
        let (sent, _) = self
            .sent
            .iter()
            .enumerate()
            .filter(|(_, e)| match e {
                InputEvent::MouseUp { .. } => click,
                InputEvent::KeyUp { vk, .. } => !click && *vk == key,
                _ => false,
            })
            .nth(kept)?;
        Some(self.waited_after(sent + 1))
    }

    /// How long was waited once `events` events had been sent.
    fn waited_after(&self, events: usize) -> u64 {
        self.sleeps
            .iter()
            .filter(|(sent, _)| *sent >= events)
            .map(|(_, ms)| ms)
            .sum()
    }

    /// Where a move the program made on its own has got to: whether the password field is
    /// reported yet.
    fn moved_itself(&self) -> Option<bool> {
        let (events, after) = self.moves_itself?;
        (self.sent.len() >= events).then(|| self.waited_after(events) >= after)
    }
}

#[path = "element_tests.rs"]
mod elements;

fn provider() -> WinProvider<TestBackend> {
    provider_with(|_| {})
}

fn provider_with(set: impl FnOnce(&mut TestBackend)) -> WinProvider<TestBackend> {
    let mut backend = TestBackend::new();
    set(&mut backend);
    let lane = Arc::clone(&backend.lane);
    WinProvider::new(backend).interrupt_on(lane)
}

fn editor_window() -> FocusConstraint {
    FocusConstraint::Window(window(10, EDITOR_PID, EDITOR, bounds(0, 0, 1, 1)).id)
}

fn editor() -> FocusConstraint {
    FocusConstraint::App(AppId::new(EDITOR).unwrap())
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

fn capture_id() -> CaptureId {
    CaptureId::new("cap-1").unwrap()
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

fn drag_action() -> DesktopAction {
    DesktopAction::PointerDrag {
        capture: capture_id(),
        from: PixelPoint { x: 0, y: 0 },
        to: PixelPoint { x: 1, y: 1 },
    }
}

const IN_EDITOR: OsPoint = OsPoint { x: 200.0, y: 200.0 };
const ALSO_IN_EDITOR: OsPoint = OsPoint { x: 400.0, y: 300.0 };
const IN_OTHER: OsPoint = OsPoint {
    x: 1100.0,
    y: 200.0,
};

/// Nothing is held, and every press sent has its release.
fn all_released(p: &WinProvider<TestBackend>) -> bool {
    let mut held = HeldInput::default();
    for event in &p.backend.sent {
        held.note(event);
    }
    held.is_empty() && p.held.is_empty()
}

fn typed(p: &WinProvider<TestBackend>) -> String {
    p.backend
        .sent
        .iter()
        .filter_map(|e| match e {
            InputEvent::Unicode { text } => Some(text.as_str()),
            InputEvent::KeyDown {
                vk: keys::RETURN, ..
            } => Some("\n"),
            InputEvent::KeyDown { vk: keys::TAB, .. } => Some("\t"),
            _ => None,
        })
        .collect()
}

const LONG: &str = "0123456789012345678901234567890123456789012345678901234567890123456789";

#[test]
fn vietnamese_is_typed_as_given_in_bounded_pieces() {
    // Precomposed and decomposed, an emoji on the piece boundary, a tab and a Windows line
    // ending.
    let text = "Tiếng Việt có dấu, Tie\u{302}\u{301}ng Vie\u{323}\u{302}t\t\u{1F600}\r\nxong";
    let mut p = provider_with(|b| b.keeps = true);
    p.perform(&type_text(text), &[], &editor_window()).unwrap();
    assert_eq!(typed(&p), text.replace("\r\n", "\n"));
    for event in &p.backend.sent {
        if let InputEvent::Unicode { text } = event {
            assert!(text.encode_utf16().count() <= MAX_UNICODE_UNITS);
        }
    }
    let emoji = format!("{}\u{1F600}", "b".repeat(19));
    assert_eq!(
        typing_pieces(&emoji),
        [Piece::Text("b".repeat(19)), Piece::Text("\u{1F600}".into())]
    );
    assert!(all_released(&p));
}

#[test]
fn a_focus_move_reported_late_still_keeps_text_out_of_a_password_field() {
    let mut p = provider_with(|b| b.tab_reported_after_ms = Some(600));
    assert_eq!(
        p.perform(&type_text("user\tsecret"), &[], &FocusConstraint::Device),
        Err(ProviderError::FailedAfterStart)
    );
    assert_eq!(typed(&p), "user\t");
}

#[test]
fn where_tab_keeps_the_focus_only_the_first_one_waits_it_out() {
    let mut p = provider_with(|b| b.keeps = true);
    p.perform(&type_text("a\tb\tc\td"), &[], &FocusConstraint::Device)
        .unwrap();
    assert_eq!(typed(&p), "a\tb\tc\td");
    assert!(p.backend.slept.get() < FOCUS_MOVE_LIMIT_MS + 3 * FOCUS_SETTLE_MS + 100);
}

#[test]
fn a_second_enter_in_a_row_gets_the_whole_wait_again() {
    // The first Enter picks a suggestion and keeps the focus, the second moves on.
    let mut p = provider_with(|b| {
        b.tab_reported_after_ms = Some(600);
        b.moving_key = (keys::RETURN, 1);
        b.keeps = true;
    });
    assert_eq!(
        p.perform(&type_text("us\n\nsecret"), &[], &FocusConstraint::Device),
        Err(ProviderError::FailedAfterStart)
    );
    assert_eq!(typed(&p), "us\n\n");
}

#[test]
fn keys_that_keep_the_focus_in_a_row_are_waited_out_at_most_twice() {
    let mut p = provider_with(|b| b.keeps = true);
    p.perform(&type_text("a\t\t\t\t\t\tb"), &[], &FocusConstraint::Device)
        .unwrap();
    assert!(p.backend.slept.get() < 2 * FOCUS_MOVE_LIMIT_MS + 4 * FOCUS_SETTLE_MS + 100);
}

#[test]
fn focus_that_cannot_be_told_is_not_taken_as_moved() {
    let mut p = provider_with(|b| {
        b.tab_reported_after_ms = Some(600);
        b.unreadable_while_moving = true;
    });
    assert_eq!(
        p.perform(&type_text("user\tsecret"), &[], &FocusConstraint::Device),
        Err(ProviderError::FailedAfterStart)
    );
    assert_eq!(typed(&p), "user\t");
}

#[test]
fn where_no_element_can_be_told_nothing_is_typed() {
    for action in [type_text("secret"), key(&["a"])] {
        let mut p = provider_with(|b| b.no_element_ids = true);
        assert_eq!(
            p.perform(&action, &[], &FocusConstraint::Device)
                .map(|_| ()),
            Err(ProviderError::SecureInput),
            "{action:?}"
        );
        assert!(p.backend.sent.is_empty(), "{action:?}");
        assert!(p.backend.slept.get() <= 2_000, "{}", p.backend.slept.get());
    }
}

#[test]
fn a_late_focus_move_is_waited_for_before_the_next_command_too() {
    for first in [key(&["tab"]), type_text("user\t")] {
        let mut p = provider_with(|b| b.tab_reported_after_ms = Some(600));
        p.perform(&first, &[], &FocusConstraint::Device).unwrap();
        let sent = p.backend.sent.len();
        assert_eq!(
            p.perform(&type_text("secret"), &[], &FocusConstraint::Device),
            Err(ProviderError::SecureInput),
            "{first:?}"
        );
        assert_eq!(p.backend.sent.len(), sent, "{first:?}");
    }
}

#[test]
fn a_tab_is_given_time_to_move_the_focus_before_the_next_check() {
    let mut p = provider_with(|b| b.keeps = true);
    p.perform(&type_text("user\tsecret"), &[], &FocusConstraint::Device)
        .unwrap();
    // "user", Tab down and up, then the wait before "secret".
    assert!(p.backend.sleeps.contains(&(3, FOCUS_SETTLE_MS)));
    // And it works: a password field reached by that Tab gets nothing.
    let mut p = provider_with(|b| b.then = Some((3, Then::PasswordField)));
    assert_eq!(
        p.perform(&type_text("user\tsecret"), &[], &FocusConstraint::Device),
        Err(ProviderError::FailedAfterStart)
    );
    assert_eq!(typed(&p), "user\t");
    assert!(all_released(&p));
}

#[test]
fn a_focus_report_later_than_the_wait_keeps_the_rest_of_the_text_back() {
    // The browser goes on reporting the user name field long after the Tab has put the
    // focus into the password field.
    let mut p = provider_with(|b| b.tab_reported_after_ms = Some(4_000));
    assert_eq!(
        p.perform(&type_text("user\tsecret"), &[], &FocusConstraint::Device),
        Err(ProviderError::FailedAfterStart)
    );
    assert_eq!(typed(&p), "user\t");
    let sent = p.backend.sent.len();
    assert_eq!(
        p.perform(&type_text("secret"), &[], &FocusConstraint::Device),
        Err(ProviderError::SecureInput)
    );
    assert_eq!(p.backend.sent.len(), sent);
}

#[test]
fn a_click_is_waited_for_before_text_follows_it() {
    let mut p = provider_with(|b| {
        b.tab_reported_after_ms = Some(600);
        b.moving_click = true;
    });
    p.perform(
        &click(Button::Left, 1, Vec::new()),
        &[IN_EDITOR],
        &FocusConstraint::Device,
    )
    .unwrap();
    let sent = p.backend.sent.len();
    assert_eq!(
        p.perform(&type_text("secret"), &[], &FocusConstraint::Device),
        Err(ProviderError::SecureInput)
    );
    assert_eq!(p.backend.sent.len(), sent);
}

/// What a program answers when the element numbered `element` has the focus.
fn on(element: u64) -> FocusReport {
    FocusReport {
        element: Some(element),
        password: Some(false),
    }
}

/// A provider that has just clicked in the field that keeps the focus.
fn clicked_where_focus_is(set: impl FnOnce(&mut TestBackend)) -> WinProvider<TestBackend> {
    let mut p = provider_with(set);
    p.perform(
        &click(Button::Left, 1, Vec::new()),
        &[IN_EDITOR],
        &FocusConstraint::Device,
    )
    .unwrap();
    p
}

#[test]
fn a_busy_computer_does_not_make_a_focus_that_stayed_one_that_never_rested() {
    // Wherever the slow asks and late wake-ups put the clock when the wait for a move is
    // about to end, what is reported decides.
    for (ask_ms, oversleep_ms) in (0..=150).flat_map(|late| [(0, late), (125, late)]) {
        let busy = |b: &mut TestBackend| {
            b.ask_ms = ask_ms;
            b.oversleep_ms = oversleep_ms;
        };
        let mut p = clicked_where_focus_is(busy);
        p.perform(&type_text("ok"), &[], &FocusConstraint::Device)
            .unwrap_or_else(|e| {
                panic!(
                    "{e:?} ({:?}), asks {ask_ms} ms, late {oversleep_ms} ms",
                    p.last_secure_check()
                )
            });
        // A Tab in an editor, which is not seen to move the focus either.
        let mut p = provider_with(|b| {
            busy(b);
            b.keeps = true;
        });
        p.perform(&type_text("a\tb"), &[], &FocusConstraint::Device)
            .unwrap_or_else(|e| panic!("{e:?}, asks {ask_ms} ms, late {oversleep_ms} ms"));
        assert_eq!(typed(&p), "a\tb");
    }
}

#[test]
fn a_move_that_is_not_reported_again_is_asked_about_again() {
    for again in [FocusReport::default(), on(3)] {
        // The first ask takes past the wait for a move, and the one after it differs.
        let mut p = clicked_where_focus_is(|_| {});
        p.backend.ask_ms = FOCUS_MOVE_LIMIT_MS;
        p.backend
            .reports
            .borrow_mut()
            .extend([on(2), again, on(2), on(2), on(2)]);
        p.perform(&type_text("ok"), &[], &FocusConstraint::Device)
            .unwrap_or_else(|e| panic!("{e:?} after {again:?}"));
        assert_eq!(typed(&p), "ok");
    }
}

#[test]
fn a_focus_that_never_rests_gets_nothing() {
    let moving = |p: &mut WinProvider<TestBackend>, other: FocusReport| {
        p.backend.ask_ms = 100;
        p.backend
            .reports
            .borrow_mut()
            .extend((0..200).map(|n| if n % 2 == 0 { on(2) } else { other }));
    };
    // Another element each time, and one that then gives no answer.
    for other in [on(3), FocusReport::default()] {
        let mut p = clicked_where_focus_is(|_| {});
        moving(&mut p, other);
        let sent = p.backend.sent.len();
        let before = p.backend.slept.get();
        assert_eq!(
            p.perform(&type_text("secret"), &[], &FocusConstraint::Device),
            Err(ProviderError::SecureInput)
        );
        assert_eq!(p.last_secure_check(), Some(SecureCheck::FocusNeverRested));
        assert_eq!(p.backend.sent.len(), sent);
        let waited = p.backend.slept.get() - before;
        assert!(waited <= FOCUS_REST_LIMIT_MS + 1_000, "{waited}");
    }
}

#[test]
fn one_slow_ask_without_an_answer_is_asked_again() {
    // Before the action.
    let mut p = provider_with(|b| b.ask_ms = 2_000);
    p.backend
        .reports
        .borrow_mut()
        .push_back(FocusReport::default());
    p.preflight(&type_text("ok")).unwrap();
    // And before its text, after a wait for a move that took most of a second itself.
    let mut p = clicked_where_focus_is(|_| {});
    p.backend.ask_ms = 600;
    p.backend.reports.borrow_mut().extend([
        on(1),
        on(1),
        FocusReport::default(),
        FocusReport::default(),
    ]);
    p.perform(&type_text("ok"), &[], &FocusConstraint::Device)
        .unwrap();
    assert_eq!(typed(&p), "ok");
}

#[test]
fn each_refusal_says_which_check_made_it() {
    let refused = |set: fn(&mut TestBackend), action: DesktopAction| {
        let mut p = provider_with(set);
        let result = p
            .preflight(&action)
            .and_then(|()| p.perform(&action, &[], &FocusConstraint::Device).map(drop));
        assert!(result.is_err(), "{action:?}");
        p.last_secure_check()
    };
    assert_eq!(
        refused(|b| b.password = Some(true), type_text("x")),
        Some(SecureCheck::PasswordFocusedAtStart)
    );
    assert_eq!(
        refused(|b| b.password = None, type_text("x")),
        Some(SecureCheck::NoAnswerAtStart)
    );
    assert_eq!(
        refused(|_| {}, type_text("a\tb")),
        Some(SecureCheck::KeyNotSeenToMove)
    );
    assert_eq!(
        refused(|b| b.no_element_ids = true, type_text("x")),
        Some(SecureCheck::NoAnswer)
    );
    assert_eq!(
        refused(
            |b| b.then = Some((3, Then::PasswordField)),
            type_text("a\tb")
        ),
        Some(SecureCheck::KeyNotSeenToMove)
    );
    assert_eq!(
        refused(
            |b| {
                b.keeps = true;
                b.then = Some((3, Then::PasswordField));
            },
            type_text("a\tb")
        ),
        Some(SecureCheck::PasswordFocused)
    );
    let mut p = clicked_where_focus_is(|b| b.password_field = Some(IN_EDITOR));
    p.perform(&type_text("x"), &[], &FocusConstraint::Device)
        .unwrap_err();
    assert_eq!(p.last_secure_check(), Some(SecureCheck::PasswordClicked));
}

#[test]
fn focus_the_program_moves_during_typing_is_waited_for() {
    let mut p = provider_with(|b| b.moves_itself = Some((2, 50)));
    assert_eq!(
        p.perform(&type_text(LONG), &[], &FocusConstraint::Device),
        Err(ProviderError::FailedAfterStart)
    );
    assert_eq!(typed(&p), LONG[..40]);
    assert!(all_released(&p));
}

#[test]
fn a_tab_or_enter_not_seen_to_move_the_focus_ends_typing_outside_an_editor() {
    for text in ["user\tsecret", "user\nsecret"] {
        let mut p = provider();
        assert_eq!(
            p.perform(&type_text(text), &[], &FocusConstraint::Device),
            Err(ProviderError::FailedAfterStart)
        );
        assert_eq!(p.backend.sent.len(), 3, "{text:?}");
        assert!(all_released(&p));
    }
    // In an editor or a console the same keys are text, and typing goes on.
    let mut p = provider_with(|b| b.keeps = true);
    p.perform(&type_text("user\nsecret"), &[], &FocusConstraint::Device)
        .unwrap();
    assert_eq!(typed(&p), "user\nsecret");
}

#[test]
fn an_unseen_tab_holds_text_back_for_a_while_and_not_for_ever() {
    let mut p = provider();
    p.perform(&key(&["tab"]), &[], &FocusConstraint::Device)
        .unwrap();
    let sent = p.backend.sent.len();
    for action in [type_text("secret"), key(&["a"]), key(&["tab"])] {
        assert_eq!(
            p.perform(&action, &[], &FocusConstraint::Device)
                .map(|_| ()),
            Err(ProviderError::SecureInput),
            "{action:?}"
        );
    }
    assert_eq!(p.backend.sent.len(), sent);
    p.perform(
        &DesktopAction::Wait { ms: FOCUS_HOLD_MS },
        &[],
        &FocusConstraint::Device,
    )
    .unwrap();
    p.perform(&type_text("secret"), &[], &FocusConstraint::Device)
        .unwrap();
}

#[test]
fn only_a_click_that_lands_lets_held_text_go() {
    let held = |action: DesktopAction, points: Vec<OsPoint>, focus: FocusConstraint| {
        let mut p = provider_with(|b| b.click_moves_focus = true);
        p.perform(&key(&["tab"]), &[], &FocusConstraint::Device)
            .unwrap();
        let acted = p.perform(&action, &points, &focus).map(|_| ());
        let typed = p
            .perform(&type_text("hello"), &[], &FocusConstraint::Device)
            .map(|_| ());
        (acted, typed)
    };
    let click = click(Button::Left, 1, Vec::new());
    assert_eq!(
        held(click, vec![IN_EDITOR], FocusConstraint::Device),
        (Ok(()), Ok(()))
    );
    // Bringing the window that has focus to the front moves no focus.
    let app = AppId::new(EDITOR).unwrap();
    let raise = DesktopAction::FocusApp { app };
    assert_eq!(
        held(raise, Vec::new(), FocusConstraint::Device),
        (Ok(()), Err(ProviderError::SecureInput))
    );
    // A drag that is refused before the button goes down chose nothing.
    let (acted, typed) = held(drag_action(), vec![IN_EDITOR, IN_OTHER], editor());
    assert!(acted.is_err());
    assert_eq!(typed, Err(ProviderError::SecureInput));
}

#[test]
fn a_clicked_password_field_takes_nothing_however_late_the_focus_is_reported() {
    // The program never says the focus went there.
    let mut p = provider_with(|b| b.password_field = Some(IN_EDITOR));
    p.perform(
        &click(Button::Left, 1, Vec::new()),
        &[IN_EDITOR],
        &FocusConstraint::Device,
    )
    .unwrap();
    p.perform(
        &DesktopAction::Wait { ms: 60_000 },
        &[],
        &FocusConstraint::Device,
    )
    .unwrap();
    let sent = p.backend.sent.len();
    for action in [type_text("secret"), key(&["a"]), key(&["ctrl", "v"])] {
        assert_eq!(
            p.perform(&action, &[], &FocusConstraint::Device)
                .map(|_| ()),
            Err(ProviderError::SecureInput),
            "{action:?}"
        );
    }
    // Only the clicks: no key was pressed.
    assert_eq!(typed(&p), "");
    assert!(all_released(&p));
    assert_eq!(p.backend.sent.len(), sent);
    // A click somewhere else lets text go again once the focus is seen to move, and so
    // does the person moving there.
    p.backend.click_moves_focus = true;
    p.perform(
        &click(Button::Left, 1, Vec::new()),
        &[ALSO_IN_EDITOR],
        &FocusConstraint::Device,
    )
    .unwrap();
    p.perform(&type_text("ok"), &[], &FocusConstraint::Device)
        .unwrap();
    let mut p = provider_with(|b| b.password_field = Some(IN_EDITOR));
    p.perform(
        &click(Button::Left, 1, Vec::new()),
        &[IN_EDITOR],
        &FocusConstraint::Device,
    )
    .unwrap();
    p.backend.mark = Some(1);
    p.perform(&type_text("ok"), &[], &FocusConstraint::Device)
        .unwrap();
}

#[test]
fn a_click_that_leaves_the_focus_where_it_was_lets_nothing_go() {
    let there = |p: &mut WinProvider<TestBackend>, at: OsPoint, button: Button| {
        p.perform(
            &click(button, 1, Vec::new()),
            &[at],
            &FocusConstraint::Device,
        )
        .unwrap();
    };
    // After a click on a password field whose focus the program never reports.
    for button in [Button::Left, Button::Right, Button::Middle] {
        let mut p = provider_with(|b| b.password_field = Some(IN_EDITOR));
        there(&mut p, IN_EDITOR, Button::Left);
        there(&mut p, ALSO_IN_EDITOR, button);
        let sent = p.backend.sent.len();
        assert_eq!(
            p.perform(&type_text("secret"), &[], &FocusConstraint::Device),
            Err(ProviderError::SecureInput),
            "{button:?}"
        );
        assert_eq!(p.backend.sent.len(), sent);
    }
    // After a Tab that was not seen to move the focus.
    let mut p = provider();
    p.perform(&key(&["tab"]), &[], &FocusConstraint::Device)
        .unwrap();
    there(&mut p, IN_EDITOR, Button::Left);
    let sent = p.backend.sent.len();
    assert_eq!(
        p.perform(&type_text("secret"), &[], &FocusConstraint::Device),
        Err(ProviderError::SecureInput)
    );
    assert_eq!(p.backend.sent.len(), sent);
}

#[test]
fn a_click_in_another_window_does_not_let_a_password_window_go() {
    let mut p = provider_with(|b| {
        b.password_field = Some(IN_EDITOR);
        b.click_moves_focus = true;
    });
    for at in [IN_EDITOR, IN_OTHER] {
        p.perform(
            &click(Button::Left, 1, Vec::new()),
            &[at],
            &FocusConstraint::Device,
        )
        .unwrap();
    }
    // Back in the editor, without a click there.
    assert_eq!(
        p.perform(&type_text("secret"), &[], &FocusConstraint::Device),
        Err(ProviderError::SecureInput)
    );
    p.backend.focused = Some(1);
    p.perform(&type_text("ok"), &[], &FocusConstraint::Device)
        .unwrap();
}

#[test]
fn a_click_on_what_cannot_be_told_holds_text_back_for_a_while() {
    let mut p = provider_with(|b| b.hit_test_unanswered = true);
    p.perform(
        &click(Button::Left, 1, Vec::new()),
        &[IN_EDITOR],
        &FocusConstraint::Device,
    )
    .unwrap();
    let sent = p.backend.sent.len();
    assert_eq!(
        p.perform(&type_text("secret"), &[], &FocusConstraint::Device),
        Err(ProviderError::SecureInput)
    );
    assert_eq!(p.backend.sent.len(), sent);
    p.perform(
        &DesktopAction::Wait { ms: FOCUS_HOLD_MS },
        &[],
        &FocusConstraint::Device,
    )
    .unwrap();
    p.perform(&type_text("ok"), &[], &FocusConstraint::Device)
        .unwrap();
}

#[test]
fn a_stop_while_a_click_target_is_asked_about_presses_nothing() {
    let drag = drag_action();
    let cases = [
        (
            click(Button::Left, 1, vec![Modifier::Shift]),
            vec![IN_EDITOR],
        ),
        (drag, vec![IN_EDITOR, ALSO_IN_EDITOR]),
    ];
    for (action, points) in cases {
        let mut p = provider_with(|b| b.stop_during_hit_test = true);
        assert_eq!(
            p.perform(&action, &points, &FocusConstraint::Device)
                .map(|_| ()),
            Err(ProviderError::FailedAfterStart),
            "{action:?}"
        );
        // Only the pointer was moved: no key and no button went down.
        assert!(
            matches!(p.backend.sent[..], [InputEvent::MouseMove { .. }]),
            "{:?}",
            p.backend.sent
        );
    }
}

#[test]
fn a_stop_while_the_focus_is_asked_about_sends_no_more() {
    // The program answers after the stop has landed.
    let mut p = provider_with(|b| b.stop_during_focus_ask.set(Some(0)));
    assert_eq!(
        p.perform(&type_text("secret"), &[], &FocusConstraint::Device),
        Err(ProviderError::TargetGone)
    );
    assert!(p.backend.sent.is_empty());
    // Before the second piece of text.
    let mut p = provider_with(|b| b.stop_during_focus_ask.set(Some(1)));
    assert_eq!(
        p.perform(&type_text(LONG), &[], &FocusConstraint::Device),
        Err(ProviderError::FailedAfterStart)
    );
    assert_eq!(typed(&p), LONG[..20]);
    assert!(all_released(&p));
}

#[test]
fn a_stop_ends_the_wait_for_a_focus_move() {
    let mut p = provider();
    p.backend.then = Some((3, Then::Stop));
    assert_eq!(
        p.perform(&type_text("user\tsecret"), &[], &FocusConstraint::Device),
        Err(ProviderError::FailedAfterStart)
    );
    assert!(p.backend.slept.get() < FOCUS_SETTLE_MS + 100);
}

#[test]
fn input_is_refused_before_anything_is_sent() {
    use ProviderError as E;
    type Set = fn(&mut TestBackend);
    let cases: [(Set, E); 10] = [
        (|b| b.desktop = Desktop::Locked, E::ScreenLocked),
        (|b| b.desktop = Desktop::Secure, E::PermissionPrompt),
        (|b| b.prompt = true, E::PermissionPrompt),
        (|b| b.elevated = vec![EDITOR_PID], E::TargetGone),
        (|b| b.password = Some(true), E::SecureInput),
        (|b| b.password = None, E::SecureInput),
        (|b| b.focus_unreadable = true, E::TargetGone),
        (|b| b.focused = None, E::TargetGone),
        (|b| b.broker_elevated = true, E::UnsupportedEnvironment),
        (|b| b.hotkey_armed = false, E::UnsupportedEnvironment),
    ];
    for (set, want) in cases {
        for action in [type_text("hello"), key(&["enter"])] {
            let mut p = provider_with(set);
            let got = p.preflight(&action).and_then(|()| {
                p.perform(&action, &[], &FocusConstraint::Device)
                    .map(|_| ())
            });
            // The provider's own checks alone already refuse what preflight does not see.
            assert_eq!(got, Err(want.clone()), "{action:?}");
            assert!(p.backend.sent.is_empty());
        }
    }
}

#[test]
fn typing_waits_for_a_program_to_say_what_its_field_is() {
    for action in [type_text("hello"), key(&["enter"])] {
        // A browser just opened answers a few asks late: typed once it has.
        let mut p = provider_with(|b| b.password_unanswered = Cell::new(10));
        p.preflight(&action).unwrap();
        p.perform(&action, &[], &FocusConstraint::Device).unwrap();
        assert!(!p.backend.sent.is_empty(), "{action:?}");

        // What it then says is what counts.
        let mut p = provider_with(|b| {
            b.password_unanswered = Cell::new(10);
            b.password = Some(true);
        });
        assert_eq!(p.preflight(&action), Err(ProviderError::SecureInput));
        assert_eq!(
            p.perform(&action, &[], &FocusConstraint::Device)
                .map(|_| ()),
            Err(ProviderError::SecureInput)
        );
        assert!(p.backend.sent.is_empty());

        // One that never answers is given up on, not waited for without end.
        let mut p = provider_with(|b| b.password = None);
        assert_eq!(p.preflight(&action), Err(ProviderError::SecureInput));
        assert!(p.backend.sent.is_empty());
        assert!(p.backend.slept.get() <= 2_000, "{}", p.backend.slept.get());
    }
}

#[test]
fn only_a_focused_element_can_say_a_field_takes_no_password() {
    use crate::backend::password_verdict as verdict;
    // A browser's pane, answered before the page is described.
    assert_eq!(verdict(Some(false), Some(false)), None);
    assert_eq!(verdict(Some(false), None), None);
    assert_eq!(verdict(None, Some(true)), None);
    assert_eq!(verdict(Some(false), Some(true)), Some(false));
    for focus in [Some(true), Some(false), None] {
        assert_eq!(verdict(Some(true), focus), Some(true));
    }
}

#[test]
fn a_change_during_typing_ends_the_action_and_releases_everything() {
    let changes = [
        Then::FocusMoves,
        Then::PasswordField,
        Then::SecureDesktop,
        Then::Prompt,
        Then::Elevated,
        Then::PersonActs,
        Then::Stop,
        Then::SendFails,
    ];
    for then in changes {
        let mut p = provider_with(|b| b.then = Some((2, then)));
        assert_eq!(
            p.perform(&type_text(LONG), &[], &editor_window()),
            Err(ProviderError::FailedAfterStart),
            "{then:?}"
        );
        assert_eq!(typed(&p), LONG[..40], "{then:?}");
        assert!(all_released(&p), "{then:?}");
    }
}

#[test]
fn a_change_with_modifiers_held_releases_them() {
    for then in [
        Then::FocusMoves,
        Then::PasswordField,
        Then::PersonActs,
        Then::Stop,
        Then::Elevated,
    ] {
        let mut p = provider_with(|b| b.then = Some((2, then)));
        assert_eq!(
            p.perform(&key(&["ctrl", "shift", "p"]), &[], &editor()),
            Err(ProviderError::FailedAfterStart),
            "{then:?}"
        );
        let pressed_p = InputEvent::KeyDown {
            vk: 0x50,
            extended: false,
        };
        assert!(!p.backend.sent.contains(&pressed_p), "{then:?}");
        assert!(all_released(&p), "{then:?}");
    }
    // A press that fails is released too: it may have gone through.
    let mut p = provider_with(|b| b.then = Some((1, Then::SendFails)));
    assert!(p.perform(&key(&["ctrl", "shift"]), &[], &editor()).is_err());
    let shift_up = InputEvent::KeyUp {
        vk: 0xA0,
        extended: false,
    };
    assert!(p.backend.sent.contains(&shift_up));
    assert!(all_released(&p));
}

#[test]
fn key_combinations_press_each_key_once_and_release_in_reverse() {
    let mut p = provider();
    // `cmd` and `ctrl` are the same key on Windows.
    p.perform(&key(&["cmd", "ctrl", "shift", "left"]), &[], &editor())
        .unwrap();
    let down = |vk, extended| InputEvent::KeyDown { vk, extended };
    let up = |vk, extended| InputEvent::KeyUp { vk, extended };
    assert_eq!(
        p.backend.sent,
        [
            down(0xA2, false),
            down(0xA0, false),
            down(0x25, true),
            up(0x25, true),
            up(0xA0, false),
            up(0xA2, false),
        ]
    );
    assert_eq!(
        provider().preflight(&key(&["fn", "a"])),
        Err(ProviderError::UnsupportedAction)
    );
}

#[test]
fn a_click_lands_only_in_the_allowed_window() {
    let mut p = provider();
    p.perform(
        &click(Button::Left, 2, vec![Modifier::Shift]),
        &[IN_EDITOR],
        &editor(),
    )
    .unwrap();
    let presses = p
        .backend
        .sent
        .iter()
        .filter(|e| matches!(e, InputEvent::MouseDown { .. }))
        .count();
    assert_eq!(presses, 2);
    assert!(all_released(&p));

    for (at, focus) in [
        (IN_OTHER, editor()),
        (OsPoint { x: 50.0, y: 50.0 }, editor()),
        (IN_OTHER, editor_window()),
    ] {
        let mut p = provider();
        assert_eq!(
            p.perform(&click(Button::Left, 1, Vec::new()), &[at], &focus),
            Err(ProviderError::TargetGone)
        );
        assert!(p.backend.sent.is_empty());
    }
    // An empty part of the screen is allowed on the whole computer.
    let mut p = provider();
    p.perform(
        &click(Button::Right, 1, Vec::new()),
        &[OsPoint { x: 50.0, y: 50.0 }],
        &FocusConstraint::Device,
    )
    .unwrap();
}

#[test]
fn deweys_own_windows_and_their_popups_get_no_input() {
    let own = OwnProcesses::new(&[EDITOR_PID]);
    let mut p = provider().own_processes(own);
    for focus in [FocusConstraint::Device, editor(), editor_window()] {
        assert_eq!(
            p.perform(&type_text("yes"), &[], &focus),
            Err(ProviderError::OwnWindow)
        );
        assert_eq!(
            p.perform(&click(Button::Left, 1, Vec::new()), &[IN_EDITOR], &focus),
            Err(ProviderError::OwnWindow)
        );
    }
    assert!(p.backend.sent.is_empty());
    // A drop-down owned by the app's window, in another process.
    let mut p = provider_with(|b| b.owned_by = Some(APP_PID));
    assert_eq!(
        p.perform(&key(&["enter"]), &[], &FocusConstraint::Device),
        Err(ProviderError::OwnWindow)
    );
    assert!(p.backend.sent.is_empty());
}

#[test]
fn a_wheel_that_follows_the_focus_is_sent_only_when_the_focused_window_is_allowed() {
    let scroll = DesktopAction::PointerScroll {
        capture: CaptureId::new("c1").unwrap(),
        at: PixelPoint { x: 0, y: 0 },
        dx: 0,
        dy: 1,
    };
    let wheel = |p: &WinProvider<TestBackend>| {
        p.backend
            .sent
            .iter()
            .filter(|e| matches!(e, InputEvent::Scroll { .. }))
            .count()
    };
    // The pointer is over the allowed window while another has the keyboard focus.
    let elsewhere = |b: &mut TestBackend| b.focused = Some(1);
    let mut p = provider_with(elsewhere);
    p.perform(&scroll, &[IN_EDITOR], &editor()).unwrap();
    assert_eq!(wheel(&p), 1);
    let mut p = provider_with(|b| {
        elsewhere(b);
        b.wheel_to_focus = true;
    });
    assert_eq!(
        p.perform(&scroll, &[IN_EDITOR], &editor()),
        Err(ProviderError::FailedAfterStart)
    );
    assert_eq!(wheel(&p), 0);
    // Dewee's own window has the focus: nothing scrolls in it from anywhere.
    let mut p =
        provider_with(|b| b.wheel_to_focus = true).own_processes(OwnProcesses::new(&[EDITOR_PID]));
    assert_eq!(
        p.perform(&scroll, &[IN_OTHER], &FocusConstraint::Device),
        // The pointer already moved, so the outcome is unknown.
        Err(ProviderError::FailedAfterStart)
    );
    assert_eq!(wheel(&p), 0);
}

#[test]
fn a_running_app_is_found_whatever_the_case_of_its_name() {
    let mut p = provider();
    let shouted = AppId::new("Editor.EXE").unwrap();
    p.perform(
        &DesktopAction::OpenApp {
            app: shouted.clone(),
        },
        &[],
        &FocusConstraint::Device,
    )
    .unwrap();
    assert!(p.backend.opened.is_empty());
    assert_eq!(p.backend.raised.len(), 1);
}

#[test]
fn a_drag_moves_in_steps_and_releases_once() {
    let mut p = provider();
    p.perform(&drag_action(), &[IN_EDITOR, ALSO_IN_EDITOR], &editor())
        .unwrap();
    let moves = p
        .backend
        .sent
        .iter()
        .filter(|e| matches!(e, InputEvent::MouseMove { .. }))
        .count();
    assert_eq!(moves, 1 + DRAG_STEPS as usize);
    assert_eq!(
        p.backend.sent.last(),
        Some(&InputEvent::MouseUp {
            button: MouseButton::Left
        })
    );
    assert!(all_released(&p));
}

#[test]
fn a_constrained_drag_whose_path_crosses_another_window_is_not_started() {
    // Both ends are on the editor's window; another app's window lies on the way.
    let crossed = || {
        provider_with(|b| {
            let across = window(30, OTHER_PID, OTHER, bounds(290, 245, 20, 10));
            b.windows.insert(0, across);
            b.focused = Some(1);
        })
    };
    let points = [IN_EDITOR, ALSO_IN_EDITOR];
    for focus in [editor_window(), editor()] {
        let mut p = crossed();
        let r = p.perform(&drag_action(), &points, &focus);
        assert_eq!(r, Err(ProviderError::TargetGone));
        assert!(p.backend.sent.is_empty());
    }
    // The whole computer drags over whatever is there.
    crossed()
        .perform(&drag_action(), &points, &FocusConstraint::Device)
        .unwrap();
}

#[test]
fn a_person_or_a_stop_during_a_drag_releases_without_moving_back() {
    for then in [Then::PersonActs, Then::Stop] {
        // The move, the press and two steps.
        let mut p = provider_with(|b| b.then = Some((4, then)));
        assert_eq!(
            p.perform(&drag_action(), &[IN_EDITOR, ALSO_IN_EDITOR], &editor()),
            Err(ProviderError::FailedAfterStart)
        );
        assert_eq!(p.backend.sent.len(), 5, "{then:?}");
        assert!(matches!(p.backend.sent[4], InputEvent::MouseUp { .. }));
        assert!(all_released(&p));
    }
    // Anything else drops back where the drag started.
    let mut p = provider_with(|b| b.then = Some((4, Then::Prompt)));
    assert!(p
        .perform(&drag_action(), &[IN_EDITOR, ALSO_IN_EDITOR], &editor())
        .is_err());
    assert_eq!(p.backend.sent[4], InputEvent::MouseMove { at: IN_EDITOR });
    assert!(all_released(&p));
}

#[test]
fn an_unwatched_person_does_not_end_an_action_the_session_allowed() {
    let mut p = provider_with(|b| b.mark = None);
    assert_eq!(p.info().takeover, TakeoverSupport::BestEffort);
    assert_eq!(p.ms_since_human_input(), None);
    p.perform(&type_text(LONG), &[], &editor()).unwrap();
    assert_eq!(typed(&p), LONG);
}

#[test]
fn a_person_who_acts_before_the_first_input_takes_over_with_nothing_sent() {
    let actions = [
        (type_text("yes"), Vec::new()),
        (key(&["ctrl", "p"]), Vec::new()),
        (click(Button::Left, 1, Vec::new()), vec![IN_EDITOR]),
        (drag_action(), vec![IN_EDITOR, ALSO_IN_EDITOR]),
    ];
    for (action, points) in actions {
        let mut p = provider_with(|b| b.acts_after_start = true);
        assert_eq!(
            p.perform(&action, &points, &editor()),
            Err(ProviderError::TakenOver),
            "{action:?}"
        );
        assert!(p.backend.sent.is_empty(), "{action:?}");
    }
}

#[test]
fn a_stop_before_the_first_input_sends_nothing() {
    let mut p = provider_with(|b| b.lane.stop());
    assert_eq!(
        p.perform(&type_text("yes"), &[], &editor()),
        Err(ProviderError::TargetGone)
    );
    assert!(p.backend.sent.is_empty());
}

#[test]
fn a_watch_lost_during_an_action_ends_it() {
    let mut p = provider();
    let mut progress = p.start(&editor()).unwrap();
    p.post(InputEvent::Unicode { text: "a".into() }, &mut progress)
        .unwrap();
    assert!(p.guard_keys(&editor(), &progress).is_ok());
    p.backend.mark = None;
    assert_eq!(
        p.guard_keys(&editor(), &progress),
        Err(ProviderError::FailedAfterStart)
    );
}

#[test]
fn release_all_and_drop_release_what_is_held() {
    let mut p = provider();
    let mut progress = p.start(&editor()).unwrap();
    let shift = InputEvent::KeyDown {
        vk: 0xA0,
        extended: false,
    };
    let button = MouseButton::Left;
    p.post(shift, &mut progress).unwrap();
    p.post(
        InputEvent::MouseDown {
            button,
            at: IN_EDITOR,
        },
        &mut progress,
    )
    .unwrap();
    p.release_all();
    p.release_all();
    assert_eq!(
        p.backend.sent[2..],
        [
            InputEvent::MouseUp { button },
            InputEvent::KeyUp {
                vk: 0xA0,
                extended: false
            }
        ]
    );
    assert!(all_released(&p));
}

#[test]
fn a_stop_ends_a_wait_early() {
    let mut p = provider();
    p.backend.lane.stop();
    p.perform(&DesktopAction::Wait { ms: 5_000 }, &[], &editor())
        .unwrap();
    assert_eq!(p.backend.slept.get(), 0);
}

#[test]
fn focus_and_open_stay_inside_the_constraint_and_away_from_elevated_windows() {
    let app = |name: &str| AppId::new(name).unwrap();
    let mut p = provider();
    p.perform(&DesktopAction::OpenApp { app: app(EDITOR) }, &[], &editor())
        .unwrap();
    // Running: brought forward, not started again.
    assert!(p.backend.opened.is_empty());
    assert_eq!(p.backend.raised.len(), 1);
    assert_eq!(
        p.perform(&DesktopAction::OpenApp { app: app(OTHER) }, &[], &editor()),
        Err(ProviderError::TargetGone)
    );
    p.perform(
        &DesktopAction::OpenApp {
            app: app("new.exe"),
        },
        &[],
        &FocusConstraint::Device,
    )
    .unwrap();
    assert_eq!(p.backend.opened, [app("new.exe")]);

    let id = p.backend.windows[0].id.clone();
    let actions = [
        DesktopAction::FocusWindow { window: id },
        DesktopAction::FocusApp { app: app(EDITOR) },
    ];
    for action in actions {
        let mut p = provider_with(|b| b.elevated = vec![EDITOR_PID]);
        assert_eq!(
            p.perform(&action, &[], &FocusConstraint::Device),
            Err(ProviderError::TargetGone)
        );
        let mut p = provider_with(|b| b.desktop = Desktop::Locked);
        assert_eq!(
            p.perform(&action, &[], &FocusConstraint::Device),
            Err(ProviderError::ScreenLocked)
        );
        assert!(p.backend.raised.is_empty());
    }
}

#[test]
fn a_window_capture_is_asked_for_by_its_handle() {
    let mut p = provider();
    let id = p.backend.windows[0].id.clone();
    let action = DesktopAction::Capture {
        target: CaptureTarget::Window(id),
        region: None,
        max_width: Some(400),
        format: ImageFormat::Png,
    };
    let ActionOutput::Frame(frame) = p.perform(&action, &[], &editor()).unwrap() else {
        panic!("a frame");
    };
    assert_eq!((frame.transform.width, frame.transform.height), (400, 300));
    assert_eq!(p.backend.captures[0].source, CaptureSource::Window(10));
    let mut p = provider_with(|b| b.elevated = vec![EDITOR_PID]);
    assert_eq!(
        p.perform(&action, &[], &editor()),
        Err(ProviderError::TargetGone)
    );
    assert!(p.backend.captures.is_empty());
}

#[test]
fn the_screen_is_captured_across_displays_and_refused_when_locked() {
    let action = DesktopAction::Capture {
        target: CaptureTarget::Screen,
        region: None,
        max_width: None,
        format: ImageFormat::Jpeg,
    };
    let mut p = provider();
    let ActionOutput::Frame(frame) = p.perform(&action, &[], &FocusConstraint::Device).unwrap()
    else {
        panic!("a frame");
    };
    assert_eq!(
        (frame.transform.width, frame.transform.height),
        (3200, 1080)
    );
    assert_eq!(frame.transform.origin_x, -1280.0);
    for desktop in [Desktop::Locked, Desktop::Secure] {
        let mut p = provider_with(|b| b.desktop = desktop);
        assert!(p.preflight(&action).is_err());
    }
}

#[test]
fn clipboard_and_targets_answer() {
    let mut p = provider();
    let write = DesktopAction::ClipboardWrite {
        text: "Xin chào".into(),
    };
    p.perform(&write, &[], &FocusConstraint::Device).unwrap();
    assert_eq!(
        p.perform(&DesktopAction::ClipboardRead, &[], &FocusConstraint::Device)
            .unwrap(),
        ActionOutput::Text("Xin chào".into())
    );
    let resolved = |id: &str| p.resolve(&TargetId::new(id).unwrap()).resolved;
    assert_eq!(resolved("screen"), Resolved::Screen);
    assert_eq!(resolved("display:2"), Resolved::Display);
    assert_eq!(resolved("window:10"), Resolved::Missing);
    assert_eq!(
        resolved(&format!("window:{}", p.backend.windows[0].id)),
        Resolved::Window {
            app_id: EDITOR.into()
        }
    );
    let before = p.display_generation();
    p.backend.displays.pop();
    assert_ne!(p.display_generation(), before);
}
