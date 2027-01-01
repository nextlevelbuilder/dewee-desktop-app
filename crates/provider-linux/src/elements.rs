//! The rules of the background element actions over an [`Accessibility`] bus: which objects
//! belong to the granted application, what a modal dialog blocks, what counts as a password
//! field, and which actions an element takes without the focus, the pointer or the keyboard.
//! Nothing here calls the OS.

use crate::accessibility::{A11yError, Accessibility, NodeInfo, ObjectRef};
use crate::ids::ProcessKey;
use dewee_desktop_control::{
    AppId, ElementHandle, ElementNode, ElementQuery, ElementRole, FoundElements, ProviderError,
    WindowId,
};
use dewee_provider_shared::OwnProcesses;
use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet, VecDeque};
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// The most objects one walk of an application reads.
pub(crate) const MAX_NODES: usize = 4_000;
/// The most children of one object a walk reads: a spreadsheet publishes millions.
pub(crate) const MAX_CHILDREN: usize = 500;
/// The deepest a walk goes; a tree that loops ends here.
const MAX_DEPTH: usize = 60;
/// The longest one walk takes.
const WALK_TIME: Duration = Duration::from_secs(3);
/// The most password fields remembered as such.
const MAX_REMEMBERED_SECURE: usize = 512;
/// The longest value read, one more than a result shows, so a cut one says so.
const MAX_VALUE_READ: usize = dewee_device_protocol::MAX_ELEMENT_VALUE_CHARS + 1;
/// Web browsers, by the ids their processes get. Only there is a web link pressed: in any
/// other application a link opens the default browser in front of the person, with their
/// signed-in sessions.
const BROWSERS: [&str; 30] = [
    "firefox",
    "firefox-bin",
    "firefox-esr",
    "firefox_firefox",
    "org.mozilla.firefox",
    "librewolf",
    "io.gitlab.librewolf-community",
    "chrome",
    "google-chrome",
    "google-chrome-stable",
    "com.google.Chrome",
    "chromium",
    "chromium-browser",
    "chromium_chromium",
    "org.chromium.Chromium",
    "brave",
    "brave-browser",
    "com.brave.Browser",
    "msedge",
    "microsoft-edge",
    "com.microsoft.Edge",
    "vivaldi",
    "vivaldi-bin",
    "vivaldi-stable",
    "opera",
    "com.opera.Opera",
    "epiphany",
    "org.gnome.Epiphany",
    "falkon",
    "org.kde.falkon",
];
/// Actions that press an element. Others (focus, show a menu, expand, edit) are not used.
const PRESS_ACTIONS: [&str; 5] = ["click", "press", "activate", "toggle", "jump"];

// `AtspiRole` numbers.
pub(crate) mod role {
    pub const CHECK_BOX: u32 = 7;
    pub const CHECK_MENU_ITEM: u32 = 8;
    pub const COLOR_CHOOSER: u32 = 9;
    pub const COMBO_BOX: u32 = 11;
    pub const DATE_EDITOR: u32 = 12;
    pub const DIAL: u32 = 15;
    pub const DIALOG: u32 = 16;
    pub const FILE_CHOOSER: u32 = 19;
    pub const FILLER: u32 = 20;
    pub const FONT_CHOOSER: u32 = 22;
    pub const FRAME: u32 = 23;
    pub const LABEL: u32 = 29;
    pub const LIST: u32 = 31;
    pub const LIST_ITEM: u32 = 32;
    pub const MENU: u32 = 33;
    pub const MENU_BAR: u32 = 34;
    pub const MENU_ITEM: u32 = 35;
    pub const OPTION_PANE: u32 = 36;
    pub const PAGE_TAB: u32 = 37;
    pub const PAGE_TAB_LIST: u32 = 38;
    pub const PANEL: u32 = 39;
    pub const PASSWORD_TEXT: u32 = 40;
    pub const POPUP_MENU: u32 = 41;
    pub const PUSH_BUTTON: u32 = 43;
    pub const RADIO_BUTTON: u32 = 44;
    pub const RADIO_MENU_ITEM: u32 = 45;
    pub const ROOT_PANE: u32 = 46;
    pub const SCROLL_PANE: u32 = 49;
    pub const SLIDER: u32 = 51;
    pub const SPIN_BUTTON: u32 = 52;
    pub const SPLIT_PANE: u32 = 53;
    pub const TABLE: u32 = 55;
    pub const TABLE_CELL: u32 = 56;
    pub const TEAROFF_MENU_ITEM: u32 = 59;
    pub const TEXT: u32 = 61;
    pub const TOGGLE_BUTTON: u32 = 62;
    pub const TOOL_BAR: u32 = 63;
    pub const TREE: u32 = 65;
    pub const TREE_TABLE: u32 = 66;
    pub const VIEWPORT: u32 = 68;
    pub const WINDOW: u32 = 69;
    pub const PARAGRAPH: u32 = 73;
    pub const AUTOCOMPLETE: u32 = 76;
    pub const EDITBAR: u32 = 77;
    pub const ENTRY: u32 = 79;
    pub const TERMINAL: u32 = 60;
    pub const CAPTION: u32 = 81;
    pub const DOCUMENT_FRAME: u32 = 82;
    pub const HEADING: u32 = 83;
    pub const SECTION: u32 = 85;
    pub const FORM: u32 = 87;
    pub const LINK: u32 = 88;
    pub const TABLE_ROW: u32 = 90;
    pub const TREE_ITEM: u32 = 91;
    pub const DOCUMENT_TEXT: u32 = 94;
    pub const DOCUMENT_WEB: u32 = 95;
    pub const LIST_BOX: u32 = 98;
    pub const GROUPING: u32 = 99;
    pub const STATIC: u32 = 116;
    pub const PUSH_BUTTON_MENU: u32 = 129;
}

