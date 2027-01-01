//! The background element actions of the provider, over an in-memory backend and an
//! in-memory accessibility bus.

use super::{role, state};
use crate::accessibility::{A11yError, Accessibility, NodeInfo, Numeric, ObjectRef, Process};
use crate::backend::{Backend, FocusedApp, SessionKind};
use crate::provider::tests::{TestBackend, FIXTURE, OTHER};
use crate::{LinuxProvider, ModalWindows};
use dewee_desktop_control::{
    AppId, BackgroundReason, DesktopAction, DesktopProvider, ElementNode, ElementQuery,
    ElementRole, FocusConstraint, OsPoint, ProviderError, WindowId, WindowInfo,
};
use dewee_device_broker::{Resolved, StopLane};
use dewee_device_protocol::TargetId;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

const BOOT: &str = "3f0c9a5e71b2";
const APP_PID: i32 = 101;
const OTHER_PID: i32 = 202;
/// A web engine the fixture started.
const ENGINE_PID: i32 = 303;

#[derive(Debug, Clone, Default)]
struct Object {
    info: NodeInfo,
    children: Vec<ObjectRef>,
    interfaces: Vec<&'static str>,
    actions: Vec<&'static str>,
    text: String,
    number: Option<Numeric>,
    input_type: Option<&'static str>,
    /// A web engine's object, which says its tag.
    web: bool,
    uri: Option<&'static str>,
}

#[derive(Debug, Default)]
struct State {
    objects: HashMap<ObjectRef, Object>,
    apps: Vec<(ObjectRef, i32)>,
    processes: HashMap<i32, Process>,
    buses: HashMap<String, i32>,
    /// Every change asked for, as (object path, what).
    changes: Vec<(String, String)>,
    /// The paths whose text was read.
    text_reads: Vec<String>,
    /// The answer of the next changes, when they fail.
    action_answer: Option<Result<bool, A11yError>>,
    /// A field that keeps only this many characters.
    max_length: Option<usize>,
    /// Applications, by bus name, that answer no call.
    silent: Vec<String>,
    /// What an application's own search for the focus finds below a window.
    found: HashMap<ObjectRef, Vec<ObjectRef>>,
    /// The child an object names at a point.
    points: HashMap<(ObjectRef, i32, i32), ObjectRef>,
    /// This lane stops while a point is asked about.
    stop_at_point: Option<Arc<StopLane>>,
}

/// An accessibility bus held in memory.
#[derive(Debug, Default)]
pub(crate) struct FakeBus(Mutex<State>);

pub(crate) fn at(bus: &str, path: &str) -> ObjectRef {
    ObjectRef {
        bus: bus.into(),
        path: path.into(),
    }
}

fn shown() -> u64 {
    [
        state::VISIBLE,
        state::SHOWING,
        state::ENABLED,
        state::SENSITIVE,
    ]
    .iter()
    .fold(0, |all, bit| all | 1 << bit)
}

impl FakeBus {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.0.lock().unwrap()
    }

    pub(crate) fn process_of(&self, pid: i32, app: &str, parent: i32) {
        self.state().processes.insert(
            pid,
            Process {
                start: 1_765_000_000,
                app: AppId::new(app).unwrap(),
                parent,
            },
        );
    }

    /// Registers an application on `bus` run by process `pid`; returns its root.
    pub(crate) fn application(&self, bus: &str, pid: i32) -> ObjectRef {
        let root = at(bus, "/root");
        let mut s = self.state();
        s.buses.insert(bus.into(), pid);
        s.apps.push((root.clone(), pid));
        s.objects.insert(root.clone(), Object::default());
        root
    }

    /// Adds a shown object under `parent`.
    pub(crate) fn add(&self, parent: &ObjectRef, path: &str, role: u32, name: &str) -> ObjectRef {
        let child = at(&parent.bus, path);
        self.attach(parent, &child, role, name);
        child
    }

    fn attach(&self, parent: &ObjectRef, child: &ObjectRef, role: u32, name: &str) {
        let mut s = self.state();
        s.objects
            .get_mut(parent)
            .unwrap()
            .children
            .push(child.clone());
        let object = Object {
            info: NodeInfo {
                role,
                states: shown(),
                name: name.into(),
            },
            ..Object::default()
        };
        s.objects.insert(child.clone(), object);
    }

    fn change(&self, object: &ObjectRef, edit: impl FnOnce(&mut Object)) {
        edit(self.state().objects.get_mut(object).unwrap());
    }

    pub(crate) fn state_on(&self, object: &ObjectRef, bit: u32) {
        self.change(object, |o| o.info.states |= 1 << bit);
    }

    pub(crate) fn state_off(&self, object: &ObjectRef, bit: u32) {
        self.change(object, |o| o.info.states &= !(1 << bit));
    }

    fn button(&self, parent: &ObjectRef, path: &str, name: &str) -> ObjectRef {
        let b = self.add(parent, path, role::PUSH_BUTTON, name);
        self.change(&b, |o| {
            o.interfaces = vec!["Accessible", "Action"];
            o.actions = vec!["click"];
        });
        b
    }

    pub(crate) fn field(
        &self,
        parent: &ObjectRef,
        path: &str,
        name: &str,
        text: &str,
    ) -> ObjectRef {
        let f = self.add(parent, path, role::TEXT, name);
        self.state_on(&f, state::EDITABLE);
        self.state_on(&f, state::SINGLE_LINE);
        self.change(&f, |o| {
            o.interfaces = vec!["Accessible", "Action", "Text", "EditableText"];
            o.actions = vec!["activate"];
            o.text = text.into();
        });
        f
    }
}

impl Accessibility for FakeBus {
    fn applications(&self) -> Result<Vec<(ObjectRef, i32)>, A11yError> {
        Ok(self.state().apps.clone())
    }

    fn connection_pid(&self, bus: &str) -> Option<i32> {
        self.state().buses.get(bus).copied()
    }

    fn process(&self, pid: i32) -> Option<Process> {
        self.state().processes.get(&pid).cloned()
    }

    fn boot(&self) -> Option<&str> {
        Some(BOOT)
    }

    fn node(&self, at: &ObjectRef) -> Result<NodeInfo, A11yError> {
        self.object(at).map(|o| o.info)
    }

    fn children(
        &self,
        at: &ObjectRef,
        max: usize,
        _stopped: &dyn Fn() -> bool,
    ) -> Result<(Vec<ObjectRef>, bool), A11yError> {
        let mut children = self.object(at)?.children;
        let more = children.len() > max;
        children.truncate(max);
        Ok((children, more))
    }

    fn interfaces(&self, at: &ObjectRef) -> Result<Vec<String>, A11yError> {
        let o = self.object(at)?;
        Ok(o.interfaces.iter().map(|i| (*i).to_owned()).collect())
    }

