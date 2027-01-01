//! Typing and password fields: text, and every key but Tab and Escape, are sent only where
//! the accessibility bus shows no password field has the keyboard focus, over an in-memory bus
//! and backend whose programs answer late, not at all, or as web engines do.

use super::*;
use crate::accessibility::ObjectRef;
use crate::elements::tests::FakeBus;
use crate::elements::{role, state};

const BUS: &str = ":1.7";

/// A login window of the fixture: a user name, a password and a field of several lines.
/// The user name has the keyboard focus.
struct Login {
    bus: Arc<FakeBus>,
    window: ObjectRef,
    user: ObjectRef,
    password: ObjectRef,
    notes: ObjectRef,
}

impl Login {
    fn new() -> Self {
        let bus = Arc::new(FakeBus::default());
        bus.process_of(101, FIXTURE, 1);
        let root = bus.application(BUS, 101);
        let window = bus.add(&root, "/window", role::FRAME, "Sign in");
        bus.state_on(&window, state::ACTIVE);
        let user = bus.field(&window, "/user", "User", "");
        let password = bus.field(&window, "/password", "Password", "");
        bus.change_role(&password, role::PASSWORD_TEXT);
        let notes = bus.field(&window, "/notes", "Notes", "");
        bus.state_off(&notes, state::SINGLE_LINE);
        bus.state_on(&notes, state::MULTI_LINE);
        let login = Self {
            bus,
            window,
            user,
            password,
            notes,
        };
        login.focus(&login.user);
        login
    }

    fn focus(&self, on: &ObjectRef) {
        move_focus(&self.bus, &[&self.user, &self.password, &self.notes], on);
    }

    /// The focus moves to `to`, reported `after_ms` of waiting after the `after_posts`th
    /// event was sent.
    fn moves(&self, p: &mut Provider, after_posts: usize, after_ms: u64, to: &ObjectRef) {
        let bus = self.bus.clone();
        let all = [self.user.clone(), self.password.clone(), self.notes.clone()];
        let to = to.clone();
        p.backend.later(after_posts, after_ms, move || {
            move_focus(&bus, &all.iter().collect::<Vec<_>>(), &to);
        });
    }

    fn provider(&self) -> Provider {
        let mut p = provider();
        p.backend.a11y = Some(self.bus.clone());
        p
    }
}

type Provider = LinuxProvider<TestBackend>;

fn move_focus(bus: &FakeBus, all: &[&ObjectRef], on: &ObjectRef) {
    for object in all {
        bus.state_off(object, state::FOCUSED);
    }
    bus.state_on(on, state::FOCUSED);
}

fn typed(p: &Provider) -> String {
    p.backend
        .posted
        .iter()
        .filter_map(|e| match e {
            InputEvent::Char { c } => Some(*c),
            InputEvent::KeyDown { key } if *key == keys::TAB => Some('\t'),
            InputEvent::KeyDown { key } if *key == keys::RETURN => Some('\n'),
            _ => None,
        })
        .collect()
}

fn enter_text(p: &mut Provider, text: &str) -> Result<ActionOutput, ProviderError> {
    p.perform(&type_text(text), &[], &on_app(FIXTURE))
}

#[test]
fn nothing_is_typed_into_a_focused_password_field() {
    let login = Login::new();
    login.focus(&login.password);
    let mut p = login.provider();
    assert_eq!(
        enter_text(&mut p, "secret"),
        Err(ProviderError::SecureInput)
    );
    assert!(p.backend.posted.is_empty());
    // Under every constraint, the whole computer included.
    let r = p.perform(&type_text("secret"), &[], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::SecureInput));
    assert!(p.backend.posted.is_empty());
    // The user name takes it.
    login.focus(&login.user);
    let mut p = login.provider();
    enter_text(&mut p, "alice").unwrap();
    assert_eq!(typed(&p), "alice");
}

