//! The Accessibility interface (`AXUIElement`) behind [`AxTree`]. Only public attributes and
//! actions are used, and nothing here activates an application or raises a window.

use super::{find_running, is_regular, running_app_id, running_apps, windows, System};
use crate::ax::{part_of, AxFault, AxInfo, AxNode, AxTree, AxValue, ScreenWindow};
use dewee_desktop_control::{AppId, Bounds};
use objc2_app_kit::{NSRunningApplication, NSWorkspace};
use objc2_application_services::{
    AXCopyMultipleAttributeOptions, AXError, AXUIElement, AXValue as AxBoxed, AXValueType,
};
use objc2_core_foundation::{
    CFArray, CFBoolean, CFNumber, CFRetained, CFString, CFType, CGPoint, CGRect, CGSize, CFURL,
};
use std::collections::{HashMap, HashSet};
use std::ptr::NonNull;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// How long one question to an application may take, and an action or a new value, which an
/// application carries out before it answers.
pub(super) const QUESTION_TIMEOUT: f32 = 1.0;
/// How long the focus and hit-test questions before keyboard and pointer input may take.
/// Longer than [`QUESTION_TIMEOUT`]: an application busy for a moment answers late, and
/// typing into it waits for that. One silent longer holds a stop no longer than this.
pub(super) const LIVE_TIMEOUT: f32 = 4.0;
const EFFECT_TIMEOUT: f32 = 2.0;

/// The elements named so far. An [`AXUIElement`] compares equal to another for the same
/// accessibility object, so one object keeps one node.
#[derive(Default)]
struct Table {
    ids: HashMap<CFRetained<AXUIElement>, AxNode>,
    /// Each node's element, and the process it was last reached through.
    elements: HashMap<AxNode, (CFRetained<AXUIElement>, i32)>,
    next: AxNode,
}

/// The table of one backend and its element lanes: a node names the same element on each.
/// Locked to look up or add an entry, never across a question to an application.
#[derive(Clone, Default)]
pub(super) struct Nodes(Arc<Mutex<Table>>);

// SAFETY: an AXUIElement is an immutable reference to an element of another process, which
// holds no thread's state, and CoreFoundation's retain, release, equality and hash are
// thread-safe. The table is reached only under its lock, and the commands that may send
// messages to one application's elements never run at the same time.
unsafe impl Send for Table {}

impl Nodes {
    fn lock(&self) -> MutexGuard<'_, Table> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The node of `element`, reached through the process `pid`.
    fn intern(&self, element: CFRetained<AXUIElement>, pid: i32) -> AxNode {
        let mut table = self.lock();
        if let Some(&node) = table.ids.get(&element) {
            if let Some(entry) = table.elements.get_mut(&node) {
                entry.1 = pid;
            }
            return node;
        }
        table.next += 1;
        let node = table.next;
        table.ids.insert(element.clone(), node);
        table.elements.insert(node, (element, pid));
        node
    }

    /// The element of `node`, with how long it may take to answer, and the process it was
    /// reached through.
    fn get(&self, node: AxNode, timeout: f32) -> Result<(CFRetained<AXUIElement>, i32), AxFault> {
        let (element, pid) = self
            .lock()
            .elements
            .get(&node)
            .map(|(element, pid)| (element.clone(), *pid))
            .ok_or(AxFault::Gone)?;
        set_timeout(&element, timeout);
        Ok((element, pid))
    }

    fn retain(&self, pids: &[i32], keep: &HashSet<AxNode>) {
        let mut table = self.lock();
        table
            .elements
            .retain(|node, (_, pid)| keep.contains(node) || !pids.contains(pid));
        let Table { ids, elements, .. } = &mut *table;
        ids.retain(|_, node| elements.contains_key(node));
    }
}

pub(super) fn set_timeout(element: &AXUIElement, seconds: f32) {
    // SAFETY: it only sets how long calls on this element wait; a negative value is the only
    // invalid one, and the callers pass positive constants.
    let _ = unsafe { element.set_messaging_timeout(seconds) };
}

