//! Plain text from an untrusted writer, such as the reason an agent gives for a request.

/// The Unicode format characters (general category Cf, Unicode 15.0), as inclusive ranges.
/// The tag block, line and paragraph separators, and controls are refused separately.
///
/// Pinned to the Unicode version of the Gateway's Go `unicode.Cf` table. When either side
/// moves to a newer Unicode, compare the two tables again, or the device and the Gateway
/// may disagree on a newly assigned format character.
const FORMAT: &[(u32, u32)] = &[
    (0x00AD, 0x00AD),
    (0x0600, 0x0605),
    (0x061C, 0x061C),
    (0x06DD, 0x06DD),
    (0x070F, 0x070F),
    (0x0890, 0x0891),
    (0x08E2, 0x08E2),
    (0x180E, 0x180E),
    (0x200B, 0x200F),
    (0x202A, 0x202E),
    (0x2060, 0x2064),
    (0x2066, 0x206F),
    (0xFEFF, 0xFEFF),
    (0xFFF9, 0xFFFB),
    (0x110BD, 0x110BD),
    (0x110CD, 0x110CD),
    (0x13430, 0x1343F),
    (0x1BCA0, 0x1BCA3),
    (0x1D173, 0x1D17A),
    (0xE0001, 0xE0001),
    (0xE0020, 0xE007F),
];

/// True for a character plain text refuses: a control character (C0, DEL or C1), an
/// invisible format character (zero-width characters, the byte order mark, soft hyphen,
/// bidirectional formatting, tag characters and the rest of category Cf), anything in the
/// tag block U+E0000 to U+E007F, and the line and paragraph separators. Each could break,
/// hide or reorder the text around it.
pub fn is_refused_in_plain_text(c: char) -> bool {
    let u = u32::from(c);
    c.is_control()
        || (0xE0000..=0xE007F).contains(&u)
        || u == 0x2028
        || u == 0x2029
        || FORMAT.iter().any(|&(lo, hi)| (lo..=hi).contains(&u))
}

/// True when `s` is 1 to `max_chars` code points and at most `max_bytes` UTF-8 bytes of
/// plain text that is not only whitespace, with no character [`is_refused_in_plain_text`]
/// refuses.
pub fn is_plain_text(s: &str, max_chars: usize, max_bytes: usize) -> bool {
    !s.is_empty()
        && s.len() <= max_bytes
        && s.chars().count() <= max_chars
        && !s.trim().is_empty()
        && !s.chars().any(is_refused_in_plain_text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_text_is_bounded_visible_and_free_of_invisible_characters() {
        assert!(is_plain_text("Fill in the expense form", 500, 2000));
        assert!(is_plain_text(
            "Điền biểu mẫu <b>chi phí</b> [link](x)",
            500,
            2000
        ));
        assert!(is_plain_text(&"👋".repeat(500), 500, 2000));
        assert!(!is_plain_text(&"👋".repeat(501), 500, 2004));
        assert!(!is_plain_text(&"a".repeat(501), 500, 2000));
        assert!(!is_plain_text(&"é".repeat(5), 500, 9));
        for bad in [
            "",
            "   ",
            "\u{3000}",
            "a\nb",
            "a\tb",
            "a\u{1b}[31m",
            "a\u{7f}",
            "a\u{85}",
        ] {
            assert!(!is_plain_text(bad, 500, 2000), "{bad:?}");
        }
        for c in [
            '\u{00AD}',
            '\u{061C}',
            '\u{200B}',
            '\u{200D}',
            '\u{200E}',
            '\u{202E}',
            '\u{2028}',
            '\u{2029}',
            '\u{2066}',
            '\u{2069}',
            '\u{FEFF}',
            '\u{E0002}',
            '\u{E0041}',
            '\u{1D173}',
        ] {
            assert!(is_refused_in_plain_text(c), "{:04X}", u32::from(c));
            assert!(!is_plain_text(&format!("a{c}b"), 500, 2000));
        }
        for c in ['a', 'é', 'ệ', '中', '👋', ' ', '\u{00A0}', '\u{2010}'] {
            assert!(!is_refused_in_plain_text(c), "{:04X}", u32::from(c));
        }
    }
}
