//! Background element actions over an in-memory accessibility tree: what is listed, what is
//! refused, and that nothing reaches the pointer, the keyboard or the clipboard.

use super::tests::TestBackend;
use super::*;
use crate::ax::{AxFault, AxInfo, AxNode, AxTree, AxValue, ScreenWindow};
use dewee_desktop_control::{
    BackgroundReason, ElementAction, ElementRole, TakeoverSupport, WindowId,
};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashSet};
use std::time::Duration;

const APP: &str = "com.example.editor";
const PID: i32 = 303;
const BROWSER: &str = "com.apple.Safari";
/// The window `AX node 1` is, and a second one.
const MAIN: &str = "70";
const SECOND: &str = "71";

#[derive(Debug, Clone, Default)]
struct Node {
    info: AxInfo,
    value: Option<AxValue>,
    children: Vec<AxNode>,
    parent: Option<AxNode>,
    press: bool,
    settable: bool,
}

#[derive(Debug, Default)]
pub(super) struct FakeTree {
    nodes: BTreeMap<AxNode, Node>,
    windows: Vec<AxNode>,
    screen: Vec<ScreenWindow>,
    pids: Vec<i32>,
    front: Vec<i32>,
    recent: Vec<i32>,
    pressed: Vec<AxNode>,
    set: Vec<(AxNode, String)>,
    values_read: RefCell<Vec<AxNode>>,
    /// Elements shown by another program's process.
    foreign: HashSet<AxNode>,
    /// The application accepts a new value and keeps the old one.
    ignores_values: bool,
    /// The application shows a new value only once it has been read this many times.
    late_by: Cell<u32>,
    late: RefCell<Option<(AxNode, String)>>,
    effect_fault: Option<AxFault>,
    /// After this many elements are read, this lane stops.
    stops_after: Option<(u32, Arc<StopLane>)>,
    infos_read: u32,
    /// This lane stops while the application in front is asked for.
    stops_on_front: Option<Arc<StopLane>>,
    /// This lane stops while the application's processes are looked for.
    stops_on_pids: Option<Arc<StopLane>>,
    /// How often they were.
    pids_asked: Cell<u32>,
    /// How often the application's windows were asked for.
    windows_asked: u32,
    /// The batches of children copied: the element, from which child and how many.
    copied: Vec<(AxNode, usize, usize)>,
    /// This lane stops while a batch of children is copied.
    stops_on_copy: Option<Arc<StopLane>>,
    /// A sheet of this node opens, first among the children, after the next batch.
    opens_on_copy: Option<AxNode>,
    /// The list is this long after the next batch.
    shrinks_on_copy: Option<usize>,
    /// A permission prompt comes up while the application in front is asked for.
    prompts_on_front: bool,
    pub(super) prompt_came: Cell<bool>,
}

fn info(role: &str, title: &str) -> AxInfo {
    AxInfo {
        role: role.into(),
        title: title.into(),
        enabled: true,
        ..AxInfo::default()
    }
}

impl FakeTree {
    /// One window, its frame also on screen, holding nothing yet. Node 1000 is the
    /// application.
    fn new() -> Self {
        let mut tree = Self {
            pids: vec![PID],
            front: vec![1],
            ..Self::default()
        };
        tree.nodes.insert(
            1000,
            Node {
                info: info("AXApplication", "Editor"),
                ..Node::default()
            },
        );
        tree.window(1, MAIN, bounds(100, 100, 600, 400), "Document");
        tree
    }

    fn window(&mut self, node: AxNode, id: &str, frame: Bounds, title: &str) {
        let mut i = info("AXWindow", title);
        i.frame = Some(frame);
        self.add(1000, node, i);
        self.windows.push(node);
        self.screen.push(ScreenWindow {
            id: WindowId::new(id).unwrap(),
            bounds: frame,
            title: Some(title.into()),
            listed: true,
        });
    }

    fn add(&mut self, parent: AxNode, node: AxNode, info: AxInfo) -> &mut Node {
        self.nodes.get_mut(&parent).unwrap().children.push(node);
        self.nodes.entry(node).or_insert(Node {
            info,
            parent: Some(parent),
            ..Node::default()
        })
    }

    fn button(&mut self, parent: AxNode, node: AxNode, title: &str) -> &mut Node {
        let n = self.add(parent, node, info("AXButton", title));
        n.press = true;
        n
    }

    fn field(&mut self, parent: AxNode, node: AxNode, label: &str, value: &str) -> &mut Node {
        let mut i = info("AXTextField", "");
        i.description = label.into();
        let n = self.add(parent, node, i);
        n.value = Some(AxValue::Text(value.into()));
        n.settable = true;
        n
    }

    /// The object is destroyed.
    fn destroy(&mut self, node: AxNode) {
        self.detach(node);
        self.nodes.remove(&node);
    }

    /// No longer shown by its parent, though it still answers.
    fn detach(&mut self, node: AxNode) {
        for n in self.nodes.values_mut() {
            n.children.retain(|&c| c != node);
        }
    }

    fn sheet_in_front(&mut self, parent: AxNode, node: AxNode) {
        self.add(parent, node, info("AXSheet", "Open"));
        let children = &mut self.nodes.get_mut(&parent).unwrap().children;
        children.rotate_right(1);
    }

    fn node(&self, node: AxNode) -> Result<&Node, AxFault> {
        self.nodes.get(&node).ok_or(AxFault::Gone)
    }
}

