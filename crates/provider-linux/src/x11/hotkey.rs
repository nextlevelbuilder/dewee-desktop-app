//! The stop hotkey, Ctrl+Alt+Super+Period, served on a connection and a thread of its own.
//!
//! It is grabbed on the root window with `XGrabKey`, which keeps the press from the focused
//! app and tells when another client has it. A grab alone misses presses while anything
//! else holds the keyboard: an open menu, a lock screen, or this provider's own probe
//! before a key it types. So the keys are also followed through XInput 2 raw events, which
//! reach every client that asks, grab or not (XInput 2.1 and later).

use std::collections::BTreeSet;
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;
use x11rb::connection::{Connection, RequestConnection};
use x11rb::protocol::xinput::{self, ConnectionExt as _};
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

/// Marks the hotkey as no longer served when dropped.
struct Ended(Arc<AtomicBool>);

impl Drop for Ended {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// The keys of the hotkey as the key map has them now.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Combination {
    /// The period's key code.
    period: u8,
    /// Every modifier state the hotkey is grabbed under: Control, Alt and Super, with and
    /// without Shift, Caps Lock and Num Lock.
    states: Vec<u16>,
    /// The key codes of Control, of Alt and of Super.
    modifiers: [Vec<u8>; 3],
}

fn combination(conn: &RustConnection) -> Option<Combination> {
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
    let row = |ks: u32| {
        let c = code(ks)?;
        mods.keycodes
            .chunks(per_mod)
            .position(|codes| codes.contains(&c))
    };
    let codes = |row: usize| -> Vec<u8> {
        mods.keycodes
            .chunks(per_mod)
            .nth(row)
            .map(|c| c.iter().copied().filter(|c| *c != 0).collect())
            .unwrap_or_default()
    };
    let period = code(PERIOD)?;
    // Row 2 of the modifier map is Control.
    let (alt, sup) = (row(ALT_L)?, row(SUPER_L)?);
    let base = u16::from(ModMask::CONTROL) | 1 << alt | 1 << sup;
    let num = row(NUM_LOCK).map_or(0, |r| 1 << r);
    Some(Combination {
        period,
        states: states(base, num),
        modifiers: [codes(2), codes(alt), codes(sup)],
    })
}

/// `base` with every mix of Shift, Caps Lock and Num Lock (`num`, 0 where there is none).
/// Shift is among them because it is down while capitals and shifted symbols are typed.
fn states(base: u16, num: u16) -> Vec<u16> {
    let mut states = vec![base];
    for extra in [u16::from(ModMask::SHIFT), u16::from(ModMask::LOCK), num] {
        for state in states.clone() {
            if extra != 0 {
                states.push(state | extra);
            }
        }
    }
    states
}

/// True when the period pressed with the keys `down` is the hotkey: a Control, an Alt and
/// a Super key among them, whatever else is.
fn completes(combination: &Combination, down: &BTreeSet<u8>, pressed: u8) -> bool {
    pressed == combination.period
        && combination
            .modifiers
            .iter()
            .all(|codes| codes.iter().any(|c| down.contains(c)))
}

/// Asks for the raw key events of every keyboard and returns the keys down now; `None`
/// where the server has no XInput 2.1, leaving the grab alone.
fn follow_raw_keys(conn: &RustConnection, root: Window) -> Option<BTreeSet<u8>> {
    conn.extension_information(xinput::X11_EXTENSION_NAME)
        .ok()??;
    let version = conn.xinput_xi_query_version(2, 2).ok()?.reply().ok()?;
    // Before 2.1, raw events go only to whoever holds the grab.
    if (version.major_version, version.minor_version) < (2, 1) {
        return None;
    }
    conn.xinput_xi_select_events(
        root,
        &[xinput::EventMask {
            deviceid: xinput::Device::ALL_MASTER.into(),
            mask: vec![xinput::XIEventMask::RAW_KEY_PRESS | xinput::XIEventMask::RAW_KEY_RELEASE],
        }],
    )
    .ok()?
    .check()
    .ok()?;
    let keys = conn.query_keymap().ok()?.reply().ok()?.keys;
    Some(
        (0..=u8::MAX)
            .filter(|k| keys[usize::from(k / 8)] & (1 << (k % 8)) != 0)
            .collect(),
    )
}

