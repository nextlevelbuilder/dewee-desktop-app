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

/// The most clipboard bytes read; the contract cuts the text far shorter.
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
/// replaced) for the rest.
pub fn decode(mime: &str, bytes: &[u8]) -> String {
    if latin1(mime) {
        bytes.iter().map(|b| char::from(*b)).collect()
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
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
        assert_eq!(decode("STRING", &[0x63, 0x61, 0x66, 0xe9]), "café");
        assert_eq!(decode("string", &[0xe9]), "é");
        assert_eq!(
            encode("STRING", "café €"),
            [0x63, 0x61, 0x66, 0xe9, 0x20, b'?']
        );
        let text = "Dewee é € 日本";
        assert_eq!(decode("UTF8_STRING", &encode("UTF8_STRING", text)), text);
        assert_eq!(decode("text/plain", &[0x61, 0xff]), "a\u{fffd}");
    }
}