// `AtspiStateType` bit numbers.
pub(crate) mod state {
    pub const ACTIVE: u32 = 1;
    pub const BUSY: u32 = 3;
    pub const CHECKED: u32 = 4;
    pub const DEFUNCT: u32 = 6;
    pub const EDITABLE: u32 = 7;
    pub const ENABLED: u32 = 8;
    pub const FOCUSED: u32 = 12;
    pub const MODAL: u32 = 16;
    pub const MULTI_LINE: u32 = 17;
    pub const SENSITIVE: u32 = 24;
    pub const SHOWING: u32 = 25;
    pub const SINGLE_LINE: u32 = 26;
    pub const VISIBLE: u32 = 30;
    pub const HAS_POPUP: u32 = 42;
    pub const READ_ONLY: u32 = 43;
}

fn has(info: &NodeInfo, bit: u32) -> bool {
    info.states & (1 << bit) != 0
}

/// True for a menu or one of its entries.
fn menu_like(role: u32) -> bool {
    matches!(
        role,
        role::MENU
            | role::MENU_ITEM
            | role::CHECK_MENU_ITEM
            | role::RADIO_MENU_ITEM
            | role::POPUP_MENU
            | role::TEAROFF_MENU_ITEM
    )
}

/// The contract's role for an object.
fn element_role(info: &NodeInfo) -> ElementRole {
    let lines = || {
        if has(info, state::MULTI_LINE) {
            ElementRole::TextArea
        } else {
            ElementRole::TextField
        }
    };
    match info.role {
        role::PUSH_BUTTON | role::TOGGLE_BUTTON | role::PUSH_BUTTON_MENU => ElementRole::Button,
        role::CHECK_BOX => ElementRole::Checkbox,
        role::RADIO_BUTTON => ElementRole::Radio,
        role::COMBO_BOX => ElementRole::Combobox,
        role::PASSWORD_TEXT
        | role::ENTRY
        | role::AUTOCOMPLETE
        | role::EDITBAR
        | role::DATE_EDITOR => lines(),
        role::TEXT
        | role::PARAGRAPH
        | role::DOCUMENT_FRAME
        | role::DOCUMENT_TEXT
        | role::DOCUMENT_WEB => {
            if has(info, state::EDITABLE) || info.role == role::TEXT {
                lines()
            } else {
                ElementRole::Group
            }
        }
        role::LABEL | role::STATIC | role::HEADING | role::CAPTION => ElementRole::Label,
        role::LINK => ElementRole::Link,
        role::LIST | role::LIST_BOX | role::TABLE | role::TREE | role::TREE_TABLE => {
            ElementRole::List
        }
        role::LIST_ITEM | role::TABLE_ROW | role::TABLE_CELL | role::TREE_ITEM => {
            ElementRole::ListItem
        }
        role::MENU
        | role::MENU_ITEM
        | role::CHECK_MENU_ITEM
        | role::RADIO_MENU_ITEM
        | role::TEAROFF_MENU_ITEM => ElementRole::MenuItem,
        role::SLIDER | role::SPIN_BUTTON | role::DIAL => ElementRole::Slider,
        role::PAGE_TAB => ElementRole::Tab,
        role::FRAME
        | role::DIALOG
        | role::WINDOW
        | role::FILE_CHOOSER
        | role::COLOR_CHOOSER
        | role::FONT_CHOOSER => ElementRole::Window,
        role::PANEL
        | role::FILLER
        | role::GROUPING
        | role::SECTION
        | role::FORM
        | role::SCROLL_PANE
        | role::VIEWPORT
        | role::SPLIT_PANE
        | role::TOOL_BAR
        | role::MENU_BAR
        | role::PAGE_TAB_LIST
        | role::ROOT_PANE
        | role::OPTION_PANE => ElementRole::Group,
        _ => ElementRole::Other,
    }
}

/// True when an element of this role may be pressed. A text field's action submits its
/// form, and a combo box or menu opens a popup that takes the person's keyboard and
/// pointer, so neither is offered.
fn pressable(info: &NodeInfo) -> bool {
    !matches!(
        info.role,
        role::COMBO_BOX
            | role::MENU
            | role::POPUP_MENU
            | role::PUSH_BUTTON_MENU
            | role::TEXT
            | role::ENTRY
            | role::PASSWORD_TEXT
            | role::AUTOCOMPLETE
            | role::EDITBAR
            | role::DATE_EDITOR
            | role::PARAGRAPH
            | role::DOCUMENT_FRAME
            | role::DOCUMENT_TEXT
            | role::DOCUMENT_WEB
    ) && element_role(info) != ElementRole::Window
        && !has(info, state::HAS_POPUP)
}