    fn input_type(&self, at: &ObjectRef) -> Option<String> {
        self.object(at).ok()?.input_type.map(str::to_owned)
    }

    fn attributes(&self, at: &ObjectRef) -> Result<HashMap<String, String>, A11yError> {
        let o = self.object(at)?;
        let mut all = HashMap::new();
        if let Some(t) = o.input_type {
            all.insert("text-input-type".to_owned(), t.to_owned());
        }
        if o.web {
            all.insert("tag".to_owned(), "input".to_owned());
        }
        Ok(all)
    }

    fn focused_below(&self, root: &ObjectRef) -> Result<Vec<ObjectRef>, A11yError> {
        Ok(self.state().found.get(root).cloned().unwrap_or_default())
    }

    fn child_at(&self, at: &ObjectRef, x: i32, y: i32) -> Result<Option<ObjectRef>, A11yError> {
        self.object(at)?;
        let state = self.state();
        if let Some(lane) = &state.stop_at_point {
            lane.stop();
        }
        Ok(state.points.get(&(at.clone(), x, y)).cloned())
    }

    fn link_uri(&self, at: &ObjectRef) -> Option<String> {
        self.object(at).ok()?.uri.map(str::to_owned)
    }

    fn actions(&self, at: &ObjectRef) -> Result<Vec<String>, A11yError> {
        let o = self.object(at)?;
        Ok(o.actions.iter().map(|a| (*a).to_owned()).collect())
    }

    fn text(&self, at: &ObjectRef, max: usize) -> Result<String, A11yError> {
        let text = self.object(at)?.text;
        self.state().text_reads.push(at.path.clone());
        Ok(text.chars().take(max).collect())
    }

    fn number(&self, at: &ObjectRef) -> Result<Numeric, A11yError> {
        self.object(at)?.number.ok_or(A11yError::Failed)
    }

    fn do_action(&self, at: &ObjectRef, index: usize) -> Result<bool, A11yError> {
        let action = self.object(at)?.actions[index];
        let mut s = self.state();
        s.changes.push((at.path.clone(), action.to_owned()));
        s.action_answer.unwrap_or(Ok(true))
    }

    fn set_text(&self, at: &ObjectRef, text: &str) -> Result<bool, A11yError> {
        self.object(at)?;
        let mut s = self.state();
        s.changes.push((at.path.clone(), format!("text {text}")));
        let answer = s.action_answer.unwrap_or(Ok(true));
        if answer == Ok(true) {
            let max = s.max_length.unwrap_or(usize::MAX);
            s.objects.get_mut(at).unwrap().text = text.chars().take(max).collect();
        }
        answer
    }

    fn set_number(&self, at: &ObjectRef, value: f64) -> Result<(), A11yError> {
        self.object(at)?;
        self.state()
            .changes
            .push((at.path.clone(), format!("number {value}")));
        Ok(())
    }
}

impl FakeBus {
    fn object(&self, at: &ObjectRef) -> Result<Object, A11yError> {
        let s = self.state();
        if s.silent.contains(&at.bus) {
            return Err(A11yError::Failed);
        }
        s.objects.get(at).cloned().ok_or(A11yError::Gone)
    }

    /// Gives `object` another role.
    pub(crate) fn change_role(&self, object: &ObjectRef, role: u32) {
        self.change(object, |o| o.info.role = role);
    }

    /// The application on `bus` stops answering.
    pub(crate) fn go_silent(&self, bus: &str) {
        self.state().silent.push(bus.into());
    }

    /// The application on `bus` answers again.
    pub(crate) fn answer_again(&self, bus: &str) {
        self.state().silent.retain(|b| b != bus);
    }

    /// `lane` stops while an object is asked what it has at a point.
    pub(crate) fn stop_at_point(&self, lane: Arc<StopLane>) {
        self.state().stop_at_point = Some(lane);
    }

    /// Makes `object` a web engine's, with the input type it reports.
    pub(crate) fn web(&self, object: &ObjectRef, input_type: Option<&'static str>) {
        self.change(object, |o| {
            o.web = true;
            o.input_type = input_type;
        });
    }

    /// What the application's own search for the focus answers below `root`.
    pub(crate) fn finds(&self, root: &ObjectRef, found: &[ObjectRef]) {
        self.state().found.insert(root.clone(), found.to_vec());
    }

    /// `object` is what `parent` names at this point.
    pub(crate) fn at_point(&self, parent: &ObjectRef, x: i32, y: i32, object: &ObjectRef) {
        self.state()
            .points
            .insert((parent.clone(), x, y), object.clone());
    }
}

/// The fixture application: one window with a label, a text field, a password field, a
/// check box, a slider, a combo box, a menu button, a button and two list rows.
struct Fixture {
    bus: Arc<FakeBus>,
    root: ObjectRef,
    window: ObjectRef,
    body: ObjectRef,
    password: ObjectRef,
    save: ObjectRef,
    rows: Vec<(ObjectRef, ObjectRef)>,
}

fn fixture() -> Fixture {
    let bus = Arc::new(FakeBus::default());
    bus.process_of(APP_PID, FIXTURE, 1);
    bus.process_of(OTHER_PID, OTHER, 1);
    let root = bus.application(":1.1", APP_PID);
    let window = bus.add(&root, "/w", role::FRAME, "Fixture");
    let body = bus.add(&window, "/body", role::FILLER, "");
    bus.add(&body, "/label", role::LABEL, "Title:");
    bus.field(&body, "/title", "Title", "old");
    let password = bus.field(&body, "/password", "Password", "hunter2");
    bus.change(&password, |o| o.info.role = role::PASSWORD_TEXT);
    let check = bus.button(&body, "/check", "Enable");
    bus.change(&check, |o| o.info.role = role::CHECK_BOX);
    let slider = bus.add(&body, "/volume", role::SLIDER, "Volume");
    bus.change(&slider, |o| {
        o.interfaces = vec!["Accessible", "Value"];
        o.number = Some(Numeric {
            current: 10.0,
            minimum: 0.0,
            maximum: 100.0,
        });
    });
    let combo = bus.button(&body, "/combo", "one");
    bus.change(&combo, |o| {
        o.info.role = role::COMBO_BOX;
        o.actions = vec!["press"];
    });
    // A closed menu inside a button: pressing the button would open it.
    let more = bus.button(&body, "/more", "More");
    bus.change(&more, |o| o.info.role = role::TOGGLE_BUTTON);
    let item = bus.button(&more, "/more/item", "Item");
    bus.change(&item, |o| o.info.role = role::MENU_ITEM);
    bus.state_off(&item, state::SHOWING);
    let save = bus.button(&body, "/save", "Save");
    let hidden = bus.button(&body, "/hidden", "Hidden");
    bus.state_off(&hidden, state::SHOWING);
    let list = bus.add(&body, "/list", role::LIST_BOX, "");
    let rows = ["a", "b"]
        .iter()
        .map(|n| {
            let row = bus.add(&list, &format!("/row/{n}"), role::LIST_ITEM, "");
            let label = bus.add(
                &row,
                &format!("/row/{n}/l"),
                role::LABEL,
                &format!("file {n}"),
            );
            let delete = bus.button(&row, &format!("/row/{n}/d"), "Delete");
            (label, delete)
        })
        .collect();
    Fixture {
        bus,
        root,
        window,
        body,
        password,
        save,
        rows,
    }
}

