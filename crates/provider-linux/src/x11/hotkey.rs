//! The stop hotkey, Ctrl+Alt+Super+Period, grabbed on the root window with `XGrabKey` on
//! a connection of its own, served by a thread of its own.

use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{ConnectionExt as _, GrabMode, ModMask, Window};
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;

/// The stop hotkey, as the person is told it.
pub const STOP_HOTKEY: &str = "Ctrl+Alt+Super+Period";

/// `period`, `Alt_L` and `Super_L` keysyms.
const PERIOD: u32 = 0x002e;
const ALT_L: u32 = 0xffe9;
const SUPER_L: u32 = 0xffeb;
const NUM_LOCK: u32 = 0xff7f;
/// How often the thread looks for a stop of its own between events.
const POLL: Duration = Duration::from_millis(25);

/// Why the stop hotkey could not be registered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HotkeyError {
    /// No X display could be reached.
    Connect(String),
    /// A key of the hotkey is not on the keyboard, or Alt or Super is no modifier.
    NoKeys,
    /// Another client already grabbed the combination.
    Taken,
}

impl fmt::Display for HotkeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Connect(e) => write!(f, "cannot connect to the X display: {e}"),
            Self::NoKeys => write!(f, "the keyboard has no key for {STOP_HOTKEY}"),
            Self::Taken => write!(f, "another application already uses {STOP_HOTKEY}"),
        }
    }
}

impl std::error::Error for HotkeyError {}

/// The registered stop hotkey. It stays registered until dropped. When the key map changes
/// it is grabbed again, and if that fails it is no longer active, so input is refused.
pub struct StopHotkey {
    active: Arc<AtomicBool>,
    quit: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl fmt::Debug for StopHotkey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StopHotkey")
            .field("active", &self.is_active())
            .finish_non_exhaustive()
    }
}

/// The key code of the period and every modifier state the hotkey is grabbed under: Control,
/// Alt and Super, with and without Caps Lock and Num Lock.
fn combination(conn: &RustConnection) -> Option<(u8, Vec<ModMask>)> {
    let setup = conn.setup();
    let (min, max) = (setup.min_keycode, setup.max_keycode);
    let map = conn
        .get_keyboard_mapping(min, max - min + 1)
        .ok()?
        .reply()
        .ok()?;
    let per = usize::from(map.keysyms_per_keycode).max(1);
    let code = |ks: u32| {
        map.keysyms
            .chunks(per)
            .position(|syms| syms.contains(&ks))
            .and_then(|i| u8::try_from(usize::from(min) + i).ok())
    };
    let mods = conn.get_modifier_mapping().ok()?.reply().ok()?;
    let per_mod = usize::from(mods.keycodes_per_modifier()).max(1);
    let bit = |ks: u32| {
        let c = code(ks)?;
        mods.keycodes
            .chunks(per_mod)
            .position(|codes| codes.contains(&c))
            .map(|m| 1u16 << m)
    };
    let period = code(PERIOD)?;
    let base = u16::from(ModMask::CONTROL) | bit(ALT_L)? | bit(SUPER_L)?;
    let num = bit(NUM_LOCK).unwrap_or(0);
    let caps = u16::from(ModMask::LOCK);
    let states = [0, caps, num, caps | num]
        .into_iter()
        .map(|extra| ModMask::from(base | extra))
        .collect();
    Some((period, states))
}

/// Grabs the hotkey on `root` under every state, or none of them.
fn grab(conn: &RustConnection, root: Window) -> Result<(u8, Vec<ModMask>), HotkeyError> {
    let (code, states) = combination(conn).ok_or(HotkeyError::NoKeys)?;
    let mut grabbed = Vec::new();
    for state in &states {
        let ok = conn
            .grab_key(true, root, *state, code, GrabMode::ASYNC, GrabMode::ASYNC)
            .ok()
            .map(|c| c.check().is_ok())
            .unwrap_or(false);
        if !ok {
            for s in grabbed {
                let _ = conn.ungrab_key(code, root, s);
            }
            let _ = conn.flush();
            return Err(HotkeyError::Taken);
        }
        grabbed.push(*state);
    }
    Ok((code, states))
}

impl StopHotkey {
    /// Grabs [`STOP_HOTKEY`] and calls `on_press` from its own thread on every press.
    pub fn register(on_press: impl Fn() + Send + 'static) -> Result<Self, HotkeyError> {
        let (conn, screen) =
            x11rb::connect(None).map_err(|e| HotkeyError::Connect(e.to_string()))?;
        let root = conn.setup().roots[screen].root;
        let (mut code, mut states) = grab(&conn, root)?;
        let active = Arc::new(AtomicBool::new(true));
        let quit = Arc::new(AtomicBool::new(false));
        let (thread_active, thread_quit) = (Arc::clone(&active), Arc::clone(&quit));
        let thread = std::thread::Builder::new()
            .name("dewee-stop-hotkey".into())
            .spawn(move || {
                while !thread_quit.load(Ordering::SeqCst) {
                    let event = match conn.poll_for_event() {
                        Ok(Some(e)) => e,
                        Ok(None) => {
                            std::thread::sleep(POLL);
                            continue;
                        }
                        Err(_) => {
                            // The connection is gone, and the grab with it.
                            thread_active.store(false, Ordering::SeqCst);
                            return;
                        }
                    };
                    match event {
                        Event::KeyPress(k) if k.detail == code => on_press(),
                        // A spare key code mapped for typing changes nothing here.
                        Event::MappingNotify(_)
                            if combination(&conn) == Some((code, states.clone())) => {}
                        Event::MappingNotify(_) => {
                            for s in &states {
                                let _ = conn.ungrab_key(code, root, *s);
                            }
                            match grab(&conn, root) {
                                Ok((c, s)) => (code, states) = (c, s),
                                Err(_) => {
                                    thread_active.store(false, Ordering::SeqCst);
                                    return;
                                }
                            }
                        }
                        _ => {}
                    }
                }
                for s in &states {
                    let _ = conn.ungrab_key(code, root, *s);
                }
                let _ = conn.flush();
            })
            .map_err(|e| HotkeyError::Connect(e.to_string()))?;
        Ok(Self {
            active,
            quit,
            thread: Some(thread),
        })
    }

    /// True while the hotkey is grabbed and served.
    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::SeqCst) && self.thread.as_ref().is_some_and(|t| !t.is_finished())
    }
}

impl Drop for StopHotkey {
    fn drop(&mut self) {
        self.quit.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}