fn is_field(role: ElementRole) -> bool {
    matches!(role, ElementRole::TextField | ElementRole::TextArea)
}

/// True when `text` is only the marks a password field shows in place of its characters.
fn masked(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|c| matches!(c, '●' | '•' | '∙'))
}

/// The application the walk is about.
pub(crate) struct Target<'a> {
    pub a11y: &'a dyn Accessibility,
    pub app: &'a AppId,
    /// Dewee Desktop and this broker: their objects are never read.
    pub own: &'a OwnProcesses,
    /// Whether a stop came: the walk ends between two calls.
    pub stopped: &'a dyn Fn() -> bool,
}

/// One application registered on the bus.
pub(crate) struct AppRoot {
    root: ObjectRef,
    pid: i32,
    start: u64,
}

struct Walked {
    at: ObjectRef,
    info: NodeInfo,
    parent: Option<usize>,
    /// One past the last node below this one.
    end: usize,
    /// The window it is in: the index of its top-level node.
    top: usize,
    /// Which application root it was found under.
    app: usize,
    /// Its place among its parent's children.
    place: usize,
    /// Activating it would open a menu.
    opens_menu: bool,
    /// A password field: nothing below it is read.
    secure: bool,
    /// On screen. Only web content keeps objects that are not, to find a dialog in one.
    shown: bool,
    /// A web document, or inside one.
    web: bool,
    /// Something directly below it was not read.
    unread: bool,
}

/// An object still to read.
struct Pending {
    at: ObjectRef,
    parent: Option<usize>,
    depth: usize,
    /// Its place among its parent's children.
    place: usize,
    /// Which application root it was found under.
    app: usize,
    /// What it said of itself, when it was asked and then put off.
    info: Option<NodeInfo>,
}

/// One walk under way.
struct Walk {
    tree: Tree,
    /// Still to read, last first.
    queue: Vec<Pending>,
    /// What web pages do not show, read after everything that is shown, so that the limits
    /// are never spent on it ahead of a dialog.
    later: Vec<Pending>,
    /// What is shown is being read, and the rest put off.
    shown_first: bool,
    seen: HashSet<ObjectRef>,
    /// Whether a bus is the application's.
    buses: HashMap<String, bool>,
    started: Instant,
}

/// An application's objects, in the order a person would read them.
pub(crate) struct Tree {
    apps: Vec<AppRoot>,
    nodes: Vec<Walked>,
    /// Not everything was read.
    pub truncated: bool,
}

/// Modal windows the display server knows of, which the accessibility tree may not show.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ModalWindows {
    /// The application's own modal windows.
    pub own: usize,
    /// Modal windows of other programs standing over one of the application's, such as a
    /// file chooser the desktop shows for it.
    pub foreign: usize,
}