impl Fixture {
    fn provider(&self) -> LinuxProvider<TestBackend> {
        self.provider_on(SessionKind::X11)
    }

    fn provider_on(&self, session: SessionKind) -> LinuxProvider<TestBackend> {
        let mut backend = TestBackend::new(session);
        backend.a11y = Some(Arc::clone(&self.bus) as Arc<dyn Accessibility>);
        backend.focused = Some(FocusedApp::App(app(OTHER)));
        // Their pointer is on no window.
        backend.cursor = Some(OsPoint {
            x: 3_000.0,
            y: 900.0,
        });
        LinuxProvider::new(backend)
    }

    fn changes(&self) -> Vec<(String, String)> {
        self.bus.state().changes.clone()
    }
}

fn app(id: &str) -> AppId {
    AppId::new(id).unwrap()
}

fn query() -> ElementQuery {
    ElementQuery {
        window: None,
        role: None,
        name: None,
        limit: 100,
    }
}

fn find(p: &mut LinuxProvider<TestBackend>) -> Vec<ElementNode> {
    p.find_elements(&app(FIXTURE), &query()).unwrap().elements
}

fn named<'a>(elements: &'a [ElementNode], name: &str) -> &'a ElementNode {
    elements
        .iter()
        .find(|e| e.name == name)
        .unwrap_or_else(|| panic!("no element {name}"))
}

/// Nothing of the person's was touched: no input, clipboard, focus or app change.
fn untouched(p: &LinuxProvider<TestBackend>) {
    let b = p.backend();
    assert!(b.posted.is_empty());
    assert_eq!(b.clipboard, None);
    assert!(b.activated.is_empty() && b.opened.is_empty() && b.raised.is_empty());
}

#[test]
fn elements_are_listed_in_reading_order_with_what_can_be_done_with_them() {
    let f = fixture();
    let mut p = f.provider();
    let found = p.find_elements(&app(FIXTURE), &query()).unwrap();
    assert!(!found.truncated);
    let listed: Vec<(&str, ElementRole, bool, bool)> = found
        .elements
        .iter()
        .map(|e| (e.name.as_str(), e.role, e.press, e.set_value))
        .collect();
    use ElementRole as R;
    assert_eq!(
        listed,
        [
            ("Fixture", R::Window, false, false),
            ("Title:", R::Label, false, false),
            ("Title", R::TextField, false, true),
            ("Password", R::TextField, false, false),
            ("Enable", R::Checkbox, true, false),
            ("Volume", R::Slider, false, true),
            // A popup would take the person's keyboard and pointer.
            ("one", R::Combobox, false, false),
            ("More", R::Button, false, false),
            ("Save", R::Button, true, false),
            ("", R::List, false, false),
            ("", R::ListItem, false, false),
            ("file a", R::Label, false, false),
            ("Delete", R::Button, true, false),
            ("", R::ListItem, false, false),
            ("file b", R::Label, false, false),
            ("Delete", R::Button, true, false),
        ]
    );
    assert_eq!(
        named(&found.elements, "Title").value.as_deref(),
        Some("old")
    );
    assert_eq!(
        named(&found.elements, "Volume").value.as_deref(),
        Some("10")
    );
    assert_eq!(
        named(&found.elements, "Enable").value.as_deref(),
        Some("unchecked")
    );
    // Every window id resolves to the application, for as long as its process lives.
    let window = &named(&found.elements, "Save").window;
    let target = TargetId::new(format!("window:{}", window.as_str())).unwrap();
    assert_eq!(
        p.resolve(&target).resolved,
        Resolved::Window {
            app_id: FIXTURE.into()
        }
    );
    f.bus.state().processes.get_mut(&APP_PID).unwrap().start += 1;
    assert_eq!(p.resolve(&target).resolved, Resolved::Missing);
    untouched(&p);
}

#[test]
fn a_query_filters_by_window_role_and_name_and_is_limited() {
    let f = fixture();
    let mut p = f.provider();
    let window = named(&find(&mut p), "Save").window.clone();
    let mut q = query();
    q.name = Some("SAV".into());
    q.window = Some(window);
    let found = p.find_elements(&app(FIXTURE), &q).unwrap();
    assert_eq!(found.elements.len(), 1);
    let mut q = query();
    q.role = Some(ElementRole::Button);
    q.limit = 2;
    let found = p.find_elements(&app(FIXTURE), &q).unwrap();
    assert_eq!(found.elements.len(), 2);
    assert!(found.truncated);
    let mut q = query();
    q.window = Some(dewee_desktop_control::WindowId::new("ax.1.2.x.3").unwrap());
    assert!(p
        .find_elements(&app(FIXTURE), &q)
        .unwrap()
        .elements
        .is_empty());
}

#[test]
fn a_press_and_a_new_value_go_through_the_bus_and_touch_nothing_of_the_person_s() {
    let f = fixture();
    let mut p = f.provider();
    let elements = find(&mut p);
    let fixture_app = app(FIXTURE);
    p.press_element(&fixture_app, &named(&elements, "Save").handle)
        .unwrap();
    p.set_element_value(&fixture_app, &named(&elements, "Title").handle, "Việt 😀")
        .unwrap();
    p.set_element_value(&fixture_app, &named(&elements, "Volume").handle, " 55 ")
        .unwrap();
    assert_eq!(
        f.changes(),
        [
            ("/save".to_owned(), "click".to_owned()),
            ("/title".to_owned(), "text Việt 😀".to_owned()),
            ("/volume".to_owned(), "number 55".to_owned()),
        ]
    );
    for bad in ["101", "loud", "NaN"] {
        assert_eq!(
            p.set_element_value(&fixture_app, &named(&elements, "Volume").handle, bad),
            Err(ProviderError::UnsupportedAction),
            "{bad}"
        );
    }
    // A single line takes no line break.
    assert_eq!(
        p.set_element_value(&fixture_app, &named(&elements, "Title").handle, "a\nb"),
        Err(ProviderError::UnsupportedAction)
    );
    assert_eq!(f.changes().len(), 3);
    untouched(&p);
}

