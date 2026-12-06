//! The Wayland backend's logic over an in-memory portal.

use super::*;
use crate::LinuxProvider;
use dewee_desktop_control::{
    ActionOutput, CaptureTarget, DesktopAction, DesktopProvider, FocusConstraint, ImageFormat,
    Permission,
};
use std::cell::{Cell, RefCell};
use std::rc::Rc;

#[derive(Debug, Clone, PartialEq)]
enum Call {
    Motion(u32, f64, f64),
    Button(i32, bool),
    Axis(u32, i32),
    Keysym(u32, bool),
}

#[derive(Debug, Default)]
struct State {
    calls: RefCell<Vec<Call>>,
    closed: Cell<bool>,
    unbound: Cell<bool>,
    locked: Cell<Option<bool>>,
    /// Motions that succeed before one fails, once.
    motions_before_failure: Cell<Option<usize>>,
}

/// A portal recording every call, shared with the test after the backend took it.
#[derive(Debug, Clone)]
struct FakePortal(Rc<State>);

impl Portal for FakePortal {
    fn session_closed(&self) -> bool {
        self.0.closed.get()
    }
    fn stop_hotkey_trigger(&self) -> Option<String> {
        (!self.0.unbound.get()).then(|| "Ctrl+Alt+Super+.".into())
    }
    fn locked(&self) -> Option<bool> {
        self.0.locked.get()
    }
    fn pointer_motion_absolute(&self, node: u32, x: f64, y: f64) -> Result<(), PortalError> {
        match self.0.motions_before_failure.get() {
            Some(0) => {
                self.0.motions_before_failure.set(None);
                return Err(PortalError("motion refused".into()));
            }
            Some(n) => self.0.motions_before_failure.set(Some(n - 1)),
            None => {}
        }
        self.0.calls.borrow_mut().push(Call::Motion(node, x, y));
        Ok(())
    }
    fn pointer_button(&self, button: i32, pressed: bool) -> Result<(), PortalError> {
        self.0
            .calls
            .borrow_mut()
            .push(Call::Button(button, pressed));
        Ok(())
    }
    fn pointer_axis_discrete(&self, axis: u32, steps: i32) -> Result<(), PortalError> {
        self.0.calls.borrow_mut().push(Call::Axis(axis, steps));
        Ok(())
    }
    fn keyboard_keysym(&self, keysym: u32, pressed: bool) -> Result<(), PortalError> {
        self.0
            .calls
            .borrow_mut()
            .push(Call::Keysym(keysym, pressed));
        Ok(())
    }
}

const LEFT: Stream = Stream {
    node: 41,
    position: (0, 0),
    size: (1920, 1080),
};
const RIGHT: Stream = Stream {
    node: 42,
    position: (1920, 0),
    size: (1280, 1024),
};
const BOTH: u32 = devices::KEYBOARD | devices::POINTER;

fn system(devices: u32) -> (WaylandSystem<FakePortal>, Rc<State>) {
    let state = Rc::new(State {
        locked: Cell::new(Some(false)),
        ..State::default()
    });
    let portal = FakePortal(Rc::clone(&state));
    (
        WaylandSystem::new(portal, vec![LEFT, RIGHT], devices),
        state,
    )
}

fn calls(state: &State) -> Vec<Call> {
    state.calls.borrow_mut().drain(..).collect()
}

fn at(x: f64, y: f64) -> OsPoint {
    OsPoint { x, y }
}

#[test]
fn a_point_moves_the_pointer_on_the_shared_screen_it_lies_on() {
    let (mut w, state) = system(BOTH);
    w.post(&InputEvent::PointerMove {
        at: at(100.0, 50.0),
    })
    .unwrap();
    w.post(&InputEvent::PointerMove {
        at: at(2000.5, 10.0),
    })
    .unwrap();
    assert_eq!(
        calls(&state),
        [Call::Motion(41, 100.0, 50.0), Call::Motion(42, 80.5, 10.0)]
    );
    assert_eq!(w.cursor(), Some(at(2000.5, 10.0)));
    // A point on no shared screen: nothing is sent.
    for outside in [at(-1.0, 0.0), at(1920.0, 1030.0), at(3200.0, 0.0)] {
        assert_eq!(
            w.post(&InputEvent::PointerMove { at: outside }),
            Err(ProviderError::TargetGone)
        );
    }
    assert!(calls(&state).is_empty());
}

#[test]
fn the_shared_screens_are_the_displays() {
    let (w, _) = system(BOTH);
    let d = w.displays();
    assert_eq!(d.len(), 2);
    assert_eq!(d[0].id.as_str(), "41");
    assert!(d[0].primary && !d[1].primary);
    assert_eq!(
        d[1].bounds,
        Bounds {
            x: 1920,
            y: 0,
            width: 1280,
            height: 1024
        }
    );
}

