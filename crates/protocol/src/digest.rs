//! The canonical parameters digest of contract v1: SHA-256 over the RFC 8785 (JSON
//! Canonicalization Scheme) serialization of a command's `args`, as lowercase hex. Absent
//! args hash as the empty object. The Gateway computes it when a person approves a
//! command, and the broker recomputes it from the args it is about to execute, so both
//! sides must produce the same bytes:
//!
//! - object members sorted by their names as UTF-16 code units, no whitespace;
//! - strings as UTF-8, escaping only `"`, `\` and U+0000 to U+001F (`\b \t \n \f \r`,
//!   otherwise `\u00xx`);
//! - numbers as IEEE 754 doubles in ECMAScript Number-to-String form (`100`, `1.5`,
//!   `1e+21`, and `-0` as `0`).
//!
//! The vendored `digest.params.*` fixtures pin the canonical bytes and digest of real
//! commands.

use serde_json::{Map, Number, Value};
use sha2::{Digest, Sha256};

/// The canonical parameters digest of `args`: 64 lowercase hex characters.
pub fn params_digest(args: &Map<String, Value>) -> String {
    let canonical = canonical_params(args);
    lower_hex(&Sha256::digest(canonical.as_bytes()))
}

/// `bytes` as lowercase hex, two characters per byte.
pub fn lower_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut hex = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        hex.push(char::from(DIGITS[usize::from(b >> 4)]));
        hex.push(char::from(DIGITS[usize::from(b & 0x0f)]));
    }
    hex
}

#[cfg(test)]
mod lower_hex_tests {
    use super::lower_hex;

    #[test]
    fn pads_every_byte_to_two_lowercase_digits() {
        assert_eq!(lower_hex(&[]), "");
        assert_eq!(lower_hex(&[0x00, 0x0a, 0xff, 0x7b]), "000aff7b");
    }
}

/// The RFC 8785 serialization of `args` that [`params_digest`] hashes.
///
/// Every `Map` this crate parses is already I-JSON: valid UTF-8, no repeated member names
/// at any depth, and only finite numbers, so every one has a canonical form.
pub fn canonical_params(args: &Map<String, Value>) -> String {
    let mut out = String::new();
    write_object(&mut out, args);
    out
}

fn write_value(out: &mut String, value: &Value) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&ecma_number(as_double(n))),
        Value::String(s) => write_string(out, s),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_value(out, item);
            }
            out.push(']');
        }
        Value::Object(map) => write_object(out, map),
    }
}

fn write_object(out: &mut String, map: &Map<String, Value>) {
    let mut members: Vec<(&String, &Value)> = map.iter().collect();
    members.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
    out.push('{');
    for (i, (name, value)) in members.into_iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        write_string(out, name);
        out.push(':');
        write_value(out, value);
    }
    out.push('}');
}