impl Target<'_> {
    /// The applications on the bus that run `app`. [`ProviderError::OwnWindow`] when one of
    /// them is Dewee Desktop or this broker.
    pub fn roots(&self) -> Result<Vec<AppRoot>, ProviderError> {
        let mut found = Vec::new();
        let all = self
            .a11y
            .applications()
            .map_err(|_| ProviderError::UnsupportedEnvironment)?;
        for (root, pid) in all {
            let Some(process) = self.a11y.process(pid) else {
                continue;
            };
            if process.app != *self.app {
                continue;
            }
            if self.is_own(pid, &process.app) {
                return Err(ProviderError::OwnWindow);
            }
            found.push(AppRoot {
                root,
                pid,
                start: process.start,
            });
        }
        Ok(found)
    }

    /// True for Dewee Desktop and this broker, and for a web engine either of them runs,
    /// which shows their own pages.
    fn is_own(&self, pid: i32, app: &AppId) -> bool {
        self.own.contains(pid)
            || (app.as_str().starts_with("WebKit") && self.descends(pid, |p| self.own.contains(p)))
    }

    /// True when `pid` or one of its parents satisfies `is`.
    fn descends(&self, pid: i32, is: impl Fn(i32) -> bool) -> bool {
        let mut pid = pid;
        for _ in 0..16 {
            if pid <= 1 {
                return false;
            }
            if is(pid) {
                return true;
            }
            let Some(process) = self.a11y.process(pid) else {
                return false;
            };
            pid = process.parent;
        }
        false
    }

    /// True when an object published on `bus`, found in the tree of the application with
    /// `pid`, is that application's: published by it or by a process it started, such as a
    /// web engine. A tree is whatever an application says it is, so one that names another
    /// application's objects does not reach them.
    fn belongs(&self, bus: &str, pid: i32) -> bool {
        self.a11y
            .connection_pid(bus)
            .is_some_and(|other| self.descends(other, |p| p == pid) && !self.own.contains(other))
    }

    /// Reads the windows of `apps` and what is in them. An object that is not shown is left
    /// out with everything below it, except in a web page.
    pub fn walk(&self, apps: Vec<AppRoot>, secure: &mut Secure) -> Result<Tree, ProviderError> {
        let mut walk = Walk {
            tree: Tree {
                apps,
                nodes: Vec::new(),
                truncated: false,
            },
            queue: Vec::new(),
            later: Vec::new(),
            shown_first: true,
            seen: HashSet::new(),
            buses: HashMap::new(),
            started: Instant::now(),
        };
        for app in 0..walk.tree.apps.len() {
            let root = walk.tree.apps[app].root.clone();
            self.push_children(&mut walk, &root, None, app, 0)?;
            // Modal windows are read first, so that a walk cut short cannot miss the
            // dialog that blocks what it did read. The queue is taken from its end.
            let started = walk.started;
            walk.queue.sort_by_cached_key(|pending| {
                !(self.stopped)()
                    && started.elapsed() <= WALK_TIME
                    && self
                        .a11y
                        .node(&pending.at)
                        .is_ok_and(|n| has(&n, state::MODAL) && has(&n, state::SHOWING))
            });
            self.read(&mut walk, secure)?;
        }
        // Then what web pages do not show, with what is left of the limits.
        walk.shown_first = false;
        walk.queue = std::mem::take(&mut walk.later);
        walk.queue.reverse();
        let out_of_turn = !walk.queue.is_empty();
        self.read(&mut walk, secure)?;
        let mut tree = walk.tree;
        if out_of_turn {
            tree.reorder();
        }
        // Subtree ends, from the last node up.
        for i in (0..tree.nodes.len()).rev() {
            tree.nodes[i].end = tree.nodes[i].end.max(i + 1);
            if let Some(p) = tree.nodes[i].parent {
                tree.nodes[p].end = tree.nodes[p].end.max(tree.nodes[i].end);
            }
        }
        Ok(tree)
    }

    /// Reads what is queued, and what is found under it, until the queue is empty or a
    /// limit is reached.
    fn read(&self, walk: &mut Walk, secure: &mut Secure) -> Result<(), ProviderError> {
        while let Some(pending) = walk.queue.pop() {
            if (self.stopped)() {
                return Err(ProviderError::TargetGone);
            }
            let parent = pending.parent;
            if walk.tree.nodes.len() >= MAX_NODES || walk.started.elapsed() > WALK_TIME {
                walk.tree.truncated = true;
                for left in walk.queue.drain(..).chain([pending]) {
                    walk.tree.missed(left.parent);
                }
                break;
            }
            let Pending {
                at,
                depth,
                place,
                app,
                info: asked,
                ..
            } = pending;
            let info = match asked {
                Some(info) => info,
                None => {
                    let (root, pid) = (&walk.tree.apps[app].root, walk.tree.apps[app].pid);
                    let allowed = at.bus == root.bus
                        || *walk
                            .buses
                            .entry(at.bus.clone())
                            .or_insert_with(|| self.belongs(&at.bus, pid));
                    if !allowed {
                        walk.tree.missed(parent);
                        continue;
                    }
                    if !walk.seen.insert(at.clone()) {
                        continue;
                    }
                    // An object that went away meanwhile, or does not answer, is left out.
                    let Ok(info) = self.a11y.node(&at) else {
                        walk.tree.truncated = true;
                        walk.tree.missed(parent);
                        continue;
                    };
                    info
                }
            };
            let shown = !has(&info, state::DEFUNCT)
                && has(&info, state::VISIBLE)
                && has(&info, state::SHOWING);
            // A button holding a menu, shown or not, opens it when pressed.
            if let Some(p) = parent {
                let holder = &mut walk.tree.nodes[p];
                let in_menu = menu_like(holder.info.role) || holder.info.role == role::MENU_BAR;
                if menu_like(info.role) && !in_menu {
                    holder.opens_menu = true;
                }
            }
            // A web page can show a dialog from inside a wrapper that is itself not
            // shown, so inside a web document everything is read.
            let in_web = parent.is_some_and(|p| walk.tree.nodes[p].web);
            if !shown && (!in_web || has(&info, state::DEFUNCT)) {
                continue;
            }
            if !shown && walk.shown_first {
                walk.later.push(Pending {
                    at,
                    parent,
                    depth,
                    place,
                    app,
                    info: Some(info),
                });
                continue;
            }
            let web = in_web || info.role == role::DOCUMENT_WEB;
            let index = walk.tree.nodes.len();
            // Told before its children are read: a web engine publishes a revealed
            // password again as the names of the text inside the field.
            let password = info.role == role::PASSWORD_TEXT
                || secure.holds(&at)
                || (is_field(element_role(&info)) && self.typed_password(&at));
            if password {
                secure.remember(&at);
            }
            walk.tree.nodes.push(Walked {
                at: at.clone(),
                info,
                parent,
                end: 0,
                top: parent.map_or(index, |p| walk.tree.nodes[p].top),
                app,
                place,
                opens_menu: false,
                secure: password,
                shown,
                web,
                unread: false,
            });
            // What a password field holds inside is part of it.
            if password {
                continue;
            }
            if depth >= MAX_DEPTH {
                walk.tree.truncated = true;
                walk.tree.missed(Some(index));
                continue;
            }
            self.push_children(walk, &at, Some(index), app, depth + 1)?;
        }
        Ok(())
    }

    /// True when a web engine says the field takes a password.
    fn typed_password(&self, at: &ObjectRef) -> bool {
        self.a11y
            .input_type(at)
            .is_some_and(|t| t.eq_ignore_ascii_case("password"))
    }

    fn push_children(
        &self,
        walk: &mut Walk,
        at: &ObjectRef,
        parent: Option<usize>,
        app: usize,
        depth: usize,
    ) -> Result<(), ProviderError> {
        match self.a11y.children(at, MAX_CHILDREN, self.stopped) {
            Ok((children, more)) => {
                walk.tree.truncated |= more;
                if more {
                    walk.tree.missed(parent);
                }
                let pending = children.into_iter().enumerate().rev();
                walk.queue.extend(pending.map(|(place, at)| Pending {
                    at,
                    parent,
                    depth,
                    place,
                    app,
                    info: None,
                }));
                Ok(())
            }
            // A part that does not answer is missing; the application itself not answering
            // means there is nothing to work on.
            Err(_) if parent.is_some() => {
                walk.tree.truncated = true;
                walk.tree.missed(parent);
                Ok(())
            }
            Err(A11yError::Gone) => Err(ProviderError::TargetGone),
            Err(A11yError::Failed) => Err(ProviderError::UnsupportedEnvironment),
        }
    }
}

