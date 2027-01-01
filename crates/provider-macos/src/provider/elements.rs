//! Background element actions: which elements of an application are listed, what may be done
//! with each, and what keeps a press or a new value away from the person, a modal dialog, a
//! secure field and whatever replaced the element an agent saw.

use super::{pick_window, MacProvider, FOCUS_SETTLE_MS, SYSTEM_ALERTS};
use crate::ax::{AxFault, AxInfo, AxNode, AxTree, AxValue};
use crate::backend::Backend;
use dewee_desktop_control::{
    AppId, BackgroundReason, BackgroundSupport, ElementAction, ElementHandle, ElementNode,
    ElementQuery, ElementRole, FoundElements, Permission, ProviderError, SessionType, WindowId,
};
use dewee_device_broker::LaneState;
use dewee_device_protocol::ELEMENT_CAPTURE_ACTION;
use std::cell::Cell;
use std::collections::hash_map::{DefaultHasher, Entry};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::rc::Rc;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// How recently the person's pointer or keys, or the application being in front, still count
/// as the person using it.
pub(crate) const PERSON_RECENT: Duration = Duration::from_secs(2);
/// The most elements one search visits, the deepest it goes, the most children it takes of
/// one element, and the longest it runs. An application can publish a huge or cyclic tree.
pub(crate) const MAX_NODES: usize = 3_000;
pub(crate) const MAX_DEPTH: usize = 50;
pub(crate) const MAX_CHILDREN: usize = 500;
/// The most children copied in one call. A call in flight cannot be cancelled, and an
/// application on a loaded computer is slow to answer a long one.
pub(crate) const CHILD_BATCH: usize = 50;
const FIND_TIME: Duration = Duration::from_secs(3);
/// Web browsers, the only applications whose web links are pressed: in any other application
/// a link opens the default browser in front of the person, with their signed-in sessions.
const BROWSERS: &[&str] = &[
    "com.apple.Safari",
    "com.apple.SafariTechnologyPreview",
    "com.google.Chrome",
    "com.google.Chrome.beta",
    "com.google.Chrome.canary",
    "org.chromium.Chromium",
    "com.microsoft.edgemac",
    "com.brave.Browser",
    "org.mozilla.firefox",
    "org.mozilla.firefoxdeveloperedition",
    "company.thebrowser.Browser",
    "com.operasoftware.Opera",
    "com.vivaldi.Vivaldi",
];
/// The most elements looked at, and the most text kept of each, to tell one list item from
/// another.
const CONTEXT_NODES: usize = 40;
const CONTEXT_CHARS: usize = 200;
/// How often, and how long apart, a new value is read back: web content applies it after
/// the call returns.
const SETTLE_CHECKS: u32 = 25;
const SETTLE_POLL_MS: u64 = 20;
/// The most elements remembered, more than the broker keeps ids for.
pub(crate) const MAX_HELD: usize = 2_000;

/// What tells that an element is still the one handed out, beyond being the same object. An
/// application may reuse one object for something else, as a list does with its rows.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Print {
    role: String,
    subrole: String,
    identifier: String,
    /// The text of the list item or table row it is in, the element itself left out.
    context: u64,
}

#[derive(Debug)]
struct Held {
    app: AppId,
    pid: i32,
    node: AxNode,
    print: Print,
}

/// The elements handed out, shared by the provider and its element lanes. Locked for one
/// look or entry at a time, never across a question to an application, so that a lane
/// waiting for one does not hold back the others.
#[derive(Debug, Clone, Default)]
pub(super) struct Shared(Arc<Mutex<Handles>>);

impl Shared {
    fn lock(&self) -> MutexGuard<'_, Handles> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The elements handed out, by the number in their handle.
#[derive(Debug, Default)]
struct Handles {
    held: BTreeMap<u64, Held>,
    by_element: HashMap<(AxNode, Print), u64>,
    next: u64,
    /// Password fields seen so far: one whose text is later revealed stays one.
    secure: BTreeSet<AxNode>,
}

impl Handles {
    /// The handle of this element: the one it has while nothing that identifies it changed,
    /// else a new one, so an id handed out before names only what was seen then.
    fn issue(&mut self, app: &AppId, pid: i32, node: AxNode, print: Print) -> ElementHandle {
        let number = match self.by_element.entry((node, print.clone())) {
            Entry::Occupied(e) if self.held.get(e.get()).is_some_and(|h| h.app == *app) => *e.get(),
            entry => {
                self.next += 1;
                let number = self.next;
                match entry {
                    Entry::Occupied(mut e) => {
                        e.insert(number);
                    }
                    Entry::Vacant(e) => {
                        e.insert(number);
                    }
                }
                self.held.insert(
                    number,
                    Held {
                        app: app.clone(),
                        pid,
                        node,
                        print,
                    },
                );
                number
            }
        };
        while self.held.len() > MAX_HELD {
            if let Some((old, held)) = self.held.pop_first() {
                if let Entry::Occupied(e) = self.by_element.entry((held.node, held.print)) {
                    if *e.get() == old {
                        e.remove();
                    }
                }
            }
        }
        ElementHandle(format!("ax-{number}"))
    }