fn write_string(out: &mut String, s: &str) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\t' => out.push_str("\\t"),
            '\n' => out.push_str("\\n"),
            '\u{c}' => out.push_str("\\f"),
            '\r' => out.push_str("\\r"),
            c if (c as u32) < 0x20 => {
                let b = c as u32 as usize;
                out.push_str("\\u00");
                out.push(char::from(HEX[b >> 4]));
                out.push(char::from(HEX[b & 0xf]));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// A JSON number as the IEEE 754 double RFC 8785 formats. Integers outside the exactly
/// representable range round to the nearest double, as a JSON parser reading them as
/// doubles does.
fn as_double(n: &Number) -> f64 {
    if let Some(u) = n.as_u64() {
        u as f64
    } else if let Some(i) = n.as_i64() {
        i as f64
    } else {
        // serde_json holds every other number as a finite f64.
        n.as_f64().unwrap_or(0.0)
    }
}

/// Formats a finite double as ECMAScript's Number::toString does (RFC 8785 section
/// 3.2.2.3): the shortest round-tripping digits, plain notation when the decimal exponent
/// is from -7 to 20, otherwise `d[.ddd]e±n`.
fn ecma_number(f: f64) -> String {
    if f == 0.0 {
        return "0".to_owned(); // also -0
    }
    let sign = if f < 0.0 { "-" } else { "" };
    // Rust's `{:e}` prints the shortest round-tripping digits: "d.ddde-x" or "de x".
    let sci = format!("{:e}", f.abs());
    let (mantissa, exp) = sci.split_once('e').unwrap_or((&sci, "0"));
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let exp: i32 = exp.parse().unwrap_or(0);
    let k = digits.len() as i32;
    let n = exp + 1; // value = 0.digits × 10^n
    if k <= n && n <= 21 {
        return format!("{sign}{digits}{}", "0".repeat((n - k) as usize));
    }
    if 0 < n && n <= 21 {
        let (int, frac) = digits.split_at(n as usize);
        return format!("{sign}{int}.{frac}");
    }
    if -6 < n && n <= 0 {
        return format!("{sign}0.{}{digits}", "0".repeat((-n) as usize));
    }
    let e = n - 1;
    let exp_sign = if e < 0 { '-' } else { '+' };
    let frac = if k > 1 {
        format!(".{}", &digits[1..])
    } else {
        String::new()
    };
    format!("{sign}{}{frac}e{exp_sign}{}", &digits[..1], e.abs())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// RFC 8785 Appendix B number vectors, by IEEE 754 bit pattern.
    #[test]
    fn numbers_match_rfc_8785_appendix_b() {
        for (bits, want) in [
            (0x0000000000000000_u64, "0"),
            (0x8000000000000000, "0"),
            (0x0000000000000001, "5e-324"),
            (0x8000000000000001, "-5e-324"),
            (0x7fefffffffffffff, "1.7976931348623157e+308"),
            (0xffefffffffffffff, "-1.7976931348623157e+308"),
            (0x4340000000000000, "9007199254740992"),
            (0xc340000000000000, "-9007199254740992"),
            (0x4430000000000000, "295147905179352830000"),
            (0x44b52d02c7e14af6, "1e+23"),
            (0x444b1ae4d6e2ef50, "1e+21"),
            (0x3eb0c6f7a0b5ed8d, "0.000001"),
            (0x41b3de4355555555, "333333333.3333333"),
            (0xbecbf647612f3696, "-0.0000033333333333333333"),
        ] {
            assert_eq!(ecma_number(f64::from_bits(bits)), want, "{bits:016x}");
        }
    }

    #[test]
    fn numbers_from_json_text_take_their_double_form() {
        for (text, want) in [
            ("100", "100"),
            ("1.50", "1.5"),
            ("1E2", "100"),
            ("-0.0", "0"),
            ("1e21", "1e+21"),
            ("0.0000001", "1e-7"),
            ("18446744073709551615", "18446744073709552000"),
            ("-9223372036854775808", "-9223372036854776000"),
        ] {
            let args: Map<String, Value> =
                serde_json::from_str(&format!(r#"{{"n":{text}}}"#)).unwrap();
            assert_eq!(
                canonical_params(&args),
                format!(r#"{{"n":{want}}}"#),
                "{text}"
            );
        }
    }

    /// Members sort by UTF-16 code units and strings escape only what JSON requires.
    #[test]
    fn strings_and_member_order_match_the_reference() {
        let args: Map<String, Value> = serde_json::from_str(
            r#"{
                "\u20ac": "Euro", "\r": "CR", "\ufb33": "Hebrew", "1": "One",
                "\ud83d\ude00": "Smiley", "\u0080": "Control", "\u00f6": "Latin",
                "s": "\u0007\u001f\"\\\/\u2028é\n",
                "nested": { "b": [ true, null, { "z": 1, "a": 2 } ], "a": false }
            }"#,
        )
        .unwrap();
        let want = "{\"\\r\":\"CR\",\"1\":\"One\",\"nested\":{\"a\":false,\"b\":[true,null,{\"a\":2,\"z\":1}]},\"s\":\"\\u0007\\u001f\\\"\\\\/\u{2028}é\\n\",\"\u{80}\":\"Control\",\"\u{f6}\":\"Latin\",\"\u{20ac}\":\"Euro\",\"\u{1F600}\":\"Smiley\",\"\u{fb33}\":\"Hebrew\"}";
        assert_eq!(canonical_params(&args), want);
        assert_eq!(canonical_params(&Map::new()), "{}");
    }

    #[test]
    fn the_digest_is_lowercase_hex_sha256_of_the_canonical_form() {
        let args = json!({ "b": 1, "a": "x" }).as_object().unwrap().clone();
        // SHA-256 of `{"a":"x","b":1}`.
        let digest = params_digest(&args);
        assert_eq!(digest.len(), 64);
        assert!(digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
        assert_eq!(
            digest,
            params_digest(&serde_json::from_str(r#"{"a":"x","b":1.0}"#).unwrap())
        );
        assert_ne!(
            digest,
            params_digest(&serde_json::from_str(r#"{"a":"x","b":2}"#).unwrap())
        );
    }
}