impl AxTree for FakeTree {
    fn pids(&self, app: &AppId) -> Vec<i32> {
        self.pids_asked.set(self.pids_asked.get() + 1);
        if let Some(lane) = &self.stops_on_pids {
            lane.stop();
        }
        if app.as_str() == APP || app.as_str() == BROWSER {
            self.pids.clone()
        } else {
            Vec::new()
        }
    }
    fn front_pids(&self) -> Vec<i32> {
        if let Some(lane) = &self.stops_on_front {
            lane.stop();
        }
        self.prompt_came.set(self.prompts_on_front);
        self.front.clone()
    }
    fn front_within(&self, pid: i32, _within: Duration) -> bool {
        self.recent.contains(&pid)
    }
    fn screen_windows(&self, _pid: i32) -> Option<Vec<ScreenWindow>> {
        Some(self.screen.clone())
    }
    fn windows(&mut self, _pid: i32) -> Result<Vec<AxNode>, AxFault> {
        self.windows_asked += 1;
        Ok(self.windows.clone())
    }
    fn foreign(&mut self, node: AxNode, _pid: i32) -> bool {
        self.foreign.contains(&node)
    }
    fn info(&mut self, node: AxNode) -> Result<AxInfo, AxFault> {
        self.infos_read += 1;
        if let Some((after, lane)) = &self.stops_after {
            if self.infos_read >= *after {
                lane.stop();
            }
        }
        Ok(self.node(node)?.info.clone())
    }
    fn value(&mut self, node: AxNode) -> Option<AxValue> {
        self.values_read.borrow_mut().push(node);
        if self.late_by.get() == 0 {
            if let Some((node, value)) = self.late.borrow_mut().take() {
                self.nodes.get_mut(&node).unwrap().value = Some(AxValue::Text(value));
            }
        } else {
            self.late_by.set(self.late_by.get() - 1);
        }
        self.node(node).ok()?.value.clone()
    }
    fn child_count(&mut self, node: AxNode) -> Result<usize, AxFault> {
        Ok(self.node(node)?.children.len())
    }
    fn children(
        &mut self,
        node: AxNode,
        from: usize,
        count: usize,
    ) -> Result<Vec<AxNode>, AxFault> {
        let all = &self.node(node)?.children;
        // As the system answers for a start past the end.
        if from >= all.len() {
            return Err(AxFault::NoAnswer);
        }
        let batch = all.iter().copied().skip(from).take(count).collect();
        self.copied.push((node, from, count));
        if let Some(lane) = &self.stops_on_copy {
            lane.stop();
        }
        if let Some(sheet) = self.opens_on_copy.take() {
            self.sheet_in_front(node, sheet);
        }
        if let Some(len) = self.shrinks_on_copy.take() {
            self.nodes.get_mut(&node).unwrap().children.truncate(len);
        }
        Ok(batch)
    }
    fn parent(&mut self, node: AxNode) -> Result<Option<AxNode>, AxFault> {
        Ok(self.node(node)?.parent)
    }
    fn can_press(&mut self, node: AxNode) -> bool {
        self.node(node).is_ok_and(|n| n.press)
    }
    fn can_set_value(&mut self, node: AxNode) -> bool {
        self.node(node).is_ok_and(|n| n.settable)
    }
    fn press(&mut self, node: AxNode) -> Result<(), AxFault> {
        self.pressed.push(node);
        self.effect_fault.map_or(Ok(()), Err)
    }
    fn set_value(&mut self, node: AxNode, value: &str) -> Result<(), AxFault> {
        self.set.push((node, value.into()));
        if self.late_by.get() > 0 {
            *self.late.borrow_mut() = Some((node, value.into()));
        } else if !self.ignores_values {
            self.nodes.get_mut(&node).unwrap().value = Some(AxValue::Text(value.into()));
        }
        self.effect_fault.map_or(Ok(()), Err)
    }
    fn retain(&mut self, _pids: &[i32], _keep: &HashSet<AxNode>) {}
}

fn bounds(x: i64, y: i64, width: u32, height: u32) -> Bounds {
    Bounds {
        x,
        y,
        width,
        height,
    }
}

fn app() -> AppId {
    AppId::new(APP).unwrap()
}

fn provider(tree: FakeTree) -> MacProvider<TestBackend> {
    let mut backend = TestBackend::new();
    backend.tree = Some(tree);
    // Their pointer is away from the application.
    backend.cursor = Some(OsPoint { x: 5.0, y: 5.0 });
    MacProvider::new(backend).own_processes(OwnProcesses::new(&[999]))
}

fn tree(p: &mut MacProvider<TestBackend>) -> &mut FakeTree {
    p.backend.tree.as_mut().unwrap()
}

fn query() -> ElementQuery {
    ElementQuery {
        window: None,
        role: None,
        name: None,
        limit: 100,
    }
}

fn find(p: &mut MacProvider<TestBackend>) -> FoundElements {
    p.find_elements(&app(), &query()).unwrap()
}

fn named(found: &FoundElements, name: &str) -> ElementNode {
    found
        .elements
        .iter()
        .find(|e| e.name == name)
        .unwrap_or_else(|| panic!("no element named {name}"))
        .clone()
}

/// Nothing an element action does goes through input, focus or the clipboard.
fn untouched(p: &MacProvider<TestBackend>) {
    let b = &p.backend;
    assert!(b.posted.is_empty(), "{:?}", b.posted);
    assert!(b.activated.is_empty() && b.raised.is_empty() && b.opened.is_empty());
    assert_eq!(b.clipboard, None);
}

#[test]
fn elements_are_listed_with_their_window_names_and_values() {
    let mut t = FakeTree::new();
    t.add(1, 2, info("AXGroup", ""));
    t.button(2, 3, "Save");
    t.field(2, 4, "Title", "Draft");
    let label = t.add(2, 5, info("AXStaticText", ""));
    label.value = Some(AxValue::Text("Saved".into()));
    let check = t.add(2, 6, info("AXCheckBox", "Wrap lines"));
    check.value = Some(AxValue::Number(1.0));
    check.press = true;
    let mut p = provider(t);
    let found = find(&mut p);
    let seen: Vec<(ElementRole, &str, Option<&str>)> = found
        .elements
        .iter()
        .map(|e| (e.role, e.name.as_str(), e.value.as_deref()))
        .collect();
    // In reading order; the unnamed group is left out.
    assert_eq!(
        seen,
        [
            (ElementRole::Window, "Document", None),
            (ElementRole::Button, "Save", None),
            (ElementRole::TextField, "Title", Some("Draft")),
            (ElementRole::Label, "", Some("Saved")),
            (ElementRole::Checkbox, "Wrap lines", Some("1")),
        ]
    );
    assert!(!found.truncated);
    assert!(found
        .elements
        .iter()
        .all(|e| e.window.as_str() == MAIN && e.enabled && !e.secure));
    assert!(named(&found, "Save").press);
    assert!(named(&found, "Title").set_value);
    assert!(!named(&found, "Title").press);
    untouched(&p);

    let only = p
        .find_elements(
            &app(),
            &ElementQuery {
                role: Some(ElementRole::Button),
                name: Some("sav".into()),
                ..query()
            },
        )
        .unwrap();
    assert_eq!(only.elements.len(), 1);
}

