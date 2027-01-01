//! The AT-SPI2 accessibility bus over D-Bus (zbus, blocking). Only reads, `DoAction`,
//! `SetTextContents` and a value's `CurrentValue` are called: nothing that gives a window
//! the focus, moves the pointer, sends a key or uses the clipboard.
//!
//! The bus is the one this session's `org.a11y.Bus` names, so a virtual screen's broker
//! sees its own applications only. It does not switch accessibility on: an application
//! whose toolkit publishes no tree is reported as unsupported.

use crate::accessibility::{A11yError, Accessibility, NodeInfo, Numeric, ObjectRef, Process};
use crate::backend::FocusBus;
use crate::identity::{boot, identify};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use zbus::blocking::connection::Builder;
use zbus::blocking::Connection;
use zbus::message::Message;
use zbus::zvariant::{DynamicType, OwnedObjectPath, OwnedValue, Value};

/// How long one call may take. A stop is noticed between two calls, so an application that
/// stops answering holds it up for this long at most.
const CALL_TIME: Duration = Duration::from_millis(500);
/// How long one call of the checks before typing may take, so that a stop does not wait
/// longer than it may on a program that stops answering.
const FOCUS_CALL_TIME: Duration = Duration::from_millis(150);
/// The most objects an application's own search is asked for.
const FOCUS_MATCHES: i32 = 16;
const REGISTRY: &str = "org.a11y.atspi.Registry";
const ROOT: &str = "/org/a11y/atspi/accessible/root";
const NO_OBJECT: &str = "/org/a11y/atspi/null";
const ACCESSIBLE: &str = "org.a11y.atspi.Accessible";
const ACTION: &str = "org.a11y.atspi.Action";
const TEXT: &str = "org.a11y.atspi.Text";
const EDITABLE: &str = "org.a11y.atspi.EditableText";
const VALUE: &str = "org.a11y.atspi.Value";
const HYPERLINK: &str = "org.a11y.atspi.Hyperlink";
const COLLECTION: &str = "org.a11y.atspi.Collection";
const COMPONENT: &str = "org.a11y.atspi.Component";
/// `AtspiCollectionMatchType`: all of what is listed, which an empty list always is.
const MATCH_ALL: i32 = 1;
/// `AtspiCollectionSortOrder`: the application's own order.
const SORT_CANONICAL: u32 = 1;

/// A connection to the accessibility bus.
#[derive(Debug)]
pub(crate) struct AtspiBus {
    connection: Connection,
    boot: Option<String>,
    broken: AtomicBool,
}

/// The connection, opened when first needed and again after it broke.
#[derive(Debug)]
pub(crate) struct AtspiLink {
    held: Mutex<Option<Arc<AtspiBus>>>,
    call_time: Duration,
}

impl Default for AtspiLink {
    fn default() -> Self {
        Self {
            held: Mutex::new(None),
            call_time: CALL_TIME,
        }
    }
}

/// Why there is no connection.
enum NoBus {
    Absent,
    Unreachable,
}

impl AtspiLink {
    /// A link for the checks before typing.
    pub fn for_focus() -> Self {
        Self {
            held: Mutex::new(None),
            call_time: FOCUS_CALL_TIME,
        }
    }

    fn open(&self) -> Result<Arc<AtspiBus>, NoBus> {
        let mut held = self.held.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(bus) = held.as_ref().filter(|b| !b.broken.load(Ordering::SeqCst)) {
            return Ok(Arc::clone(bus));
        }
        *held = None;
        let bus = Arc::new(AtspiBus::connect(self.call_time)?);
        *held = Some(Arc::clone(&bus));
        Ok(bus)
    }

    /// The bus, or `None` when this session has none.
    pub fn get(&self) -> Option<Arc<dyn Accessibility>> {
        self.open().ok().map(|bus| bus as Arc<dyn Accessibility>)
    }