/// The two changes an element action makes, on the fixture.
fn act(p: &mut LinuxProvider<TestBackend>, value: bool) -> Result<(), ProviderError> {
    let elements = find(p);
    if value {
        p.set_element_value(&app(FIXTURE), &named(&elements, "Title").handle, "x")
    } else {
        p.press_element(&app(FIXTURE), &named(&elements, "Save").handle)
    }
}

/// The password field takes the focus, which the program says only `after_ms` of waiting
/// from now.
fn password_reported_after(p: &mut LinuxProvider<TestBackend>, f: &Fixture, after_ms: u64) {
    let (bus, password) = (Arc::clone(&f.bus), f.password.clone());
    p.backend_mut().later(0, after_ms, move || {
        bus.state_on(&password, state::FOCUSED);
    });
}

fn type_into(p: &mut LinuxProvider<TestBackend>, text: &str) -> Result<(), ProviderError> {
    let action = DesktopAction::TypeText { text: text.into() };
    p.perform(&action, &[], &FocusConstraint::Device)
        .map(|_| ())
}

#[test]
fn text_after_a_press_or_a_new_value_waits_for_a_password_field_reported_late() {
    for value in [false, true] {
        let f = fixture();
        let mut p = f.provider();
        act(&mut p, value).unwrap();
        password_reported_after(&mut p, &f, 600);
        assert_eq!(
            type_into(&mut p, "secret"),
            Err(ProviderError::SecureInput),
            "{value}"
        );
        assert!(p.backend().posted.is_empty(), "{value}");
    }
}

#[test]
fn an_unanswered_press_is_waited_for_as_well() {
    let f = fixture();
    let mut p = f.provider();
    f.bus.state().action_answer = Some(Err(A11yError::Failed));
    assert_eq!(act(&mut p, false), Err(ProviderError::FailedAfterStart));
    password_reported_after(&mut p, &f, 600);
    assert_eq!(type_into(&mut p, "secret"), Err(ProviderError::SecureInput));
    assert!(p.backend().posted.is_empty());
}

#[test]
fn the_wait_for_what_a_press_opened_takes_none_of_the_time_to_answer() {
    let f = fixture();
    let mut p = f.provider();
    act(&mut p, false).unwrap();
    // The program answers again just after the wait.
    f.bus.go_silent(":1.1");
    let bus = Arc::clone(&f.bus);
    p.backend_mut()
        .later(0, 1_100, move || bus.answer_again(":1.1"));
    type_into(&mut p, "a").unwrap();
    assert_eq!(p.backend().posted.len(), 1);
}

/// How long typing `text` waited, once nothing sent before it is still waited for.
fn waited_to_type(p: &mut LinuxProvider<TestBackend>, text: &str) -> u64 {
    let before = p.backend().slept;
    type_into(p, text).unwrap();
    let waited = p.backend().slept - before;
    p.perform(
        &DesktopAction::Wait { ms: 2_000 },
        &[],
        &FocusConstraint::Device,
    )
    .unwrap();
    waited
}

#[test]
fn a_press_that_opened_nothing_is_waited_for_once_and_one_not_sent_not_at_all() {
    let f = fixture();
    let mut p = f.provider();
    assert!(waited_to_type(&mut p, "a") < 1_000);

    act(&mut p, false).unwrap();
    assert!(waited_to_type(&mut p, "b") >= 1_000);
    assert!(waited_to_type(&mut p, "c") < 1_000);

    // Refused before it was sent: there is nothing to wait for.
    let elements = find(&mut p);
    let save = named(&elements, "Save").handle.clone();
    p.backend_mut().locked = true;
    assert_eq!(
        p.press_element(&app(FIXTURE), &save),
        Err(ProviderError::ScreenLocked)
    );
    p.backend_mut().locked = false;
    assert!(waited_to_type(&mut p, "d") < 1_000);
}

#[test]
fn what_an_element_lane_presses_is_waited_for_by_the_provider_that_types() {
    let f = fixture();
    let mut p = f.provider();
    let save = named(&find(&mut p), "Save").handle.clone();
    let lanes = p.element_lanes().unwrap();
    let mut lane = (lanes.factory)(Arc::new(StopLane::new())).unwrap();
    lane.press_element(&app(FIXTURE), &save).unwrap();
    password_reported_after(&mut p, &f, 600);
    assert_eq!(type_into(&mut p, "secret"), Err(ProviderError::SecureInput));
    assert!(p.backend().posted.is_empty());
}

#[test]
fn a_password_field_is_never_read_or_set() {
    let f = fixture();
    let mut p = f.provider();
    let elements = find(&mut p);
    let password = named(&elements, "Password").clone();
    assert!(password.secure && password.value.is_none());
    assert!(!password.press && !password.set_value);
    assert_eq!(
        p.set_element_value(&app(FIXTURE), &password.handle, "x"),
        Err(ProviderError::SecureInput)
    );
    assert_eq!(
        p.press_element(&app(FIXTURE), &password.handle),
        Err(ProviderError::SecureInput)
    );
    // Its text is revealed: it stays a password field, and is still not read.
    f.bus.change(&f.password, |o| o.info.role = role::TEXT);
    let again = p.read_element(&app(FIXTURE), &password.handle).unwrap();
    assert!(again.secure && again.value.is_none());
    assert!(!f.bus.state().text_reads.contains(&"/password".to_owned()));
    assert!(f.changes().is_empty());

    // One that does not say it is a password field: a web engine's input type, or text
    // shown as marks only.
    let web = f.bus.field(&f.body, "/web", "Web", "secret");
    f.bus.change(&web, |o| o.input_type = Some("password"));
    f.bus.field(&f.body, "/dots", "Dots", "●●●●");
    let elements = find(&mut p);
    for name in ["Web", "Dots"] {
        let e = named(&elements, name);
        assert!(e.secure && e.value.is_none() && !e.set_value, "{name}");
    }
    assert!(!f.bus.state().text_reads.contains(&"/web".to_owned()));
}

#[test]
fn a_modal_dialog_blocks_what_is_behind_it() {
    let f = fixture();
    let mut p = f.provider();
    let save = named(&find(&mut p), "Save").handle.clone();
    let dialog = f.bus.add(&f.root, "/dialog", role::DIALOG, "Sure?");
    f.bus.state_on(&dialog, state::MODAL);
    f.bus.button(&dialog, "/dialog/ok", "OK");
    let elements = find(&mut p);
    // The dialog is read first.
    assert_eq!(elements[0].name, "Sure?");
    assert!(named(&elements, "OK").enabled);
    assert!(!named(&elements, "Save").enabled);
    assert!(!p.read_element(&app(FIXTURE), &save).unwrap().enabled);
    assert_eq!(
        p.press_element(&app(FIXTURE), &save),
        Err(ProviderError::TargetGone)
    );
    assert!(f.changes().is_empty());
    p.press_element(&app(FIXTURE), &named(&elements, "OK").handle)
        .unwrap();

    // Two modal windows side by side: which is on top cannot be told.
    let second = f.bus.add(&f.root, "/second", role::DIALOG, "Also");
    f.bus.state_on(&second, state::MODAL);
    f.bus.button(&second, "/second/ok", "Yes");
    let elements = find(&mut p);
    assert!(elements.iter().all(|e| !e.enabled));
}

