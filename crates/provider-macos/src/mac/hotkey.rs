//! The global stop hotkey, through the Carbon hotkey API: it needs no permission and works
//! whichever app is in front, and secure keyboard entry, which Carbon also reports.

use objc2::MainThreadMarker;
use std::ffi::c_void;
use std::fmt;
use std::marker::PhantomData;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU32, Ordering};

type OsStatus = i32;
type EventTargetRef = *mut c_void;
type EventHandlerRef = *mut c_void;
type EventHotKeyRef = *mut c_void;
type EventRef = *mut c_void;
type EventHandlerCallRef = *mut c_void;
type EventHandlerProc = extern "C" fn(EventHandlerCallRef, EventRef, *mut c_void) -> OsStatus;

#[repr(C)]
struct EventTypeSpec {
    event_class: u32,
    event_kind: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct EventHotKeyId {
    signature: u32,
    id: u32,
}

const fn four_cc(code: &[u8; 4]) -> u32 {
    u32::from_be_bytes(*code)
}

const NO_ERR: OsStatus = 0;
const EVENT_NOT_HANDLED: OsStatus = -9874;
const EVENT_CLASS_KEYBOARD: u32 = four_cc(b"keyb");
const EVENT_HOT_KEY_PRESSED: u32 = 5;
const PARAM_DIRECT_OBJECT: u32 = four_cc(b"----");
const TYPE_EVENT_HOT_KEY_ID: u32 = four_cc(b"hkid");
const SIGNATURE: u32 = four_cc(b"DWee");

const CMD_KEY: u32 = 1 << 8;
const OPTION_KEY: u32 = 1 << 11;
const CONTROL_KEY: u32 = 1 << 12;
/// `kVK_ANSI_Period`.
const PERIOD: u32 = 0x2F;

#[link(name = "Carbon", kind = "framework")]
extern "C" {
    fn GetApplicationEventTarget() -> EventTargetRef;
    fn InstallEventHandler(
        target: EventTargetRef,
        handler: EventHandlerProc,
        num_types: u32,
        list: *const EventTypeSpec,
        user_data: *mut c_void,
        out_ref: *mut EventHandlerRef,
    ) -> OsStatus;
    fn RemoveEventHandler(handler: EventHandlerRef) -> OsStatus;
    fn RegisterEventHotKey(
        key_code: u32,
        modifiers: u32,
        id: EventHotKeyId,
        target: EventTargetRef,
        options: u32,
        out_ref: *mut EventHotKeyRef,
    ) -> OsStatus;
    fn UnregisterEventHotKey(hotkey: EventHotKeyRef) -> OsStatus;
    fn GetEventParameter(
        event: EventRef,
        name: u32,
        desired_type: u32,
        actual_type: *mut u32,
        buffer_size: usize,
        actual_size: *mut usize,
        data: *mut c_void,
    ) -> OsStatus;
    fn IsSecureEventInputEnabled() -> u8;
}

/// Secure keyboard entry is on: a password field, or an app that turned it on.
pub(super) fn secure_input() -> bool {
    // SAFETY: a query with no arguments and no precondition.
    unsafe { IsSecureEventInputEnabled() != 0 }
}

/// The hotkey, as people press it.
pub const STOP_HOTKEY: &str = "Control-Option-Command-Period";

/// Carbon could not register the hotkey, for example because another app holds it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HotkeyError(pub i32);

impl fmt::Display for HotkeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "the stop hotkey could not be registered (OSStatus {})",
            self.0
        )
    }
}

impl std::error::Error for HotkeyError {}

struct Callback {
    id: u32,
    on_press: Box<dyn Fn()>,
}

extern "C" fn on_hotkey(
    _call: EventHandlerCallRef,
    event: EventRef,
    data: *mut c_void,
) -> OsStatus {
    let mut pressed = EventHotKeyId::default();
    // SAFETY: Carbon calls this with a live hotkey event; the buffer is an EventHotKeyID
    // of the size passed, and the other out-parameters may be null.
    let status = unsafe {
        GetEventParameter(
            event,
            PARAM_DIRECT_OBJECT,
            TYPE_EVENT_HOT_KEY_ID,
            std::ptr::null_mut(),
            std::mem::size_of::<EventHotKeyId>(),
            std::ptr::null_mut(),
            (&mut pressed as *mut EventHotKeyId).cast(),
        )
    };
    // SAFETY: `data` is the Callback the StopHotkey owns; it removes this handler before
    // freeing it, and Carbon calls handlers on the main thread only, where it lives.
    let callback = unsafe { &*data.cast::<Callback>() };
    if status != NO_ERR || pressed.signature != SIGNATURE || pressed.id != callback.id {
        return EVENT_NOT_HANDLED;
    }
    // A panic must not unwind into Carbon.
    let _ = catch_unwind(AssertUnwindSafe(|| (callback.on_press)()));
    NO_ERR
}

/// The global stop hotkey, Control-Option-Command-Period, registered while this lives. It
/// lives on the main thread, whose run loop (the app's, `NSApplication::run`) delivers it.
pub struct StopHotkey {
    hotkey: EventHotKeyRef,
    handler: EventHandlerRef,
    callback: *mut Callback,
    /// Main thread only.
    _main: PhantomData<*mut ()>,
}

impl fmt::Debug for StopHotkey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("StopHotkey")
    }
}

impl StopHotkey {
    /// Registers the hotkey; `on_press` runs on the main thread each time it is pressed,
    /// whichever app is in front.
    pub fn register(
        _main: MainThreadMarker,
        on_press: impl Fn() + 'static,
    ) -> Result<Self, HotkeyError> {
        static NEXT_ID: AtomicU32 = AtomicU32::new(1);
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let callback = Box::into_raw(Box::new(Callback {
            id,
            on_press: Box::new(on_press),
        }));
        let spec = EventTypeSpec {
            event_class: EVENT_CLASS_KEYBOARD,
            event_kind: EVENT_HOT_KEY_PRESSED,
        };
        let mut handler: EventHandlerRef = std::ptr::null_mut();
        let mut hotkey: EventHotKeyRef = std::ptr::null_mut();
        // SAFETY: on the main thread (the marker proves it); the event type list holds one
        // entry, as passed; `callback` stays valid until Drop removes the handler; the
        // out-parameters are valid places for the references.
        let status = unsafe {
            let target = GetApplicationEventTarget();
            let installed =
                InstallEventHandler(target, on_hotkey, 1, &spec, callback.cast(), &mut handler);
            if installed != NO_ERR {
                installed
            } else {
                RegisterEventHotKey(
                    PERIOD,
                    CMD_KEY | OPTION_KEY | CONTROL_KEY,
                    EventHotKeyId {
                        signature: SIGNATURE,
                        id,
                    },
                    target,
                    0,
                    &mut hotkey,
                )
            }
        };
        let this = Self {
            hotkey,
            handler,
            callback,
            _main: PhantomData,
        };
        if status != NO_ERR {
            // Drop removes whatever was installed and frees the callback.
            drop(this);
            return Err(HotkeyError(status));
        }
        Ok(this)
    }
}

impl Drop for StopHotkey {
    fn drop(&mut self) {
        // SAFETY: still on the main thread (the type is not Send); each reference is
        // released at most once, and the handler is removed before the callback it reads
        // is freed.
        unsafe {
            if !self.hotkey.is_null() {
                UnregisterEventHotKey(self.hotkey);
            }
            if !self.handler.is_null() {
                RemoveEventHandler(self.handler);
            }
            drop(Box::from_raw(self.callback));
        }
    }
}
