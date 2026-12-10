//! Input through XTest: pointer motion and buttons, keys found in the key map, and
//! characters the layout lacks through a spare key code mapped for the time of one press.

use super::Conn;
use crate::backend::{InputEvent, Keysym, MouseButton};
use crate::keys::{char_keysym, SHORTCUT_MODIFIERS};
use dewee_desktop_control::{OsPoint, ProviderError};
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;
use x11rb::connection::Connection;
use x11rb::errors::ReplyError;
use x11rb::protocol::xproto::{
    ConnectionExt as _, GrabMode, KeyButMask, ModMask, BUTTON_PRESS_EVENT, BUTTON_RELEASE_EVENT,
    KEY_PRESS_EVENT, KEY_RELEASE_EVENT, MOTION_NOTIFY_EVENT,
};
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::protocol::ErrorKind;
use x11rb::CURRENT_TIME;

/// `Shift_L`.
const SHIFT_L: u32 = 0xffe1;
/// `Num_Lock`.
const NUM_LOCK: u32 = 0xff7f;
/// `NoSymbol`.
const NO_SYMBOL: u32 = 0;
/// How long clients get to read a changed key map before the key is pressed, and after it
/// is released before the map changes back.
const REMAP_SETTLE: Duration = Duration::from_millis(40);

/// The server's key map: `per` keysyms for each key code from `min`.
struct Keymap {
    min: u8,
    per: usize,
    syms: Vec<u32>,
}

impl Keymap {
    /// The key code producing `ks`, and its index in the code's keysyms.
    fn find(&self, ks: u32, only: impl Fn(usize) -> bool) -> Option<(u8, usize)> {
        if self.per == 0 {
            return None;
        }
        self.syms.iter().enumerate().find_map(|(i, s)| {
            let (code, index) = (i / self.per, i % self.per);
            (*s == ks && only(index))
                .then(|| u8::try_from(usize::from(self.min) + code).ok())
                .flatten()
                .map(|c| (c, index))
        })
    }

    /// A key code with no keysym, to map a missing character on: the highest one.
    fn spare(&self) -> Option<u8> {
        self.syms
            .chunks(self.per.max(1))
            .enumerate()
            .rev()
            .find(|(_, syms)| syms.iter().all(|s| *s == NO_SYMBOL))
            .and_then(|(code, _)| u8::try_from(usize::from(self.min) + code).ok())
    }
}

fn failed<E>(_: E) -> ProviderError {
    ProviderError::FailedAfterStart
}

impl Conn {
    fn keymap(&self) -> Option<Keymap> {
        let setup = self.conn.setup();
        let (min, max) = (setup.min_keycode, setup.max_keycode);
        let reply = self
            .conn
            .get_keyboard_mapping(min, max - min + 1)
            .ok()?
            .reply()
            .ok()?;
        Some(Keymap {
            min,
            per: usize::from(reply.keysyms_per_keycode),
            syms: reply.keysyms,
        })
    }

    /// The modifier bits the keys of `syms` set, read from the modifier map.
    fn modifier_bits(&self, map: &Keymap, syms: &[u32]) -> Option<u16> {
        let mods = self.conn.get_modifier_mapping().ok()?.reply().ok()?;
        let per = usize::from(mods.keycodes_per_modifier());
        let mut bits = 0u16;
        for ks in syms {
            let Some((code, _)) = map.find(*ks, |_| true) else {
                continue;
            };
            for (m, codes) in mods.keycodes.chunks(per.max(1)).enumerate() {
                if codes.contains(&code) {
                    bits |= 1 << m;
                }
            }
        }
        Some(bits)
    }

    /// The pointer's modifier and group state.
    fn state(&self) -> Option<u16> {
        let p = self.conn.query_pointer(self.root).ok()?.reply().ok()?;
        Some(u16::from(p.mask))
    }

    /// True when another client grabbed `key` on the root window with exactly the state it
    /// would be pressed with: the modifiers `held`, plus Caps Lock and Num Lock as they are
    /// now. X11 refuses a second grab of the same key and state with `BadAccess`, so a
    /// grab tried and dropped at once tells. Fails closed: any error, or a key map that
    /// cannot be read, counts as grabbed. A key on no key code is typed on a spare one,
    /// which no shortcut names.
    pub fn key_grabbed_elsewhere(&self, key: Keysym, held: &[Keysym]) -> bool {
        self.key_free(key, held) != Some(true)
    }