#[test]
fn buttons_keys_characters_and_scrolling_use_the_portal_s_codes() {
    let (mut w, state) = system(BOTH);
    w.post(&InputEvent::ButtonDown {
        button: MouseButton::Left,
    })
    .unwrap();
    w.post(&InputEvent::ButtonUp {
        button: MouseButton::Left,
    })
    .unwrap();
    w.post(&InputEvent::Scroll { dx: -1, dy: 3 }).unwrap();
    w.post(&InputEvent::KeyDown {
        key: Keysym(0xffe3),
    })
    .unwrap();
    w.post(&InputEvent::KeyUp {
        key: Keysym(0xffe3),
    })
    .unwrap();
    w.post(&InputEvent::Char { c: '€' }).unwrap();
    assert_eq!(
        calls(&state),
        [
            Call::Button(0x110, true),
            Call::Button(0x110, false),
            Call::Axis(0, 3),
            Call::Axis(1, -1),
            Call::Keysym(0xffe3, true),
            Call::Keysym(0xffe3, false),
            Call::Keysym(0x0100_20ac, true),
            Call::Keysym(0x0100_20ac, false),
        ]
    );
    // Releasing what is not held sends nothing.
    w.post(&InputEvent::KeyUp { key: Keysym(0x61) }).unwrap();
    w.post(&InputEvent::ButtonUp {
        button: MouseButton::Right,
    })
    .unwrap();
    assert!(calls(&state).is_empty());
}

#[test]
fn after_the_person_closes_the_session_nothing_is_sent_but_releases() {
    let (mut w, state) = system(BOTH);
    w.post(&InputEvent::KeyDown {
        key: Keysym(0xffe1),
    })
    .unwrap();
    calls(&state);
    state.closed.set(true);
    assert!(!w.input_granted() && !w.capture_granted());
    let refused = Err(ProviderError::OsPermissionMissing(
        Permission::RemoteDesktopPortal,
    ));
    assert_eq!(w.post(&InputEvent::Char { c: 'a' }), refused);
    assert_eq!(
        w.post(&InputEvent::PointerMove { at: at(1.0, 1.0) }),
        refused
    );
    assert!(calls(&state).is_empty());
    // Letting go of what is held still goes out.
    w.post(&InputEvent::KeyUp {
        key: Keysym(0xffe1),
    })
    .unwrap();
    assert_eq!(calls(&state), [Call::Keysym(0xffe1, false)]);
}

#[test]
fn input_needs_both_the_keyboard_and_the_pointer_granted() {
    for devices in [0, devices::KEYBOARD, devices::POINTER] {
        let (mut w, state) = system(devices);
        assert!(!w.input_granted());
        assert!(w.post(&InputEvent::Char { c: 'a' }).is_err());
        assert!(calls(&state).is_empty());
    }
}

#[test]
fn a_lock_state_that_cannot_be_read_counts_as_locked() {
    let (w, state) = system(BOTH);
    assert!(!w.screen_locked());
    state.locked.set(Some(true));
    assert!(w.screen_locked());
    state.locked.set(None);
    assert!(w.screen_locked());
}

#[test]
fn dropping_the_backend_releases_what_it_holds() {
    let (mut w, state) = system(BOTH);
    w.post(&InputEvent::ButtonDown {
        button: MouseButton::Right,
    })
    .unwrap();
    w.post(&InputEvent::KeyDown {
        key: Keysym(0xffe9),
    })
    .unwrap();
    calls(&state);
    drop(w);
    let mut released = calls(&state);
    released.sort_by_key(|c| format!("{c:?}"));
    assert_eq!(
        released,
        [Call::Button(0x111, false), Call::Keysym(0xffe9, false)]
    );
}

#[test]
fn a_restore_token_is_never_shown() {
    let token = RestoreToken::new("secret-token-value");
    assert_eq!(format!("{token:?}"), "RestoreToken(..)");
    assert_eq!(token.secret(), "secret-token-value");
}

fn provider() -> (LinuxProvider<WaylandSystem<FakePortal>>, Rc<State>) {
    let (w, state) = system(BOTH);
    (LinuxProvider::new(w), state)
}

fn type_text(text: &str) -> DesktopAction {
    DesktopAction::TypeText { text: text.into() }
}

#[test]
fn the_provider_types_on_the_whole_computer_only() {
    let (mut p, state) = provider();
    assert_eq!(p.info().takeover, TakeoverSupport::None);
    p.preflight(&type_text("hi")).unwrap();
    p.perform(&type_text("hi"), &[], &FocusConstraint::Device)
        .unwrap();
    assert_eq!(
        calls(&state),
        [
            Call::Keysym(0x68, true),
            Call::Keysym(0x68, false),
            Call::Keysym(0x69, true),
            Call::Keysym(0x69, false),
        ]
    );
    let app = FocusConstraint::App(AppId::new("org.example.App").unwrap());
    assert_eq!(
        p.perform(&type_text("hi"), &[], &app),
        Err(ProviderError::UnsupportedEnvironment)
    );
    assert!(calls(&state).is_empty());
}