/// Grabs the hotkey on `root` under every state, or none of them.
fn grab(conn: &RustConnection, root: Window) -> Result<Combination, HotkeyError> {
    let combination = combination(conn).ok_or(HotkeyError::NoKeys)?;
    let mut grabbed = Vec::new();
    for state in &combination.states {
        let ok = conn
            .grab_key(
                true,
                root,
                ModMask::from(*state),
                combination.period,
                GrabMode::ASYNC,
                GrabMode::ASYNC,
            )
            .ok()
            .map(|c| c.check().is_ok())
            .unwrap_or(false);
        if !ok {
            for s in grabbed {
                let _ = conn.ungrab_key(combination.period, root, ModMask::from(s));
            }
            let _ = conn.flush();
            return Err(HotkeyError::Taken);
        }
        grabbed.push(*state);
    }
    Ok(combination)
}

fn ungrab(conn: &RustConnection, root: Window, combination: &Combination) {
    for state in &combination.states {
        let _ = conn.ungrab_key(combination.period, root, ModMask::from(*state));
    }
}

impl StopHotkey {
    /// Grabs [`STOP_HOTKEY`] and calls `on_press` from its own thread on every press.
    pub fn register(on_press: impl Fn() + Send + 'static) -> Result<Self, HotkeyError> {
        let (conn, screen) =
            x11rb::connect(None).map_err(|e| HotkeyError::Connect(e.to_string()))?;
        let root = conn.setup().roots[screen].root;
        let mut keys = grab(&conn, root)?;
        let mut down = follow_raw_keys(&conn, root);
        let active = Arc::new(AtomicBool::new(true));
        let quit = Arc::new(AtomicBool::new(false));
        let (thread_active, thread_quit) = (Arc::clone(&active), Arc::clone(&quit));
        let thread = std::thread::Builder::new()
            .name("dewee-stop-hotkey".into())
            .spawn(move || {
                // However this thread ends, the hotkey is no longer served.
                let _ended = Ended(Arc::clone(&thread_active));
                // The server's time of the last press acted on: the grab and the raw
                // events both tell of one press.
                let mut last = None;
                let mut press = |time: u32| {
                    if last.replace(time) != Some(time) {
                        on_press();
                    }
                };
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
                        Event::KeyPress(k) if k.detail == keys.period => press(k.time),
                        Event::XinputRawKeyPress(k) => {
                            let (Some(down), Ok(code)) = (down.as_mut(), u8::try_from(k.detail))
                            else {
                                continue;
                            };
                            down.insert(code);
                            if completes(&keys, down, code) {
                                press(k.time);
                            }
                        }
                        Event::XinputRawKeyRelease(k) => {
                            if let (Some(down), Ok(code)) = (down.as_mut(), u8::try_from(k.detail))
                            {
                                down.remove(&code);
                            }
                        }
                        // A spare key code mapped for typing changes nothing here.
                        Event::MappingNotify(_) if combination(&conn).as_ref() == Some(&keys) => {}
                        Event::MappingNotify(_) => {
                            ungrab(&conn, root, &keys);
                            match grab(&conn, root) {
                                Ok(k) => keys = k,
                                Err(_) => {
                                    thread_active.store(false, Ordering::SeqCst);
                                    return;
                                }
                            }
                        }
                        _ => {}
                    }
                }
                ungrab(&conn, root, &keys);
                let _ = conn.flush();
            })
            .map_err(|e| HotkeyError::Connect(e.to_string()))?;
        Ok(Self {
            active,
            quit,
            thread: Some(thread),
        })
    }

    /// Whether the hotkey is grabbed and served, to be read by an element lane: it turns
    /// false when the grab is lost or its thread ends.
    pub(super) fn active_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.active)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_hotkey_is_grabbed_with_and_without_shift_and_the_locks() {
        let (shift, lock, num) = (1u16, 2u16, 16u16);
        let base = 4 | 8 | 64;
        let all = states(base, num);
        assert_eq!(all.len(), 8);
        for extra in [0, shift, lock, num, shift | lock | num] {
            assert!(all.contains(&(base | extra)), "{extra:#x}");
        }
        assert_eq!(states(base, 0).len(), 4);
    }

    #[test]
    fn the_period_stops_only_with_control_alt_and_super_down() {
        let keys = Combination {
            period: 60,
            states: Vec::new(),
            modifiers: [vec![37, 105], vec![64], vec![133, 134]],
        };
        let down = |codes: &[u8]| codes.iter().copied().collect::<BTreeSet<u8>>();
        assert!(completes(&keys, &down(&[37, 64, 133, 60]), 60));
        // The keys on the right, and Shift held with them.
        assert!(completes(&keys, &down(&[105, 64, 134, 50, 60]), 60));
        assert!(!completes(&keys, &down(&[37, 64, 60]), 60));
        assert!(!completes(&keys, &down(&[37, 64, 133, 61]), 61));
    }
}