    fn get(&self, handle: &ElementHandle) -> Option<&Held> {
        let number = handle.0.strip_prefix("ax-")?.parse().ok()?;
        self.held.get(&number)
    }

    /// Whether `node` is a password field now or was one when seen before.
    fn secure(&mut self, node: AxNode, info: &AxInfo) -> bool {
        if is_secure(info) {
            self.secure.insert(node);
            while self.secure.len() > MAX_HELD {
                self.secure.pop_first();
            }
        }
        self.secure.contains(&node)
    }

    /// The nodes that must stay the same objects: those handed out and the password fields.
    fn nodes(&self) -> HashSet<AxNode> {
        let held = self.held.values().map(|h| h.node);
        held.chain(self.secure.iter().copied()).collect()
    }
}

/// The children of one element, as far as they were copied.
struct Copied {
    nodes: Vec<AxNode>,
    /// It has more than were asked for.
    truncated: bool,
    /// A stop landed, or the time ran out, before all of them were copied.
    cut_off: bool,
    /// The number of them changed while they were copied, so some may have been passed
    /// over.
    changed: bool,
}

/// The first `max` children of `node`, copied [`CHILD_BATCH`] at a time, with `stopped`
/// asked before every call.
fn copy_children(
    ax: &mut dyn AxTree,
    node: AxNode,
    max: usize,
    stopped: &dyn Fn() -> bool,
) -> Result<Copied, AxFault> {
    let mut copied = Copied {
        nodes: Vec::new(),
        truncated: false,
        cut_off: stopped(),
        changed: false,
    };
    if copied.cut_off {
        return Ok(copied);
    }
    let total = ax.child_count(node)?;
    let take = total.min(max);
    copied.truncated = total > take;
    let mut from = 0;
    while from < take {
        if stopped() {
            copied.cut_off = true;
            return Ok(copied);
        }
        let count = CHILD_BATCH.min(take - from);
        match ax.children(node, from, count) {
            Ok(batch) => copied.nodes.extend(batch),
            // The list may have got shorter than where this batch starts: what was
            // copied is kept, as a list that changed, not dropped without a word.
            Err(fault) => {
                if stopped() {
                    copied.cut_off = true;
                } else if from > 0 && ax.child_count(node)? != total {
                    copied.changed = true;
                } else {
                    return Err(fault);
                }
                return Ok(copied);
            }
        }
        from += count;
    }
    // One call sees one state of the list; several may not.
    if take > CHILD_BATCH {
        if stopped() {
            copied.cut_off = true;
        } else {
            copied.changed = ax.child_count(node)? != total;
        }
    }
    Ok(copied)
}

/// One operation's view of the tree, reading each element once.
struct Tree<'a> {
    ax: &'a mut dyn AxTree,
    infos: HashMap<AxNode, AxInfo>,
    /// A stop or pause has landed. An element can have hundreds of children, each a question
    /// to the application, so it is asked between them.
    stopped: Box<dyn Fn() -> bool>,
}

impl<'a> Tree<'a> {
    fn new(ax: &'a mut dyn AxTree, stopped: Box<dyn Fn() -> bool>) -> Self {
        Self {
            ax,
            infos: HashMap::new(),
            stopped,
        }
    }

    fn info(&mut self, node: AxNode) -> Result<&AxInfo, AxFault> {
        Ok(match self.infos.entry(node) {
            Entry::Occupied(e) => e.into_mut(),
            Entry::Vacant(e) => e.insert(self.ax.info(node)?),
        })
    }

    fn role(&mut self, node: AxNode) -> String {
        self.info(node).map(|i| i.role.clone()).unwrap_or_default()
    }

    /// The children of `node`, and which of them lie behind a sheet or a modal child of it.
    /// Of several such children only the last is not behind one.
    fn children(&mut self, node: AxNode) -> Result<Children, AxFault> {
        let Copied {
            nodes,
            truncated,
            mut cut_off,
            changed,
        } = copy_children(&mut *self.ax, node, MAX_CHILDREN, &*self.stopped)?;
        let mut over = None;
        let window = matches!(self.role(node).as_str(), "AXWindow" | "AXSheet");
        // A sheet may have been among those passed over.
        let mut unknown = window && changed;
        for &child in &nodes {
            if cut_off || (self.stopped)() {
                cut_off = true;
                break;
            }
            match self.info(child) {
                Ok(i) if i.role == "AXSheet" || i.modal => over = Some(child),
                Ok(_) | Err(AxFault::Gone) => {}
                // It may be a sheet.
                Err(_) => unknown |= window,
            }
        }
        Ok(Children {
            nodes,
            truncated: truncated || cut_off,
            changed,
            over,
            // Not looked at, so any of them may be a sheet.
            unknown: unknown || cut_off,
        })
    }
}