#[test]
fn a_secure_field_is_marked_and_its_value_never_read_or_set() {
    let mut t = FakeTree::new();
    let field = t.field(1, 2, "Password", "hunter2");
    field.info.subrole = "AXSecureTextField".into();
    field.press = true;
    // The field editor AppKit shows inside it while it is being typed in.
    let editor = t.add(2, 3, info("AXTextArea", ""));
    editor.value = Some(AxValue::Text("hunter2".into()));
    let protected = t.field(1, 4, "Card", "4111");
    protected.info.protected = true;
    let mut p = provider(t);
    let found = find(&mut p);
    for name in ["Password", "Card"] {
        let e = named(&found, name);
        assert!(e.secure && e.value.is_none() && !e.press && !e.set_value);
        assert_eq!(
            p.read_element(&app(), &e.handle).unwrap().value,
            None,
            "{name}"
        );
        assert_eq!(
            p.set_element_value(&app(), &e.handle, "x"),
            Err(ProviderError::SecureInput)
        );
        assert_eq!(
            p.press_element(&app(), &e.handle),
            Err(ProviderError::SecureInput)
        );
    }
    assert!(!found.elements.iter().any(|e| e.value.is_some()));
    let t = tree(&mut p);
    assert_eq!(*t.values_read.borrow(), Vec::<AxNode>::new());
    assert!(t.set.is_empty() && t.pressed.is_empty());
}

#[test]
fn nothing_inside_a_field_that_became_secure_is_read_under_an_old_handle() {
    let mut t = FakeTree::new();
    t.add(1, 2, info("AXGroup", "Vault"));
    let code = t.add(2, 3, info("AXStaticText", "Code"));
    code.value = Some(AxValue::Text("1234".into()));
    let mut p = provider(t);
    let code = named(&find(&mut p), "Code").handle;
    let t = tree(&mut p);
    t.nodes.get_mut(&2).unwrap().info.protected = true;
    t.values_read.borrow_mut().clear();
    assert_eq!(
        p.read_element(&app(), &code),
        Err(ProviderError::TargetGone)
    );
    assert!(tree(&mut p).values_read.borrow().is_empty());
}

#[test]
fn a_handle_names_one_object_and_never_what_took_its_place() {
    let mut t = FakeTree::new();
    t.button(1, 2, "Delete");
    t.button(1, 3, "Open");
    let mut p = provider(t);
    let found = find(&mut p);
    let delete = named(&found, "Delete");
    let open = named(&found, "Open");
    // The same objects keep their handles.
    assert_eq!(named(&find(&mut p), "Delete").handle, delete.handle);

    // Another button of the same name takes its place.
    let t = tree(&mut p);
    t.destroy(2);
    t.button(1, 9, "Delete");
    assert_eq!(
        p.read_element(&app(), &delete.handle),
        Err(ProviderError::TargetGone)
    );
    assert_eq!(
        p.press_element(&app(), &delete.handle),
        Err(ProviderError::TargetGone)
    );
    // No longer shown, though the object still answers.
    tree(&mut p).detach(3);
    assert_eq!(
        p.press_element(&app(), &open.handle),
        Err(ProviderError::TargetGone)
    );
    assert!(tree(&mut p).pressed.is_empty());
}

#[test]
fn an_object_reused_for_another_row_is_gone_under_its_old_handle() {
    let mut t = FakeTree::new();
    t.add(1, 2, info("AXTable", "Files"));
    t.add(2, 3, info("AXRow", ""));
    let text = t.add(3, 4, info("AXStaticText", ""));
    text.value = Some(AxValue::Text("report.txt".into()));
    t.button(3, 5, "Delete");
    let mut p = provider(t);
    let old = named(&find(&mut p), "Delete");
    assert!(p.read_element(&app(), &old.handle).is_ok());

    // The table reuses the row's views for another file.
    tree(&mut p).nodes.get_mut(&4).unwrap().value = Some(AxValue::Text("thesis.txt".into()));
    assert_eq!(
        p.press_element(&app(), &old.handle),
        Err(ProviderError::TargetGone)
    );
    let new = named(&find(&mut p), "Delete");
    assert_ne!(new.handle, old.handle);
    assert_eq!(
        p.press_element(&app(), &old.handle),
        Err(ProviderError::TargetGone)
    );
    p.press_element(&app(), &new.handle).unwrap();
    assert_eq!(tree(&mut p).pressed, [5]);
}

#[test]
fn nothing_behind_a_sheet_is_acted_on() {
    let mut t = FakeTree::new();
    t.button(1, 2, "Save");
    t.field(1, 3, "Title", "Draft");
    let mut p = provider(t);
    let before = find(&mut p);
    let save = named(&before, "Save");
    let title = named(&before, "Title");

    let t = tree(&mut p);
    t.add(1, 10, info("AXSheet", "Replace?"));
    t.button(10, 11, "Replace");
    let found = find(&mut p);
    assert!(!named(&found, "Save").enabled);
    assert!(!named(&found, "Document").enabled);
    assert!(named(&found, "Replace").enabled);
    assert!(!p.read_element(&app(), &save.handle).unwrap().enabled);
    assert_eq!(
        p.press_element(&app(), &save.handle),
        Err(ProviderError::TargetGone)
    );
    assert_eq!(
        p.set_element_value(&app(), &title.handle, "x"),
        Err(ProviderError::TargetGone)
    );
    p.press_element(&app(), &named(&found, "Replace").handle)
        .unwrap();

    tree(&mut p).destroy(10);
    p.press_element(&app(), &save.handle).unwrap();
    assert_eq!(tree(&mut p).pressed, [11, 2]);
    assert!(tree(&mut p).set.is_empty());
    untouched(&p);
}