#[test]
fn a_modal_sheet_inside_a_window_blocks_the_rest_of_it() {
    let f = fixture();
    let mut p = f.provider();
    let sheet = f.bus.add(&f.body, "/sheet", role::DIALOG, "Sheet");
    f.bus.state_on(&sheet, state::MODAL);
    f.bus.button(&sheet, "/sheet/ok", "OK");
    let elements = find(&mut p);
    assert!(named(&elements, "OK").enabled);
    assert!(!named(&elements, "Save").enabled);
}

#[test]
fn a_modal_window_the_tree_does_not_show_blocks_everything() {
    let f = fixture();
    for modal in [
        ModalWindows { own: 1, foreign: 0 },
        ModalWindows { own: 0, foreign: 1 },
    ] {
        let mut p = f.provider();
        p.backend_mut().modal = Some(modal);
        let elements = find(&mut p);
        assert!(elements.iter().all(|e| !e.enabled), "{modal:?}");
    }
}

/// A web page in the window: a button, a field and the body of the page they are in.
fn page(f: &Fixture) -> (ObjectRef, ObjectRef) {
    let document = f.bus.add(&f.body, "/doc", role::DOCUMENT_WEB, "Shop");
    let content = f.bus.add(&document, "/doc/main", role::SECTION, "");
    f.bus.button(&content, "/doc/main/buy", "Buy");
    f.bus.field(&content, "/doc/main/note", "Note", "");
    (document, content)
}

#[test]
fn a_dialog_a_page_opens_inside_a_wrapper_that_is_not_shown_blocks_the_page() {
    let f = fixture();
    let (document, _) = page(&f);
    let mut p = f.provider();
    let elements = find(&mut p);
    let (buy, note) = (
        named(&elements, "Buy").handle.clone(),
        named(&elements, "Note").handle.clone(),
    );
    assert!(named(&elements, "Buy").enabled);

    // A wrapper pushed off screen holding a dialog fixed on it: the usual place a page
    // puts its own dialogs.
    let wrapper = f.bus.add(&document, "/doc/portal", role::SECTION, "portal");
    f.bus.state_off(&wrapper, state::SHOWING);
    let dialog = f.bus.add(&wrapper, "/doc/portal/d", role::DIALOG, "Sure?");
    f.bus.state_on(&dialog, state::MODAL);
    f.bus.button(&dialog, "/doc/portal/d/ok", "OK");
    let elements = find(&mut p);
    assert!(elements.iter().all(|e| e.name != "portal"));
    assert!(named(&elements, "OK").enabled);
    assert!(!named(&elements, "Buy").enabled);
    assert_eq!(
        p.press_element(&app(FIXTURE), &buy),
        Err(ProviderError::TargetGone)
    );
    assert_eq!(
        p.set_element_value(&app(FIXTURE), &note, "x"),
        Err(ProviderError::TargetGone)
    );
    assert!(f.changes().is_empty());
}

#[test]
fn web_content_that_cannot_be_read_in_full_offers_nothing_to_act_on() {
    // What a page holds may be its own dialog, so any part of it left unread, or a page
    // still loading, leaves nothing in it to act on.
    type Break = fn(&FakeBus, &ObjectRef, &ObjectRef);
    let cases: [(&str, Break); 3] = [
        ("a part does not answer", |bus, _, content| {
            bus.change(content, |o| o.children.push(at(":1.1", "/doc/gone")));
        }),
        ("more parts than are read", |bus, _, content| {
            for i in 0..600 {
                bus.add(content, &format!("/doc/main/{i}"), role::LABEL, "item");
            }
        }),
        ("still loading", |bus, document, _| {
            bus.state_on(document, state::BUSY);
        }),
    ];
    for (name, break_page) in cases {
        let f = fixture();
        let (document, content) = page(&f);
        let mut p = f.provider();
        let buy = named(&find(&mut p), "Buy").handle.clone();
        break_page(&f.bus, &document, &content);
        let elements = find(&mut p);
        assert!(!named(&elements, "Buy").enabled, "{name}");
        assert!(!named(&elements, "Note").enabled, "{name}");
        // The application's own controls stay as they were.
        assert!(named(&elements, "Save").enabled, "{name}");
        assert_eq!(
            p.press_element(&app(FIXTURE), &buy),
            Err(ProviderError::TargetGone),
            "{name}"
        );
        assert!(f.changes().is_empty(), "{name}");
    }
}

#[test]
fn a_page_s_hidden_content_never_costs_the_reading_of_a_dialog_after_it() {
    let f = fixture();
    let (_, content) = page(&f);
    // More than one walk reads, none of it shown, ahead of a dialog the application draws
    // inside its own window.
    for i in 0..10 {
        let hidden = f
            .bus
            .add(&content, &format!("/doc/main/{i}"), role::SECTION, "");
        f.bus.state_off(&hidden, state::SHOWING);
        for j in 0..500 {
            let path = format!("/doc/main/{i}/{j}");
            let item = f.bus.add(&hidden, &path, role::LABEL, "item");
            f.bus.state_off(&item, state::SHOWING);
        }
    }
    let dialog = f.bus.add(&f.window, "/ask", role::DIALOG, "Delete?");
    f.bus.state_on(&dialog, state::MODAL);
    f.bus.button(&dialog, "/ask/yes", "Yes");

    let mut p = f.provider();
    let elements = find(&mut p);
    assert!(named(&elements, "Yes").enabled);
    assert!(!named(&elements, "Save").enabled);
    // And the page, not read in full, offers nothing either.
    assert!(!named(&elements, "Buy").enabled);
}

#[test]
fn hidden_content_read_late_is_still_listed_where_it_stands() {
    let f = fixture();
    let (_, content) = page(&f);
    let wrapper = f.bus.add(&content, "/doc/main/w", role::SECTION, "");
    f.bus.state_off(&wrapper, state::SHOWING);
    f.bus.button(&wrapper, "/doc/main/w/inside", "Inside");
    f.bus.button(&content, "/doc/main/after", "After");

    let mut p = f.provider();
    let elements = find(&mut p);
    let place = |name: &str| elements.iter().position(|e| e.name == name).unwrap();
    assert!(place("Buy") < place("Inside"));
    assert!(place("Inside") < place("After"));
}

