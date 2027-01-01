//! What the background element actions need from the desktop: the accessibility bus
//! (AT-SPI2) and who runs each connection on it. The `atspi` module implements it over
//! D-Bus on Linux; tests implement it in memory, so the rules in `elements` are checked on
//! every OS.
//!
//! Nothing here moves the pointer, sends a key, gives a window the focus or touches the
//! clipboard, and no method that would (`Component.GrabFocus`, `EditableText.PasteText`
//! and the like) is part of it.

use dewee_desktop_control::AppId;
use std::collections::HashMap;
use std::fmt;

/// One object on the accessibility bus: the connection that publishes it and its path. Both
/// are unique while the bus runs, so it names one object, never a position in a tree.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ObjectRef {
    /// The unique bus name of the connection publishing it.
    pub bus: String,
    /// Its object path there.
    pub path: String,
}

/// Why the accessibility bus did not answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum A11yError {
    /// The object, or the application publishing it, no longer exists. Nothing happened.
    Gone,
    /// No answer, or another failure. A call that changes something may have done so.
    Failed,
}

/// An object's role, state and name, as AT-SPI2 numbers and reports them.
#[derive(Clone, PartialEq, Eq, Default)]
pub struct NodeInfo {
    /// `AtspiRole`.
    pub role: u32,
    /// `AtspiStateType` bits.
    pub states: u64,
    /// The accessible name. It is on the person's screen: never log it.
    pub name: String,
}

impl fmt::Debug for NodeInfo {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "NodeInfo(role {}, states {:#x})", self.role, self.states)
    }
}

/// A process, as far as matching it to an application needs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Process {
    /// When it started, in clock ticks since boot.
    pub start: u64,
    /// The app it runs, named as its windows name it.
    pub app: AppId,
    /// Its parent's pid.
    pub parent: i32,
}

/// The number a slider or spin button holds, with its limits.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Numeric {
    /// The current value.
    pub current: f64,
    /// The smallest it takes.
    pub minimum: f64,
    /// The largest it takes.
    pub maximum: f64,
}

/// The accessibility bus of the session.
pub trait Accessibility: Send + Sync + fmt::Debug {
    /// The root object of every application on the bus, with the pid of its connection.
    fn applications(&self) -> Result<Vec<(ObjectRef, i32)>, A11yError>;

    /// The pid of the connection `bus`, as the bus knows it.
    fn connection_pid(&self, bus: &str) -> Option<i32>;

    /// The process `pid`, when it can be identified.
    fn process(&self, pid: i32) -> Option<Process>;

    /// This boot's tag ([`crate::boot_tag`]).
    fn boot(&self) -> Option<&str>;

    /// The object's role, state and name.
    fn node(&self, at: &ObjectRef) -> Result<NodeInfo, A11yError>;

    /// The object's first `max` children, and whether it has more. Once `stopped` says so,
    /// no further call is made and what was read so far is returned.
    fn children(
        &self,
        at: &ObjectRef,
        max: usize,
        stopped: &dyn Fn() -> bool,
    ) -> Result<(Vec<ObjectRef>, bool), A11yError>;

    /// The interfaces it implements, without the `org.a11y.atspi.` prefix.
    fn interfaces(&self, at: &ObjectRef) -> Result<Vec<String>, A11yError>;

    /// The input type a web engine reports for it, such as `password`.
    fn input_type(&self, at: &ObjectRef) -> Option<String>;

    /// The address a link leads to, when the object says.
    fn link_uri(&self, at: &ObjectRef) -> Option<String>;

    /// The object's role and states, without reading its name.
    fn role_and_states(&self, at: &ObjectRef) -> Result<(u32, u64), A11yError> {
        self.node(at).map(|n| (n.role, n.states))
    }

    /// The objects below `root` that say they have the keyboard focus, as the application's
    /// own search finds them; empty where it offers none.
    fn focused_below(&self, _root: &ObjectRef) -> Result<Vec<ObjectRef>, A11yError> {
        Ok(Vec::new())
    }

    /// The object's attributes, such as a web engine's input type and tag.
    fn attributes(&self, at: &ObjectRef) -> Result<HashMap<String, String>, A11yError> {
        Ok(self
            .input_type(at)
            .map(|t| HashMap::from([("text-input-type".to_owned(), t)]))
            .unwrap_or_default())
    }

    /// The child of `at` at this point of the screen; `None` where the application names
    /// none, an error where it does not answer.
    fn child_at(&self, _at: &ObjectRef, _x: i32, _y: i32) -> Result<Option<ObjectRef>, A11yError> {
        Ok(None)
    }

    /// The names of its actions, in the order `do_action` numbers them.
    fn actions(&self, at: &ObjectRef) -> Result<Vec<String>, A11yError>;

    /// The first `max` characters of its text.
    fn text(&self, at: &ObjectRef, max: usize) -> Result<String, A11yError>;

    /// Its number and limits.
    fn number(&self, at: &ObjectRef) -> Result<Numeric, A11yError>;

    /// Performs its action `index`; false when the application did not.
    fn do_action(&self, at: &ObjectRef, index: usize) -> Result<bool, A11yError>;

    /// Replaces its whole text; false when the application did not.
    fn set_text(&self, at: &ObjectRef, text: &str) -> Result<bool, A11yError>;

    /// Sets its number.
    fn set_number(&self, at: &ObjectRef, value: f64) -> Result<(), A11yError>;
}
