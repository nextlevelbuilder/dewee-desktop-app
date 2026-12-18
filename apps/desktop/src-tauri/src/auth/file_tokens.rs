//! Takes the server's signed file token (`ft`) off every server file URL in what the host
//! relays to the WebView: stream frames and chat history. The token is a bearer credential for
//! one file; the app opens files through the authorized route by their path, so the WebView
//! never needs it. The rule matches the shared client's `withoutFileTokens` (`@dewee/core`): a
//! URL starts at the server's file routes (`/v1/files/`, `/v1/media/`) and runs to an ASCII
//! space or control mark, a quote, `)`, `<` or `>`; within it `?ft=…` or `&ft=…` (the token's
//! own characters only: letters, digits, `_`, `.`, `-`) comes off, and the rest of the query
//! stays as written.

use serde_json::Value;

const ROUTES: [&str; 2] = ["/v1/files/", "/v1/media/"];

fn ends_url(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{c}' | '\r' | ' ' | ')' | '"' | '\'' | '<' | '>'
    )
}

fn token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')
}

/// One file URL without its token.
fn without_token(url: &str) -> String {
    let mut out = String::with_capacity(url.len());
    let mut rest = url;
    while let Some(at) = rest.find("ft=") {
        let sep = rest[..at].chars().last();
        if !matches!(sep, Some('?' | '&')) {
            out.push_str(&rest[..at + 3]);
            rest = &rest[at + 3..];
            continue;
        }
        let after = &rest[at + 3..];
        let len = after.find(|c: char| !token_char(c)).unwrap_or(after.len());
        let tail = &after[len..];
        // `?ft=x&y` keeps `?y`, `&ft=x&y` keeps `&y`; a token at the end takes its separator too.
        out.push_str(&rest[..at - 1]);
        if let Some(next) = tail.strip_prefix('&') {
            out.push(sep.unwrap_or('?'));
            rest = next;
        } else {
            rest = tail;
        }
    }
    out.push_str(rest);
    out
}

/// `s` with the token taken off every server file URL in it, or None when it holds none.
pub fn without_file_tokens(s: &str) -> Option<String> {
    if !s.contains("ft=") {
        return None;
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    loop {
        let next = ROUTES.iter().filter_map(|r| rest.find(r)).min();
        let Some(start) = next else { break };
        out.push_str(&rest[..start]);
        let url = &rest[start..];
        let len = url.find(ends_url).unwrap_or(url.len());
        out.push_str(&without_token(&url[..len]));
        rest = &url[len..];
    }
    out.push_str(rest);
    (out != s).then_some(out)
}

/// Every string in `value`, at any depth, with its file tokens taken off.
pub fn strip(value: &mut Value) {
    match value {
        Value::String(s) => {
            if let Some(clean) = without_file_tokens(s) {
                *s = clean;
            }
        }
        Value::Array(items) => items.iter_mut().for_each(strip),
        Value::Object(map) => map.values_mut().for_each(strip),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const TOKEN: &str = "a_B-9.1767225600.0b7c1f0e-7f4a";

    fn clean(s: &str) -> String {
        without_file_tokens(s).unwrap_or_else(|| s.to_string())
    }

    #[test]
    fn takes_the_token_off_and_keeps_the_rest_of_the_query() {
        assert_eq!(
            clean(&format!("/v1/files/a.pdf?ft={TOKEN}")),
            "/v1/files/a.pdf"
        );
        assert_eq!(clean("/v1/files/a.pdf?ft=x&dl=1"), "/v1/files/a.pdf?dl=1");
        assert_eq!(clean("/v1/media/a.png?w=2&ft=x#h"), "/v1/media/a.png?w=2#h");
        assert_eq!(
            clean("/v1/media/a.png?w=2&ft=x&h=3"),
            "/v1/media/a.png?w=2&h=3"
        );
        assert_eq!(
            clean(&format!(
                "(see https://gw.example/v1/files/a.pdf?ft={TOKEN}, then)"
            )),
            "(see https://gw.example/v1/files/a.pdf, then)"
        );
        assert_eq!(
            clean("[a](/v1/files/a.pdf?ft=t) and /v1/files/b.pdf?ft=u"),
            "[a](/v1/files/a.pdf) and /v1/files/b.pdf"
        );
    }

    #[test]
    fn leaves_anything_else_as_written() {
        for s in [
            "/v1/files/a.pdf?soft=1",
            "https://example.com/?ft=kept",
            "/v1/files/a.pdf then ?ft=x",
            "no file here",
            "/v1/files/hồ sơ.pdf",
        ] {
            assert_eq!(without_file_tokens(s), None, "{s}");
        }
    }

    #[test]
    fn strips_every_string_of_a_frame_or_history_at_any_depth() {
        let mut v = json!({
            "message": {"content": format!("[r](/v1/files/a.pdf?ft={TOKEN})")},
            "media": [{"path": format!("/v1/files/a.pdf?ft={TOKEN}"), "size": 9_007_199_254_740_993u64}],
            "messages": [{"role": "assistant", "media_refs": [{"path": "/v1/media/c.png?ft=t&w=2"}]}],
        });
        strip(&mut v);
        assert!(!v.to_string().contains("ft="));
        assert_eq!(v["media"][0]["path"], "/v1/files/a.pdf");
        assert_eq!(v["media"][0]["size"], json!(9_007_199_254_740_993u64));
        assert_eq!(
            v["messages"][0]["media_refs"][0]["path"],
            "/v1/media/c.png?w=2"
        );
    }
}