#[test]
fn a_handle_names_one_object_and_never_what_took_its_place() {
    let f = fixture();
    let mut p = f.provider();
    let elements = find(&mut p);
    let fixture_app = app(FIXTURE);
    let save = named(&elements, "Save").handle.clone();
    let delete = elements.iter().find(|e| e.name == "Delete").unwrap();
    // The button is replaced by a new one of the same name in the same place.
    {
        let mut s = f.bus.state();
        s.objects.remove(&f.save);
        let body = s.objects.get_mut(&f.body).unwrap();
        let index = body.children.iter().position(|c| *c == f.save).unwrap();
        body.children.remove(index);
    }
    f.bus.button(&f.body, "/save2", "Save");
    assert_eq!(
        p.read_element(&fixture_app, &save),
        Err(ProviderError::TargetGone)
    );
    assert_eq!(
        p.press_element(&fixture_app, &save),
        Err(ProviderError::TargetGone)
    );
    // A list reuses a row's widgets for another item: the same button, another file.
    f.bus
        .change(&f.rows[0].0, |o| o.info.name = "important".into());
    assert_eq!(
        p.press_element(&fixture_app, &delete.handle),
        Err(ProviderError::TargetGone)
    );
    assert!(f.changes().is_empty());
}

#[test]
fn an_unanswered_change_is_unknown_and_a_refused_one_did_not_happen() {
    let f = fixture();
    let mut p = f.provider();
    let elements = find(&mut p);
    let fixture_app = app(FIXTURE);
    let save = &named(&elements, "Save").handle;
    let title = &named(&elements, "Title").handle;
    for (answer, error) in [
        (Ok(false), ProviderError::TargetGone),
        (Err(A11yError::Gone), ProviderError::TargetGone),
        (Err(A11yError::Failed), ProviderError::FailedAfterStart),
    ] {
        f.bus.state().action_answer = Some(answer);
        assert_eq!(p.press_element(&fixture_app, save), Err(error.clone()));
        assert_eq!(p.set_element_value(&fixture_app, title, "x"), Err(error));
    }
    // A field that cuts what it is given does not hold what was asked.
    f.bus.state().action_answer = None;
    f.bus.state().max_length = Some(2);
    assert_eq!(
        p.set_element_value(&fixture_app, title, "abcdef"),
        Err(ProviderError::FailedAfterStart)
    );
}

#[test]
fn nothing_is_changed_without_the_stop_shortcut_after_a_stop_or_on_a_locked_screen() {
    let f = fixture();
    let mut p = f.provider();
    let save = named(&find(&mut p), "Save").handle.clone();
    let fixture_app = app(FIXTURE);
    p.backend_mut().hotkey = false;
    assert_eq!(
        p.background_support().actions,
        ["elements.find", "elements.read"]
    );
    assert_eq!(
        p.press_element(&fixture_app, &save),
        Err(ProviderError::UnsupportedEnvironment)
    );
    p.backend_mut().hotkey = true;
    assert_eq!(p.background_support().actions.len(), 4);
    p.backend_mut().locked = true;
    assert_eq!(
        p.preflight_elements(&fixture_app),
        Err(ProviderError::ScreenLocked)
    );
    assert_eq!(
        p.press_element(&fixture_app, &save),
        Err(ProviderError::ScreenLocked)
    );
    p.backend_mut().locked = false;
    p.backend_mut().prompt = true;
    assert_eq!(
        p.preflight_elements(&fixture_app),
        Err(ProviderError::PermissionPrompt)
    );
    p.backend_mut().prompt = false;
    let lane = Arc::new(StopLane::new());
    let mut p = p.interrupt_on(Arc::clone(&lane));
    lane.stop();
    assert_eq!(
        p.press_element(&fixture_app, &save),
        Err(ProviderError::TargetGone)
    );
    assert_eq!(
        p.find_elements(&fixture_app, &query()),
        Err(ProviderError::TargetGone)
    );
    assert!(f.changes().is_empty());
}

#[test]
fn prompts_shells_and_dewee_itself_are_refused() {
    let f = fixture();
    let mut p = f.provider();
    for id in ["polkit-gnome-authentication-agent-1", "gnome-shell"] {
        assert_eq!(
            p.preflight_elements(&app(id)),
            Err(ProviderError::PermissionPrompt),
            "{id}"
        );
    }
    p.preflight_elements(&app(FIXTURE)).unwrap();
    // The web engine that shows Dewee's own pages.
    f.bus.process_of(ENGINE_PID, "WebKitWebProcess", OTHER_PID);
    f.bus.application(":1.4", ENGINE_PID);
    let mut p = p.own_processes(dewee_provider_shared::OwnProcesses::new(&[OTHER_PID]));
    assert_eq!(
        p.preflight_elements(&app("WebKitWebProcess")),
        Err(ProviderError::OwnWindow)
    );
    let mut p = p.own_processes(dewee_provider_shared::OwnProcesses::new(&[APP_PID]));
    assert_eq!(
        p.preflight_elements(&app(FIXTURE)),
        Err(ProviderError::OwnWindow)
    );
    assert_eq!(
        p.find_elements(&app(FIXTURE), &query()),
        Err(ProviderError::OwnWindow)
    );
}

#[test]
fn a_tree_reaches_only_its_own_application_s_objects() {
    let f = fixture();
    let mut p = f.provider();
    let other = f.bus.application(":1.2", OTHER_PID);
    let other_window = f.bus.add(&other, "/w", role::FRAME, "Vault");
    let secret = f.bus.button(&other_window, "/reveal", "Reveal");
    // The fixture claims the other application's button as its own child.
    f.bus
        .state()
        .objects
        .get_mut(&f.body)
        .unwrap()
        .children
        .push(secret);
    // What a process it started publishes is part of it, as a web engine's page.
    f.bus.process_of(ENGINE_PID, "WebKitWebProcess", APP_PID);
    f.bus.state().buses.insert(":1.3".into(), ENGINE_PID);
    f.bus
        .attach(&f.window, &at(":1.3", "/page"), role::LINK, "Home");
    let names: Vec<String> = find(&mut p).into_iter().map(|e| e.name).collect();
    assert!(!names.contains(&"Reveal".to_owned()), "{names:?}");
    assert!(names.contains(&"Home".to_owned()), "{names:?}");
}