    /// The bus, with a missing one told from one that does not answer.
    pub fn focus_bus(&self) -> FocusBus {
        match self.open() {
            Ok(bus) => FocusBus::Bus(bus),
            Err(NoBus::Absent) => FocusBus::Absent,
            Err(NoBus::Unreachable) => FocusBus::Unreachable,
        }
    }
}

fn open(builder: zbus::Result<Builder<'_>>, call_time: Duration) -> zbus::Result<Connection> {
    builder?.method_timeout(call_time).build()
}

/// A session with no bus, or no accessibility service on it, has none; one that takes too
/// long to answer has not said.
fn no_bus(e: &zbus::Error) -> NoBus {
    match e {
        zbus::Error::InputOutput(io) if io.kind() == std::io::ErrorKind::TimedOut => {
            NoBus::Unreachable
        }
        _ => NoBus::Absent,
    }
}

impl AtspiBus {
    fn connect(call_time: Duration) -> Result<Self, NoBus> {
        let address = |session: Connection| -> zbus::Result<String> {
            session
                .call_method(
                    Some("org.a11y.Bus"),
                    "/org/a11y/bus",
                    Some("org.a11y.Bus"),
                    "GetAddress",
                    &(),
                )?
                .body()
                .deserialize()
        };
        let address = open(Builder::session(), call_time)
            .and_then(address)
            .map_err(|e| no_bus(&e))?;
        Ok(Self {
            connection: open(Builder::address(address.as_str()), call_time)
                .map_err(|_| NoBus::Unreachable)?,
            boot: boot(),
            broken: AtomicBool::new(false),
        })
    }

    fn failed(&self, e: zbus::Error) -> A11yError {
        match &e {
            zbus::Error::MethodError(name, ..) => match name.as_str() {
                "org.freedesktop.DBus.Error.UnknownObject"
                | "org.freedesktop.DBus.Error.UnknownMethod"
                | "org.freedesktop.DBus.Error.UnknownInterface"
                | "org.freedesktop.DBus.Error.ServiceUnknown"
                | "org.freedesktop.DBus.Error.NameHasNoOwner" => A11yError::Gone,
                _ => A11yError::Failed,
            },
            zbus::Error::InputOutput(io) if io.kind() != std::io::ErrorKind::TimedOut => {
                self.broken.store(true, Ordering::SeqCst);
                A11yError::Failed
            }
            _ => A11yError::Failed,
        }
    }

    fn call<B>(
        &self,
        at: &ObjectRef,
        interface: &str,
        method: &str,
        body: &B,
    ) -> Result<Message, A11yError>
    where
        B: serde::Serialize + DynamicType,
    {
        self.connection
            .call_method(
                Some(at.bus.as_str()),
                at.path.as_str(),
                Some(interface),
                method,
                body,
            )
            .map_err(|e| self.failed(e))
    }

    fn reply<T, B>(
        &self,
        at: &ObjectRef,
        interface: &str,
        method: &str,
        body: &B,
    ) -> Result<T, A11yError>
    where
        T: for<'d> serde::Deserialize<'d> + zbus::zvariant::Type,
        B: serde::Serialize + DynamicType,
    {
        self.call(at, interface, method, body)?
            .body()
            .deserialize()
            .map_err(|_| A11yError::Failed)
    }

    fn property<T>(&self, at: &ObjectRef, interface: &str, name: &str) -> Result<T, A11yError>
    where
        T: TryFrom<OwnedValue>,
    {
        let value: OwnedValue = self.reply(
            at,
            "org.freedesktop.DBus.Properties",
            "Get",
            &(interface, name),
        )?;
        T::try_from(value).map_err(|_| A11yError::Failed)
    }
}

fn object((bus, path): (String, OwnedObjectPath)) -> Option<ObjectRef> {
    let path = path.as_str().to_owned();
    (!bus.is_empty() && path != NO_OBJECT).then_some(ObjectRef { bus, path })
}