#[test]
fn a_modal_window_blocks_every_other_window() {
    let mut t = FakeTree::new();
    t.button(1, 2, "Save");
    let mut p = provider(t);
    let save = named(&find(&mut p), "Save");

    let t = tree(&mut p);
    t.window(20, SECOND, bounds(200, 200, 300, 200), "Preferences");
    t.nodes.get_mut(&20).unwrap().info.modal = true;
    t.button(20, 21, "Close");
    assert_eq!(
        p.press_element(&app(), &save.handle),
        Err(ProviderError::TargetGone)
    );
    let found = find(&mut p);
    assert!(!named(&found, "Save").enabled);
    assert!(named(&found, "Close").enabled);

    // A modal panel `windows.list` does not report still blocks the rest.
    tree(&mut p).screen[1].listed = false;
    let found = find(&mut p);
    assert!(!named(&found, "Save").enabled);
    assert!(found.elements.iter().all(|e| e.name != "Close"));
    assert!(tree(&mut p).pressed.is_empty());
}

#[test]
fn a_modal_child_that_is_not_a_sheet_blocks_its_siblings() {
    let mut t = FakeTree::new();
    t.add(1, 2, info("AXWebArea", "Page"));
    t.button(2, 3, "Buy");
    let dialog = t.add(2, 4, info("AXGroup", "Confirm"));
    dialog.info.modal = true;
    t.button(4, 5, "OK");
    let mut p = provider(t);
    let found = find(&mut p);
    assert!(!named(&found, "Buy").enabled);
    assert!(named(&found, "OK").enabled);
}

/// A web page in the window: a button and a field inside the page's body, and a button of
/// the application's own beside the page.
fn web_page() -> FakeTree {
    let mut t = FakeTree::new();
    t.button(1, 2, "Save");
    t.add(1, 3, info("AXWebArea", "Shop"));
    t.add(3, 4, info("AXGroup", "body"));
    t.button(4, 5, "Buy");
    t.field(4, 6, "Note", "");
    t
}

/// A dialog inside a wrapper of its own, the usual place a page puts one: it shares no
/// parent with what it covers.
fn dialog_in_a_wrapper(t: &mut FakeTree, subrole: &str, modal: bool) {
    t.add(3, 7, info("AXGroup", "portal"));
    let dialog = t.add(7, 8, info("AXGroup", "Sure?"));
    dialog.info.subrole = subrole.into();
    dialog.info.modal = modal;
    t.button(8, 9, "OK");
}

#[test]
fn a_page_s_own_dialog_blocks_the_whole_page_and_only_the_page() {
    // Modal as it says; or a dialog, whatever it says: a browser answers that one the
    // page marks modal is not.
    for (subrole, modal) in [
        ("", true),
        ("AXApplicationDialog", false),
        ("AXApplicationAlertDialog", false),
    ] {
        let mut p = provider(web_page());
        let found = find(&mut p);
        let (buy, note) = (named(&found, "Buy"), named(&found, "Note"));
        assert!(buy.enabled);

        dialog_in_a_wrapper(tree(&mut p), subrole, modal);
        let found = find(&mut p);
        assert!(!named(&found, "Buy").enabled, "{subrole}");
        assert!(named(&found, "OK").enabled, "{subrole}");
        assert!(named(&found, "Save").enabled, "{subrole}");
        assert_eq!(
            p.press_element(&app(), &buy.handle),
            Err(ProviderError::TargetGone)
        );
        assert_eq!(
            p.set_element_value(&app(), &note.handle, "x"),
            Err(ProviderError::TargetGone)
        );
        assert!(tree(&mut p).pressed.is_empty() && tree(&mut p).set.is_empty());
    }

    // Anything else in a wrapper of its own blocks nothing.
    let mut t = web_page();
    dialog_in_a_wrapper(&mut t, "AXApplicationGroup", false);
    let mut p = provider(t);
    let buy = named(&find(&mut p), "Buy");
    p.press_element(&app(), &buy.handle).unwrap();
}

#[test]
fn a_web_page_that_cannot_be_read_in_full_offers_nothing_to_act_on() {
    type Break = fn(&mut FakeTree);
    let cases: [(&str, Break); 3] = [
        ("a part does not answer", |t| {
            t.nodes.get_mut(&4).unwrap().children.push(999);
        }),
        ("more parts than are read", |t| {
            for i in 0..(elements::MAX_CHILDREN as AxNode) {
                t.add(4, 100 + i, info("AXStaticText", "item"));
            }
        }),
        ("still loading", |t| {
            t.nodes.get_mut(&3).unwrap().info.busy = true;
        }),
    ];
    for (name, break_page) in cases {
        let mut p = provider(web_page());
        let buy = named(&find(&mut p), "Buy");
        break_page(tree(&mut p));
        let found = find(&mut p);
        assert!(!named(&found, "Buy").enabled, "{name}");
        assert!(named(&found, "Save").enabled, "{name}");
        assert_eq!(
            p.press_element(&app(), &buy.handle),
            Err(ProviderError::TargetGone),
            "{name}"
        );
        assert!(tree(&mut p).pressed.is_empty(), "{name}");
    }
}

#[test]
fn a_press_that_would_open_a_menu_change_space_or_leave_the_application_is_not_offered() {
    let mut t = FakeTree::new();
    for (node, role, subrole) in [
        (2, "AXPopUpButton", ""),
        (3, "AXMenuButton", ""),
        (4, "AXComboBox", ""),
        (5, "AXButton", "AXFullScreenButton"),
        (6, "AXButton", "AXZoomButton"),
        (7, "AXLink", ""),
    ] {
        let mut i = info(role, &format!("e{node}"));
        i.subrole = subrole.into();
        i.url_scheme = "https".into();
        t.add(1, node, i).press = true;
    }
    t.add(1, 8, info("AXWebArea", "Page"));
    for (node, scheme) in [(9, "https"), (10, "mailto"), (11, "zoommtg")] {
        let mut i = info("AXLink", &format!("e{node}"));
        i.url_scheme = scheme.into();
        t.add(8, node, i).press = true;
    }
    let mut p = provider(t);
    let browser = AppId::new(BROWSER).unwrap();
    let found = p.find_elements(&browser, &query()).unwrap();
    let pressable: Vec<&str> = found
        .elements
        .iter()
        .filter(|e| e.press)
        .map(|e| e.name.as_str())
        .collect();
    assert_eq!(pressable, ["e9"]);
    for node in [2, 5, 7, 10] {
        let e = named(&found, &format!("e{node}"));
        assert_eq!(
            p.press_element(&browser, &e.handle),
            Err(ProviderError::UnsupportedAction)
        );
    }
    assert!(tree(&mut p).pressed.is_empty());

    // In any other application a web link would open the browser in front of the person.
    assert!(!named(&find(&mut p), "e9").press);
}