#[test]
fn an_application_without_a_tree_is_unsupported_and_one_not_running_is_gone() {
    let f = fixture();
    let mut p = f.provider();
    // On the fixture's window list, but nothing on the bus.
    f.bus.state().apps.clear();
    assert_eq!(
        p.find_elements(&app(FIXTURE), &query()),
        Err(ProviderError::UnsupportedEnvironment)
    );
    assert_eq!(
        p.find_elements(&app("org.example.NotRunning"), &query()),
        Err(ProviderError::TargetGone)
    );
    // A window with nothing in it: the toolkit has accessibility off.
    let root = f.bus.application(":1.9", APP_PID);
    f.bus.add(&root, "/empty", role::FRAME, "Empty");
    assert_eq!(
        p.find_elements(&app(FIXTURE), &query()),
        Err(ProviderError::UnsupportedEnvironment)
    );
    // No accessibility bus at all.
    p.backend_mut().a11y = None;
    let support = p.background_support();
    assert!(support.actions.is_empty());
    assert_eq!(support.reason, Some(BackgroundReason::PermissionMissing));
    assert_eq!(
        p.preflight_elements(&app(FIXTURE)),
        Err(ProviderError::UnsupportedEnvironment)
    );
}

#[test]
fn the_person_comes_first_and_is_assumed_there_when_it_cannot_be_told() {
    let f = fixture();
    let fixture_app = app(FIXTURE);
    let mut p = f.provider();
    // Their pointer is on no window.
    let away = Some(OsPoint {
        x: 3_000.0,
        y: 900.0,
    });
    p.backend_mut().cursor = away;
    assert!(!p.person_using(&fixture_app));
    p.backend_mut().focused = Some(FocusedApp::App(fixture_app.clone()));
    assert!(p.person_using(&fixture_app));
    p.backend_mut().focused = Some(FocusedApp::Unknown);
    assert!(p.person_using(&fixture_app));
    p.backend_mut().focused = Some(FocusedApp::Nothing);
    assert!(!p.person_using(&fixture_app));
    // Their pointer is over the application's window and they just moved it.
    p.backend_mut().person_after = Some(0);
    p.backend_mut().cursor = Some(OsPoint { x: 200.0, y: 200.0 });
    assert!(p.person_using(&fixture_app));
    p.backend_mut().cursor = away;
    assert!(!p.person_using(&fixture_app));
    // Their input cannot be watched.
    p.backend_mut().watch_ends_after = Some(0);
    assert!(p.person_using(&fixture_app));
}

#[test]
fn on_wayland_the_active_window_tells_where_the_person_is() {
    let f = fixture();
    let fixture_app = app(FIXTURE);
    let mut p = f.provider_on(SessionKind::Wayland);
    assert_eq!(find(&mut p).len(), 16);
    // No window anywhere says it is active: the person cannot be located.
    assert!(p.person_using(&fixture_app));
    let other = f.bus.application(":1.2", OTHER_PID);
    let editor = f.bus.add(&other, "/w", role::FRAME, "Editor");
    f.bus.state_on(&editor, state::ACTIVE);
    assert!(!p.person_using(&fixture_app));
    f.bus.state_off(&editor, state::ACTIVE);
    f.bus.state_on(&f.window, state::ACTIVE);
    assert!(p.person_using(&fixture_app));
    untouched(&p);
}

#[test]
fn a_link_is_pressed_only_as_a_web_address_in_a_browser() {
    let f = fixture();
    let link = |parent: &ObjectRef, path: &str, uri: Option<&'static str>| {
        let link = f.bus.button(parent, path, path);
        f.bus.change(&link, |o| {
            o.info.role = role::LINK;
            o.actions = vec!["jump"];
            o.uri = uri;
        });
    };
    f.bus.process_of(OTHER_PID, "firefox", 1);
    let root = f.bus.application(":1.2", OTHER_PID);
    let window = f.bus.add(&root, "/fw", role::FRAME, "Browser");
    let page = f.bus.add(&window, "/page", role::DOCUMENT_WEB, "");
    link(&page, "/https", Some("https://example.com/"));
    link(&page, "/mailto", Some("mailto:someone@example.com"));
    link(&page, "/nowhere", None);
    link(&window, "/chrome-ui", Some("https://example.com/"));
    // The same link in an application that is no browser.
    let mail = f.bus.add(&f.window, "/message", role::DOCUMENT_WEB, "");
    link(&mail, "/in-mail", Some("https://example.com/"));
    let mut p = f.provider();
    let elements = p.find_elements(&app("firefox"), &query()).unwrap().elements;
    let pressable: Vec<&str> = elements
        .iter()
        .filter(|e| e.press)
        .map(|e| e.name.as_str())
        .collect();
    assert_eq!(pressable, ["/https"]);
    assert!(!named(&find(&mut p), "/in-mail").press);
}

#[test]
fn nothing_inside_a_password_field_is_listed_even_once_its_text_is_revealed() {
    let f = fixture();
    let mut p = f.provider();
    find(&mut p);
    // Shown as plain text, with the text inside published as a child's name.
    f.bus.change(&f.password, |o| o.info.role = role::ENTRY);
    f.bus
        .add(&f.password, "/password/t", role::STATIC, "hunter2");
    let elements = find(&mut p);
    assert!(!elements.iter().any(|e| e.name == "hunter2"));
    assert!(named(&elements, "Password").secure);
    // The same for a web engine's password input seen for the first time.
    let web = f.bus.field(&f.body, "/web", "Web", "s3cret");
    f.bus.change(&web, |o| o.input_type = Some("password"));
    f.bus.add(&web, "/web/t", role::STATIC, "s3cret");
    assert!(!find(&mut p).iter().any(|e| e.name == "s3cret"));
    assert!(!f.bus.state().text_reads.contains(&"/web".to_owned()));
}

#[test]
fn the_button_of_a_combo_box_and_a_portal_dialog_are_left_alone() {
    let f = fixture();
    let combo = f.bus.add(&f.body, "/family", role::COMBO_BOX, "Family");
    f.bus.button(&combo, "/family/open", "Open list");
    let mut p = f.provider();
    assert!(!named(&find(&mut p), "Open list").press);
    for id in [
        "xdg-desktop-portal-gtk",
        "org.freedesktop.impl.portal.desktop.kde",
        "xdg-dbus-proxy",
    ] {
        assert_eq!(
            p.preflight_elements(&app(id)),
            Err(ProviderError::PermissionPrompt),
            "{id}"
        );
    }
}

#[test]
fn a_nameless_table_cell_is_gone_once_the_table_holds_something_else() {
    let f = fixture();
    let table = f.bus.add(&f.body, "/files", role::TABLE, "");
    let name = f
        .bus
        .add(&table, "/files/0", role::TABLE_CELL, "report.txt");
    let toggle = f.bus.button(&table, "/files/1", "");
    f.bus.change(&toggle, |o| {
        o.info.role = role::TABLE_CELL;
        o.actions = vec!["toggle"];
    });
    let mut p = f.provider();
    let cell = find(&mut p)
        .into_iter()
        .find(|e| e.role == ElementRole::ListItem && e.name.is_empty() && e.press)
        .unwrap();
    // The view now shows another file in the same cells.
    f.bus.change(&name, |o| o.info.name = "thesis.txt".into());
    assert_eq!(
        p.press_element(&app(FIXTURE), &cell.handle),
        Err(ProviderError::TargetGone)
    );
    assert!(f.changes().is_empty());
}