#[test]
fn a_web_field_that_says_it_takes_a_password_is_one() {
    let login = Login::new();
    login.bus.web(&login.user, Some("password"));
    let mut p = login.provider();
    assert_eq!(
        enter_text(&mut p, "secret"),
        Err(ProviderError::SecureInput)
    );
    assert!(p.backend.posted.is_empty());
}

#[test]
fn a_password_field_reached_by_tab_gets_nothing_however_late_it_is_reported() {
    for late in [0, 300, 900] {
        let login = Login::new();
        let mut p = login.provider();
        login.moves(&mut p, 4, late, &login.password);
        let r = enter_text(&mut p, "me\tsecret");
        assert_eq!(r, Err(ProviderError::FailedAfterStart), "{late} ms");
        assert_eq!(typed(&p), "me\t", "{late} ms");
        assert!(held_nothing(&p));
    }
}

#[test]
fn a_tab_not_seen_to_move_the_focus_ends_the_text_and_holds_more_back() {
    let login = Login::new();
    let mut p = login.provider();
    let r = enter_text(&mut p, "a\tb");
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(typed(&p), "a\t");
    assert_eq!(enter_text(&mut p, "x"), Err(ProviderError::SecureInput));
    assert_eq!(typed(&p), "a\t");
    // The program's answer is believed again after a while.
    p.perform(
        &DesktopAction::Wait { ms: 5_000 },
        &[],
        &FocusConstraint::Device,
    )
    .unwrap();
    enter_text(&mut p, "y").unwrap();
    assert_eq!(typed(&p), "a\ty");
}

#[test]
fn a_field_of_several_lines_takes_enter_and_tab_as_text_but_a_web_one_not_tab() {
    let login = Login::new();
    login.focus(&login.notes);
    let mut p = login.provider();
    enter_text(&mut p, "a\n\tb").unwrap();
    assert_eq!(typed(&p), "a\n\tb");
    // In a browser's text area Tab moves on, and the focus may just not be reported yet.
    let login = Login::new();
    login.bus.web(&login.notes, None);
    login.focus(&login.notes);
    let mut p = login.provider();
    let r = enter_text(&mut p, "a\nb\tsecret");
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(typed(&p), "a\nb\t");
}

#[test]
fn a_focus_the_program_moves_between_two_pieces_of_text_is_seen() {
    let login = Login::new();
    let mut p = login.provider();
    login.moves(&mut p, 20, 0, &login.password);
    let r = enter_text(&mut p, &"a".repeat(50));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(typed(&p), "a".repeat(20));
}

#[test]
fn only_tab_and_escape_are_pressed_in_a_password_field() {
    let login = Login::new();
    login.focus(&login.password);
    for combo in [
        &["a"][..],
        &["shift", "a"],
        &["7"],
        &["space"],
        &["enter"],
        &["ctrl", "v"],
        &["cmd", "shift", "v"],
        // What edits, copies or fills the field.
        &["backspace"],
        &["delete"],
        &["shift", "delete"],
        &["ctrl", "a"],
        &["ctrl", "c"],
        &["ctrl", "x"],
        &["ctrl", "z"],
        &["left"],
        &["down"],
        &["shift", "home"],
        &["f5"],
    ] {
        let mut p = login.provider();
        let r = p.perform(&key(combo), &[], &on_app(FIXTURE));
        assert_eq!(r, Err(ProviderError::SecureInput), "{combo:?}");
        assert!(p.backend.posted.is_empty(), "{combo:?}");
        assert_eq!(
            p.preflight(&key(combo)),
            Err(ProviderError::SecureInput),
            "{combo:?}"
        );
    }
    // The keys that leave the field go through, and modifiers on their own.
    for combo in [
        &["tab"][..],
        &["shift", "tab"],
        &["ctrl", "tab"],
        &["escape"],
        &["shift"],
    ] {
        let mut p = login.provider();
        assert_eq!(p.preflight(&key(combo)), Ok(()), "{combo:?}");
        p.perform(&key(combo), &[], &on_app(FIXTURE)).unwrap();
        assert!(!p.backend.posted.is_empty(), "{combo:?}");
    }
    let mut p = login.provider();
    assert_eq!(
        p.preflight(&type_text("x")),
        Err(ProviderError::SecureInput)
    );
}

