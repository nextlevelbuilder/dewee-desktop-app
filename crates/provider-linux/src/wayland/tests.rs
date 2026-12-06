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
    /// The streams' latest frames; captures are available only when set.
    frames: RefCell<Option<std::collections::HashMap<u32, RawFrame>>>,
    /// Each stream's latest frame number.
    seqs: RefCell<std::collections::HashMap<u32, u64>>,
    /// The frames asked for, each with the newer frame it waits for.
    frames_asked: RefCell<Vec<(u32, Option<NewerThan>)>>,
    /// The person allowed the clipboard.
    clipboard_enabled: Cell<bool>,
    clipboard: RefCell<Option<String>>,
    /// The portal fails clipboard calls.
    clipboard_fails: Cell<bool>,
    /// A write is refused, leaving the clipboard as it was.
    clipboard_write_not_sent: Cell<bool>,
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
    fn can_capture(&self) -> bool {
        self.0.frames.borrow().is_some()
    }
    fn frame(
        &self,
        node: u32,
        newer: Option<NewerThan>,
    ) -> Result<std::sync::Arc<RawFrame>, PortalError> {
        self.0.frames_asked.borrow_mut().push((node, newer));
        self.0
            .frames
            .borrow()
            .as_ref()
            .and_then(|f| f.get(&node).cloned().map(std::sync::Arc::new))
            .ok_or_else(|| PortalError("no frame".into()))
    }
    fn frame_seq(&self, node: u32) -> u64 {
        self.0.seqs.borrow().get(&node).copied().unwrap_or(0)
    }
    fn frame_size(&self, node: u32) -> Option<(u32, u32)> {
        let frames = self.0.frames.borrow();
        frames.as_ref()?.get(&node).map(|f| (f.width, f.height))
    }
    fn clipboard_enabled(&self) -> bool {
        self.0.clipboard_enabled.get()
    }
    fn clipboard_text(&self) -> Result<Option<String>, PortalError> {
        if self.0.clipboard_fails.get() {
            return Err(PortalError("read refused".into()));
        }
        Ok(self.0.clipboard.borrow().clone())
    }
    fn set_clipboard_text(&self, text: &str) -> Result<(), ClipboardWriteError> {
        if self.0.clipboard_write_not_sent.get() {
            return Err(ClipboardWriteError::NotSent(PortalError("not sent".into())));
        }
        if self.0.clipboard_fails.get() {
            return Err(ClipboardWriteError::Unknown(PortalError(
                "write refused".into(),
            )));
        }
        *self.0.clipboard.borrow_mut() = Some(text.to_owned());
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

/// The colour of pixel `(x, y)` of a test frame: red is x, green is y, blue the node.
fn colour(x: u32, y: u32, node: u32) -> [u8; 3] {
    [x as u8 * 10, y as u8 * 10, node as u8]
}

/// A frame of `width` by `height` pixels in BGRx, a padded stride, each pixel its colour.
fn frame(node: u32, width: u32, height: u32) -> RawFrame {
    let stride = width as usize * 4 + 8;
    let mut data = vec![0xee; stride * height as usize];
    for y in 0..height {
        for x in 0..width {
            let [r, g, b] = colour(x, y, node);
            let i = y as usize * stride + x as usize * 4;
            data[i..i + 4].copy_from_slice(&[b, g, r, 0xff]);
        }
    }
    RawFrame {
        width,
        height,
        stride,
        layout: PixelLayout {
            red: 0x00ff_0000,
            green: 0x0000_ff00,
            blue: 0x0000_00ff,
            little_endian: true,
        },
        data,
    }
}

/// Two shared screens side by side: node 7, 4 by 2 points at twice the pixels, and node 9,
/// 2 by 2 points at one pixel each, both with frames.
fn screens() -> (WaylandSystem<FakePortal>, Rc<State>) {
    let state = Rc::new(State {
        locked: Cell::new(Some(false)),
        ..State::default()
    });
    *state.frames.borrow_mut() = Some(std::collections::HashMap::from([
        (7, frame(7, 8, 4)),
        (9, frame(9, 2, 2)),
    ]));
    let streams = vec![
        Stream {
            node: 7,
            position: (0, 0),
            size: (4, 2),
        },
        Stream {
            node: 9,
            position: (4, 0),
            size: (2, 2),
        },
    ];
    let w = WaylandSystem::new(FakePortal(Rc::clone(&state)), streams, BOTH);
    (w, state)
}

fn request(source: CaptureSource, rect: (f64, f64, f64, f64), size: (u32, u32)) -> CaptureRequest {
    CaptureRequest {
        source,
        rect: crate::backend::OsRect {
            x: rect.0,
            y: rect.1,
            width: rect.2,
            height: rect.3,
        },
        width: size.0,
        height: size.1,
        format: ImageFormat::Png,
        quality: 100,
    }
}

/// The RGB pixels of a PNG.
fn pixels(png_bytes: &[u8]) -> (u32, u32, Vec<u8>) {
    let mut reader = png::Decoder::new(png_bytes).read_info().unwrap();
    let mut buf = vec![0; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf).unwrap();
    buf.truncate(info.buffer_size());
    (info.width, info.height, buf)
}

#[test]
fn a_display_capture_reads_its_stream_at_the_frame_s_resolution() {
    let (mut w, _) = screens();
    // Points (1, 0) to (3, 2) of node 7 are its pixels (2, 0) to (6, 4).
    let png_bytes = w
        .capture(&request(
            CaptureSource::Display(7),
            (1.0, 0.0, 2.0, 2.0),
            (4, 4),
        ))
        .unwrap();
    let (width, height, rgb) = pixels(&png_bytes);
    assert_eq!((width, height), (4, 4));
    assert_eq!(rgb[..3], colour(2, 0, 7));
    assert_eq!(rgb[rgb.len() - 3..], colour(5, 3, 7));
    // The scale is the frame's pixels per point.
    let scales: Vec<f64> = w.displays().iter().map(|d| d.scale_factor).collect();
    assert_eq!(scales, [2.0, 1.0]);
}

#[test]
fn a_screen_capture_puts_every_shared_screen_in_its_place_at_one_pixel_per_point() {
    let (mut w, _) = screens();
    let png_bytes = w
        .capture(&request(
            CaptureSource::Screen(Vec::new()),
            (0.0, 0.0, 6.0, 2.0),
            (6, 2),
        ))
        .unwrap();
    let (width, height, rgb) = pixels(&png_bytes);
    assert_eq!((width, height), (6, 2));
    let at = |x: usize, y: usize| rgb[(y * 6 + x) * 3..(y * 6 + x) * 3 + 3].to_vec();
    // Node 7 halved: point (0, 0) averages its pixels (0..2, 0..2).
    assert_eq!(at(0, 0), [5, 5, 7]);
    // Node 9 as it is, from x 4.
    assert_eq!(at(4, 0), colour(0, 0, 9));
    assert_eq!(at(5, 1), colour(1, 1, 9));
    // Past the screens' bottom: black.
    let png_bytes = w
        .capture(&request(
            CaptureSource::Screen(Vec::new()),
            (4.0, 1.0, 2.0, 2.0),
            (2, 2),
        ))
        .unwrap();
    let (_, _, rgb) = pixels(&png_bytes);
    assert_eq!(rgb[6..], [0; 6]);
}

#[test]
fn captures_fail_without_frames_a_session_or_a_known_display() {
    let (mut w, state) = screens();
    let display = |node| request(CaptureSource::Display(node), (0.0, 0.0, 2.0, 2.0), (2, 2));
    assert_eq!(w.capture(&display(8)), Err(ProviderError::TargetGone));
    assert_eq!(
        w.capture(&request(
            CaptureSource::Window(1),
            (0.0, 0.0, 1.0, 1.0),
            (1, 1)
        )),
        Err(ProviderError::UnsupportedEnvironment)
    );
    // A stream with no frame.
    state.frames.borrow_mut().as_mut().unwrap().remove(&9);
    assert_eq!(w.capture(&display(9)), Err(ProviderError::TargetGone));
    state.closed.set(true);
    assert_eq!(
        w.capture(&display(7)),
        Err(ProviderError::OsPermissionMissing(
            Permission::ScreenCastPortal
        ))
    );
    // Without the PipeWire remote, captures are not served at all.
    let (mut w, _) = system(BOTH);
    assert_eq!(
        w.capture(&display(41)),
        Err(ProviderError::UnsupportedEnvironment)
    );
}

#[test]
fn the_provider_plans_a_display_capture_at_the_stream_s_scale() {
    let (w, _) = screens();
    let mut p = LinuxProvider::new(w);
    let capture = DesktopAction::Capture {
        target: CaptureTarget::Display(DisplayId::new("7").unwrap()),
        region: None,
        max_width: None,
        format: ImageFormat::Png,
    };
    p.preflight(&capture).unwrap();
    let Ok(ActionOutput::Frame(frame)) = p.perform(&capture, &[], &FocusConstraint::Device) else {
        panic!("no frame");
    };
    assert_eq!((frame.transform.width, frame.transform.height), (8, 4));
    let (_, _, rgb) = pixels(&frame.data);
    assert_eq!(rgb[..3], colour(0, 0, 7));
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

#[test]
fn a_capture_after_input_asks_for_a_frame_newer_than_the_input_for_a_short_while() {
    let (mut w, state) = screens();
    let display = request(CaptureSource::Display(7), (0.0, 0.0, 2.0, 2.0), (2, 2));
    // No input yet: the latest frame, with no wait.
    w.capture(&display).unwrap();
    assert_eq!(
        state
            .frames_asked
            .borrow_mut()
            .drain(..)
            .collect::<Vec<_>>(),
        [(7, None)]
    );

    state.seqs.borrow_mut().extend([(7, 41), (9, 3)]);
    let before = std::time::Instant::now();
    w.post(&InputEvent::PointerMove { at: at(1.0, 1.0) })
        .unwrap();
    let after = std::time::Instant::now();
    // Frames that came after the input do not move the mark: only the next input does.
    state.seqs.borrow_mut().insert(7, 42);
    w.capture(&display).unwrap();
    w.capture(&request(
        CaptureSource::Display(9),
        (0.0, 0.0, 2.0, 2.0),
        (2, 2),
    ))
    .unwrap();
    let asked = state
        .frames_asked
        .borrow_mut()
        .drain(..)
        .collect::<Vec<_>>();
    let marks: Vec<(u32, u64)> = asked
        .iter()
        .map(|(node, newer)| (*node, newer.expect("waits after input").seq))
        .collect();
    assert_eq!(marks, [(7, 41), (9, 3)]);
    for (_, newer) in asked {
        let until = newer.unwrap().until;
        assert!(until >= before + SETTLE_AFTER_INPUT && until <= after + SETTLE_AFTER_INPUT);
    }
}

#[test]
fn the_clipboard_goes_through_the_portal_once_the_person_allowed_it() {
    let (mut p, state) = provider();
    let read = DesktopAction::ClipboardRead;
    let write = DesktopAction::ClipboardWrite {
        text: "Dewee é".into(),
    };
    let perform = |p: &mut LinuxProvider<WaylandSystem<FakePortal>>, a: &DesktopAction| {
        p.perform(a, &[], &FocusConstraint::Device)
    };
    // Not allowed with the session (or no Clipboard interface): not served.
    assert_eq!(
        perform(&mut p, &read),
        Err(ProviderError::UnsupportedEnvironment)
    );
    assert_eq!(
        perform(&mut p, &write),
        Err(ProviderError::UnsupportedEnvironment)
    );
    assert!(state.clipboard.borrow().is_none());

    state.clipboard_enabled.set(true);
    assert_eq!(
        perform(&mut p, &read),
        Ok(ActionOutput::Text(String::new()))
    );
    assert_eq!(perform(&mut p, &write), Ok(ActionOutput::Done));
    assert_eq!(state.clipboard.borrow().as_deref(), Some("Dewee é"));
    assert_eq!(
        perform(&mut p, &read),
        Ok(ActionOutput::Text("Dewee é".into()))
    );

    // A failed read changed nothing. A write the portal left unanswered may have changed
    // the clipboard, so its outcome is unknown; a refused one changed nothing.
    state.clipboard_fails.set(true);
    assert_eq!(perform(&mut p, &read), Err(ProviderError::TargetGone));
    assert_eq!(
        perform(&mut p, &write),
        Err(ProviderError::FailedAfterStart)
    );
    state.clipboard_fails.set(false);
    state.clipboard_write_not_sent.set(true);
    assert_eq!(perform(&mut p, &write), Err(ProviderError::TargetGone));
    state.clipboard_write_not_sent.set(false);

    state.closed.set(true);
    let closed = Err(ProviderError::OsPermissionMissing(
        Permission::RemoteDesktopPortal,
    ));
    assert_eq!(perform(&mut p, &read), closed);
    assert_eq!(perform(&mut p, &write), closed);
}

#[test]
fn an_area_covers_every_frame_pixel_it_touches_at_fractional_and_double_scale() {
    let stream = Stream {
        node: 7,
        position: (0, 0),
        size: (4, 2),
    };
    let area = OsRect {
        x: 1.0,
        y: 1.0,
        width: 1.0,
        height: 1.0,
    };
    // At 1.5 the point at (1, 1) spans frame pixels 1.5 to 3.0: pixels 1 and 2 each way.
    // At 2.0 it spans pixels 2 and 3.
    for (frame_size, corner, size) in [((6, 3), 1, 2), ((8, 4), 2, 2)] {
        let (w, state) = screens();
        state
            .frames
            .borrow_mut()
            .as_mut()
            .unwrap()
            .insert(7, frame(7, frame_size.0, frame_size.1));
        let rgb = w.read(&stream, area).unwrap();
        assert_eq!((rgb.width, rgb.height), (size, size), "{frame_size:?}");
        assert_eq!(rgb.data[..3], colour(corner, corner, 7), "{frame_size:?}");
    }
}

#[test]
fn a_fractional_area_is_scaled_as_real_numbers_before_it_is_rounded() {
    let area = |x, y, width, height| OsRect {
        x,
        y,
        width,
        height,
    };
    let px = |x, y, width, height| Bounds {
        x,
        y,
        width,
        height,
    };
    // Rounded to whole points first, (0.5, 0.5, 1, 1) would become (1, 1, 1, 1): pixels
    // 2 and 3 at double scale. Scaled first it spans pixels 1.0 to 3.0.
    assert_eq!(
        pixel_area(area(0.5, 0.5, 1.0, 1.0), 2.0, 2.0),
        Some(px(1, 1, 2, 2))
    );
    // 0.4 to 1.6 points at 1.5 is 0.6 to 2.4 pixels: pixels 0, 1 and 2.
    assert_eq!(
        pixel_area(area(0.4, 0.4, 1.2, 1.2), 1.5, 1.5),
        Some(px(0, 0, 3, 3))
    );
    // At one pixel per point a fractional area still covers every point it touches.
    assert_eq!(
        pixel_area(area(-0.5, 2.25, 3.0, 0.5), 1.0, 1.0),
        Some(px(-1, 2, 4, 1))
    );
    // An edge floating point puts just past or short of a whole pixel is on it, and takes
    // no extra column or row: 0.1 + 0.2 points at 10 per point is 3.0000000000000004
    // pixels, 0.07 at 100 is 7.000000000000001, and 0.29 at 100 is 28.999999999999996.
    assert_eq!((0.1 + 0.2) * 10.0, 3.0000000000000004);
    assert_eq!(
        pixel_area(area(0.1, 0.1, 0.2, 0.2), 10.0, 10.0),
        Some(px(1, 1, 2, 2))
    );
    assert_eq!(0.07 * 100.0, 7.000000000000001);
    assert_eq!(
        pixel_area(area(0.0, 0.0, 0.07, 0.07), 100.0, 100.0),
        Some(px(0, 0, 7, 7))
    );
    assert_eq!(0.29 * 100.0, 28.999999999999996);
    assert_eq!(
        pixel_area(area(0.29, 0.29, 0.01, 0.01), 100.0, 100.0),
        Some(px(29, 29, 1, 1))
    );
    // A real part of a pixel is still covered.
    assert_eq!(
        pixel_area(area(0.0, 0.0, 0.0701, 0.0701), 100.0, 100.0),
        Some(px(0, 0, 8, 8))
    );
    // A part of a point is not lost to rounding.
    assert_eq!(
        pixel_area(area(3.0, 3.0, 0.2, 0.2), 1.0, 1.0),
        Some(px(3, 3, 1, 1))
    );
    for empty in [
        area(1.0, 1.0, 0.0, 1.0),
        area(1.0, 1.0, 1.0, -1.0),
        area(f64::NAN, 1.0, 1.0, 1.0),
        area(1.0, 1.0, f64::INFINITY, 1.0),
    ] {
        assert_eq!(pixel_area(empty, 2.0, 2.0), None, "{empty:?}");
    }

    let stream = Stream {
        node: 7,
        position: (0, 0),
        size: (4, 2),
    };
    let (w, state) = screens();
    state
        .frames
        .borrow_mut()
        .as_mut()
        .unwrap()
        .insert(7, frame(7, 8, 4));
    let rgb = w.read(&stream, area(0.5, 0.5, 1.0, 1.0)).unwrap();
    assert_eq!((rgb.width, rgb.height), (2, 2));
    assert_eq!(rgb.data[..3], colour(1, 1, 7));
}

#[test]
fn a_capture_of_a_fractional_area_keeps_every_point_it_touches() {
    let (mut w, _) = screens();
    // Points (0.5, 0.5) to (1.5, 1.5) of node 7 are its pixels 1.0 to 3.0 each way.
    let png_bytes = w
        .capture(&request(
            CaptureSource::Display(7),
            (0.5, 0.5, 1.0, 1.0),
            (2, 2),
        ))
        .unwrap();
    let (width, height, rgb) = pixels(&png_bytes);
    assert_eq!((width, height), (2, 2));
    assert_eq!(rgb[..3], colour(1, 1, 7));
    assert_eq!(rgb[rgb.len() - 3..], colour(2, 2, 7));
    // Points 3.5 to 4.5 across the screen touch node 7's last point and node 9's first:
    // rounded to whole points first, they would have been node 9's alone.
    let png_bytes = w
        .capture(&request(
            CaptureSource::Screen(Vec::new()),
            (3.5, 0.0, 1.0, 2.0),
            (2, 2),
        ))
        .unwrap();
    let (width, height, rgb) = pixels(&png_bytes);
    assert_eq!((width, height), (2, 2));
    assert_eq!(rgb[2], 7, "node 7 on the left");
    assert_eq!(rgb[3..6], colour(0, 0, 9));
}