impl Tree {
    /// Puts nodes that were read out of turn back into reading order, so that everything
    /// below a node follows it. Windows keep the order they were read in.
    fn reorder(&mut self) {
        let mut below: Vec<Vec<usize>> = vec![Vec::new(); self.nodes.len()];
        let mut tops = Vec::new();
        for (i, node) in self.nodes.iter().enumerate() {
            match node.parent {
                Some(p) => below[p].push(i),
                None => tops.push(i),
            }
        }
        for children in &mut below {
            children.sort_by_key(|&i| self.nodes[i].place);
        }
        let mut order = Vec::with_capacity(self.nodes.len());
        let mut stack: Vec<usize> = tops.into_iter().rev().collect();
        while let Some(i) = stack.pop() {
            order.push(i);
            stack.extend(below[i].iter().rev());
        }
        let mut moved_to = vec![0; self.nodes.len()];
        for (new, &old) in order.iter().enumerate() {
            moved_to[old] = new;
        }
        let mut old: Vec<Option<Walked>> = std::mem::take(&mut self.nodes)
            .into_iter()
            .map(Some)
            .collect();
        self.nodes = order
            .into_iter()
            .filter_map(|i| old[i].take())
            .map(|mut node| {
                node.parent = node.parent.map(|p| moved_to[p]);
                node.top = moved_to[node.top];
                node
            })
            .collect();
    }

    /// Something directly below `parent` was not read.
    fn missed(&mut self, parent: Option<usize>) {
        if let Some(p) = parent {
            self.nodes[p].unread = true;
        }
    }

    /// True when node `i` is web content whose page cannot be shown to have no modal dialog
    /// open: a page can block itself with its own dialog, which no window shows, so one
    /// that is still loading or was not read in full leaves nothing in it to act on.
    fn web_unread(&self, i: usize) -> bool {
        self.lineage(i)
            .filter(|d| self.nodes[*d].info.role == role::DOCUMENT_WEB)
            .any(|d| {
                let document = &self.nodes[d];
                has(&document.info, state::BUSY)
                    || self.nodes[d..document.end].iter().any(|n| n.unread)
            })
    }

    /// True when the application publishes nothing below its windows: its toolkit has no
    /// accessibility tree, or has it switched off.
    pub fn bare(&self) -> bool {
        self.nodes.iter().all(|n| n.parent.is_none())
    }

    /// Whether any window was found.
    pub fn has_windows(&self) -> bool {
        !self.nodes.is_empty()
    }

    /// Each window of the tree, under its [`window_id`] and the name the application gives
    /// it.
    pub fn windows(&self, boot: &str) -> Vec<(WindowId, String)> {
        (0..self.nodes.len())
            .filter(|i| self.nodes[*i].top == *i)
            .filter_map(|i| Some((self.window(i, boot)?, self.nodes[i].info.name.clone())))
            .collect()
    }

    /// Which nodes a modal dialog or sheet leaves reachable. A modal object's own subtree is
    /// reachable; everything else is blocked. With several modal objects, only one inside
    /// all the others is known to be on top; otherwise nothing is reachable. A modal window
    /// the display server reports and the tree does not explain blocks everything.
    fn reachable(&self, modal: Option<ModalWindows>) -> std::ops::Range<usize> {
        let modals: Vec<usize> = (0..self.nodes.len())
            .filter(|i| has(&self.nodes[*i].info, state::MODAL))
            .collect();
        let modal_windows = modals
            .iter()
            .filter(|i| self.nodes[**i].parent.is_none())
            .count();
        if modal.is_some_and(|m| m.foreign > 0 || m.own > modal_windows) {
            return 0..0;
        }
        let Some(&top) = modals.last() else {
            return 0..self.nodes.len();
        };
        let nested = modals.iter().all(|i| *i <= top && top < self.nodes[*i].end);
        if nested {
            top..self.nodes[top].end
        } else {
            0..0
        }
    }

