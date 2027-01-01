//! Background element actions over the in-memory backend: what is an element, what is
//! never read or changed, and when the person comes first.

use super::*;
use crate::backend::{Control, ControlDetails, PersonRecent, Press, Toggled};
use dewee_desktop_control::{
    BackgroundReason, ElementHandle, ElementNode, ElementQuery, ElementRole, ImageFormat,
};
use dewee_provider_shared::OsRect;
use std::cell::{Cell, RefCell};

const ES_MULTILINE: u32 = 0x0004;
const ES_PASSWORD: u32 = 0x0020;
const ES_READONLY: u32 = 0x0800;
const PUSH: u32 = 0;
const CHECK: u32 = 3;
const RADIO: u32 = 9;
const GROUP: u32 = 7;
const SPLIT: u32 = 0xC;

/// One child window of the editor and how it answers.
#[derive(Clone)]
pub(super) struct Fake {
    pub(super) control: Control,
    pub(super) details: Option<ControlDetails>,
    pub(super) text: String,
    pub(super) disabled: bool,
    /// It hides what is typed with a password character and no password style.
    pub(super) masked: bool,
}

/// What the backend says about windows and controls.
#[derive(Default)]
pub(super) struct Ui {
    pub(super) controls: Vec<Fake>,
    pub(super) no_automation: bool,
    pub(super) modal: bool,
    pub(super) activates: bool,
    pub(super) act_error: Option<ProviderError>,
    pub(super) person: PersonRecent,
    pub(super) cursor: Option<OsPoint>,
    pub(super) pressed: Vec<(u32, Press)>,
    pub(super) values: Vec<(u32, String)>,
    /// A press or a new value opens a window whose password field takes the focus, which
    /// the program says only this much waiting later.
    pub(super) password_reported_after_ms: Option<u64>,
    /// When the latest press or new value was made.
    pub(super) acted_at: Option<u64>,
    pub(super) texts_read: RefCell<Vec<u32>>,
    /// What happens while an element is read, and whether it has.
    pub(super) during_read: Option<DuringRead>,
    pub(super) read_happened: Cell<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum DuringRead {
    /// The person starts using the application.
    PersonArrives,
    /// A credential prompt appears.
    Prompt,
}

impl Ui {
    pub(super) fn get(&self, handle: u32) -> Option<&Fake> {
        self.controls.iter().find(|c| c.control.handle == handle)
    }
}

pub(super) fn top_control(handle: u32, pid: i32, window: WindowId) -> Control {
    Control {
        handle,
        pid,
        thread: 1,
        id: 0,
        class: "EditorWindow".into(),
        style: 0,
        rect: OsRect {
            x: 100.0,
            y: 100.0,
            width: 800.0,
            height: 600.0,
        },
        window,
    }
}

fn editor_id() -> WindowId {
    crate::window_id(10, EDITOR_PID, 1_700_000_000).unwrap()
}

fn fake(handle: u32, class: &str, style: u32, name: &str) -> Fake {
    let button = class == "Button";
    Fake {
        control: Control {
            handle,
            pid: EDITOR_PID,
            thread: 1,
            id: handle as i32,
            class: class.into(),
            style,
            rect: OsRect {
                x: 110.0,
                y: f64::from(handle),
                width: 50.0,
                height: 20.0,
            },
            window: editor_id(),
        },
        details: Some(ControlDetails {
            name: name.into(),
            framework: "Win32".into(),
            password: Some(false),
            invoke: button && style == PUSH,
            toggled: (button && style == CHECK).then_some(Toggled::Off),
            selected: (button && style == RADIO).then_some(true),
            settable: class == "Edit",
        }),
        text: String::new(),
        disabled: false,
        masked: false,
    }
}

fn form() -> Vec<Fake> {
    let mut name = fake(201, "Edit", 0, "Name");
    name.text = "Ada".into();
    let mut password = fake(202, "Edit", ES_PASSWORD, "Password");
    password.text = "hunter2".into();
    let mut notes = fake(203, "Edit", ES_MULTILINE, "Notes");
    notes.text = "line".into();
    let mut locked = fake(204, "Edit", ES_READONLY, "Id");
    locked.text = "42".into();
    vec![
        name,
        password,
        notes,
        locked,
        fake(205, "Button", PUSH, "Apply"),
        fake(206, "Button", CHECK, "Subscribe"),
        fake(207, "Button", RADIO, "Alpha"),
        fake(208, "Button", GROUP, "Options"),
        fake(209, "Button", SPLIT, "More"),
        fake(210, "Static", 0, "Name:"),
        fake(211, "Chrome_RenderWidgetHostHWND", 0, "page"),
    ]
}

/// The editor in the background: the other app is in front.
fn background(set: impl FnOnce(&mut TestBackend)) -> WinProvider<TestBackend> {
    provider_with(|b| {
        b.focused = Some(1);
        b.ui.controls = form();
        set(b);
    })
}

fn app() -> AppId {
    AppId::new(EDITOR).unwrap()
}

fn all() -> ElementQuery {
    ElementQuery {
        window: None,
        role: None,
        name: None,
        limit: 100,
    }
}

fn find(p: &mut WinProvider<TestBackend>, name: &str) -> ElementNode {
    let query = ElementQuery {
        name: Some(name.into()),
        ..all()
    };
    p.find_elements(&app(), &query).unwrap().elements.remove(0)
}

fn handle(p: &mut WinProvider<TestBackend>, name: &str) -> ElementHandle {
    find(p, name).handle
}

#[test]
fn classic_controls_are_elements_and_other_windows_are_not() {
    let mut p = background(|_| {});
    let found = p.find_elements(&app(), &all()).unwrap();
    let names: Vec<_> = found.elements.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(
        names,
        [
            "Editor",
            "Name",
            "Password",
            "Notes",
            "Id",
            "Apply",
            "Subscribe",
            "Alpha",
            "Options",
            "More",
            "Name:"
        ]
    );
    let by = |name: &str| found.elements.iter().find(|e| e.name == name).unwrap();
    assert_eq!(by("Editor").role, ElementRole::Window);
    assert_eq!(by("Name").role, ElementRole::TextField);
    assert_eq!(by("Name").value.as_deref(), Some("Ada"));
    assert_eq!(by("Notes").role, ElementRole::TextArea);
    assert!(by("Name").set_value && by("Notes").set_value);
    assert!(!by("Id").set_value);
    assert_eq!(by("Id").value.as_deref(), Some("42"));
    assert!(by("Apply").press);
    assert_eq!(by("Subscribe").value.as_deref(), Some("off"));
    assert_eq!(by("Alpha").value.as_deref(), Some("on"));
    assert_eq!(by("Options").role, ElementRole::Group);
    assert!(!by("Options").press, "a group box");
    assert!(!by("More").press, "a split button may open a menu");
    assert!(found.elements.iter().all(|e| e.window == editor_id()));
}

#[test]
fn a_password_field_is_never_read_or_set() {
    let mut p = background(|_| {});
    let node = find(&mut p, "Password");
    assert!(node.secure && !node.set_value && !node.press);
    assert_eq!(node.value, None);
    assert_eq!(p.read_element(&app(), &node.handle).unwrap().value, None);
    assert_eq!(
        p.set_element_value(&app(), &node.handle, "x"),
        Err(ProviderError::SecureInput)
    );
    assert!(!p.backend.ui.texts_read.borrow().contains(&202));
    assert!(p.backend.ui.values.is_empty());

    // UI Automation says so, or cannot say: the same.
    for said in [Some(true), None] {
        let mut p = background(|b| {
            b.ui.controls[0].details.as_mut().unwrap().password = said;
        });
        let node = find(&mut p, "Name");
        assert!(node.secure, "{said:?}");
        assert_eq!(node.value, None);
        assert_eq!(
            p.set_element_value(&app(), &node.handle, "x"),
            Err(ProviderError::SecureInput)
        );
        assert!(!p.backend.ui.texts_read.borrow().contains(&201));
    }
}

#[test]
fn a_field_that_masks_its_text_without_saying_so_is_a_password_field() {
    let mut p = background(|b| b.ui.controls[0].masked = true);
    let node = find(&mut p, "Name");
    assert!(node.secure && !node.set_value);
    assert_eq!(node.value, None);
    assert_eq!(
        p.set_element_value(&app(), &node.handle, "x"),
        Err(ProviderError::SecureInput)
    );
    assert!(!p.backend.ui.texts_read.borrow().contains(&201));
    assert!(p.backend.ui.values.is_empty());
}

#[test]
fn a_password_field_stays_one_after_its_text_is_revealed() {
    let mut p = background(|b| b.ui.controls[0].masked = true);
    let old = find(&mut p, "Name").handle;
    // A "show password" box clears the password character.
    p.backend.ui.controls[0].masked = false;
    let shown = find(&mut p, "Name");
    assert!(shown.secure && !shown.set_value);
    assert_eq!(shown.value, None);
    assert_eq!(p.read_element(&app(), &old).map(|e| e.value), Ok(None));
    assert_eq!(
        p.set_element_value(&app(), &old, "x"),
        Err(ProviderError::SecureInput)
    );
    assert!(!p.backend.ui.texts_read.borrow().contains(&201));
    assert!(p.backend.ui.values.is_empty());
}

#[test]
fn a_field_that_became_a_password_field_is_not_set() {
    let mut p = background(|_| {});
    let name = handle(&mut p, "Name");
    p.backend.ui.controls[0].control.style |= ES_PASSWORD;
    assert_eq!(
        p.set_element_value(&app(), &name, "x"),
        Err(ProviderError::SecureInput)
    );
    assert!(p.backend.ui.values.is_empty());
}

#[test]
fn elements_are_pressed_and_set_through_their_own_pattern_without_input() {
    let mut p = background(|_| {});
    for (name, how) in [
        ("Apply", Press::Invoke),
        ("Subscribe", Press::Toggle),
        ("Alpha", Press::Select),
    ] {
        let element = handle(&mut p, name);
        p.press_element(&app(), &element).unwrap();
        assert_eq!(p.backend.ui.pressed.last().unwrap().1, how, "{name}");
    }
    let name = handle(&mut p, "Name");
    p.set_element_value(&app(), &name, "Grace").unwrap();
    let notes = handle(&mut p, "Notes");
    p.set_element_value(&app(), &notes, "a\nb\r\nc").unwrap();
    assert_eq!(
        p.backend.ui.values,
        [(201, "Grace".into()), (203, "a\r\nb\r\nc".into())]
    );
    assert_eq!(
        p.set_element_value(&app(), &name, "two\nlines"),
        Err(ProviderError::UnsupportedAction)
    );
    assert!(p.backend.sent.is_empty(), "no input is ever sent");
    assert!(p.backend.raised.is_empty());
    assert!(p.backend.clipboard.is_none());
}

#[test]
fn a_handle_names_one_window_and_never_what_took_its_place() {
    let mut p = background(|_| {});
    let apply = handle(&mut p, "Apply");
    // Destroyed and made again: a new window handle where the old one was.
    let changes: [fn(&mut Fake); 4] = [
        |c| c.control.handle = 999,
        |c| c.control.thread = 2,
        |c| c.control.id = 1,
        |c| c.control.class = "Edit".into(),
    ];
    for change in changes {
        p.backend.ui.controls = form();
        change(&mut p.backend.ui.controls[4]);
        assert_eq!(
            p.read_element(&app(), &apply),
            Err(ProviderError::TargetGone)
        );
        assert_eq!(
            p.press_element(&app(), &apply),
            Err(ProviderError::TargetGone)
        );
    }
    assert!(p.backend.ui.pressed.is_empty());
    let other = ElementHandle("nonsense".into());
    assert_eq!(
        p.read_element(&app(), &other),
        Err(ProviderError::TargetGone)
    );
    // Nor is it reachable through another application.
    p.backend.ui.controls = form();
    assert_eq!(
        p.press_element(&AppId::new(OTHER).unwrap(), &apply),
        Err(ProviderError::TargetGone)
    );
}

#[test]
fn nothing_behind_a_modal_dialog_or_disabled_is_acted_on() {
    let mut p = background(|_| {});
    let apply = handle(&mut p, "Apply");
    let name = handle(&mut p, "Name");
    p.backend.ui.modal = true;
    assert!(!p.read_element(&app(), &apply).unwrap().enabled);
    assert_eq!(
        p.press_element(&app(), &apply),
        Err(ProviderError::TargetGone)
    );
    assert_eq!(
        p.set_element_value(&app(), &name, "x"),
        Err(ProviderError::TargetGone)
    );
    assert!(p.backend.ui.pressed.is_empty() && p.backend.ui.values.is_empty());
}

#[test]
fn a_control_that_brings_its_app_forward_is_not_pressed_again() {
    let mut p = background(|b| b.ui.activates = true);
    let apply = handle(&mut p, "Apply");
    assert_eq!(
        p.press_element(&app(), &apply),
        Err(ProviderError::FailedAfterStart)
    );
    p.backend.focused = Some(1);
    assert!(!find(&mut p, "Apply").press);
    assert_eq!(
        p.press_element(&app(), &apply),
        Err(ProviderError::UnsupportedAction)
    );
    assert_eq!(p.backend.ui.pressed.len(), 1);
}

#[test]
fn the_app_coming_forward_under_the_persons_hand_is_theirs() {
    let mut p = background(|b| {
        b.ui.activates = true;
        b.ui.person = PersonRecent {
            apps: Vec::new(),
            mouse: true,
        };
        // Their pointer is away from the application, or it would be theirs to use.
        b.ui.cursor = Some(OsPoint {
            x: 1100.0,
            y: 200.0,
        });
    });
    let apply = handle(&mut p, "Apply");
    p.press_element(&app(), &apply).unwrap();
    p.backend.focused = Some(1);
    assert!(find(&mut p, "Apply").press);
}

#[test]
fn the_person_comes_first() {
    let editor = app();
    // In front.
    assert!(provider().person_using(&editor));
    // Behind, and the person has been elsewhere.
    assert!(!background(|_| {}).person_using(&editor));
    // In front while they used the mouse or keyboard a moment ago.
    let mut p = background(|b| b.ui.person.apps = vec![app()]);
    assert!(p.person_using(&editor));
    // Their mouse is over it.
    let mut p = background(|b| {
        b.ui.person.mouse = true;
        b.ui.cursor = Some(OsPoint { x: 150.0, y: 150.0 });
    });
    assert!(p.person_using(&editor));
    // A resting pointer they have not moved does not count.
    let mut p = background(|b| b.ui.cursor = Some(OsPoint { x: 150.0, y: 150.0 }));
    assert!(!p.person_using(&editor));
    // Nothing can be told: front, watch or desktop.
    for set in [
        (|b: &mut TestBackend| b.focus_unreadable = true) as fn(&mut TestBackend),
        |b| b.mark = None,
        |b| b.desktop = Desktop::Locked,
    ] {
        assert!(background(set).person_using(&editor));
    }
}

#[test]
fn support_is_declared_as_it_is() {
    let support = background(|_| {}).background_support();
    assert_eq!(
        support.actions,
        [
            "elements.find",
            "elements.read",
            "elements.press",
            "elements.set_value",
            "elements.capture"
        ]
    );
    assert_eq!(support.os_build.as_deref(), Some("26100.1"));
    // Without the stop hotkey, or elevated, it only looks.
    let mut p = background(|b| b.hotkey_armed = false);
    assert_eq!(
        p.background_support().actions,
        ["elements.find", "elements.read", "elements.capture"]
    );
    let apply = handle(&mut p, "Apply");
    assert_eq!(
        p.press_element(&app(), &apply),
        Err(ProviderError::UnsupportedEnvironment)
    );
    let support = background(|b| b.ui.no_automation = true).background_support();
    assert!(support.actions.is_empty());
    assert_eq!(support.reason, Some(BackgroundReason::UnsupportedOs));
}

#[test]
fn an_app_without_classic_controls_is_unsupported() {
    let mut p = background(|b| {
        b.ui.controls = vec![fake(211, "Chrome_RenderWidgetHostHWND", 0, "page")];
    });
    assert_eq!(
        p.preflight_elements(&app()),
        Err(ProviderError::UnsupportedEnvironment)
    );
    assert_eq!(background(|_| {}).preflight_elements(&app()), Ok(()));
}

#[test]
fn protected_surfaces_and_dewees_own_windows_are_refused() {
    let editor = app();
    for (set, error) in [
        (
            (|b: &mut TestBackend| b.desktop = Desktop::Locked) as fn(&mut TestBackend),
            ProviderError::ScreenLocked,
        ),
        (
            |b| b.desktop = Desktop::Secure,
            ProviderError::PermissionPrompt,
        ),
        (|b| b.prompt = true, ProviderError::PermissionPrompt),
        (|b| b.elevated = vec![EDITOR_PID], ProviderError::TargetGone),
        (|b| b.owned_by = Some(APP_PID), ProviderError::OwnWindow),
        (
            |b| b.broker_elevated = true,
            ProviderError::UnsupportedEnvironment,
        ),
    ] {
        let mut p = background(set);
        assert_eq!(p.preflight_elements(&editor), Err(error.clone()));
        assert_eq!(p.find_elements(&editor, &all()), Err(error));
    }
}

#[test]
fn a_find_is_bounded_by_its_query_and_ends_on_a_stop() {
    let mut p = background(|_| {});
    let few = ElementQuery { limit: 2, ..all() };
    let found = p.find_elements(&app(), &few).unwrap();
    assert_eq!((found.elements.len(), found.truncated), (2, true));
    let buttons = ElementQuery {
        role: Some(ElementRole::Button),
        ..all()
    };
    let found = p.find_elements(&app(), &buttons).unwrap();
    assert_eq!((found.elements.len(), found.truncated), (2, false));

    let lane = Arc::new(StopLane::new());
    let mut p = background(|_| {}).interrupt_on(Arc::clone(&lane));
    let apply = handle(&mut p, "Apply");
    lane.stop();
    assert_eq!(
        p.find_elements(&app(), &all()),
        Err(ProviderError::TargetGone)
    );
    assert_eq!(
        p.press_element(&app(), &apply),
        Err(ProviderError::TargetGone)
    );
    assert!(p.backend.ui.pressed.is_empty());
}

#[test]
fn what_happens_while_an_element_is_read_keeps_it_untouched() {
    for (during, error) in [
        (DuringRead::PersonArrives, ProviderError::OwnWindow),
        (DuringRead::Prompt, ProviderError::PermissionPrompt),
    ] {
        let mut p = background(|_| {});
        let apply = handle(&mut p, "Apply");
        let name = handle(&mut p, "Name");
        p.backend.ui.during_read = Some(during);
        assert_eq!(p.press_element(&app(), &apply), Err(error.clone()));
        p.backend.ui.read_happened.set(false);
        assert_eq!(p.set_element_value(&app(), &name, "Grace"), Err(error));
        assert!(p.backend.ui.pressed.is_empty() && p.backend.ui.values.is_empty());
    }
}

/// The form with the password field's text shown.
fn revealed() -> Vec<Fake> {
    let mut controls = form();
    for c in &mut controls {
        if c.control.handle == 202 {
            c.control.style = 0;
        }
    }
    controls
}

#[test]
fn element_lanes_share_the_password_fields_and_the_controls_that_came_forward() {
    let mut p = background(|b| b.ui.activates = true);
    assert!(p.element_lanes().is_none(), "a backend that makes no lanes");
    p.backend.lane_controls = Some(revealed);
    let lanes = p.element_lanes().unwrap();
    assert_eq!(lanes.count, 2);
    let password = handle(&mut p, "Password");
    let apply = handle(&mut p, "Apply");
    assert_eq!(
        p.press_element(&app(), &apply),
        Err(ProviderError::FailedAfterStart)
    );
    let lane = Arc::new(StopLane::new());
    let mut other = (lanes.factory)(Arc::clone(&lane)).unwrap();
    let shown = other.read_element(&app(), &password).unwrap();
    assert!(shown.secure && shown.value.is_none() && !shown.set_value);
    assert_eq!(
        other.set_element_value(&app(), &password, "x"),
        Err(ProviderError::SecureInput)
    );
    assert_eq!(
        other.press_element(&app(), &apply),
        Err(ProviderError::UnsupportedAction)
    );
}

/// The two changes an element action makes.
fn act(p: &mut WinProvider<TestBackend>, value: bool) -> Result<(), ProviderError> {
    if value {
        let name = handle(p, "Name");
        p.set_element_value(&app(), &name, "Grace")
    } else {
        let apply = handle(p, "Apply");
        p.press_element(&app(), &apply)
    }
}

#[test]
fn text_after_a_press_or_a_new_value_waits_for_a_password_field_reported_late() {
    for value in [false, true] {
        for action in [type_text("secret"), key(&["a"])] {
            let mut p = background(|b| b.ui.password_reported_after_ms = Some(600));
            act(&mut p, value).unwrap();
            assert_eq!(
                p.perform(&action, &[], &FocusConstraint::Device)
                    .map(|_| ()),
                Err(ProviderError::SecureInput),
                "{value} {action:?}"
            );
            assert!(p.backend.sent.is_empty(), "{value} {action:?}");
        }
    }
}

#[test]
fn an_unanswered_press_is_waited_for_as_well() {
    let mut p = background(|b| {
        b.ui.password_reported_after_ms = Some(600);
        b.ui.act_error = Some(ProviderError::FailedAfterStart);
    });
    assert_eq!(act(&mut p, false), Err(ProviderError::FailedAfterStart));
    assert_eq!(
        p.perform(&type_text("secret"), &[], &FocusConstraint::Device),
        Err(ProviderError::SecureInput)
    );
    assert!(p.backend.sent.is_empty());
}

#[test]
fn a_press_that_opened_nothing_is_waited_for_once() {
    let mut p = background(|_| {});
    act(&mut p, false).unwrap();
    let acted_at = p.backend.ui.acted_at.unwrap();
    p.perform(&type_text("a"), &[], &FocusConstraint::Device)
        .unwrap();
    assert!(p.backend.slept.get() - acted_at >= FOCUS_MOVE_LIMIT_MS);
    p.perform(
        &DesktopAction::Wait { ms: 2_000 },
        &[],
        &FocusConstraint::Device,
    )
    .unwrap();
    let before = p.backend.slept.get();
    p.perform(&type_text("b"), &[], &FocusConstraint::Device)
        .unwrap();
    assert!(p.backend.slept.get() - before < FOCUS_MOVE_LIMIT_MS);
    assert_eq!(typed(&p), "ab");
}

#[test]
fn what_an_element_lane_presses_is_waited_for_by_the_provider_that_types() {
    let mut p = background(|b| b.lane_controls = Some(form));
    let apply = handle(&mut p, "Apply");
    let lanes = p.element_lanes().unwrap();
    let mut other = (lanes.factory)(Arc::new(StopLane::new())).unwrap();
    other.press_element(&app(), &apply).unwrap();
    // What the lane pressed opened it, as the program says to the provider that types.
    p.backend.ui.password_reported_after_ms = Some(600);
    p.backend.ui.acted_at = Some(p.backend.slept.get());
    assert_eq!(
        p.perform(&type_text("secret"), &[], &FocusConstraint::Device),
        Err(ProviderError::SecureInput)
    );
    assert!(p.backend.sent.is_empty());
}

#[test]
fn an_application_is_named_by_its_executable_and_the_processes_of_its_windows() {
    let p = background(|_| {});
    assert_eq!(
        p.app_identity(&app()),
        Some(vec![format!("app:{EDITOR}"), format!("pid:{EDITOR_PID}")])
    );
    assert_eq!(p.app_identity(&AppId::new("gone.exe").unwrap()), None);
}

/// An elevated broker offers no picture at all.
#[test]
fn an_elevated_broker_takes_no_picture() {
    let p = background(|b| b.broker_elevated = true);
    assert_eq!(
        p.background_support().actions,
        ["elements.find", "elements.read"]
    );
}

#[test]
fn a_picture_is_of_one_window_of_the_application_and_scaled_as_asked() {
    let mut p = background(|_| {});
    let editor = app();
    let window = crate::window_id(10, EDITOR_PID, 1_700_000_000).unwrap();
    let bound = p.bind_window(&editor, &window).unwrap();
    assert_eq!(
        (bound.pid, bound.started, bound.handle),
        (u32::try_from(EDITOR_PID).unwrap(), 1_700_000_000, 10)
    );
    let picture = p
        .picture_window(&editor, &bound, Some(4), ImageFormat::Png, 80)
        .unwrap();
    assert_eq!((picture.width, picture.height), (4, 2));
    assert!(picture.data.starts_with(&[0x89, b'P', b'N', b'G']));
    assert_eq!(p.backend.pictured, [10]);
    // Nothing of the person's was touched.
    assert!(p.backend.sent.is_empty() && p.backend.raised.is_empty());
    assert_eq!(p.backend.clipboard, None);
}

#[test]
fn a_picture_is_refused_of_anything_but_a_live_window_of_the_application() {
    let editor = app();
    let window = crate::window_id(10, EDITOR_PID, 1_700_000_000).unwrap();
    for (set, error) in [
        (
            (|b: &mut TestBackend| b.desktop = Desktop::Locked) as fn(&mut TestBackend),
            ProviderError::ScreenLocked,
        ),
        (|b| b.prompt = true, ProviderError::PermissionPrompt),
        (|b| b.elevated = vec![EDITOR_PID], ProviderError::TargetGone),
        (|b| b.owned_by = Some(APP_PID), ProviderError::OwnWindow),
        (
            |b| b.broker_elevated = true,
            ProviderError::UnsupportedEnvironment,
        ),
        (|b| b.windows[0].minimized = true, ProviderError::TargetGone),
    ] {
        let mut p = background(set);
        assert_eq!(p.bind_window(&editor, &window), Err(error));
    }

    let mut p = background(|_| {});
    // Another application's window, and a handle the system gave to a later process.
    for other in [
        crate::window_id(20, OTHER_PID, 1_700_000_000).unwrap(),
        crate::window_id(10, EDITOR_PID, 1_700_000_001).unwrap(),
    ] {
        assert_eq!(
            p.bind_window(&editor, &other),
            Err(ProviderError::TargetGone)
        );
    }
    // The window the binding named is gone by the time the picture is taken.
    let bound = p.bind_window(&editor, &window).unwrap();
    p.backend.windows[0].id = crate::window_id(10, EDITOR_PID, 1_700_000_001).unwrap();
    assert_eq!(
        p.picture_window(&editor, &bound, None, ImageFormat::Png, 80),
        Err(ProviderError::TargetGone)
    );
    assert!(p.backend.pictured.is_empty());

    // A window that cannot be rendered is the backend's to refuse.
    let mut p = background(|b| b.picture_error = Some(ProviderError::TargetGone));
    let bound = p.bind_window(&editor, &window).unwrap();
    assert_eq!(
        p.picture_window(&editor, &bound, None, ImageFormat::Png, 80),
        Err(ProviderError::TargetGone)
    );
}