fn fault(error: AXError) -> AxFault {
    match error {
        AXError::InvalidUIElement => AxFault::Gone,
        AXError::APIDisabled => AxFault::NotPermitted,
        AXError::ActionUnsupported
        | AXError::AttributeUnsupported
        | AXError::ParameterizedAttributeUnsupported => AxFault::Unsupported,
        _ => AxFault::NoAnswer,
    }
}

fn name(attribute: &'static str) -> CFRetained<CFString> {
    CFString::from_static_str(attribute)
}

/// Copies one attribute, or the AXError that refused it.
fn copy(element: &AXUIElement, attribute: &'static str) -> Result<CFRetained<CFType>, AXError> {
    let mut out: *const CFType = std::ptr::null();
    // SAFETY: `out` is a valid place for the copied value, which the call returns +1
    // retained on success and leaves untouched on failure.
    let error = unsafe { element.copy_attribute_value(&name(attribute), NonNull::from(&mut out)) };
    match NonNull::new(out.cast_mut()) {
        // SAFETY: a successful copy returns a +1 retained CF object, owned from here on.
        Some(out) if error == AXError::Success => Ok(unsafe { CFRetained::from_raw(out) }),
        _ if error == AXError::Success => Err(AXError::NoValue),
        _ => Err(error),
    }
}

fn element_of(value: CFRetained<CFType>) -> Option<CFRetained<AXUIElement>> {
    value.downcast::<AXUIElement>().ok()
}

fn text_of(value: &CFType) -> String {
    value
        .downcast_ref::<CFString>()
        .map(ToString::to_string)
        .unwrap_or_default()
}

fn flag_of(value: &CFType) -> Option<bool> {
    value.downcast_ref::<CFBoolean>().map(CFBoolean::as_bool)
}

fn frame_of(position: &CFType, size: &CFType) -> Option<Bounds> {
    let position = position.downcast_ref::<AxBoxed>()?;
    let size = size.downcast_ref::<AxBoxed>()?;
    let mut origin = CGPoint::new(0.0, 0.0);
    let mut extent = CGSize::new(0.0, 0.0);
    // SAFETY: each output is the struct its AXValueType names, valid and writable for the
    // call; a value of another type makes the call return false without writing.
    let read = unsafe {
        position.value(AXValueType::CGPoint, NonNull::from(&mut origin).cast())
            && size.value(AXValueType::CGSize, NonNull::from(&mut extent).cast())
    };
    read.then(|| windows::round_bounds(CGRect::new(origin, extent)))
        .flatten()
}

/// The label an element's `AXTitleUIElement` shows.
fn label_of(value: &CFType) -> String {
    let Some(label) = value.downcast_ref::<AXUIElement>() else {
        return String::new();
    };
    set_timeout(label, QUESTION_TIMEOUT);
    // Only static text has its words in its value; nothing else is asked for one.
    let is_text = copy(label, "AXRole").is_ok_and(|r| text_of(&r) == "AXStaticText");
    let attribute = if is_text { "AXValue" } else { "AXTitle" };
    copy(label, attribute)
        .map(|v| text_of(&v))
        .unwrap_or_default()
}

/// The attributes [`AxTree::info`] asks for, in one call. `AXValue` is not one of them.
const INFO: [&str; 14] = [
    "AXRole",
    "AXSubrole",
    "AXTitle",
    "AXDescription",
    "AXIdentifier",
    "AXPlaceholderValue",
    "AXEnabled",
    "AXModal",
    "AXContainsProtectedContent",
    "AXURL",
    "AXPosition",
    "AXSize",
    "AXTitleUIElement",
    "AXElementBusy",
];