/// AT-SPI's two words of state bits as one.
fn state_bits(states: &[u32]) -> u64 {
    let word = |i: usize| u64::from(states.get(i).copied().unwrap_or_default());
    word(0) | word(1) << 32
}

impl Accessibility for AtspiBus {
    fn applications(&self) -> Result<Vec<(ObjectRef, i32)>, A11yError> {
        let registry = ObjectRef {
            bus: REGISTRY.into(),
            path: ROOT.into(),
        };
        let apps: Vec<(String, OwnedObjectPath)> =
            self.reply(&registry, ACCESSIBLE, "GetChildren", &())?;
        Ok(apps
            .into_iter()
            .filter_map(object)
            .filter_map(|root| {
                let pid = self.connection_pid(&root.bus)?;
                Some((root, pid))
            })
            .collect())
    }

    fn connection_pid(&self, bus: &str) -> Option<i32> {
        let daemon = ObjectRef {
            bus: "org.freedesktop.DBus".into(),
            path: "/org/freedesktop/DBus".into(),
        };
        let pid: u32 = self
            .reply(
                &daemon,
                "org.freedesktop.DBus",
                "GetConnectionUnixProcessID",
                &bus,
            )
            .ok()?;
        i32::try_from(pid).ok().filter(|p| *p > 0)
    }

    fn process(&self, pid: i32) -> Option<Process> {
        identify(pid, self.boot.as_deref()?)
    }

    fn boot(&self) -> Option<&str> {
        self.boot.as_deref()
    }

    fn node(&self, at: &ObjectRef) -> Result<NodeInfo, A11yError> {
        let role: u32 = self.reply(at, ACCESSIBLE, "GetRole", &())?;
        let states: Vec<u32> = self.reply(at, ACCESSIBLE, "GetState", &())?;
        Ok(NodeInfo {
            role,
            states: state_bits(&states),
            name: self.property(at, ACCESSIBLE, "Name")?,
        })
    }

    fn children(
        &self,
        at: &ObjectRef,
        max: usize,
        stopped: &dyn Fn() -> bool,
    ) -> Result<(Vec<ObjectRef>, bool), A11yError> {
        let count: i32 = self.property(at, ACCESSIBLE, "ChildCount")?;
        let count = usize::try_from(count).unwrap_or_default();
        if count == 0 {
            return Ok((Vec::new(), false));
        }
        if count <= max {
            let all: Vec<(String, OwnedObjectPath)> =
                self.reply(at, ACCESSIBLE, "GetChildren", &())?;
            let more = all.len() > max;
            return Ok((all.into_iter().take(max).filter_map(object).collect(), more));
        }
        // A longer list is read one child at a time: asking for all of it can take longer
        // than a stop may wait, and millions of cells would not be answered.
        let mut children = Vec::new();
        for i in 0..max {
            if stopped() {
                break;
            }
            let index = i32::try_from(i).map_err(|_| A11yError::Failed)?;
            let child: (String, OwnedObjectPath) =
                self.reply(at, ACCESSIBLE, "GetChildAtIndex", &index)?;
            children.extend(object(child));
        }
        Ok((children, true))
    }

    fn interfaces(&self, at: &ObjectRef) -> Result<Vec<String>, A11yError> {
        let names: Vec<String> = self.reply(at, ACCESSIBLE, "GetInterfaces", &())?;
        Ok(names
            .into_iter()
            .map(|n| match n.strip_prefix("org.a11y.atspi.") {
                Some(short) => short.to_owned(),
                None => n,
            })
            .collect())
    }

    fn role_and_states(&self, at: &ObjectRef) -> Result<(u32, u64), A11yError> {
        let role: u32 = self.reply(at, ACCESSIBLE, "GetRole", &())?;
        let states: Vec<u32> = self.reply(at, ACCESSIBLE, "GetState", &())?;
        Ok((role, state_bits(&states)))
    }

