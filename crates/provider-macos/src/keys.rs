//! Contract key names to macOS virtual key codes (`kVK_*`, ANSI positions) and event flags.

use crate::backend::Flags;
use dewee_desktop_control::{os_modifier, Key, Modifier, NamedKey, Os, OsModifier};

/// `kVK_Return`.
pub const RETURN: u16 = 0x24;
/// `kVK_Tab`.
pub const TAB: u16 = 0x30;

/// The key code and flag bit of a contract modifier on macOS, or `None` when macOS has no
/// such key (`super`).
pub fn modifier(m: Modifier) -> Option<(u16, u64)> {
    Some(match os_modifier(m, Os::MacOs)? {
        OsModifier::Command => (0x37, Flags::COMMAND),
        OsModifier::Shift => (0x38, Flags::SHIFT),
        OsModifier::Alt => (0x3A, Flags::OPTION),
        OsModifier::Control => (0x3B, Flags::CONTROL),
        OsModifier::Function => (0x3F, Flags::FUNCTION),
        OsModifier::Super => return None,
    })
}

/// The key code of a key, or `None` when macOS has none (F21 to F24). Letters and digits
/// are ANSI key positions: with another keyboard layout, `keyboard.key` presses the key in
/// that position, as a shortcut does.
pub fn key(k: Key) -> Option<u16> {
    Some(match k {
        Key::Named(n) => named(n)?,
        Key::Char(c) => char_key(c)?,
    })
}

fn named(n: NamedKey) -> Option<u16> {
    Some(match n {
        NamedKey::Enter => RETURN,
        NamedKey::Tab => TAB,
        NamedKey::Escape => 0x35,
        NamedKey::Backspace => 0x33,
        NamedKey::Delete => 0x75,
        NamedKey::Space => 0x31,
        NamedKey::Up => 0x7E,
        NamedKey::Down => 0x7D,
        NamedKey::Left => 0x7B,
        NamedKey::Right => 0x7C,
        NamedKey::Home => 0x73,
        NamedKey::End => 0x77,
        NamedKey::PageUp => 0x74,
        NamedKey::PageDown => 0x79,
        NamedKey::F(n) => function_key(n)?,
    })
}

fn function_key(n: u8) -> Option<u16> {
    const F: [u16; 20] = [
        0x7A, 0x78, 0x63, 0x76, 0x60, 0x61, 0x62, 0x64, 0x65, 0x6D, 0x67, 0x6F, 0x69, 0x6B, 0x71,
        0x6A, 0x40, 0x4F, 0x50, 0x5A,
    ];
    F.get(usize::from(n).checked_sub(1)?).copied()
}

fn char_key(c: char) -> Option<u16> {
    Some(match c {
        'a' => 0x00,
        's' => 0x01,
        'd' => 0x02,
        'f' => 0x03,
        'h' => 0x04,
        'g' => 0x05,
        'z' => 0x06,
        'x' => 0x07,
        'c' => 0x08,
        'v' => 0x09,
        'b' => 0x0B,
        'q' => 0x0C,
        'w' => 0x0D,
        'e' => 0x0E,
        'r' => 0x0F,
        'y' => 0x10,
        't' => 0x11,
        '1' => 0x12,
        '2' => 0x13,
        '3' => 0x14,
        '4' => 0x15,
        '6' => 0x16,
        '5' => 0x17,
        '9' => 0x19,
        '7' => 0x1A,
        '8' => 0x1C,
        '0' => 0x1D,
        'o' => 0x1F,
        'u' => 0x20,
        'i' => 0x22,
        'p' => 0x23,
        'l' => 0x25,
        'j' => 0x26,
        'k' => 0x28,
        'n' => 0x2D,
        'm' => 0x2E,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn every_letter_and_digit_has_its_own_key() {
        let chars = ('a'..='z').chain('0'..='9');
        let codes: BTreeSet<u16> = chars.clone().map(|c| char_key(c).unwrap()).collect();
        assert_eq!(codes.len(), chars.count());
    }

    #[test]
    fn function_keys_stop_at_f20_and_super_has_no_key() {
        assert_eq!(key(Key::Named(NamedKey::F(1))), Some(0x7A));
        assert_eq!(key(Key::Named(NamedKey::F(20))), Some(0x5A));
        assert_eq!(key(Key::Named(NamedKey::F(21))), None);
        assert_eq!(key(Key::Named(NamedKey::F(0))), None);
        assert_eq!(modifier(Modifier::Super), None);
        assert_eq!(modifier(Modifier::Cmd), Some((0x37, Flags::COMMAND)));
        assert_eq!(modifier(Modifier::Fn), Some((0x3F, Flags::FUNCTION)));
    }
}
