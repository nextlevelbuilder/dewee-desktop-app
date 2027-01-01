//! What the provider needs from the Accessibility interface for background element actions,
//! as safe calls. The `mac` module implements it over `AXUIElement`; tests implement it in
//! memory.
//!
//! An element is named by an [`AxNode`], which stands for one accessibility object, not for
//! a place in a tree: the same object always has the same node while it is kept, and a node
//! whose object is gone answers [`AxFault::Gone`], never whatever took its place.

use dewee_desktop_control::{AppId, Bounds, WindowId};
use std::collections::HashSet;
use std::time::Duration;

/// One accessibility object. Numbers are never given out twice.
pub type AxNode = u64;

/// The OS this backend runs on, as background support declares it.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct OsRelease {
    /// The product version, such as `15.2`.
    pub version: Option<String>,
    /// The build, such as `24C101`.
    pub build: Option<String>,
}

/// Why an Accessibility call failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AxFault {
    /// The object no longer exists.
    Gone,
    /// The person has not let this process use Accessibility.
    NotPermitted,
    /// The object does not offer the attribute or action; nothing happened.
    Unsupported,
    /// The application did not answer in time, or anything else: an action may have
    /// happened.
    NoAnswer,
}

/// What an element says about itself. Never its value: that is read on its own, and only for
/// an element that is not secure.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AxInfo {
    /// `AXRole`.
    pub role: String,
    /// `AXSubrole`, empty when it has none.
    pub subrole: String,
    /// `AXTitle`.
    pub title: String,
    /// `AXDescription`.
    pub description: String,
    /// The text of the element `AXTitleUIElement` names, its label.
    pub label: String,
    /// `AXPlaceholderValue`.
    pub placeholder: String,
    /// `AXIdentifier`.
    pub identifier: String,
    /// The scheme of `AXURL`, lower case.
    pub url_scheme: String,
    /// `AXEnabled`; true for an element without it.
    pub enabled: bool,
    /// `AXModal`.
    pub modal: bool,
    /// `AXElementBusy`, as a web page that is still loading says.
    pub busy: bool,
    /// `AXContainsProtectedContent`.
    pub protected: bool,
    /// From `AXPosition` and `AXSize`, in global points.
    pub frame: Option<Bounds>,
}

/// An element's value.
#[derive(Debug, Clone, PartialEq)]
pub enum AxValue {
    /// A string.
    Text(String),
    /// A number, as a checkbox or a slider reports.
    Number(f64),
    /// A boolean.
    Flag(bool),
}

/// One on-screen window of a process, in the window server's order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScreenWindow {
    /// Its id.
    pub id: WindowId,
    /// Bounds in global points.
    pub bounds: Bounds,
    /// Its title, when the window server shares it.
    pub title: Option<String>,
    /// True for a window `windows.list` reports and a `window:` target can name.
    pub listed: bool,
}

/// Whether a process running the executable `other` shows views that are part of the
/// application running `app`: a helper inside the application's own bundle, or a WebKit web
/// content process. Anything else is another program, such as the system's file panel.
pub fn part_of(app: &str, other: &str) -> bool {
    let web_content = other
        .rsplit('/')
        .next()
        .is_some_and(|name| name.starts_with("com.apple.WebKit.WebContent"))
        && other.contains("/WebKit.framework/");
    web_content || bundled(app, other)
}

/// Whether the executable `other` lies inside the application bundle that `app` runs from.
pub(crate) fn bundled(app: &str, other: &str) -> bool {
    app.find(".app/")
        .is_some_and(|end| other.starts_with(&app[..end + ".app/".len()]))
}

/// The Accessibility calls, and what goes with them. Only [`AxTree::press`] and
/// [`AxTree::set_value`] have an effect, and none of them activates an application, raises a
/// window, moves the pointer, sends a key or touches the clipboard.
pub trait AxTree {
    /// Every running process of the application.
    fn pids(&self, app: &AppId) -> Vec<i32>;
    /// The processes in front now; empty when it cannot be told.
    fn front_pids(&self) -> Vec<i32>;
    /// True when `pid` was seen in front within the last `within`.
    fn front_within(&self, pid: i32, within: Duration) -> bool;
    /// The on-screen windows of `pid`, frontmost first; `None` when they cannot be read.
    fn screen_windows(&self, pid: i32) -> Option<Vec<ScreenWindow>>;
    /// The windows `pid` publishes through Accessibility.
    fn windows(&mut self, pid: i32) -> Result<Vec<AxNode>, AxFault>;
    /// True when the element belongs to another program than the process `pid` it was
    /// reached from: neither that process nor one that is [`part_of`] it.
    fn foreign(&mut self, node: AxNode, pid: i32) -> bool;
    /// What the element says about itself, without its value.
    fn info(&mut self, node: AxNode) -> Result<AxInfo, AxFault>;
    /// The element's value, when it has one. Never asked of a secure element.
    fn value(&mut self, node: AxNode) -> Option<AxValue>;
    /// How many children the element has.
    fn child_count(&mut self, node: AxNode) -> Result<usize, AxFault>;
    /// Its children from the one at `from` (less than [`AxTree::child_count`]), at most
    /// `count` of them. The provider asks a few at a time, so that a stop ends a long list
    /// between two calls.
    fn children(&mut self, node: AxNode, from: usize, count: usize)
        -> Result<Vec<AxNode>, AxFault>;
    /// The parent, or `None` at the top of the tree.
    fn parent(&mut self, node: AxNode) -> Result<Option<AxNode>, AxFault>;
    /// True when the element offers `AXPress`.
    fn can_press(&mut self, node: AxNode) -> bool;
    /// True when its `AXValue` can be set.
    fn can_set_value(&mut self, node: AxNode) -> bool;
    /// Performs `AXPress` once.
    fn press(&mut self, node: AxNode) -> Result<(), AxFault>;
    /// Sets `AXValue` to `value`.
    fn set_value(&mut self, node: AxNode, value: &str) -> Result<(), AxFault>;
    /// Forgets the elements reached through the processes `pids`, those in `keep` aside.
    /// Elements reached through other processes are another application's, which a command
    /// on another lane may be reading.
    fn retain(&mut self, pids: &[i32], keep: &HashSet<AxNode>);
}