    /// `Some(true)` when no other client grabbed `key` with `held`; `None` on any error.
    fn key_free(&self, key: Keysym, held: &[Keysym]) -> Option<bool> {
        let map = self.keymap()?;
        let Some((code, _)) = map.find(key.0, |_| true) else {
            return Some(true);
        };
        let held: Vec<u32> = held.iter().map(|k| k.0).collect();
        let locks = self.state()?
            & (u16::from(KeyButMask::LOCK) | self.modifier_bits(&map, &[NUM_LOCK])?);
        let state = ModMask::from(self.modifier_bits(&map, &held)? | locks);
        let grab = match self.conn.grab_key(
            false,
            self.root,
            state,
            code,
            GrabMode::ASYNC,
            GrabMode::ASYNC,
        ) {
            Ok(cookie) => match cookie.check() {
                Ok(()) => Probe::Free,
                Err(ReplyError::X11Error(e)) if e.error_kind == ErrorKind::Access => Probe::Taken,
                Err(_) => Probe::Failed,
            },
            Err(_) => Probe::Failed,
        };
        // Let go whatever the grab answered: `UngrabKey` drops only this client's own
        // grab, so it is harmless when there was none, and a grab this client might still
        // hold must not stay.
        let ungrabbed = self
            .conn
            .ungrab_key(code, self.root, state)
            .ok()
            .is_some_and(|c| c.check().is_ok());
        key_probe(grab, ungrabbed)
    }

    fn fake(&self, kind: u8, detail: u8, x: i16, y: i16) -> Result<(), ProviderError> {
        self.conn
            .xtest_fake_input(kind, detail, CURRENT_TIME, self.root, x, y, 0)
            .map_err(failed)?;
        self.conn.flush().map_err(failed)
    }

    fn key(&self, code: u8, down: bool) -> Result<(), ProviderError> {
        let kind = if down {
            KEY_PRESS_EVENT
        } else {
            KEY_RELEASE_EVENT
        };
        self.fake(kind, code, 0, 0)
    }

    /// Maps `ks` on the spare key code `code` at every level and group, so that it types
    /// `ks` whatever the layout, Shift or Caps Lock; or unmaps it again for `NO_SYMBOL`.
    fn map_spare(&self, map: &Keymap, code: u8, ks: u32) -> Result<(), ProviderError> {
        let syms = vec![ks; map.per];
        self.conn
            .change_keyboard_mapping(1, code, map.per as u8, &syms)
            .map_err(failed)?
            .check()
            .map_err(failed)?;
        if self.sync() {
            std::thread::sleep(REMAP_SETTLE);
            Ok(())
        } else {
            Err(ProviderError::FailedAfterStart)
        }
    }

    /// Types `c`: on its key, with Shift when it is the shifted symbol, in the first
    /// layout group; otherwise on a spare key code mapped for this press only. Refused as
    /// [`ProviderError::UnsupportedAction`] while Control, Meta, Alt, Super or Hyper is
    /// down, whoever holds it: the character would be a shortcut instead.
    fn char(&self, c: char) -> Result<(), ProviderError> {
        let ks = char_keysym(c).ok_or(ProviderError::UnsupportedAction)?.0;
        let map = self.keymap().ok_or(ProviderError::TargetGone)?;
        let state = self.state().ok_or(ProviderError::TargetGone)?;
        let syms: Vec<u32> = SHORTCUT_MODIFIERS.iter().map(|k| k.0).collect();
        let shortcut_bits = self
            .modifier_bits(&map, &syms)
            .ok_or(ProviderError::TargetGone)?;
        if shortcut_held(state, shortcut_bits) {
            return Err(ProviderError::UnsupportedAction);
        }
        let group = (state >> 13) & 3;
        let caps = state & u16::from(KeyButMask::LOCK) != 0;
        let direct = if group == 0 {
            map.find(ks, |i| i < 2)
        } else {
            None
        };
        if let Some((code, index)) = direct {
            // Caps Lock flips the case of letters.
            let shift = (index == 1) != (caps && c.is_alphabetic());
            let shift_code = if shift {
                Some(
                    map.find(SHIFT_L, |_| true)
                        .ok_or(ProviderError::TargetGone)?
                        .0,
                )
            } else {
                None
            };
            if let Some(s) = shift_code {
                self.key(s, true)?;
            }
            let pressed = self.key(code, true).and_then(|()| self.key(code, false));
            let released = shift_code.map_or(Ok(()), |s| self.key(s, false));
            return pressed.and(released);
        }
        let code = map.spare().ok_or(ProviderError::UnsupportedAction)?;
        self.map_spare(&map, code, ks)?;
        let typed = self.key(code, true).and_then(|()| self.key(code, false));
        if typed.is_ok() && self.sync() {
            std::thread::sleep(REMAP_SETTLE);
        }
        // The spare code is unmapped whatever happened.
        let restored = self.map_spare(&map, code, NO_SYMBOL);
        typed.and(restored)
    }