#[test]
fn an_effect_is_reported_as_unknown_unless_it_is_seen_to_have_happened() {
    let mut t = FakeTree::new();
    t.button(1, 2, "Save");
    t.field(1, 3, "Title", "Draft");
    let mut p = provider(t);
    let found = find(&mut p);
    let save = named(&found, "Save").handle;
    let title = named(&found, "Title").handle;

    p.set_element_value(&app(), &title, "Ti\u{1ebf}ng Vi\u{1ec7}t")
        .unwrap();
    assert_eq!(
        p.read_element(&app(), &title).unwrap().value.as_deref(),
        Some("Ti\u{1ebf}ng Vi\u{1ec7}t")
    );
    // Applied a moment after the call returned. The reads before the call use two.
    tree(&mut p).late_by.set(5);
    p.set_element_value(&app(), &title, "later").unwrap();
    // Accepted, and the old value kept.
    tree(&mut p).ignores_values = true;
    assert_eq!(
        p.set_element_value(&app(), &title, "other"),
        Err(ProviderError::FailedAfterStart)
    );
    for (fault, error) in [
        (AxFault::NoAnswer, ProviderError::FailedAfterStart),
        (AxFault::Gone, ProviderError::TargetGone),
        (AxFault::Unsupported, ProviderError::UnsupportedAction),
    ] {
        tree(&mut p).effect_fault = Some(fault);
        assert_eq!(p.press_element(&app(), &save), Err(error));
    }
}

#[test]
fn the_command_after_a_press_or_a_new_value_sees_the_password_field_it_moved_to() {
    for value in [false, true] {
        for fault in [None, Some(AxFault::NoAnswer)] {
            let mut t = FakeTree::new();
            t.button(1, 2, "Save");
            t.field(1, 3, "Title", "Draft");
            let mut p = provider(t);
            let found = find(&mut p);
            tree(&mut p).effect_fault = fault;
            // What the change opens turns secure keyboard entry on a moment later.
            p.backend.secure_from = Some(p.backend.slept + 100);
            let result = if value {
                p.set_element_value(&app(), &named(&found, "Title").handle, "x")
            } else {
                p.press_element(&app(), &named(&found, "Save").handle)
            };
            assert_eq!(
                result,
                fault.map_or(Ok(()), |_| Err(ProviderError::FailedAfterStart))
            );
            let text = DesktopAction::TypeText {
                text: "secret".into(),
            };
            assert_eq!(
                p.preflight(&text),
                Err(ProviderError::SecureInput),
                "{value} {fault:?}"
            );
        }
    }
}

#[test]
fn a_search_is_bounded_and_says_when_it_left_elements_out() {
    let mut t = FakeTree::new();
    for i in 0..(elements::MAX_CHILDREN as AxNode + 5) {
        t.button(1, 100 + i, "b");
    }
    // A cycle back to the window.
    t.nodes.get_mut(&100).unwrap().children.push(1);
    let mut p = provider(t);
    let found = p
        .find_elements(
            &app(),
            &ElementQuery {
                limit: 3,
                ..query()
            },
        )
        .unwrap();
    assert_eq!(found.elements.len(), 3);
    assert!(found.truncated);
    let found = p
        .find_elements(
            &app(),
            &ElementQuery {
                name: Some("nothing".into()),
                ..query()
            },
        )
        .unwrap();
    assert!(found.elements.is_empty() && found.truncated);
}

#[test]
fn only_windows_that_can_be_named_are_searched() {
    let mut t = FakeTree::new();
    t.button(1, 2, "Save");
    // Minimised: published, not on screen.
    let mut minimised = info("AXWindow", "Old");
    minimised.frame = Some(bounds(0, 0, 10, 10));
    t.add(1000, 30, minimised);
    t.windows.push(30);
    t.button(30, 31, "Hidden");
    let mut p = provider(t);
    let found = find(&mut p);
    assert!(found.elements.iter().all(|e| e.name != "Hidden"));
    // Two windows that cannot be told apart.
    let t = tree(&mut p);
    let mut twin = info("AXWindow", "Document");
    twin.frame = Some(bounds(100, 100, 600, 400));
    t.add(1000, 40, twin);
    t.windows.push(40);
    assert!(find(&mut p).elements.is_empty());
    assert_eq!(
        p.find_elements(
            &app(),
            &ElementQuery {
                window: Some(WindowId::new(MAIN).unwrap()),
                ..query()
            }
        ),
        Err(ProviderError::TargetGone)
    );
}

#[test]
fn every_element_call_refuses_where_an_application_may_not_be_read() {
    let mut t = FakeTree::new();
    t.button(1, 2, "Save");
    let mut p = provider(t);
    let save = named(&find(&mut p), "Save").handle;
    type Set = fn(&mut TestBackend, bool);
    let cases: [(Set, ProviderError); 4] = [
        (|b, on| b.locked = on, ProviderError::ScreenLocked),
        (|b, on| b.prompt = on, ProviderError::PermissionPrompt),
        (
            |b, on| b.accessibility = !on,
            ProviderError::OsPermissionMissing(Permission::Accessibility),
        ),
        (
            |b, on| b.main_thread = on,
            ProviderError::UnsupportedEnvironment,
        ),
    ];
    for (set, error) in cases {
        set(&mut p.backend, true);
        assert_eq!(p.preflight_elements(&app()), Err(error.clone()));
        assert_eq!(p.find_elements(&app(), &query()), Err(error.clone()));
        assert_eq!(p.press_element(&app(), &save), Err(error));
        set(&mut p.backend, false);
    }
    // Dewee Desktop, and the system process that shows its prompts.
    tree(&mut p).pids = vec![PID, 999];
    assert_eq!(
        p.press_element(&app(), &save),
        Err(ProviderError::OwnWindow)
    );
    let alerts = AppId::new("com.apple.UserNotificationCenter").unwrap();
    assert_eq!(p.preflight_elements(&alerts), Err(ProviderError::OwnWindow));
    // Not running, and a handle used under another application.
    tree(&mut p).pids = Vec::new();
    assert_eq!(p.preflight_elements(&app()), Err(ProviderError::TargetGone));
    assert!(tree(&mut p).pressed.is_empty());
}