struct Children {
    nodes: Vec<AxNode>,
    /// Not all of them are here: there are too many, or a stop or the time cut them off.
    truncated: bool,
    /// The list changed while it was copied. A child missing from it may still be shown,
    /// but that is not known.
    changed: bool,
    /// The sheet or modal child in front of the others.
    over: Option<AxNode>,
    /// One of a window's children did not answer.
    unknown: bool,
}

impl Children {
    fn behind(&self, child: AxNode) -> bool {
        self.unknown || self.over.is_some_and(|over| over != child)
    }
}

/// What a web page holds that can stand between an agent and the rest of it: a page blocks
/// itself with its own dialog, which no window shows and which blocks nothing but what
/// shares its parent.
struct Page {
    /// Its dialogs, and whatever else says it is modal.
    dialogs: Vec<AxNode>,
    /// It is still loading, or part of it was not read: that part may be such a dialog.
    unread: bool,
}

impl Page {
    /// Whether the element whose `chain` (itself first) this is may not be acted on.
    fn blocks(&self, chain: &[AxNode]) -> bool {
        self.unread || self.dialogs.iter().any(|d| !chain.contains(d))
    }
}

/// Every dialog of a page counts as modal, whatever its `AXModal` says: Chrome answers
/// false for a dialog the page marks modal, and Safari does not say.
fn may_be_modal(info: &AxInfo) -> bool {
    info.modal
        || matches!(
            info.subrole.as_str(),
            "AXApplicationDialog" | "AXApplicationAlertDialog"
        )
}

/// Reads all of the web content under `area`, until `deadline`.
fn page_of(
    tree: &mut Tree<'_>,
    handles: &Shared,
    area: AxNode,
    pid: i32,
    deadline: Instant,
) -> Page {
    let mut page = Page {
        dialogs: Vec::new(),
        unread: false,
    };
    let mut stack = vec![(area, 1)];
    let mut seen = HashSet::new();
    while let Some((node, depth)) = stack.pop() {
        if (tree.stopped)() || seen.len() >= MAX_NODES || Instant::now() >= deadline {
            page.unread = true;
            break;
        }
        if !seen.insert(node) {
            continue;
        }
        let foreign = tree.ax.foreign(node, pid);
        let info = match tree.info(node) {
            Ok(info) if !foreign => info.clone(),
            _ => {
                page.unread = true;
                continue;
            }
        };
        page.unread |= info.busy && info.role == "AXWebArea";
        if may_be_modal(&info) {
            page.dialogs.push(node);
        }
        // Nothing inside a secure field is looked at.
        if handles.lock().secure(node, &info) {
            continue;
        }
        let Ok(children) = copy_children(&mut *tree.ax, node, MAX_CHILDREN, &*tree.stopped) else {
            page.unread = true;
            continue;
        };
        page.unread |= children.truncated || children.cut_off || children.changed;
        if depth >= MAX_DEPTH {
            page.unread |= !children.nodes.is_empty();
            continue;
        }
        stack.extend(children.nodes.into_iter().map(|c| (c, depth + 1)));
    }
    page
}

fn is_secure(info: &AxInfo) -> bool {
    info.role == "AXSecureTextField" || info.subrole == "AXSecureTextField" || info.protected
}

fn role_of(info: &AxInfo) -> ElementRole {
    use ElementRole as R;
    if info.subrole == "AXTabButton" {
        return R::Tab;
    }
    match info.role.as_str() {
        "AXButton" | "AXMenuButton" | "AXDisclosureTriangle" => R::Button,
        "AXCheckBox" => R::Checkbox,
        "AXPopUpButton" | "AXComboBox" => R::Combobox,
        "AXRadioButton" => R::Radio,
        "AXTextField" | "AXSecureTextField" => R::TextField,
        "AXTextArea" => R::TextArea,
        "AXStaticText" | "AXHeading" => R::Label,
        "AXLink" => R::Link,
        "AXList" | "AXTable" | "AXOutline" => R::List,
        "AXRow" => R::ListItem,
        "AXMenuItem" | "AXMenuBarItem" => R::MenuItem,
        "AXSlider" | "AXIncrementor" => R::Slider,
        "AXWindow" | "AXSheet" => R::Window,
        "AXGroup" | "AXScrollArea" | "AXSplitGroup" | "AXToolbar" | "AXTabGroup"
        | "AXRadioGroup" | "AXWebArea" | "AXLayoutArea" | "AXCell" => R::Group,
        _ => R::Other,
    }
}

/// The accessible name. Never taken from the value, so a new value does not rename the
/// element.
fn name_of(info: &AxInfo) -> &str {
    [
        &info.title,
        &info.description,
        &info.label,
        &info.placeholder,
    ]
    .into_iter()
    .find(|s| !s.is_empty())
    .map_or("", String::as_str)
}