#[test]
fn a_tab_pressed_as_a_key_is_waited_for_before_the_next_text() {
    let login = Login::new();
    let mut p = login.provider();
    login.moves(&mut p, 2, 400, &login.password);
    p.perform(&key(&["tab"]), &[], &on_app(FIXTURE)).unwrap();
    assert_eq!(
        enter_text(&mut p, "secret"),
        Err(ProviderError::SecureInput)
    );
    assert_eq!(typed(&p), "\t");
}

#[test]
fn a_program_that_publishes_nothing_is_still_typed_into() {
    // Not on the accessibility bus at all.
    let mut p = provider();
    p.backend.a11y = Some(Arc::new(FakeBus::default()));
    enter_text(&mut p, "a\nb").unwrap();
    assert_eq!(typed(&p), "a\nb");
    // On it with a window that has nothing in it, as a toolkit with accessibility off.
    let bus = Arc::new(FakeBus::default());
    bus.process_of(101, FIXTURE, 1);
    let root = bus.application(BUS, 101);
    bus.add(&root, "/window", role::FRAME, "");
    let mut p = provider();
    p.backend.a11y = Some(bus);
    enter_text(&mut p, "a\tb").unwrap();
    assert_eq!(typed(&p), "a\tb");
}

#[test]
fn a_window_where_nothing_has_the_focus_is_typed_into() {
    let login = Login::new();
    login.bus.state_off(&login.user, state::FOCUSED);
    let mut p = login.provider();
    enter_text(&mut p, "a").unwrap();
    assert_eq!(typed(&p), "a");
}

#[test]
fn a_program_that_publishes_elements_but_does_not_answer_is_not_typed_into() {
    let login = Login::new();
    login.bus.go_silent(BUS);
    let mut p = login.provider();
    assert_eq!(enter_text(&mut p, "a"), Err(ProviderError::SecureInput));
    assert!(p.backend.posted.is_empty());
    assert!(p.backend.slept <= 2_000, "{} ms", p.backend.slept);
    assert_eq!(
        p.preflight(&type_text("a")),
        Err(ProviderError::SecureInput)
    );
}

#[test]
fn an_application_s_own_search_that_stops_at_a_document_is_followed_into_it() {
    let login = Login::new();
    login.bus.state_off(&login.user, state::FOCUSED);
    let page = login
        .bus
        .add(&login.window, "/page", role::DOCUMENT_WEB, "");
    let field = login.bus.field(&page, "/page/password", "", "");
    login.bus.web(&field, Some("password"));
    login.bus.state_on(&page, state::FOCUSED);
    login.bus.state_on(&field, state::FOCUSED);
    login.bus.finds(&login.window, &[page]);
    let mut p = login.provider();
    assert_eq!(enter_text(&mut p, "a"), Err(ProviderError::SecureInput));
}

#[test]
fn a_clicked_password_field_takes_nothing_until_something_else_is_clicked() {
    let login = Login::new();
    login.bus.at_point(&login.window, 200, 200, &login.password);
    let mut p = login.provider();
    let left = click(Button::Left, 1, vec![]);
    p.perform(&left, &[IN_FIXTURE], &on_app(FIXTURE)).unwrap();
    // The program still says the user name has the focus.
    assert_eq!(
        enter_text(&mut p, "secret"),
        Err(ProviderError::SecureInput)
    );
    p.perform(&DesktopAction::Wait { ms: 1_000 }, &[], &on_app(FIXTURE))
        .unwrap();
    assert_eq!(
        enter_text(&mut p, "secret"),
        Err(ProviderError::SecureInput)
    );
    assert_eq!(typed(&p), "");
    p.perform(&left, &[ALSO_IN_FIXTURE], &on_app(FIXTURE))
        .unwrap();
    login.focus(&login.notes);
    enter_text(&mut p, "ok").unwrap();
    assert_eq!(typed(&p), "ok");
}