#[test]
fn a_stop_ends_a_search_and_keeps_a_press_from_starting() {
    let mut t = FakeTree::new();
    t.button(1, 2, "Save");
    let lane = Arc::new(StopLane::new());
    let mut p = provider(t).interrupt_on(Arc::clone(&lane));
    let save = named(&find(&mut p), "Save").handle;
    lane.stop();
    let found = find(&mut p);
    assert!(found.elements.is_empty() && found.truncated);
    assert_eq!(
        p.press_element(&app(), &save),
        Err(ProviderError::TargetGone)
    );
    assert!(tree(&mut p).pressed.is_empty());
}

#[test]
fn a_stop_while_the_application_is_found_is_followed_by_no_question_about_its_windows() {
    let mut t = FakeTree::new();
    t.button(1, 2, "Save");
    let lane = Arc::new(StopLane::new());
    let mut p = provider(t).interrupt_on(Arc::clone(&lane));
    let save = named(&find(&mut p), "Save").handle;
    let asked = tree(&mut p).windows_asked;
    let read = tree(&mut p).infos_read;
    tree(&mut p).stops_on_pids = Some(lane);
    let found = find(&mut p);
    assert!(found.elements.is_empty() && found.truncated);
    assert_eq!(
        p.press_element(&app(), &save),
        Err(ProviderError::TargetGone)
    );
    assert_eq!(tree(&mut p).windows_asked, asked);
    assert_eq!(tree(&mut p).infos_read, read);
}

#[test]
fn a_stop_is_seen_between_the_children_of_one_element() {
    let mut t = FakeTree::new();
    for i in 0..300 {
        t.button(1, 100 + i, "b");
    }
    let lane = Arc::new(StopLane::new());
    t.stops_after = Some((20, Arc::clone(&lane)));
    let mut p = provider(t).interrupt_on(lane);
    assert!(find(&mut p).truncated);
    // Not the three hundred: the one that was being read, at most.
    assert!(tree(&mut p).infos_read <= 21, "{}", tree(&mut p).infos_read);
}

#[test]
fn the_person_comes_first() {
    let mut t = FakeTree::new();
    t.front = vec![1];
    let mut p = provider(t);
    // In the background, the person idle: the fake watch says 1.5 s, under the two that count.
    p.backend.cursor = Some(OsPoint { x: 5.0, y: 5.0 });
    assert!(!p.person_using(&app()));
    // Their pointer is on the window while they use the mouse.
    p.backend.cursor = Some(OsPoint { x: 150.0, y: 150.0 });
    assert!(p.person_using(&app()));
    p.backend.cursor = Some(OsPoint { x: 5.0, y: 5.0 });
    tree(&mut p).front = vec![PID];
    assert!(p.person_using(&app()));
    tree(&mut p).front = vec![1];
    tree(&mut p).recent = vec![PID];
    assert!(p.person_using(&app()));
    tree(&mut p).recent = Vec::new();
    assert!(!p.person_using(&app()));
    // Whatever cannot be told counts as the person.
    tree(&mut p).front = Vec::new();
    assert!(p.person_using(&app()));
    tree(&mut p).front = vec![1];
    p.backend.cursor = None;
    assert!(p.person_using(&app()));
    p.backend.cursor = Some(OsPoint { x: 5.0, y: 5.0 });
    p.backend.watch_ends_after = Some(0);
    assert!(p.person_using(&app()));
    assert_eq!(p.backend.takeover_support(), TakeoverSupport::Reliable);
}

#[test]
fn background_support_says_what_is_missing() {
    let mut p = provider(FakeTree::new());
    // Where one window cannot be captured alone, no picture is offered.
    let support = p.background_support();
    assert_eq!(
        support.actions,
        [
            "elements.find",
            "elements.read",
            "elements.press",
            "elements.set_value"
        ]
    );
    p.backend.pictures = true;
    // Nor does a missing Screen Recording permission take the other actions away.
    p.backend.no_screen_recording = true;
    let support = p.background_support();
    assert_eq!(support.actions, ElementAction::NAMES);
    assert_eq!(support.os_version.as_deref(), Some("15.0"));
    p.backend.accessibility = false;
    let support = p.background_support();
    assert!(support.actions.is_empty());
    assert_eq!(support.reason, Some(BackgroundReason::PermissionMissing));
    let none = MacProvider::new(TestBackend::new()).background_support();
    assert_eq!(none.reason, Some(BackgroundReason::NotImplemented));
}

#[test]
fn another_program_s_view_inside_the_application_is_neither_listed_nor_acted_on() {
    let mut t = FakeTree::new();
    t.button(1, 2, "Save");
    // The system's file panel, shown as a sheet by another process.
    t.add(1, 3, info("AXSheet", "Open"));
    t.button(3, 4, "Grant access");
    let mut p = provider(t);
    let save = named(&find(&mut p), "Save");
    let grant = named(&find(&mut p), "Grant access");
    tree(&mut p).foreign = HashSet::from([3, 4]);
    let found = find(&mut p);
    assert!(!found
        .elements
        .iter()
        .any(|e| e.name == "Open" || e.name == "Grant access"));
    // What lies behind it is still blocked.
    assert!(!named(&found, "Save").enabled);
    assert_eq!(
        p.press_element(&app(), &grant.handle),
        Err(ProviderError::TargetGone)
    );
    assert_eq!(
        p.press_element(&app(), &save.handle),
        Err(ProviderError::TargetGone)
    );
    assert!(tree(&mut p).pressed.is_empty());
}