/// Whether `AXPress` may be offered. Refused where pressing can take the person's screen or
/// input: a pop-up, combo box or menu button opens a menu that grabs the keyboard and
/// pointer, full screen and zoom move the person to another space, and a link outside a web
/// page, or with another scheme, opens another application in front.
fn pressable(info: &AxInfo, in_web: bool, in_menu: bool) -> bool {
    let opens_menu = matches!(
        info.role.as_str(),
        "AXPopUpButton" | "AXMenuButton" | "AXComboBox" | "AXMenuItem" | "AXMenuBarItem" | "AXMenu"
    );
    let container = matches!(
        info.role.as_str(),
        "AXWindow" | "AXSheet" | "AXApplication" | "AXTextField" | "AXTextArea"
    );
    let takes_screen = matches!(info.subrole.as_str(), "AXFullScreenButton" | "AXZoomButton");
    let leaves =
        info.role == "AXLink" && !(in_web && matches!(info.url_scheme.as_str(), "http" | "https"));
    !(opens_menu || container || takes_screen || leaves || in_menu)
}

fn is_browser(app: &AppId) -> bool {
    BROWSERS
        .iter()
        .any(|b| b.eq_ignore_ascii_case(app.as_str()))
}

fn text_of(value: AxValue) -> String {
    match value {
        AxValue::Text(t) => t,
        AxValue::Number(n) if n.fract() == 0.0 && n.abs() < 1e15 => format!("{}", n as i64),
        AxValue::Number(n) => n.to_string(),
        AxValue::Flag(b) => b.to_string(),
    }
}

/// The text of the list item or table row `chain` (the element first, then its ancestors) is
/// in, leaving the element's own out; 0 outside one.
fn context_of(tree: &mut Tree<'_>, chain: &[AxNode]) -> u64 {
    let item = (0..chain.len()).find(|&i| {
        tree.role(chain[i]) == "AXRow"
            || chain.get(i + 1).is_some_and(|&p| {
                matches!(tree.role(p).as_str(), "AXList" | "AXTable" | "AXOutline")
            })
    });
    let Some(item) = item.map(|i| chain[i]) else {
        return 0;
    };
    let node = chain[0];
    let mut hasher = DefaultHasher::new();
    let mut stack = vec![item];
    let mut seen = 0;
    while let Some(at) = stack.pop() {
        if seen == CONTEXT_NODES || (tree.stopped)() || (at == node && node != item) {
            continue;
        }
        seen += 1;
        let Ok(info) = tree.info(at).cloned() else {
            continue;
        };
        if is_secure(&info) {
            continue;
        }
        if at != node {
            cut(&info.title).hash(&mut hasher);
            cut(&info.description).hash(&mut hasher);
            if matches!(info.role.as_str(), "AXStaticText" | "AXTextField") {
                if let Some(value) = tree.ax.value(at) {
                    cut(&text_of(value)).hash(&mut hasher);
                }
            }
        }
        if let Ok(children) = copy_children(&mut *tree.ax, at, CONTEXT_NODES, &*tree.stopped) {
            stack.extend(children.nodes.into_iter().rev());
        }
    }
    hasher.finish()
}

fn cut(text: &str) -> &str {
    text.char_indices()
        .nth(CONTEXT_CHARS)
        .map_or(text, |(end, _)| &text[..end])
}

fn print_of(tree: &mut Tree<'_>, info: &AxInfo, chain: &[AxNode]) -> Print {
    Print {
        role: info.role.clone(),
        subrole: info.subrole.clone(),
        identifier: info.identifier.clone(),
        context: context_of(tree, chain),
    }
}

/// What was established about an element on the way to it.
struct Seen {
    window: WindowId,
    /// It lies behind a sheet or a modal window.
    blocked: bool,
    /// It is a password field, or was one.
    secure: bool,
    /// The application is a web browser.
    browser: bool,
}

/// The element `chain[0]` as it is reported. A secure element's value is never asked for.
fn describe(
    tree: &mut Tree<'_>,
    info: &AxInfo,
    chain: &[AxNode],
    handle: ElementHandle,
    seen: Seen,
) -> ElementNode {
    let Seen {
        window,
        blocked,
        secure,
        browser,
    } = seen;
    let node = chain[0];
    let role = role_of(info);
    let in_web = browser && chain[1..].iter().any(|&a| tree.role(a) == "AXWebArea");
    let in_menu = chain[1..].iter().any(|&a| tree.role(a) == "AXMenu");
    let has_value = !matches!(
        role,
        ElementRole::Group | ElementRole::List | ElementRole::ListItem | ElementRole::Window
    );
    let value = (!secure && has_value)
        .then(|| tree.ax.value(node))
        .flatten();
    let text = matches!(value, None | Some(AxValue::Text(_)));
    let set_value = !secure
        && text
        && matches!(
            info.role.as_str(),
            "AXTextField" | "AXTextArea" | "AXComboBox"
        )
        && tree.ax.can_set_value(node);
    ElementNode {
        handle,
        window,
        role,
        name: name_of(info).to_owned(),
        value: value.map(text_of),
        enabled: info.enabled && !blocked,
        press: !secure && pressable(info, in_web, in_menu) && tree.ax.can_press(node),
        set_value,
        secure,
    }
}

