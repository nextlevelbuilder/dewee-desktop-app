//! The clipboard's text through the portal's Clipboard interface: which MIME types count as
//! text, which one to read, and how text is turned into and out of bytes. Nothing here
//! calls the OS, so it is tested on every OS.

/// The text types offered when this backend writes the clipboard, and read in this order
/// of preference: UTF-8 first, then Latin-1 (`STRING`).
pub const TEXT_TYPES: [&str; 5] = [
    "text/plain;charset=utf-8",
    "UTF8_STRING",
    "text/plain",
    "TEXT",
    "STRING",
];

/// The most clipboard bytes read. The contract cuts the text far shorter, and marks it
/// `truncated`: even at four bytes a character, this is many times its character limit.
pub const MAX_READ: usize = 1 << 20;

/// The text type to read from those the clipboard offers, if any, spelled as offered:
/// the owner is asked for exactly that.
pub fn text_type(offered: &[String]) -> Option<&str> {
    TEXT_TYPES.iter().find_map(|t| {
        offered
            .iter()
            .find(|o| o.eq_ignore_ascii_case(t))
            .map(String::as_str)
    })
}

/// `mime` is one of the text types, in any case.
pub fn is_text(mime: &str) -> bool {
    TEXT_TYPES.iter().any(|t| mime.eq_ignore_ascii_case(t))
}

fn latin1(mime: &str) -> bool {
    mime.eq_ignore_ascii_case("STRING")
}

/// The text in `bytes` of type `mime`: Latin-1 for `STRING`, UTF-8 (invalid sequences
/// replaced) for the rest. `cut` when the bytes stopped at the read limit, not at the
/// text's end: a character the cut split is left out rather than replaced.
pub fn decode(mime: &str, bytes: &[u8], cut: bool) -> String {
    if latin1(mime) {
        bytes.iter().map(|b| char::from(*b)).collect()
    } else if cut {
        String::from_utf8_lossy(whole_characters(bytes)).into_owned()
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

/// `bytes` without the start of a UTF-8 character at their end that lacks the rest.
fn whole_characters(bytes: &[u8]) -> &[u8] {
    // A character is at most four bytes: its start is at most three back from the end.
    for back in 1..=bytes.len().min(3) {
        let start = bytes.len() - back;
        let length = match bytes[start] {
            // A continuation byte: the start is further back.
            0x80..=0xbf => continue,
            0xc0..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf7 => 4,
            // A whole ASCII character, or a byte no character starts with.
            _ => 1,
        };
        return if back < length {
            &bytes[..start]
        } else {
            bytes
        };
    }
    bytes
}

/// `text` as type `mime`: Latin-1 for `STRING`, with `?` for what Latin-1 lacks, UTF-8 for
/// the rest.
pub fn encode(mime: &str, text: &str) -> Vec<u8> {
    if latin1(mime) {
        text.chars()
            .map(|c| u8::try_from(u32::from(c)).unwrap_or(b'?'))
            .collect()
    } else {
        text.as_bytes().to_vec()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_text_is_preferred_and_other_types_are_not_text() {
        let offered =
            |types: &[&str]| -> Vec<String> { types.iter().map(|t| (*t).to_owned()).collect() };
        assert_eq!(
            text_type(&offered(&["STRING", "text/html", "UTF8_STRING"])),
            Some("UTF8_STRING")
        );
        // Asked for as the owner spelled it.
        assert_eq!(
            text_type(&offered(&["text/plain;charset=UTF-8"])),
            Some("text/plain;charset=UTF-8")
        );
        assert_eq!(text_type(&offered(&["image/png", "text/html"])), None);
        assert_eq!(text_type(&[]), None);
        assert!(is_text("utf8_string") && is_text("STRING") && !is_text("text/html"));
    }

    #[test]
    fn latin1_and_utf8_round_trip() {
        assert_eq!(decode("STRING", &[0x63, 0x61, 0x66, 0xe9], false), "café");
        assert_eq!(decode("string", &[0xe9], true), "é");
        assert_eq!(
            encode("STRING", "café €"),
            [0x63, 0x61, 0x66, 0xe9, 0x20, b'?']
        );
        let text = "Dewee é € 日本";
        assert_eq!(
            decode("UTF8_STRING", &encode("UTF8_STRING", text), false),
            text
        );
        assert_eq!(decode("text/plain", &[0x61, 0xff], false), "a\u{fffd}");
    }

    #[test]
    fn a_cut_drops_the_split_character_and_keeps_whole_ones() {
        let text = "a é € 日本 😀";
        let bytes = text.as_bytes();
        // Cut anywhere, the text decodes to whole characters only: a prefix of the text.
        for end in 0..=bytes.len() {
            let got = decode("UTF8_STRING", &bytes[..end], true);
            assert!(text.starts_with(&got), "{end}: {got:?}");
            assert!(end - got.len() < 4, "{end}: {got:?}");
        }
        // The emoji split after two of its four bytes is left out, not replaced.
        let split = bytes.len() - 2;
        assert_eq!(decode("UTF8_STRING", &bytes[..split], true), "a é € 日本 ");
        assert!(decode("UTF8_STRING", &bytes[..split], false).ends_with('\u{fffd}'));
        // An invalid byte before the cut is still replaced; Latin-1 has nothing to split.
        assert_eq!(
            decode("UTF8_STRING", &[0xff, 0x61, 0xe2, 0x82], true),
            "\u{fffd}a"
        );
        assert_eq!(decode("STRING", &[0x61, 0xe2], true), "aâ");
    }
}