#[test]
fn the_person_arriving_while_the_element_is_read_keeps_it_untouched() {
    let f = fixture();
    let mut p = f.provider();
    let elements = find(&mut p);
    p.backend_mut().focused = Some(FocusedApp::App(app(FIXTURE)));
    assert_eq!(
        p.press_element(&app(FIXTURE), &named(&elements, "Save").handle),
        Err(ProviderError::OwnWindow)
    );
    assert_eq!(
        p.set_element_value(&app(FIXTURE), &named(&elements, "Title").handle, "x"),
        Err(ProviderError::OwnWindow)
    );
    assert!(f.changes().is_empty());
}

#[test]
fn a_button_that_leads_to_an_address_is_pressed_only_as_a_web_link() {
    let f = fixture();
    let link_button = |parent: &ObjectRef, path: &str, uri: Option<&'static str>| {
        let button = f.bus.button(parent, path, path);
        f.bus.change(&button, |o| {
            o.interfaces = vec!["Accessible", "Action", "Hyperlink"];
            o.uri = uri;
        });
    };
    // A GTK 3 link button: a push button by role, a hyperlink by interface.
    link_button(&f.body, "/help", Some("https://example.com/help"));
    // A plain button a web engine embeds in text: the interface with no address.
    link_button(&f.body, "/embedded", Some(""));
    // Asked where it leads, it does not answer: it may lead anywhere.
    link_button(&f.body, "/silent", None);
    let mut p = f.provider();
    let elements = find(&mut p);
    assert!(!named(&elements, "/help").press);
    assert!(!named(&elements, "/silent").press);
    assert!(named(&elements, "/embedded").press);
}

#[test]
fn a_stop_while_the_person_is_looked_for_keeps_the_element_untouched() {
    let f = fixture();
    let lane = Arc::new(StopLane::new());
    let mut p = f.provider().interrupt_on(Arc::clone(&lane));
    let elements = find(&mut p);
    p.backend_mut().focused = Some(FocusedApp::App(app(OTHER)));
    p.backend_mut().stop_on_focus = Some(lane);
    assert_eq!(
        p.press_element(&app(FIXTURE), &named(&elements, "Save").handle),
        Err(ProviderError::TargetGone)
    );
    assert!(f.changes().is_empty());
}

/// The fixture application's windows on the screen, each under the id of the process
/// `APP_PID` names, with the X id and title given; the other application keeps its own.
fn on_screen(p: &mut LinuxProvider<TestBackend>, fixtures: &[(u32, &str)]) -> Vec<WindowId> {
    let windows = p.backend_mut().windows.get_mut();
    let template = windows
        .iter()
        .find(|w| w.app == app(FIXTURE))
        .cloned()
        .unwrap();
    windows.retain(|w| w.app != template.app);
    let ids: Vec<WindowId> = fixtures
        .iter()
        .map(|(xid, title)| {
            let id = crate::window_id(*xid, APP_PID, 1_765_000_000, BOOT).unwrap();
            windows.push(WindowInfo {
                id: id.clone(),
                title: (*title).to_owned(),
                ..template.clone()
            });
            id
        })
        .collect();
    ids
}

#[test]
fn a_picture_is_offered_only_where_one_window_can_be_read() {
    let f = fixture();
    let mut p = f.provider();
    assert!(!p.background_support().actions.contains(&"elements.capture"));
    p.backend_mut().pictures = true;
    assert_eq!(
        p.background_support().actions,
        [
            "elements.find",
            "elements.read",
            "elements.press",
            "elements.set_value",
            "elements.capture"
        ]
    );
    // A picture changes nothing, so it needs no stop shortcut.
    p.backend_mut().hotkey = false;
    assert_eq!(
        p.background_support().actions,
        ["elements.find", "elements.read", "elements.capture"]
    );
}

#[test]
fn a_picture_is_bound_to_a_window_of_the_application_alone() {
    let f = fixture();
    let mut p = f.provider();
    p.backend_mut().pictures = true;
    let fixture_app = app(FIXTURE);
    let ids = on_screen(&mut p, &[(0x40_0001, "Fixture"), (0x40_0002, "Another")]);
    let bound = p.bind_window(&fixture_app, &ids[1]).unwrap();
    assert_eq!(
        (bound.pid, bound.started, bound.handle),
        (101, 1_765_000_000, 0x40_0002)
    );

    // Another application's window, under this application's grant.
    let other = p
        .backend()
        .windows()
        .into_iter()
        .find(|w| w.app == app(OTHER))
        .unwrap();
    assert_eq!(
        p.bind_window(&fixture_app, &other.id),
        Err(ProviderError::TargetGone)
    );

    // A window of the accessibility tree is the one of the screen with its title.
    let tree = find(&mut p);
    let named_in_tree = &tree[0].window;
    assert_eq!(
        p.bind_window(&fixture_app, named_in_tree).unwrap().handle,
        0x40_0001
    );
    // Two of the same title: none is meant.
    on_screen(&mut p, &[(0x40_0001, "Fixture"), (0x40_0002, "Fixture")]);
    assert_eq!(
        p.bind_window(&fixture_app, named_in_tree),
        Err(ProviderError::TargetGone)
    );

    let ids = on_screen(&mut p, &[(0x40_0001, "Fixture")]);
    p.backend_mut()
        .windows
        .get_mut()
        .last_mut()
        .unwrap()
        .minimized = true;
    assert_eq!(
        p.bind_window(&fixture_app, &ids[0]),
        Err(ProviderError::TargetGone)
    );
}

#[test]
fn no_picture_is_bound_on_a_locked_screen_under_a_prompt_or_of_dewees_own_windows() {
    let f = fixture();
    let mut p = f.provider();
    p.backend_mut().pictures = true;
    let fixture_app = app(FIXTURE);
    let ids = on_screen(&mut p, &[(0x40_0001, "Fixture")]);
    assert!(p.bind_window(&fixture_app, &ids[0]).is_ok());
    p.backend_mut().locked = true;
    assert_eq!(
        p.bind_window(&fixture_app, &ids[0]),
        Err(ProviderError::ScreenLocked)
    );
    p.backend_mut().locked = false;
    p.backend_mut().prompt = true;
    assert_eq!(
        p.bind_window(&fixture_app, &ids[0]),
        Err(ProviderError::PermissionPrompt)
    );
    p.backend_mut().prompt = false;
    let mut p = p.own_processes(dewee_provider_shared::OwnProcesses::new(&[APP_PID]));
    assert_eq!(
        p.bind_window(&fixture_app, &ids[0]),
        Err(ProviderError::OwnWindow)
    );
}