/// The modal window of the application that the others lie behind: `Some(None)` when there
/// is one and it cannot be told which.
fn modal_window(tree: &mut Tree<'_>, pid: i32, windows: &[AxNode]) -> Option<Option<AxNode>> {
    let mut modal = Vec::new();
    let mut unknown = false;
    for &window in windows {
        match tree.info(window) {
            // A sheet is in front of its own window only.
            Ok(i) if i.modal && i.role != "AXSheet" => modal.push((window, i.clone())),
            Ok(_) | Err(AxFault::Gone) => {}
            Err(_) => unknown = true,
        }
    }
    if modal.is_empty() {
        return unknown.then_some(None);
    }
    if let [(one, _)] = modal[..] {
        return Some(Some(one));
    }
    let screen = tree.ax.screen_windows(pid).unwrap_or_default();
    let front = screen.iter().find_map(|w| {
        modal
            .iter()
            .find(|(_, i)| i.frame == Some(w.bounds))
            .map(|(node, _)| *node)
    });
    Some(front)
}

/// The id of the on-screen window that Accessibility window `window` is, or `None` when it
/// is not on screen, is not one `windows.list` reports, or cannot be told apart from another.
fn window_id(
    tree: &mut Tree<'_>,
    pid: i32,
    windows: &[AxNode],
    window: AxNode,
) -> Option<WindowId> {
    let info = tree.info(window).ok()?.clone();
    let frame = info.frame?;
    let twins = windows
        .iter()
        .filter(|&&other| {
            tree.info(other)
                .is_ok_and(|i| i.frame == Some(frame) && i.title == info.title)
        })
        .count();
    if twins != 1 {
        return None;
    }
    let screen = tree.ax.screen_windows(pid)?;
    let candidates: Vec<_> = screen
        .iter()
        .map(|w| (Some(w.bounds), w.title.clone()))
        .collect();
    let title = (!info.title.is_empty()).then_some(info.title.as_str());
    let found = &screen[pick_window(&candidates, frame, title).ok()?];
    found.listed.then(|| found.id.clone())
}

fn fault(fault: AxFault) -> ProviderError {
    match fault {
        AxFault::NotPermitted => ProviderError::OsPermissionMissing(Permission::Accessibility),
        AxFault::Gone | AxFault::Unsupported | AxFault::NoAnswer => ProviderError::TargetGone,
    }
}

/// The result of `AXPress` or of setting a value.
fn effect_fault(fault: AxFault) -> ProviderError {
    match fault {
        AxFault::Gone => ProviderError::TargetGone,
        AxFault::NotPermitted => ProviderError::OsPermissionMissing(Permission::Accessibility),
        AxFault::Unsupported => ProviderError::UnsupportedAction,
        AxFault::NoAnswer => ProviderError::FailedAfterStart,
    }
}

impl<B: Backend> MacProvider<B> {
    pub(super) fn background(&self) -> BackgroundSupport {
        let Some(os) = self.backend.os_release() else {
            return BackgroundSupport::unsupported(BackgroundReason::NotImplemented);
        };
        let mut actions = ElementAction::NAMES.to_vec();
        if !self.backend.pictures_windows() {
            actions.retain(|a| *a != ELEMENT_CAPTURE_ACTION);
        }
        let mut support = if self.backend.accessibility_granted() {
            BackgroundSupport {
                actions,
                reason: None,
                os_version: None,
                os_build: None,
                session: SessionType::Unknown,
                compositor: None,
            }
        } else {
            BackgroundSupport::unsupported(BackgroundReason::PermissionMissing)
        };
        support.os_version = os.version;
        support.os_build = os.build;
        support.session = SessionType::Aqua;
        support.compositor = Some("WindowServer".to_owned());
        support
    }

    /// Whether a stop or pause has landed, asked while the backend is in use.
    fn stop_check(&self) -> Box<dyn Fn() -> bool> {
        let lane = self.interrupt.clone();
        Box::new(move || {
            lane.as_ref()
                .is_some_and(|lane| lane.state() != LaneState::Running)
        })
    }