fn info_of(element: &AXUIElement) -> Result<AxInfo, AxFault> {
    let names: Vec<CFRetained<CFString>> = INFO.iter().map(|a| name(a)).collect();
    let names = CFArray::from_retained_objects(&names);
    let mut out: *const CFArray = std::ptr::null();
    // SAFETY: `names` is an array of CFStrings, and `out` a valid place for the +1 retained
    // array of values returned on success.
    let error = unsafe {
        element.copy_multiple_attribute_values(
            names.as_opaque(),
            AXCopyMultipleAttributeOptions(0),
            NonNull::from(&mut out),
        )
    };
    let out = NonNull::new(out.cast_mut())
        .filter(|_| error == AXError::Success)
        .ok_or_else(|| fault(error))?;
    // SAFETY: a successful call returns a +1 retained array.
    let out = unsafe { CFRetained::from_raw(out) };
    // SAFETY: it holds one CF object per name asked, an AXValue of type AXError standing in
    // for one that could not be read.
    let out: CFRetained<CFArray<CFType>> = unsafe { CFRetained::cast_unchecked(out) };
    let values: Vec<CFRetained<CFType>> = out.iter().collect();
    let [role, subrole, title, description, identifier, placeholder, enabled, modal, protected, url, position, size, label, busy] =
        &values[..]
    else {
        return Err(AxFault::NoAnswer);
    };
    let role = text_of(role);
    // A destroyed element answers each attribute with an error instead of the whole call.
    if role.is_empty() {
        return Err(AxFault::Gone);
    }
    let url_scheme = url
        .downcast_ref::<CFURL>()
        .and_then(|u| u.scheme())
        .map(|s| s.to_string().to_ascii_lowercase())
        .unwrap_or_default();
    Ok(AxInfo {
        role,
        subrole: text_of(subrole),
        title: text_of(title),
        description: text_of(description),
        label: label_of(label),
        placeholder: text_of(placeholder),
        identifier: text_of(identifier),
        url_scheme,
        enabled: flag_of(enabled).unwrap_or(true),
        modal: flag_of(modal).unwrap_or(false),
        busy: flag_of(busy).unwrap_or(false),
        protected: flag_of(protected).unwrap_or(false),
        frame: frame_of(position, size),
    })
}

/// How many values an attribute that lists them has; none for an element without it.
fn count_of(element: &AXUIElement, attribute: &'static str) -> Result<usize, AxFault> {
    let mut count: isize = 0;
    // SAFETY: `count` is a valid place for the number of values.
    let error =
        unsafe { element.attribute_value_count(&name(attribute), NonNull::from(&mut count)) };
    match error {
        AXError::Success => Ok(usize::try_from(count).unwrap_or(0)),
        AXError::NoValue | AXError::AttributeUnsupported => Ok(0),
        e => Err(fault(e)),
    }
}

/// The elements of an attribute that lists them, from the one at `from`, at most `count`.
fn elements_of(
    element: &AXUIElement,
    attribute: &'static str,
    from: usize,
    count: usize,
) -> Result<Vec<CFRetained<AXUIElement>>, AxFault> {
    let (Ok(from), Ok(count)) = (isize::try_from(from), isize::try_from(count)) else {
        return Err(AxFault::NoAnswer);
    };
    if count == 0 {
        return Ok(Vec::new());
    }
    let mut out: *const CFArray = std::ptr::null();
    // SAFETY: `out` is a valid place for the +1 retained array returned on success.
    let error = unsafe {
        element.copy_attribute_values(&name(attribute), from, count, NonNull::from(&mut out))
    };
    let out = NonNull::new(out.cast_mut())
        .filter(|_| error == AXError::Success)
        .ok_or_else(|| fault(error))?;
    // SAFETY: a successful call returns a +1 retained array.
    let out = unsafe { CFRetained::from_raw(out) };
    // SAFETY: the values of an element list attribute are CF objects; each is checked to be
    // an AXUIElement below.
    let out: CFRetained<CFArray<CFType>> = unsafe { CFRetained::cast_unchecked(out) };
    Ok(out.iter().filter_map(element_of).collect())
}

/// The process Accessibility says is in front.
fn focused_application() -> Option<i32> {
    // SAFETY: takes no arguments and returns a +1 retained element.
    let system = unsafe { AXUIElement::new_system_wide() };
    set_timeout(&system, QUESTION_TIMEOUT);
    let app = element_of(copy(&system, "AXFocusedApplication").ok()?)?;
    let mut pid: libc::pid_t = 0;
    // SAFETY: `pid` is a valid writable pid_t.
    let error = unsafe { app.pid(NonNull::from(&mut pid)) };
    (error == AXError::Success && pid > 0).then_some(pid)
}