    fn point(at: OsPoint) -> Result<(i16, i16), ProviderError> {
        let c = |v: f64| {
            let r = v.round();
            (r >= f64::from(i16::MIN) && r <= f64::from(i16::MAX))
                .then_some(r as i16)
                .ok_or(ProviderError::TargetGone)
        };
        Ok((c(at.x)?, c(at.y)?))
    }
}

/// True when the server's modifier `state` has Control, or a modifier in `shortcut_bits`
/// (the bits Control, Meta, Alt, Super and Hyper are on), down.
fn shortcut_held(state: u16, shortcut_bits: u16) -> bool {
    state & (u16::from(KeyButMask::CONTROL) | shortcut_bits) != 0
}

/// What a test grab of a key answered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Probe {
    /// The grab succeeded: no other client holds the key.
    Free,
    /// `BadAccess`: another client holds it.
    Taken,
    /// Any other error, or no answer.
    Failed,
}

/// `Some(true)` only when the test grab succeeded and was dropped again; `None` (counted
/// as grabbed) when either failed.
fn key_probe(grab: Probe, ungrabbed: bool) -> Option<bool> {
    match (grab, ungrabbed) {
        (_, false) | (Probe::Failed, _) => None,
        (Probe::Taken, true) => Some(false),
        (Probe::Free, true) => Some(true),
    }
}

fn button(b: MouseButton) -> u8 {
    match b {
        MouseButton::Left => 1,
        MouseButton::Middle => 2,
        MouseButton::Right => 3,
    }
}

/// Sends one event, keeping track of the keys and buttons held.
pub(super) fn post(
    conn: &Conn,
    keys_down: &mut BTreeMap<Keysym, (u8, bool)>,
    buttons_down: &mut BTreeSet<MouseButton>,
    event: &InputEvent,
) -> Result<(), ProviderError> {
    match event {
        InputEvent::PointerMove { at } => {
            let (x, y) = Conn::point(*at)?;
            conn.fake(MOTION_NOTIFY_EVENT, 0, x, y)
        }
        InputEvent::ButtonDown { button: b } => {
            conn.fake(BUTTON_PRESS_EVENT, button(*b), 0, 0)?;
            buttons_down.insert(*b);
            Ok(())
        }
        InputEvent::ButtonUp { button: b } => {
            let r = conn.fake(BUTTON_RELEASE_EVENT, button(*b), 0, 0);
            buttons_down.remove(b);
            r
        }
        InputEvent::Scroll { dx, dy } => {
            // Buttons 4 and 5 scroll up and down, 6 and 7 left and right.
            let steps = [(*dy, 5u8, 4u8), (*dx, 7, 6)];
            for (n, forward, back) in steps {
                let b = if n > 0 { forward } else { back };
                for _ in 0..n.unsigned_abs() {
                    conn.fake(BUTTON_PRESS_EVENT, b, 0, 0)?;
                    conn.fake(BUTTON_RELEASE_EVENT, b, 0, 0)?;
                }
            }
            Ok(())
        }
        InputEvent::KeyDown { key } => {
            let map = conn.keymap().ok_or(ProviderError::TargetGone)?;
            let (code, spare) = match map.find(key.0, |_| true) {
                Some((code, _)) => (code, false),
                None => {
                    let code = map.spare().ok_or(ProviderError::UnsupportedAction)?;
                    conn.map_spare(&map, code, key.0)?;
                    (code, true)
                }
            };
            keys_down.insert(*key, (code, spare));
            conn.key(code, true)
        }
        InputEvent::KeyUp { key } => {
            let Some((code, spare)) = keys_down.remove(key) else {
                // Not pressed here: releasing it is a no-op.
                return Ok(());
            };
            let released = conn.key(code, false);
            if spare {
                if conn.sync() {
                    std::thread::sleep(REMAP_SETTLE);
                }
                let map = conn.keymap().ok_or(ProviderError::FailedAfterStart)?;
                conn.map_spare(&map, code, NO_SYMBOL)?;
            }
            released
        }
        InputEvent::Char { c } => conn.char(*c),
    }
}

