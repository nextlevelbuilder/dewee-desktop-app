//! Contract key names to Windows virtual-key codes (`VK_*`).

use dewee_desktop_control::{os_modifier, Key, Modifier, NamedKey, Os, OsModifier};

/// `VK_RETURN`.
pub const RETURN: u16 = 0x0D;
/// `VK_TAB`.
pub const TAB: u16 = 0x09;

/// The key and whether it is extended, of a contract modifier, or `None` when Windows has
/// no such key for input APIs (`fn`). The left-hand keys are pressed; the Windows key is
/// extended.
pub fn modifier(m: Modifier) -> Option<(u16, bool)> {
    Some(match os_modifier(m, Os::Windows)? {
        OsModifier::Control => (0xA2, false),
        OsModifier::Shift => (0xA0, false),
        OsModifier::Alt => (0xA4, false),
        OsModifier::Super => (0x5B, true),
        OsModifier::Command | OsModifier::Function => return None,
    })
}

/// The virtual-key code of a key and whether it is extended. Letters and digits follow the
/// keyboard layout, as a shortcut does.
pub fn key(k: Key) -> Option<(u16, bool)> {
    Some(match k {
        Key::Named(n) => named(n)?,
        Key::Char(c) if c.is_ascii_lowercase() || c.is_ascii_digit() => {
            (c.to_ascii_uppercase() as u16, false)
        }
        Key::Char(_) => return None,
    })
}

fn named(n: NamedKey) -> Option<(u16, bool)> {
    Some(match n {
        NamedKey::Enter => (RETURN, false),
        NamedKey::Tab => (TAB, false),
        NamedKey::Escape => (0x1B, false),
        NamedKey::Backspace => (0x08, false),
        NamedKey::Delete => (0x2E, true),
        NamedKey::Space => (0x20, false),
        NamedKey::Up => (0x26, true),
        NamedKey::Down => (0x28, true),
        NamedKey::Left => (0x25, true),
        NamedKey::Right => (0x27, true),
        NamedKey::Home => (0x24, true),
        NamedKey::End => (0x23, true),
        NamedKey::PageUp => (0x21, true),
        NamedKey::PageDown => (0x22, true),
        // VK_F1 (0x70) to VK_F24 (0x87).
        NamedKey::F(n @ 1..=24) => (0x6F + u16::from(n), false),
        NamedKey::F(_) => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_map_to_their_virtual_key_codes() {
        assert_eq!(key(Key::Char('a')), Some((0x41, false)));
        assert_eq!(key(Key::Char('z')), Some((0x5A, false)));
        assert_eq!(key(Key::Char('0')), Some((0x30, false)));
        assert_eq!(key(Key::Named(NamedKey::F(1))), Some((0x70, false)));
        assert_eq!(key(Key::Named(NamedKey::F(24))), Some((0x87, false)));
        assert_eq!(key(Key::Named(NamedKey::Left)), Some((0x25, true)));
        assert_eq!(key(Key::Named(NamedKey::F(0))), None);
    }

    #[test]
    fn cmd_is_control_and_fn_has_no_key() {
        assert_eq!(modifier(Modifier::Cmd), Some((0xA2, false)));
        assert_eq!(modifier(Modifier::Ctrl), Some((0xA2, false)));
        assert_eq!(modifier(Modifier::Super), Some((0x5B, true)));
        assert_eq!(modifier(Modifier::Fn), None);
    }
}