    fn focused_below(&self, root: &ObjectRef) -> Result<Vec<ObjectRef>, A11yError> {
        let states = vec![1i32 << crate::elements::state::FOCUSED, 0];
        let rule = (
            states,
            MATCH_ALL,
            HashMap::<&str, &str>::new(),
            MATCH_ALL,
            vec![0i32; 4],
            MATCH_ALL,
            Vec::<&str>::new(),
            MATCH_ALL,
            false,
        );
        let matches = self.reply::<Vec<(String, OwnedObjectPath)>, _>(
            root,
            COLLECTION,
            "GetMatches",
            &(rule, SORT_CANONICAL, FOCUS_MATCHES, true),
        );
        match matches {
            Ok(found) => Ok(found.into_iter().filter_map(object).collect()),
            // A toolkit without the interface offers no search of its own.
            Err(A11yError::Gone) => Ok(Vec::new()),
            Err(e) => Err(e),
        }
    }

    fn attributes(&self, at: &ObjectRef) -> Result<HashMap<String, String>, A11yError> {
        self.reply(at, ACCESSIBLE, "GetAttributes", &())
    }

    fn child_at(&self, at: &ObjectRef, x: i32, y: i32) -> Result<Option<ObjectRef>, A11yError> {
        let reply = self.connection.call_method(
            Some(at.bus.as_str()),
            at.path.as_str(),
            Some(COMPONENT),
            "GetAccessibleAtPoint",
            // Coordinates of the screen.
            &(x, y, 0u32),
        );
        match reply {
            Ok(reply) => reply
                .body()
                .deserialize()
                .map(object)
                .map_err(|_| A11yError::Failed),
            // A program that answers that it has no such search names no child.
            Err(zbus::Error::MethodError(name, ..))
                if name.as_str() != "org.freedesktop.DBus.Error.NoReply" =>
            {
                Ok(None)
            }
            Err(e) => Err(self.failed(e)),
        }
    }

    fn input_type(&self, at: &ObjectRef) -> Option<String> {
        let mut attributes: HashMap<String, String> =
            self.reply(at, ACCESSIBLE, "GetAttributes", &()).ok()?;
        attributes
            .remove("text-input-type")
            .or_else(|| attributes.remove("xml-input-type"))
    }

    fn link_uri(&self, at: &ObjectRef) -> Option<String> {
        self.reply(at, HYPERLINK, "GetURI", &0i32).ok()
    }

    fn actions(&self, at: &ObjectRef) -> Result<Vec<String>, A11yError> {
        let count: i32 = self.property(at, ACTION, "NActions")?;
        (0..count.clamp(0, 16))
            .map(|i| self.reply(at, ACTION, "GetName", &i))
            .collect()
    }

    fn text(&self, at: &ObjectRef, max: usize) -> Result<String, A11yError> {
        let count: i32 = self.property(at, TEXT, "CharacterCount")?;
        let end = count.clamp(0, i32::try_from(max).unwrap_or(i32::MAX));
        self.reply(at, TEXT, "GetText", &(0i32, end))
    }

    fn number(&self, at: &ObjectRef) -> Result<Numeric, A11yError> {
        Ok(Numeric {
            current: self.property(at, VALUE, "CurrentValue")?,
            minimum: self.property(at, VALUE, "MinimumValue")?,
            maximum: self.property(at, VALUE, "MaximumValue")?,
        })
    }

    fn do_action(&self, at: &ObjectRef, index: usize) -> Result<bool, A11yError> {
        let index = i32::try_from(index).map_err(|_| A11yError::Gone)?;
        self.reply(at, ACTION, "DoAction", &index)
    }

    fn set_text(&self, at: &ObjectRef, text: &str) -> Result<bool, A11yError> {
        self.reply(at, EDITABLE, "SetTextContents", &text)
    }

    fn set_number(&self, at: &ObjectRef, value: f64) -> Result<(), A11yError> {
        self.call(
            at,
            "org.freedesktop.DBus.Properties",
            "Set",
            &(VALUE, "CurrentValue", Value::F64(value)),
        )
        .map(drop)
    }
}