    /// Node `i`, then each object holding it.
    fn lineage(&self, i: usize) -> impl Iterator<Item = usize> + '_ {
        std::iter::successors(Some(i), |n| self.nodes[*n].parent)
    }

    /// True when node `i` lies inside a password field.
    fn inside_secure(&self, i: usize, secure: &Secure) -> bool {
        self.lineage(i)
            .skip(1)
            .any(|n| self.nodes[n].secure || secure.holds(&self.nodes[n].at))
    }

    /// What names the list item or table row holding node `i`: the names of everything in
    /// it that is not a field. A list reuses its widgets for other items, so a button that
    /// is "the same object" may now delete something else.
    fn row_mark(&self, i: usize) -> u64 {
        let row = self
            .lineage(i)
            .find(|n| {
                matches!(
                    self.nodes[*n].info.role,
                    role::LIST_ITEM | role::TABLE_ROW | role::TREE_ITEM
                )
            })
            // A table without row objects, as GTK 3 publishes its tree views: a cell with
            // no name of its own is told apart only by what the table holds.
            .or_else(|| {
                self.lineage(i)
                    .find(|n| {
                        let info = &self.nodes[*n].info;
                        info.role == role::TABLE_CELL && info.name.is_empty()
                    })
                    .and_then(|cell| self.nodes[cell].parent)
            });
        let Some(row) = row else {
            return 0;
        };
        let mut h = DefaultHasher::new();
        for n in self.nodes[row..self.nodes[row].end]
            .iter()
            .filter(|n| n.shown)
        {
            n.info.name.hash(&mut h);
        }
        h.finish()
    }

    fn handle(&self, i: usize) -> ElementHandle {
        let at = &self.nodes[i].at;
        ElementHandle(format!(
            "{}\n{}\n{:016x}",
            at.bus,
            at.path,
            self.row_mark(i)
        ))
    }

    fn window(&self, i: usize, boot: &str) -> Option<WindowId> {
        let node = &self.nodes[i];
        let app = &self.apps[node.app];
        window_id(
            ProcessKey {
                pid: app.pid,
                start: app.start,
                boot,
            },
            &self.nodes[node.top].at,
        )
    }

    /// The node `handle` names, while it is in the tree and its row is the same.
    pub fn locate(&self, handle: &ElementHandle) -> Option<usize> {
        let mut parts = handle.0.split('\n');
        let (bus, path) = (parts.next()?, parts.next()?);
        let i = self
            .nodes
            .iter()
            .position(|n| n.at.bus == bus && n.at.path == path)?;
        (self.nodes[i].shown && self.handle(i) == *handle).then_some(i)
    }
}

/// The id of a window known only to the accessibility tree:
/// `ax.<pid>.<start>.<boot>.<object>`. It names the process, so it is checked without the
/// bus, and the window object, so two windows differ.
pub(crate) fn window_id(owner: ProcessKey<'_>, top: &ObjectRef) -> Option<WindowId> {
    let mut h = DefaultHasher::new();
    top.hash(&mut h);
    WindowId::new(format!(
        "ax.{}.{}.{}.{:016x}",
        owner.pid,
        owner.start,
        owner.boot,
        h.finish()
    ))
    .ok()
}

/// The app a [`window_id`] belongs to, while the process it names still runs.
pub(crate) fn window_app(a11y: &dyn Accessibility, id: &str) -> Option<AppId> {
    let mut parts = id.strip_prefix("ax.")?.split('.');
    let pid: i32 = parts.next()?.parse().ok()?;
    let start: u64 = parts.next()?.parse().ok()?;
    let boot = parts.next()?;
    if Some(boot) != a11y.boot() || parts.next().is_none() {
        return None;
    }
    let process = a11y.process(pid)?;
    (process.start == start).then_some(process.app)
}

/// Password fields seen so far: one whose text is later revealed stays one. The oldest
/// is forgotten past [`MAX_REMEMBERED_SECURE`]. A clone remembers in the same memory, so a
/// field one element lane saw stays a password field for the others; the memory is locked
/// only for one look or one entry, never across a call into an application.
#[derive(Debug, Default, Clone)]
pub(crate) struct Secure(Arc<Mutex<Seen>>);

#[derive(Debug, Default)]
struct Seen {
    known: HashSet<ObjectRef>,
    order: VecDeque<ObjectRef>,
}

impl Secure {
    fn seen(&self) -> MutexGuard<'_, Seen> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn holds(&self, at: &ObjectRef) -> bool {
        self.seen().known.contains(at)
    }

    pub(crate) fn remember(&mut self, at: &ObjectRef) {
        let mut seen = self.seen();
        if !seen.known.insert(at.clone()) {
            return;
        }
        seen.order.push_back(at.clone());
        if seen.order.len() > MAX_REMEMBERED_SECURE {
            if let Some(oldest) = seen.order.pop_front() {
                seen.known.remove(&oldest);
            }
        }
    }
}