#[test]
fn only_a_bundled_helper_or_web_content_is_part_of_the_application() {
    use crate::ax::part_of;
    let app = "/Applications/Editor.app/Contents/MacOS/Editor";
    assert!(part_of(
        app,
        "/Applications/Editor.app/Contents/Frameworks/Helper"
    ));
    assert!(part_of(
        app,
        "/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent"
    ));
    assert!(!part_of(
        app,
        "/System/Library/Frameworks/AppKit.framework/Versions/C/XPCServices/com.apple.appkit.xpc.openAndSavePanelService.xpc/Contents/MacOS/com.apple.appkit.xpc.openAndSavePanelService"
    ));
    assert!(!part_of(app, "/Applications/Mail.app/Contents/MacOS/Mail"));
    assert!(!part_of("/usr/local/bin/tool", "/usr/local/bin/other"));
}

#[test]
fn a_password_field_stays_one_after_its_text_is_revealed() {
    let mut t = FakeTree::new();
    let field = t.field(1, 2, "Password", "hunter2");
    field.info.subrole = "AXSecureTextField".into();
    let mut p = provider(t);
    let old = named(&find(&mut p), "Password").handle;
    // A "show password" control turns it into a plain field, the same object.
    tree(&mut p).nodes.get_mut(&2).unwrap().info.subrole.clear();
    let shown = named(&find(&mut p), "Password");
    assert!(shown.secure && shown.value.is_none() && !shown.set_value);
    assert_eq!(
        p.set_element_value(&app(), &shown.handle, "x"),
        Err(ProviderError::SecureInput)
    );
    assert_eq!(
        p.read_element(&app(), &old).map(|e| e.value),
        Err(ProviderError::TargetGone)
    );
    assert!(tree(&mut p).values_read.borrow().is_empty());
}

#[test]
fn the_person_arriving_while_the_element_is_read_keeps_it_untouched() {
    let mut t = FakeTree::new();
    t.button(1, 2, "Save");
    t.field(1, 3, "Title", "Draft");
    let mut p = provider(t);
    let found = find(&mut p);
    tree(&mut p).front = vec![PID];
    assert_eq!(
        p.press_element(&app(), &named(&found, "Save").handle),
        Err(ProviderError::OwnWindow)
    );
    assert_eq!(
        p.set_element_value(&app(), &named(&found, "Title").handle, "x"),
        Err(ProviderError::OwnWindow)
    );
    assert!(tree(&mut p).pressed.is_empty() && tree(&mut p).set.is_empty());
}

#[test]
fn a_stop_while_the_person_is_looked_for_keeps_the_element_untouched() {
    let mut t = FakeTree::new();
    t.button(1, 2, "Save");
    t.field(1, 3, "Title", "Draft");
    let lane = Arc::new(StopLane::new());
    let mut p = provider(t).interrupt_on(Arc::clone(&lane));
    let found = find(&mut p);
    tree(&mut p).stops_on_front = Some(Arc::clone(&lane));
    assert_eq!(
        p.press_element(&app(), &named(&found, "Save").handle),
        Err(ProviderError::TargetGone)
    );
    assert!(tree(&mut p).pressed.is_empty() && tree(&mut p).set.is_empty());
}

#[test]
fn a_stop_while_the_person_is_looked_for_keeps_the_value() {
    let mut t = FakeTree::new();
    t.field(1, 2, "Title", "Draft");
    let lane = Arc::new(StopLane::new());
    let mut p = provider(t).interrupt_on(Arc::clone(&lane));
    let found = find(&mut p);
    tree(&mut p).stops_on_front = Some(lane);
    assert_eq!(
        p.set_element_value(&app(), &named(&found, "Title").handle, "x"),
        Err(ProviderError::TargetGone)
    );
    assert!(tree(&mut p).set.is_empty());
}

#[test]
fn an_element_call_looks_for_the_application_once() {
    let mut t = FakeTree::new();
    t.button(1, 2, "Save");
    let mut p = provider(t);
    p.preflight_elements(&app()).unwrap();
    // The one look, and no separate question for the process id.
    assert_eq!(tree(&mut p).pids_asked.get(), 1);
}

/// A window with `n` buttons, nodes 100 and up, named by their number.
fn long_list(n: usize) -> FakeTree {
    let mut t = FakeTree::new();
    for i in 0..n as AxNode {
        t.button(1, 100 + i, &format!("b{i}"));
    }
    t
}

#[test]
fn a_long_list_of_children_is_copied_in_bounded_batches() {
    let mut p = provider(long_list(120));
    let found = p
        .find_elements(
            &app(),
            &ElementQuery {
                name: Some("b119".into()),
                ..query()
            },
        )
        .unwrap();
    assert_eq!(found.elements.len(), 1);
    assert!(found.elements[0].enabled && !found.truncated);
    let of_window: Vec<(usize, usize)> = tree(&mut p)
        .copied
        .iter()
        .filter(|c| c.0 == 1)
        .map(|c| (c.1, c.2))
        .collect();
    let batch = elements::CHILD_BATCH;
    assert_eq!(
        of_window,
        [(0, batch), (batch, batch), (2 * batch, 120 - 2 * batch)]
    );
}

#[test]
fn a_stop_ends_the_copying_of_children_between_two_batches() {
    let lane = Arc::new(StopLane::new());
    let mut p = provider(long_list(120)).interrupt_on(Arc::clone(&lane));
    tree(&mut p).stops_on_copy = Some(lane);
    let found = find(&mut p);
    assert!(found.truncated && found.elements.is_empty());
    assert_eq!(tree(&mut p).copied, [(1, 0, elements::CHILD_BATCH)]);
}

#[test]
fn a_sheet_that_opens_between_two_batches_leaves_nothing_pressable() {
    let mut p = provider(long_list(120));
    let last = named(&find(&mut p), "b98").handle;
    // It goes in front of the list, so none of the later batches holds it.
    tree(&mut p).opens_on_copy = Some(3_000);
    let found = find(&mut p);
    assert!(found.truncated);
    assert!(!named(&found, "b0").enabled);
    tree(&mut p).destroy(3_000);
    tree(&mut p).opens_on_copy = Some(3_000);
    assert_eq!(
        p.press_element(&app(), &last),
        Err(ProviderError::TargetGone)
    );
    assert!(tree(&mut p).pressed.is_empty());
}