/// The executable of process `pid`.
pub(super) fn executable(pid: i32) -> Option<String> {
    let mut buffer = vec![0u8; 4 * libc::PATH_MAX as usize];
    let size = u32::try_from(buffer.len()).ok()?;
    // SAFETY: `buffer` is writable for `size` bytes.
    let len = unsafe { libc::proc_pidpath(pid, buffer.as_mut_ptr().cast(), size) };
    let len = usize::try_from(len).ok().filter(|&n| n > 0)?;
    String::from_utf8(buffer.get(..len)?.to_vec()).ok()
}

/// The process of the application the workspace says is in front.
pub(super) fn frontmost_pid() -> Option<i32> {
    NSWorkspace::sharedWorkspace()
        .frontmostApplication()
        .map(|a| a.processIdentifier())
        .filter(|&pid| pid > 0)
}

impl AxTree for System {
    fn pids(&self, app: &AppId) -> Vec<i32> {
        let mut pids: Vec<i32> = running_apps()
            .iter()
            .filter(|a| running_app_id(a).as_ref() == Some(app))
            .map(|a| a.processIdentifier())
            .collect();
        // The one `app_pid` names comes first, as for every other action.
        if let Some(first) = find_running(app).map(|a| a.processIdentifier()) {
            pids.sort_by_key(|&p| p != first);
        }
        pids
    }

    fn front_pids(&self) -> Vec<i32> {
        frontmost_pid()
            .into_iter()
            .chain(focused_application())
            .collect()
    }

    fn front_within(&self, pid: i32, within: Duration) -> bool {
        self.front.within(pid, within)
    }

    fn screen_windows(&self, pid: i32) -> Option<Vec<ScreenWindow>> {
        let regular = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
            .is_some_and(|a| is_regular(&a));
        Some(
            windows::on_screen()?
                .into_iter()
                .filter(|w| w.pid == pid)
                .filter_map(|w| {
                    Some(ScreenWindow {
                        id: super::window_id(&w)?,
                        bounds: w.bounds,
                        listed: regular && w.layer == 0,
                        title: w.title,
                    })
                })
                .collect(),
        )
    }

    fn windows(&mut self, pid: i32) -> Result<Vec<AxNode>, AxFault> {
        // A question to this process is answered on the calling thread, where AppKit may not
        // run; the provider never acts on itself anyway.
        if u32::try_from(pid).ok() == Some(std::process::id()) {
            return Err(AxFault::Unsupported);
        }
        // SAFETY: any pid is accepted; calls on the element of a missing one fail.
        let app = unsafe { AXUIElement::new_application(pid) };
        set_timeout(&app, QUESTION_TIMEOUT);
        let count = count_of(&app, "AXWindows")?.min(100);
        let windows = elements_of(&app, "AXWindows", 0, count)?;
        Ok(windows
            .into_iter()
            .map(|w| self.nodes.intern(w, pid))
            .collect())
    }

    fn foreign(&mut self, node: AxNode, pid: i32) -> bool {
        // One that is gone answers nothing else either.
        let Ok((element, _)) = self.nodes.get(node, QUESTION_TIMEOUT) else {
            return true;
        };
        let mut owner: libc::pid_t = 0;
        // SAFETY: `owner` is a valid writable pid_t.
        let error = unsafe { element.pid(NonNull::from(&mut owner)) };
        if error != AXError::Success {
            return true;
        }
        owner != pid
            && !executable(pid)
                .zip(executable(owner))
                .is_some_and(|(app, other)| part_of(&app, &other))
    }

    fn info(&mut self, node: AxNode) -> Result<AxInfo, AxFault> {
        info_of(&self.nodes.get(node, QUESTION_TIMEOUT)?.0)
    }

    fn value(&mut self, node: AxNode) -> Option<AxValue> {
        let (element, _) = self.nodes.get(node, QUESTION_TIMEOUT).ok()?;
        let value = copy(&element, "AXValue").ok()?;
        if let Some(text) = value.downcast_ref::<CFString>() {
            Some(AxValue::Text(text.to_string()))
        } else if let Some(flag) = flag_of(&value) {
            Some(AxValue::Flag(flag))
        } else {
            value
                .downcast_ref::<CFNumber>()
                .and_then(CFNumber::as_f64)
                .map(AxValue::Number)
        }
    }