/// Node `i` as the provider reports it.
pub(crate) fn describe(
    target: &Target<'_>,
    tree: &Tree,
    i: usize,
    modal: Option<ModalWindows>,
    secure: &mut Secure,
) -> Result<ElementNode, ProviderError> {
    let a11y = target.a11y;
    let node = &tree.nodes[i];
    let (at, info) = (&node.at, &node.info);
    let boot = a11y.boot().ok_or(ProviderError::UnsupportedEnvironment)?;
    let window = tree.window(i, boot).ok_or(ProviderError::TargetGone)?;
    let gone = |_| ProviderError::TargetGone;
    let interfaces = a11y.interfaces(at).map_err(gone)?;
    let has_interface = |name: &str| interfaces.iter().any(|i| i == name);
    let role = element_role(info);
    let field = is_field(role);
    if tree.inside_secure(i, secure) {
        return Err(ProviderError::TargetGone);
    }

    // Decided before any text is read.
    let mut hidden = node.secure || secure.holds(at);
    let mut value = None;
    if !hidden && has_interface("Text") && (field || info.name.is_empty()) {
        let text = a11y.text(at, MAX_VALUE_READ).map_err(gone)?;
        // A field that shows only marks hides what it holds, whatever it calls itself.
        if field && masked(&text) {
            hidden = true;
        } else if field || (role == ElementRole::Label && !text.is_empty()) {
            value = Some(text);
        }
    }
    if hidden {
        secure.remember(at);
    }
    let slider = role == ElementRole::Slider && has_interface("Value");
    let checkable = matches!(
        info.role,
        role::CHECK_BOX
            | role::RADIO_BUTTON
            | role::CHECK_MENU_ITEM
            | role::RADIO_MENU_ITEM
            | role::TOGGLE_BUTTON
    );
    if !hidden && slider {
        value = Some(a11y.number(at).map_err(gone)?.current.to_string());
    } else if !hidden && checkable {
        let checked = has(info, state::CHECKED);
        // An unchecked toggle button cannot be told from a plain one.
        if checked || info.role != role::TOGGLE_BUTTON {
            value = Some(if checked { "checked" } else { "unchecked" }.to_owned());
        }
    }
    let press = !hidden
        && !node.opens_menu
        && pressable(info)
        // The button of a combo box opens its popup.
        && !tree
            .lineage(i)
            .any(|n| tree.nodes[n].info.role == role::COMBO_BOX)
        && (!leads_away(a11y, at, info, has_interface("Hyperlink")) || web_link(target, tree, i))
        && has_interface("Action")
        && press_index(a11y, at).map_err(gone)?.is_some();
    let writable = !hidden && !has(info, state::READ_ONLY);
    let set_value = writable
        && ((field && has(info, state::EDITABLE) && has_interface("EditableText")) || slider);
    let enabled = has(info, state::ENABLED)
        && has(info, state::SENSITIVE)
        && tree.reachable(modal).contains(&i)
        && !tree.web_unread(i);
    Ok(ElementNode {
        handle: tree.handle(i),
        window,
        role,
        name: info.name.clone(),
        value,
        enabled,
        press,
        set_value,
        secure: hidden,
    })
}

/// True when activating the object may open an address: a link, or anything else that says
/// where it leads, as a GTK 3 link button does under the role of a push button. A web
/// engine gives other objects inside text the interface with no address. One that does not
/// answer where it leads may lead anywhere.
fn leads_away(a11y: &dyn Accessibility, at: &ObjectRef, info: &NodeInfo, hyperlink: bool) -> bool {
    info.role == role::LINK
        || (hyperlink && !matches!(a11y.link_uri(at), Some(uri) if uri.is_empty()))
}

/// True when node `i` is a web address in a page a browser shows, which the browser opens
/// itself.
fn web_link(target: &Target<'_>, tree: &Tree, i: usize) -> bool {
    BROWSERS
        .iter()
        .any(|b| b.eq_ignore_ascii_case(target.app.as_str()))
        && tree
            .lineage(i)
            .any(|n| tree.nodes[n].info.role == role::DOCUMENT_WEB)
        && target.a11y.link_uri(&tree.nodes[i].at).is_some_and(|uri| {
            let uri = uri.to_ascii_lowercase();
            uri.starts_with("http://") || uri.starts_with("https://")
        })
}

fn press_index(a11y: &dyn Accessibility, at: &ObjectRef) -> Result<Option<usize>, A11yError> {
    let actions = a11y.actions(at)?;
    Ok(PRESS_ACTIONS
        .iter()
        .find_map(|wanted| actions.iter().position(|a| a.eq_ignore_ascii_case(wanted))))
}