#[test]
fn the_provider_refuses_input_without_the_stop_hotkey_or_while_locked() {
    let (mut p, state) = provider();
    state.unbound.set(true);
    assert_eq!(
        p.preflight(&type_text("x")),
        Err(ProviderError::UnsupportedEnvironment)
    );
    // Observing still works.
    assert!(matches!(
        p.perform(&DesktopAction::ListDisplays, &[], &FocusConstraint::Device),
        Ok(ActionOutput::Displays(d)) if d.len() == 2
    ));
    state.unbound.set(false);
    state.locked.set(None);
    assert_eq!(
        p.preflight(&type_text("x")),
        Err(ProviderError::ScreenLocked)
    );
}

#[test]
fn captures_are_not_served_yet() {
    let (mut p, _) = provider();
    let capture = DesktopAction::Capture {
        target: CaptureTarget::Screen,
        region: None,
        max_width: None,
        format: ImageFormat::Png,
    };
    assert_eq!(
        p.perform(&capture, &[], &FocusConstraint::Device),
        Err(ProviderError::UnsupportedEnvironment)
    );
}

#[test]
fn the_stop_hotkey_s_trigger_is_reported_and_input_stops_when_it_goes() {
    let (mut p, state) = provider();
    assert_eq!(
        p.backend().stop_hotkey_trigger().as_deref(),
        Some("Ctrl+Alt+Super+.")
    );
    assert_eq!(p.backend().hotkey_problem(), None);
    p.perform(&type_text("a"), &[], &FocusConstraint::Device)
        .unwrap();
    calls(&state);
    // Unbound between preflight and an event: that event and the rest are not sent.
    state.unbound.set(true);
    assert!(p.backend().hotkey_problem().is_some());
    assert_eq!(
        p.perform(&type_text("bc"), &[], &FocusConstraint::Device),
        Err(ProviderError::UnsupportedEnvironment)
    );
    assert!(calls(&state).is_empty());
}

fn drag(from: OsPoint, to: OsPoint) -> (DesktopAction, [OsPoint; 2]) {
    let capture = dewee_desktop_control::CaptureId::new("c").unwrap();
    let origin = dewee_desktop_control::PixelPoint { x: 0, y: 0 };
    (
        DesktopAction::PointerDrag {
            capture,
            from: origin,
            to: origin,
        },
        [from, to],
    )
}

#[test]
fn a_drag_is_refused_before_anything_is_sent_unless_every_step_is_on_a_shared_screen() {
    let (mut p, state) = provider();
    // From the left screen to the right one, which is shorter: the steps cross the gap
    // below the right screen's bottom edge.
    let (action, points) = drag(at(1900.0, 1070.0), at(1940.0, 1000.0));
    assert_eq!(
        p.perform(&action, &points, &FocusConstraint::Device),
        Err(ProviderError::TargetGone)
    );
    // A drop point on no shared screen.
    let (action, points) = drag(at(100.0, 100.0), at(5000.0, 100.0));
    assert_eq!(
        p.perform(&action, &points, &FocusConstraint::Device),
        Err(ProviderError::TargetGone)
    );
    assert!(calls(&state).is_empty());
    // Across the shared edge, every step lies on a screen.
    let (action, points) = drag(at(1900.0, 500.0), at(1940.0, 500.0));
    p.perform(&action, &points, &FocusConstraint::Device)
        .unwrap();
    let sent = calls(&state);
    assert_eq!(sent.first(), Some(&Call::Motion(41, 1900.0, 500.0)));
    assert_eq!(sent.last(), Some(&Call::Button(0x110, false)));
    assert_eq!(sent[sent.len() - 2], Call::Motion(42, 20.0, 500.0));
}

#[test]
fn a_drag_step_that_fails_after_the_press_drops_back_where_it_started() {
    let (mut p, state) = provider();
    // The move to the start and two steps go out; the third step fails.
    state.motions_before_failure.set(Some(3));
    let (action, points) = drag(at(100.0, 100.0), at(200.0, 100.0));
    assert_eq!(
        p.perform(&action, &points, &FocusConstraint::Device),
        Err(ProviderError::FailedAfterStart)
    );
    let sent = calls(&state);
    assert_eq!(
        sent,
        [
            Call::Motion(41, 100.0, 100.0),
            Call::Button(0x110, true),
            Call::Motion(41, 110.0, 100.0),
            Call::Motion(41, 120.0, 100.0),
            // Back to the start, and released there.
            Call::Motion(41, 100.0, 100.0),
            Call::Button(0x110, false),
        ]
    );
}

#[test]
fn text_with_a_character_that_cannot_be_typed_is_refused_before_any_is_typed() {
    let (mut p, state) = provider();
    assert_eq!(
        p.perform(&type_text("ab\u{7}c"), &[], &FocusConstraint::Device),
        Err(ProviderError::UnsupportedAction)
    );
    assert!(calls(&state).is_empty());
}
