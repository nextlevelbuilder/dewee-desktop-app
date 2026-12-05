//! Contract key names to X keysyms, which both XTest (through the key map) and the
//! RemoteDesktop portal (`NotifyKeyboardKeysym`) accept.

use crate::backend::Keysym;
use dewee_desktop_control::{os_modifier, Key, Modifier, NamedKey, Os, OsModifier};

/// `Return`.
pub const RETURN: Keysym = Keysym(0xff0d);
/// `Tab`.
pub const TAB: Keysym = Keysym(0xff09);

/// The keysym of a contract modifier on Linux, or `None` when Linux has no such key (`fn`).
pub fn modifier(m: Modifier) -> Option<Keysym> {
    Some(Keysym(match os_modifier(m, Os::Linux)? {
        OsModifier::Control => 0xffe3, // Control_L
        OsModifier::Shift => 0xffe1,   // Shift_L
        OsModifier::Alt => 0xffe9,     // Alt_L
        OsModifier::Super => 0xffeb,   // Super_L
        OsModifier::Command | OsModifier::Function => return None,
    }))
}

/// True for Control, Alt or Super (either side), which turn a typed character into a
/// shortcut.
pub fn is_shortcut_modifier(k: Keysym) -> bool {
    matches!(k.0, 0xffe3 | 0xffe4 | 0xffe9 | 0xffea | 0xffeb | 0xffec)
}

/// The keysym of a key, or `None` when Linux has none.
pub fn key(k: Key) -> Option<Keysym> {
    match k {
        Key::Named(n) => named(n),
        Key::Char(c) => char_keysym(c.to_ascii_lowercase()),
    }
}

fn named(n: NamedKey) -> Option<Keysym> {
    Some(match n {
        NamedKey::Enter => RETURN,
        NamedKey::Tab => TAB,
        NamedKey::Escape => Keysym(0xff1b),
        NamedKey::Backspace => Keysym(0xff08),
        NamedKey::Delete => Keysym(0xffff),
        NamedKey::Space => Keysym(0x0020),
        NamedKey::Up => Keysym(0xff52),
        NamedKey::Down => Keysym(0xff54),
        NamedKey::Left => Keysym(0xff51),
        NamedKey::Right => Keysym(0xff53),
        NamedKey::Home => Keysym(0xff50),
        NamedKey::End => Keysym(0xff57),
        NamedKey::PageUp => Keysym(0xff55),
        NamedKey::PageDown => Keysym(0xff56),
        // F1 is 0xffbe and the function keys follow it, up to F35.
        NamedKey::F(n @ 1..=35) => Keysym(0xffbe + u32::from(n) - 1),
        NamedKey::F(_) => return None,
    })
}

/// The keysym naming a printable character: its Latin-1 code, or the Unicode keysym range
/// for anything else. `None` for a control character.
pub fn char_keysym(c: char) -> Option<Keysym> {
    let cp = u32::from(c);
    match cp {
        0x20..=0x7e | 0xa0..=0xff => Some(Keysym(cp)),
        _ if c.is_control() => None,
        _ => Some(Keysym(0x0100_0000 + cp)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_and_modifiers_map_to_their_x_keysyms() {
        assert_eq!(key(Key::Named(NamedKey::F(1))), Some(Keysym(0xffbe)));
        assert_eq!(key(Key::Named(NamedKey::F(24))), Some(Keysym(0xffd5)));
        assert_eq!(key(Key::Named(NamedKey::F(0))), None);
        assert_eq!(key(Key::Char('A')), Some(Keysym(0x61)));
        assert_eq!(key(Key::Char('7')), Some(Keysym(0x37)));
        // Cmd is Control on Linux, and Linux has no Fn key.
        assert_eq!(modifier(Modifier::Cmd), Some(Keysym(0xffe3)));
        assert_eq!(modifier(Modifier::Super), Some(Keysym(0xffeb)));
        assert_eq!(modifier(Modifier::Fn), None);
    }

    #[test]
    fn characters_use_latin_1_or_unicode_keysyms_and_control_characters_have_none() {
        assert_eq!(char_keysym('a'), Some(Keysym(0x61)));
        assert_eq!(char_keysym('é'), Some(Keysym(0xe9)));
        assert_eq!(char_keysym('€'), Some(Keysym(0x0100_20ac)));
        assert_eq!(char_keysym('😀'), Some(Keysym(0x0101_f600)));
        assert_eq!(char_keysym('\u{7f}'), None);
        assert_eq!(char_keysym('\n'), None);
    }
}