/// The elements of `tree` matching `query`. Layout containers with no name and nothing to
/// do with them are left out.
pub(crate) fn find(
    target: &Target<'_>,
    tree: &Tree,
    query: &ElementQuery,
    modal: Option<ModalWindows>,
    secure: &mut Secure,
) -> Result<FoundElements, ProviderError> {
    let boot = target
        .a11y
        .boot()
        .ok_or(ProviderError::UnsupportedEnvironment)?;
    let wanted = query.name.as_ref().map(|n| n.to_lowercase());
    let mut elements = Vec::new();
    let mut truncated = tree.truncated;
    let started = Instant::now();
    for i in 0..tree.nodes.len() {
        let info = &tree.nodes[i].info;
        if !tree.nodes[i].shown
            || query.role.is_some_and(|r| r != element_role(info))
            || wanted
                .as_ref()
                .is_some_and(|w| !info.name.to_lowercase().contains(w))
            || query
                .window
                .as_ref()
                .is_some_and(|w| tree.window(i, boot).as_ref() != Some(w))
        {
            continue;
        }
        if (target.stopped)() {
            return Err(ProviderError::TargetGone);
        }
        if tree.inside_secure(i, secure) {
            continue;
        }
        // Each description is several questions to the application.
        if started.elapsed() > WALK_TIME {
            truncated = true;
            break;
        }
        // An element that went away while it was described is not listed.
        let Ok(node) = describe(target, tree, i, modal, secure) else {
            truncated = true;
            continue;
        };
        let container = matches!(node.role, ElementRole::Group | ElementRole::Other);
        if container
            && node.name.is_empty()
            && !node.press
            && !node.set_value
            && node.value.is_none()
        {
            continue;
        }
        if elements.len() >= query.limit {
            truncated = true;
            break;
        }
        elements.push(node);
    }
    Ok(FoundElements {
        elements,
        truncated,
    })
}

/// The error of a change the application did not answer.
fn effect_error(e: A11yError) -> ProviderError {
    match e {
        A11yError::Gone => ProviderError::TargetGone,
        A11yError::Failed => ProviderError::FailedAfterStart,
    }
}

/// Presses node `i`, read just now as `node`. `may_act` is asked immediately before.
pub(crate) fn press(
    a11y: &dyn Accessibility,
    tree: &Tree,
    i: usize,
    node: &ElementNode,
    may_act: impl FnOnce() -> Result<(), ProviderError>,
) -> Result<(), ProviderError> {
    let at = &tree.nodes[i].at;
    if node.secure {
        return Err(ProviderError::SecureInput);
    }
    if !node.enabled || !node.press {
        return Err(ProviderError::TargetGone);
    }
    let index = press_index(a11y, at)
        .map_err(|_| ProviderError::TargetGone)?
        .ok_or(ProviderError::TargetGone)?;
    may_act()?;
    match a11y.do_action(at, index) {
        Ok(true) => Ok(()),
        // The toolkit refused it, as for a control that became insensitive.
        Ok(false) => Err(ProviderError::TargetGone),
        Err(e) => Err(effect_error(e)),
    }
}

/// Replaces the value of node `i`, read just now as `node`, with `value`. `may_act` is asked
/// immediately before.
pub(crate) fn set_value(
    a11y: &dyn Accessibility,
    tree: &Tree,
    i: usize,
    node: &ElementNode,
    value: &str,
    may_act: impl FnOnce() -> Result<(), ProviderError>,
) -> Result<(), ProviderError> {
    let (at, info) = (&tree.nodes[i].at, &tree.nodes[i].info);
    if node.secure {
        return Err(ProviderError::SecureInput);
    }
    if !node.enabled || !node.set_value {
        return Err(ProviderError::TargetGone);
    }
    if node.role == ElementRole::Slider {
        let limits = a11y.number(at).map_err(|_| ProviderError::TargetGone)?;
        let number = value
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|n| (limits.minimum..=limits.maximum).contains(n))
            .ok_or(ProviderError::UnsupportedAction)?;
        may_act()?;
        return a11y.set_number(at, number).map_err(effect_error);
    }
    if has(info, state::SINGLE_LINE) && value.contains('\n') {
        return Err(ProviderError::UnsupportedAction);
    }
    may_act()?;
    match a11y.set_text(at, value) {
        Ok(true) => {}
        Ok(false) => return Err(ProviderError::TargetGone),
        Err(e) => return Err(effect_error(e)),
    }
    // A field may cut or filter what it is given; then what it holds is not known.
    match a11y.text(at, value.chars().count() + 1) {
        Ok(now) if now == value => Ok(()),
        _ => Err(ProviderError::FailedAfterStart),
    }
}

/// Where the person is, told from the windows themselves, for a session that shows neither
/// focus nor pointer (Wayland): true when a window of `app` is the active one, and also
/// when no window anywhere says it is, since then the person cannot be located. The pointer
/// over an inactive window cannot be seen.
pub(crate) fn active_or_unknown(a11y: &dyn Accessibility, app: &AppId) -> bool {
    let Ok(apps) = a11y.applications() else {
        return true;
    };
    let started = Instant::now();
    let mut elsewhere = false;
    for (root, pid) in apps {
        let ours = a11y.process(pid).is_some_and(|p| p.app == *app);
        let Ok((windows, _)) = a11y.children(&root, MAX_CHILDREN, &|| false) else {
            if ours {
                return true;
            }
            continue;
        };
        for window in windows {
            let active = a11y.node(&window).is_ok_and(|n| has(&n, state::ACTIVE));
            if active && ours {
                return true;
            }
            elsewhere |= active;
        }
        if started.elapsed() > WALK_TIME {
            return true;
        }
    }
    !elsewhere
}

#[cfg(test)]
#[path = "elements_tests.rs"]
pub(crate) mod tests;