#[test]
fn a_click_that_leaves_the_focus_where_it_was_lets_nothing_go() {
    // After a click on a password field whose focus the program never reports.
    for button in [Button::Left, Button::Right, Button::Middle] {
        let login = Login::new();
        login.bus.at_point(&login.window, 200, 200, &login.password);
        let mut p = login.provider();
        let there = click(Button::Left, 1, vec![]);
        p.perform(&there, &[IN_FIXTURE], &on_app(FIXTURE)).unwrap();
        let beside = click(button, 1, vec![]);
        p.perform(&beside, &[ALSO_IN_FIXTURE], &on_app(FIXTURE))
            .unwrap();
        assert_eq!(
            enter_text(&mut p, "secret"),
            Err(ProviderError::SecureInput),
            "{button:?}"
        );
        assert_eq!(typed(&p), "", "{button:?}");
    }
    // After a Tab that was not seen to move the focus.
    let login = Login::new();
    let mut p = login.provider();
    p.perform(&key(&["tab"]), &[], &on_app(FIXTURE)).unwrap();
    let there = click(Button::Left, 1, vec![]);
    p.perform(&there, &[IN_FIXTURE], &on_app(FIXTURE)).unwrap();
    assert_eq!(
        enter_text(&mut p, "secret"),
        Err(ProviderError::SecureInput)
    );
    assert_eq!(typed(&p), "\t");
}

#[test]
fn a_click_in_another_window_does_not_let_a_password_window_go() {
    let login = Login::new();
    login.bus.at_point(&login.window, 200, 200, &login.password);
    let mut p = login.provider();
    let left = click(Button::Left, 1, vec![]);
    for at in [IN_FIXTURE, IN_OTHER] {
        p.perform(&left, &[at], &FocusConstraint::Device).unwrap();
    }
    // Back in the fixture, without a click there.
    login.focus(&login.notes);
    assert_eq!(
        enter_text(&mut p, "secret"),
        Err(ProviderError::SecureInput)
    );
    login.focus(&login.user);
    p.perform(&left, &[ALSO_IN_FIXTURE], &on_app(FIXTURE))
        .unwrap();
    login.focus(&login.notes);
    enter_text(&mut p, "ok").unwrap();
}

#[test]
fn a_click_on_what_cannot_be_told_holds_text_back_for_a_while() {
    let login = Login::new();
    let mut p = login.provider();
    login.bus.go_silent(BUS);
    let left = click(Button::Left, 1, vec![]);
    p.perform(&left, &[IN_FIXTURE], &on_app(FIXTURE)).unwrap();
    // A paste by middle click cannot be told from one into a password field.
    let middle = click(Button::Middle, 1, vec![]);
    assert_eq!(
        p.perform(&middle, &[IN_FIXTURE], &on_app(FIXTURE)),
        Err(ProviderError::SecureInput)
    );
    login.bus.answer_again(BUS);
    assert_eq!(
        enter_text(&mut p, "secret"),
        Err(ProviderError::SecureInput)
    );
    assert_eq!(typed(&p), "");
    p.perform(&DesktopAction::Wait { ms: 5_000 }, &[], &on_app(FIXTURE))
        .unwrap();
    enter_text(&mut p, "ok").unwrap();
    assert_eq!(typed(&p), "ok");
}