/// Releases every key and button this backend still holds and unmaps its spare key codes.
pub(super) fn release_everything(
    conn: &Conn,
    keys_down: &mut BTreeMap<Keysym, (u8, bool)>,
    buttons_down: &mut BTreeSet<MouseButton>,
) {
    for b in std::mem::take(buttons_down) {
        let _ = conn.fake(BUTTON_RELEASE_EVENT, button(b), 0, 0);
    }
    let keys: Vec<Keysym> = keys_down.keys().copied().collect();
    for key in keys {
        let _ = post(conn, keys_down, buttons_down, &InputEvent::KeyUp { key });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn map() -> Keymap {
        // Codes 8 to 11, two symbols each: a/A, 1/!, nothing, Shift_L.
        Keymap {
            min: 8,
            per: 2,
            syms: vec![0x61, 0x41, 0x31, 0x21, 0, 0, SHIFT_L, 0],
        }
    }

    #[test]
    fn the_key_map_finds_a_symbol_s_code_and_level_and_a_spare_code() {
        let m = map();
        assert_eq!(m.find(0x41, |_| true), Some((8, 1)));
        assert_eq!(m.find(0x21, |i| i < 2), Some((9, 1)));
        assert_eq!(m.find(0x41, |i| i == 0), None);
        assert_eq!(m.find(0x20ac, |_| true), None);
        assert_eq!(m.spare(), Some(10));
        let full = Keymap {
            min: 8,
            per: 1,
            syms: vec![0x61],
        };
        assert_eq!(full.spare(), None);
    }

    #[test]
    fn a_character_is_not_typed_while_a_shortcut_modifier_is_down() {
        let control = u16::from(KeyButMask::CONTROL);
        let (mod1, mod4) = (u16::from(KeyButMask::MOD1), u16::from(KeyButMask::MOD4));
        let shift_caps = u16::from(KeyButMask::SHIFT) | u16::from(KeyButMask::LOCK);
        assert!(shortcut_held(control, mod1 | mod4));
        assert!(shortcut_held(mod4 | shift_caps, mod1 | mod4));
        assert!(!shortcut_held(shift_caps, mod1 | mod4));
        // Num Lock (usually Mod2) is no shortcut modifier.
        assert!(!shortcut_held(u16::from(KeyButMask::MOD2), mod1 | mod4));
        // Hyper, where a layout puts it on Mod3, counts once the map names that bit.
        let mod3 = u16::from(KeyButMask::MOD3);
        assert!(shortcut_held(mod3, mod1 | mod3 | mod4));
        assert!(!shortcut_held(mod3, mod1 | mod4));
    }

    #[test]
    fn a_key_counts_as_free_only_when_the_test_grab_succeeded_and_was_dropped() {
        assert_eq!(key_probe(Probe::Free, true), Some(true));
        assert_eq!(key_probe(Probe::Taken, true), Some(false));
        assert_eq!(key_probe(Probe::Failed, true), None);
        // A grab that could not be dropped again counts as grabbed.
        assert_eq!(key_probe(Probe::Free, false), None);
        assert_eq!(key_probe(Probe::Taken, false), None);
    }

    #[test]
    fn points_outside_the_x_coordinate_range_are_refused() {
        assert_eq!(Conn::point(OsPoint { x: 10.4, y: -3.6 }), Ok((10, -4)));
        assert_eq!(
            Conn::point(OsPoint {
                x: 40_000.0,
                y: 0.0
            }),
            Err(ProviderError::TargetGone)
        );
    }
}