#[test]
fn a_list_that_shrinks_between_two_batches_keeps_what_was_copied_as_incomplete() {
    let mut p = provider(long_list(120));
    tree(&mut p).shrinks_on_copy = Some(10);
    let found = find(&mut p);
    assert!(found.truncated);
    // A sheet could have been among those passed over.
    assert!(!named(&found, "b0").enabled);
}

#[test]
fn a_prompt_that_comes_up_while_the_element_is_read_keeps_it_untouched() {
    let mut t = FakeTree::new();
    t.button(1, 2, "Save");
    let mut p = provider(t);
    let save = named(&find(&mut p), "Save").handle;
    tree(&mut p).prompts_on_front = true;
    assert_eq!(
        p.press_element(&app(), &save),
        Err(ProviderError::PermissionPrompt)
    );
    assert!(tree(&mut p).pressed.is_empty());
}

/// A password field, shown as one or with its text revealed, and a button.
fn vault(secure: bool) -> FakeTree {
    let mut t = FakeTree::new();
    let field = t.field(1, 2, "Password", "hunter2");
    if secure {
        field.info.subrole = "AXSecureTextField".into();
    }
    t.button(1, 3, "Save");
    t
}

#[test]
fn element_lanes_share_the_handles_and_the_password_fields() {
    let mut p = provider(vault(true));
    p.backend.lane_tree = Some(|| vault(false));
    assert!(p.element_lanes().is_none(), "none are offered as it ships");
    let mut p = p.element_lane_count(2);
    let lanes = p.element_lanes().unwrap();
    assert_eq!(lanes.count, 2);
    let found = find(&mut p);
    let save = named(&found, "Save");
    assert!(named(&found, "Password").secure);
    let lane = Arc::new(StopLane::new());
    let mut other = (lanes.factory)(Arc::clone(&lane)).unwrap();
    // A handle one of them handed out names the same element on another.
    other.press_element(&app(), &save.handle).unwrap();
    // A field seen as a password field stays one, also once its text is revealed.
    let listed = other.find_elements(&app(), &query()).unwrap();
    let shown = named(&listed, "Password");
    assert!(shown.secure && shown.value.is_none() && !shown.set_value);
    assert_eq!(
        other.set_element_value(&app(), &shown.handle, "x"),
        Err(ProviderError::SecureInput)
    );
    // And the lane's own stop ends what it does.
    lane.stop();
    assert!(other.press_element(&app(), &save.handle).is_err());
}

#[test]
fn an_application_is_named_by_its_id_and_its_process() {
    let p = provider(FakeTree::new());
    let running = AppId::new("dev.dewee.fixture").unwrap();
    assert_eq!(
        p.app_identity(&running),
        Some(vec![
            "app:dev.dewee.fixture".to_owned(),
            "pid:101".to_owned()
        ])
    );
    assert_eq!(p.app_identity(&app()), None);
}

/// The editor with two windows on screen, `MAIN` and "71", and pictures possible.
fn pictured() -> MacProvider<TestBackend> {
    let mut p = provider(FakeTree::new());
    p.backend.pictures = true;
    p.backend.show(APP, PID, &[MAIN, "71"]);
    p
}

#[test]
fn a_picture_is_of_one_window_of_the_application_from_its_own_content() {
    let mut p = pictured();
    let main = WindowId::new(MAIN).unwrap();
    let bound = p.bind_window(&app(), &main).unwrap();
    assert_eq!((bound.pid, bound.handle), (303, 70));
    let picture = p
        .picture_window(&app(), &bound, Some(200), ImageFormat::Png, 80)
        .unwrap();
    assert_eq!((picture.width, picture.height), (200, 150));
    assert_eq!(picture.data, [1, 2, 3]);
    assert_eq!(p.backend.pictured.len(), 1);
    assert_eq!(
        p.backend.pictured[0].source,
        crate::backend::CaptureSource::Window(70)
    );
    // Nothing of the person's was touched.
    assert!(p.backend.posted.is_empty());
}

#[test]
fn a_picture_is_refused_of_anything_but_a_live_window_of_the_application() {
    let main = WindowId::new(MAIN).unwrap();
    let missing = ProviderError::OsPermissionMissing(Permission::ScreenRecording);
    for (set, error) in [
        (
            (|b: &mut TestBackend| b.pictures = false) as fn(&mut TestBackend),
            ProviderError::UnsupportedEnvironment,
        ),
        (|b| b.locked = true, ProviderError::ScreenLocked),
        (|b| b.prompt = true, ProviderError::PermissionPrompt),
        (|b| b.no_screen_recording = true, missing),
    ] {
        let mut p = pictured();
        set(&mut p.backend);
        assert_eq!(p.bind_window(&app(), &main), Err(error));
    }

    let mut p = pictured();
    // Another application's window, and one that is not on screen.
    for other in ["20", "99"] {
        assert_eq!(
            p.bind_window(&app(), &WindowId::new(other).unwrap()),
            Err(ProviderError::TargetGone)
        );
    }
    // The pid was used again by the time the picture is taken.
    let bound = p.bind_window(&app(), &main).unwrap();
    p.backend.restarted = 1;
    assert_eq!(
        p.picture_window(&app(), &bound, None, ImageFormat::Png, 80),
        Err(ProviderError::TargetGone)
    );
    assert!(p.backend.pictured.is_empty());

    // A window that draws nothing is the backend's to refuse.
    let mut p = pictured();
    p.backend.picture_error = Some(ProviderError::TargetGone);
    let bound = p.bind_window(&app(), &main).unwrap();
    assert_eq!(
        p.picture_window(&app(), &bound, None, ImageFormat::Png, 80),
        Err(ProviderError::TargetGone)
    );

    // Dewee's own processes are never pictured.
    let mut p = pictured().own_processes(OwnProcesses::new(&[PID]));
    assert_eq!(p.bind_window(&app(), &main), Err(ProviderError::OwnWindow));
}