    /// What every element call needs, and the processes of `app`.
    pub(super) fn element_guard(&mut self, app: &AppId) -> Result<Vec<i32>, ProviderError> {
        // A call to a slow application would stall the loop that delivers the stop hotkey.
        if self.backend.on_main_thread() {
            return Err(ProviderError::UnsupportedEnvironment);
        }
        if self.backend.screen_locked() {
            return Err(ProviderError::ScreenLocked);
        }
        if !self.backend.accessibility_granted() {
            return Err(ProviderError::OsPermissionMissing(
                Permission::Accessibility,
            ));
        }
        if self.backend.permission_prompt_on_screen() {
            return Err(ProviderError::PermissionPrompt);
        }
        if app.as_str() == SYSTEM_ALERTS {
            return Err(ProviderError::OwnWindow);
        }
        // One look for the application's processes, Dewee's own among them refused: on a
        // busy machine each can take hundreds of milliseconds, which a stop then waits out.
        let pids = self
            .backend
            .accessibility()
            .ok_or(ProviderError::UnsupportedAction)?
            .pids(app);
        if pids.iter().any(|&pid| self.own.contains(pid)) {
            return Err(ProviderError::OwnWindow);
        }
        if pids.is_empty() {
            return Err(ProviderError::TargetGone);
        }
        Ok(pids)
    }