    fn child_count(&mut self, node: AxNode) -> Result<usize, AxFault> {
        count_of(&self.nodes.get(node, QUESTION_TIMEOUT)?.0, "AXChildren")
    }

    fn children(
        &mut self,
        node: AxNode,
        from: usize,
        count: usize,
    ) -> Result<Vec<AxNode>, AxFault> {
        let (element, pid) = self.nodes.get(node, QUESTION_TIMEOUT)?;
        let children = elements_of(&element, "AXChildren", from, count)?;
        Ok(children
            .into_iter()
            .map(|c| self.nodes.intern(c, pid))
            .collect())
    }

    fn parent(&mut self, node: AxNode) -> Result<Option<AxNode>, AxFault> {
        let (element, pid) = self.nodes.get(node, QUESTION_TIMEOUT)?;
        match copy(&element, "AXParent") {
            Ok(parent) => Ok(element_of(parent).map(|p| self.nodes.intern(p, pid))),
            Err(AXError::NoValue | AXError::AttributeUnsupported) => Ok(None),
            Err(e) => Err(fault(e)),
        }
    }

    fn can_press(&mut self, node: AxNode) -> bool {
        let Ok((element, _)) = self.nodes.get(node, QUESTION_TIMEOUT) else {
            return false;
        };
        let mut out: *const CFArray = std::ptr::null();
        // SAFETY: `out` is a valid place for the +1 retained array returned on success.
        let error = unsafe { element.copy_action_names(NonNull::from(&mut out)) };
        let Some(out) = NonNull::new(out.cast_mut()).filter(|_| error == AXError::Success) else {
            return false;
        };
        // SAFETY: a successful call returns a +1 retained array of CFStrings.
        let out: CFRetained<CFArray<CFString>> =
            unsafe { CFRetained::cast_unchecked(CFRetained::from_raw(out)) };
        let found = out.iter().any(|a| a.to_string() == "AXPress");
        found
    }

    fn can_set_value(&mut self, node: AxNode) -> bool {
        let Ok((element, _)) = self.nodes.get(node, QUESTION_TIMEOUT) else {
            return false;
        };
        let mut settable = 0;
        // SAFETY: `settable` is a valid writable Boolean.
        let error = unsafe {
            element.is_attribute_settable(&name("AXValue"), NonNull::from(&mut settable))
        };
        error == AXError::Success && settable != 0
    }

    fn press(&mut self, node: AxNode) -> Result<(), AxFault> {
        let (element, _) = self.nodes.get(node, EFFECT_TIMEOUT)?;
        // SAFETY: performing an action only reports an AXError when the element does not
        // offer it.
        match unsafe { element.perform_action(&name("AXPress")) } {
            AXError::Success => Ok(()),
            e => Err(fault(e)),
        }
    }

    fn set_value(&mut self, node: AxNode, value: &str) -> Result<(), AxFault> {
        let (element, _) = self.nodes.get(node, EFFECT_TIMEOUT)?;
        let value = CFString::from_str(value);
        // SAFETY: AXValue of the text elements this is offered for takes a CFString.
        match unsafe { element.set_attribute_value(&name("AXValue"), &value) } {
            AXError::Success => Ok(()),
            e => Err(fault(e)),
        }
    }

    fn retain(&mut self, pids: &[i32], keep: &HashSet<AxNode>) {
        self.nodes.retain(pids, keep);
    }
}

/// The product version and build of this Mac, from the kernel.
pub(super) fn os_release() -> crate::ax::OsRelease {
    fn read(key: &std::ffi::CStr) -> Option<String> {
        let mut buffer = [0u8; 64];
        let mut len = buffer.len();
        // SAFETY: `key` is NUL terminated, `buffer` is writable for `len` bytes, and no new
        // value is passed.
        let status = unsafe {
            libc::sysctlbyname(
                key.as_ptr(),
                buffer.as_mut_ptr().cast(),
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        };
        let text = buffer.get(..len).filter(|_| status == 0)?;
        let text = text.split(|&b| b == 0).next()?;
        std::str::from_utf8(text)
            .ok()
            .filter(|t| !t.is_empty())
            .map(str::to_owned)
    }
    crate::ax::OsRelease {
        version: read(c"kern.osproductversion"),
        build: read(c"kern.osversion"),
    }
}