#[test]
fn a_stop_while_a_click_target_is_asked_about_presses_nothing() {
    let login = Login::new();
    let lane = Arc::new(StopLane::new());
    login.bus.stop_at_point(lane.clone());
    let mut p = login.provider().interrupt_on(lane);
    let shift = click(Button::Left, 1, vec![Modifier::Shift]);
    let r = p.perform(&shift, &[IN_FIXTURE], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    // Only the pointer was moved: no key and no button went down.
    assert_eq!(
        p.backend.posted,
        [InputEvent::PointerMove { at: IN_FIXTURE }]
    );
}

#[test]
fn a_window_that_comes_up_while_a_drag_s_target_is_asked_about_is_seen() {
    let login = Login::new();
    let mut p = login.provider();
    // Over the middle of the way, once the pointer is at the start.
    let cover = stacked(
        window_id(9, 303, 5, BOOT).unwrap(),
        Some(OTHER),
        bounds(240, 240, 20, 20),
    );
    p.backend.window_appears = Some((1, cover));
    let r = p.perform(&drag(), &[IN_FIXTURE, ALSO_IN_FIXTURE], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(
        p.backend.posted,
        [InputEvent::PointerMove { at: IN_FIXTURE }]
    );
}

#[test]
fn a_middle_click_never_pastes_into_a_password_field() {
    let login = Login::new();
    login.bus.at_point(&login.window, 200, 200, &login.password);
    let mut p = login.provider();
    let middle = click(Button::Middle, 1, vec![]);
    let r = p.perform(&middle, &[IN_FIXTURE], &on_app(FIXTURE));
    assert_eq!(r, Err(ProviderError::SecureInput));
    assert!(p.backend.posted.is_empty());
    p.perform(&middle, &[ALSO_IN_FIXTURE], &on_app(FIXTURE))
        .unwrap();
}

#[test]
fn a_middle_click_on_wayland_pastes_nowhere_that_cannot_be_told() {
    let middle = click(Button::Middle, 1, vec![]);
    let mut p = wayland();
    p.backend.a11y = Some(Login::new().bus);
    let r = p.perform(&middle, &[IN_FIXTURE], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::SecureInput));
    assert!(p.backend.posted.is_empty());
    // Other buttons go through, and so does this one where no program can be asked.
    let left = click(Button::Left, 1, vec![]);
    p.perform(&left, &[IN_FIXTURE], &FocusConstraint::Device)
        .unwrap();
    p.backend.a11y = None;
    p.perform(&middle, &[IN_FIXTURE], &FocusConstraint::Device)
        .unwrap();
}

#[test]
fn a_password_field_seen_hidden_stays_one_when_revealed() {
    let login = Login::new();
    login.focus(&login.password);
    let mut p = login.provider();
    assert_eq!(enter_text(&mut p, "a"), Err(ProviderError::SecureInput));
    login.bus.change_role(&login.password, role::TEXT);
    assert_eq!(enter_text(&mut p, "a"), Err(ProviderError::SecureInput));
    assert!(p.backend.posted.is_empty());
}

#[test]
fn on_wayland_the_focused_field_is_found_among_the_active_windows() {
    let login = Login::new();
    login.focus(&login.password);
    let mut p = wayland();
    p.backend.a11y = Some(login.bus.clone());
    let r = p.perform(&type_text("a"), &[], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::SecureInput));
    login.focus(&login.user);
    p.perform(&type_text("a"), &[], &FocusConstraint::Device)
        .unwrap();
    assert_eq!(typed(&p), "a");
}

#[test]
fn on_wayland_a_password_field_reported_late_gets_nothing() {
    let login = Login::new();
    let mut p = wayland();
    p.backend.a11y = Some(login.bus.clone());
    // Reported well after the Tab was sent.
    login.moves(&mut p, 4, 400, &login.password);
    let r = p.perform(&type_text("ab\tsecret"), &[], &FocusConstraint::Device);
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(typed(&p), "ab\t");
}

#[test]
fn a_stop_ends_the_wait_for_the_focus_and_nothing_more_is_sent() {
    let login = Login::new();
    let lane = Arc::new(StopLane::new());
    let mut p = login.provider().interrupt_on(lane.clone());
    p.backend.later(3, 100, move || lane.stop());
    let r = enter_text(&mut p, "a\tb");
    assert_eq!(r, Err(ProviderError::FailedAfterStart));
    assert_eq!(typed(&p), "a\t");
    assert!(held_nothing(&p));
    assert!(p.backend.slept < 500, "{} ms", p.backend.slept);
}