    pub(super) fn find(
        &mut self,
        app: &AppId,
        query: &ElementQuery,
    ) -> Result<FoundElements, ProviderError> {
        let pids = self.element_guard(app)?;
        let wanted = query.name.as_ref().map(|n| n.to_lowercase());
        // Moved on by the time spent reading a web page for its dialogs, which has a limit
        // of its own.
        let deadline = Rc::new(Cell::new(Instant::now() + FIND_TIME));
        let stopped = self.stop_check();
        let interrupted = self.stop_check();
        // Also between the children of one element, so a slow application cannot stretch a
        // search: what was not looked at counts as possibly behind a sheet.
        let ends = Rc::clone(&deadline);
        let cut_off = Box::new(move || interrupted() || Instant::now() >= ends.get());
        let browser = is_browser(app);
        let Self {
            backend, handles, ..
        } = self;
        let ax = backend
            .accessibility()
            .ok_or(ProviderError::UnsupportedAction)?;
        let mut tree = Tree::new(ax, cut_off);
        let mut elements = Vec::new();
        let mut truncated = false;
        let mut visited = HashSet::new();
        let mut window_found = false;
        let mut failed = None;
        'search: for &pid in &pids {
            if stopped() {
                truncated = true;
                break;
            }
            let mut windows = match tree.ax.windows(pid) {
                Ok(w) => w,
                Err(e) => {
                    failed = Some(e);
                    continue;
                }
            };
            // Each step over the windows asks the application, so a stop ends between them.
            if stopped() {
                truncated = true;
                break;
            }
            // A sheet listed on its own is reached through its window first.
            windows.sort_by_key(|&w| tree.role(w) == "AXSheet");
            if stopped() {
                truncated = true;
                break;
            }
            let modal = modal_window(&mut tree, pid, &windows);
            for &window in &windows {
                if visited.contains(&window) {
                    continue;
                }
                if stopped() {
                    truncated = true;
                    break 'search;
                }
                let Some(id) = window_id(&mut tree, pid, &windows, window) else {
                    continue;
                };
                if query.window.as_ref().is_some_and(|w| *w != id) {
                    continue;
                }
                window_found = true;
                let behind = modal.is_some_and(|m| m != Some(window));
                let mut stack = vec![(vec![window], behind, None::<Rc<Page>>)];
                while let Some((chain, blocked, mut page)) = stack.pop() {
                    let node = chain[0];
                    if stopped() || visited.len() >= MAX_NODES || Instant::now() >= deadline.get() {
                        truncated = true;
                        break 'search;
                    }
                    if !visited.insert(node) {
                        continue;
                    }
                    // Another program's view shown inside this one, such as the system's
                    // file panel, a share extension or a sign-in sheet, is not this
                    // application's to act in.
                    if tree.ax.foreign(node, pid) {
                        continue;
                    }
                    let Ok(info) = tree.info(node).cloned() else {
                        continue;
                    };
                    if page.is_none() && info.role == "AXWebArea" {
                        let (started, ends) = (Instant::now(), deadline.get());
                        deadline.set(started + FIND_TIME);
                        let read = page_of(&mut tree, handles, node, pid, deadline.get());
                        deadline.set(ends + started.elapsed());
                        page = Some(Rc::new(read));
                    }
                    let in_page_dialog = page.as_ref().is_some_and(|p| p.blocks(&chain));
                    // Nothing inside a secure field is looked at.
                    let secure = handles.lock().secure(node, &info);
                    let children = if secure {
                        None
                    } else {
                        tree.children(node).ok()
                    };
                    // Nothing more is asked about this element, and a stopped search's
                    // result is not sent on.
                    if stopped() {
                        truncated = true;
                        break 'search;
                    }
                    let covered = children
                        .as_ref()
                        .is_some_and(|c| c.over.is_some() || c.unknown);
                    let role = role_of(&info);
                    let name = name_of(&info);
                    let matches = query.role.map_or(true, |r| r == role)
                        && wanted
                            .as_ref()
                            .map_or(true, |w| name.to_lowercase().contains(w))
                        && (!matches!(role, ElementRole::Group | ElementRole::Other)
                            || !name.is_empty()
                            || tree.ax.can_press(node));
                    if matches {
                        if elements.len() >= query.limit {
                            truncated = true;
                            break 'search;
                        }
                        let print = print_of(&mut tree, &info, &chain);
                        let handle = handles.lock().issue(app, pid, node, print);
                        elements.push(describe(
                            &mut tree,
                            &info,
                            &chain,
                            handle,
                            Seen {
                                window: id.clone(),
                                blocked: blocked || covered || in_page_dialog,
                                secure,
                                browser,
                            },
                        ));
                    }
                    let Some(children) = children else {
                        continue;
                    };
                    if chain.len() >= MAX_DEPTH {
                        truncated |= !children.nodes.is_empty();
                        continue;
                    }
                    truncated |= children.truncated || children.changed;
                    for &child in children.nodes.iter().rev() {
                        let mut next = Vec::with_capacity(chain.len() + 1);
                        next.push(child);
                        next.extend_from_slice(&chain);
                        stack.push((next, blocked || children.behind(child), page.clone()));
                    }
                }
            }
        }
        self.forget(&pids);
        if elements.is_empty() {
            if let Some(e) = failed {
                return Err(fault(e));
            }
            if query.window.is_some() && !window_found {
                return Err(ProviderError::TargetGone);
            }
        }
        Ok(FoundElements {
            elements,
            truncated,
        })
    }

    /// The element `handle` names, as it is now, and its node.
    pub(super) fn inspect(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
    ) -> Result<(ElementNode, AxNode), ProviderError> {
        let pids = self.element_guard(app)?;
        let seen = self.look_again(app, handle, &pids);
        self.forget(&pids);
        seen
    }

    /// Forgets what was read of the application's processes, `pids`, apart from the
    /// elements handed out and the password fields.
    fn forget(&mut self, pids: &[i32]) {
        let keep = self.handles.lock().nodes();
        if let Some(ax) = self.backend.accessibility() {
            ax.retain(pids, &keep);
        }
    }

    /// [`MacProvider::inspect`] for an application running in `pids`.
    fn look_again(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
        pids: &[i32],
    ) -> Result<(ElementNode, AxNode), ProviderError> {
        let stopped = self.stop_check();
        let Self {
            backend, handles, ..
        } = self;
        let (held_node, pid, print) = handles
            .lock()
            .get(handle)
            .filter(|held| held.app == *app && pids.contains(&held.pid))
            .map(|held| (held.node, held.pid, held.print.clone()))
            .ok_or(ProviderError::TargetGone)?;
        // Finding the application takes a while: a stop that landed meanwhile is followed
        // by no question to it.
        if stopped() {
            return Err(ProviderError::TargetGone);
        }
        let ax = backend
            .accessibility()
            .ok_or(ProviderError::UnsupportedAction)?;
        let mut tree = Tree::new(ax, stopped);
        let info = tree.info(held_node).map_err(fault)?.clone();

        // Up to the window it is in.
        let mut chain = vec![held_node];
        while let Some(parent) = tree.ax.parent(chain[chain.len() - 1]).map_err(fault)? {
            if tree.info(parent).map_err(fault)?.role == "AXApplication" {
                break;
            }
            if chain.len() > MAX_DEPTH || chain.contains(&parent) {
                return Err(ProviderError::TargetGone);
            }
            chain.push(parent);
        }
        // Nothing inside a secure field is looked at, also one that became secure since.
        for &ancestor in &chain[1..] {
            let info = tree.info(ancestor).map_err(fault)?;
            if handles.lock().secure(ancestor, info) {
                return Err(ProviderError::TargetGone);
            }
        }
        if chain.iter().any(|&n| tree.ax.foreign(n, pid)) {
            return Err(ProviderError::TargetGone);
        }
        let secure = handles.lock().secure(held_node, &info);
        let window = chain[chain.len() - 1];
        let windows = tree.ax.windows(pid).map_err(fault)?;
        if !windows.contains(&window) {
            return Err(ProviderError::TargetGone);
        }

        // Still shown by each ancestor, and behind nothing in any of them.
        let mut blocked = modal_window(&mut tree, pid, &windows).is_some_and(|m| m != Some(window));
        for i in 1..chain.len() {
            let children = tree.children(chain[i]).map_err(fault)?;
            if !children.truncated && !children.nodes.contains(&chain[i - 1]) {
                return Err(ProviderError::TargetGone);
            }
            blocked |= children.behind(chain[i - 1]);
        }
        if !secure {
            let own = tree.children(held_node).map_err(fault)?;
            blocked |= own.over.is_some() || own.unknown;
        }

        // The outermost web area: a dialog of the page is over its frames as well.
        if let Some(&area) = chain.iter().rev().find(|&&n| tree.role(n) == "AXWebArea") {
            let page = page_of(&mut tree, handles, area, pid, Instant::now() + FIND_TIME);
            blocked |= page.blocks(&chain);
        }

        if print_of(&mut tree, &info, &chain) != print {
            return Err(ProviderError::TargetGone);
        }
        let id = window_id(&mut tree, pid, &windows, window).ok_or(ProviderError::TargetGone)?;
        let seen = Seen {
            window: id,
            blocked,
            secure,
            browser: is_browser(app),
        };
        let node = describe(&mut tree, &info, &chain, handle.clone(), seen);
        Ok((node, held_node))
    }

    /// Asked again immediately before a change, as reading the element can take a while:
    /// the person, the lock screen and prompts, then the stop, which may land while the
    /// application is being asked.
    /// [`ProviderError::OwnWindow`] is the refusal answered `busy`: nothing was sent.
    fn may_act_on(&mut self, app: &AppId) -> Result<(), ProviderError> {
        if self.person_is_using(app) {
            return Err(ProviderError::OwnWindow);
        }
        if self.backend.screen_locked() {
            return Err(ProviderError::ScreenLocked);
        }
        if self.backend.permission_prompt_on_screen() {
            return Err(ProviderError::PermissionPrompt);
        }
        if self.interrupted() {
            return Err(ProviderError::TargetGone);
        }
        Ok(())
    }

    pub(super) fn press_at(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
    ) -> Result<(), ProviderError> {
        // Looked at again right before, so a dialog that just opened stops it.
        let (node, element) = self.inspect(app, handle)?;
        if node.secure {
            return Err(ProviderError::SecureInput);
        }
        if !node.enabled {
            return Err(ProviderError::TargetGone);
        }
        if !node.press {
            return Err(ProviderError::UnsupportedAction);
        }
        self.may_act_on(app)?;
        let ax = self
            .backend
            .accessibility()
            .ok_or(ProviderError::UnsupportedAction)?;
        let result = ax.press(element).map_err(effect_fault);
        // As after other input that can move the focus: what it opened may take it.
        self.wait(FOCUS_SETTLE_MS);
        result
    }

    pub(super) fn set_value_at(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
        value: &str,
    ) -> Result<(), ProviderError> {
        let (node, element) = self.inspect(app, handle)?;
        if node.secure {
            return Err(ProviderError::SecureInput);
        }
        if !node.enabled {
            return Err(ProviderError::TargetGone);
        }
        if !node.set_value {
            return Err(ProviderError::UnsupportedAction);
        }
        self.may_act_on(app)?;
        let result = self.replace_value(element, value);
        // As for a press: the application may open something on the new value.
        self.wait(FOCUS_SETTLE_MS);
        result
    }

    /// Sets the value of `element` and reads it back.
    fn replace_value(&mut self, element: AxNode, value: &str) -> Result<(), ProviderError> {
        let ax = self
            .backend
            .accessibility()
            .ok_or(ProviderError::UnsupportedAction)?;
        ax.set_value(element, value).map_err(effect_fault)?;
        // An application may accept the call and keep or reformat the old value: only the
        // value read back says it was replaced.
        for _ in 0..SETTLE_CHECKS {
            let ax = self
                .backend
                .accessibility()
                .ok_or(ProviderError::FailedAfterStart)?;
            if matches!(ax.value(element), Some(AxValue::Text(now)) if now == value) {
                return Ok(());
            }
            if self.interrupted() {
                break;
            }
            self.backend.sleep_ms(SETTLE_POLL_MS);
        }
        Err(ProviderError::FailedAfterStart)
    }

    /// True when `app` is in front or was a moment ago, or the person's pointer is on one of
    /// its windows while they are using the mouse or keyboard, and when this cannot be told.
    pub(super) fn person_is_using(&mut self, app: &AppId) -> bool {
        let idle = self.backend.seconds_since_human_input();
        let cursor = self.backend.cursor();
        let Some(ax) = self.backend.accessibility() else {
            return true;
        };
        let pids = ax.pids(app);
        let front = ax.front_pids();
        if pids.is_empty() || front.is_empty() {
            return true;
        }
        if pids
            .iter()
            .any(|&pid| front.contains(&pid) || ax.front_within(pid, PERSON_RECENT))
        {
            return true;
        }
        let (Some(idle), Some(at)) = (idle, cursor) else {
            return true;
        };
        if idle >= PERSON_RECENT.as_secs_f64() {
            return false;
        }
        pids.iter().any(|&pid| match ax.screen_windows(pid) {
            None => true,
            Some(windows) => windows.iter().any(|w| {
                let b = w.bounds;
                at.x >= b.x as f64
                    && at.y >= b.y as f64
                    && at.x < b.x as f64 + f64::from(b.width)
                    && at.y < b.y as f64 + f64::from(b.height)
            }),
        })
    }
}
