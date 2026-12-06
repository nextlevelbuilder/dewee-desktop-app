//! The Gateway socket's address: `wss://` to any host, or `ws://` only to this machine's
//! loopback (`localhost`, `127.0.0.1` or `[::1]`) for a self-hosted Gateway in development.
//! The host is compared exactly after parsing, so `ws://localhost.example`, a user-info
//! prefix such as `ws://localhost@example` and any other spelling of an address are
//! refused. An address with a fragment (`#`, even an empty one) is refused too: a fragment
//! means nothing to a socket, and the address is handed on exactly as given.
//!
//! Pure: no I/O, so the desktop host may link it to check an address before handing it
//! to the broker, and both apply the same rule.

use http::Uri;

/// The loopback hosts a plain `ws://` socket may open, as the URL names them.
const LOOPBACK_HOSTS: [&str; 3] = ["localhost", "127.0.0.1", "[::1]"];

/// A Gateway socket address that passed the rule above.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayUrl {
    uri: String,
    tls: bool,
    host: String,
    port: u16,
}

impl RelayUrl {
    /// Parses `text`, or `None` when it breaks the rule. Only printable ASCII is read, and
    /// the scheme must be spelled in lower case.
    pub fn parse(text: &str) -> Option<Self> {
        if text.is_empty() || !text.bytes().all(|b| b.is_ascii_graphic()) {
            return None;
        }
        // A fragment, which `Uri` would silently drop while `as_str` kept it.
        if text.contains('#') {
            return None;
        }
        let tls = if text.starts_with("wss://") {
            true
        } else if text.starts_with("ws://") {
            false
        } else {
            return None;
        };
        let uri: Uri = text.parse().ok()?;
        let authority = uri.authority()?;
        // User info has no place in a Gateway address, and is how a host is disguised.
        if authority.as_str().contains('@') {
            return None;
        }
        let host = authority.host();
        if host.is_empty() {
            return None;
        }
        if !tls && !LOOPBACK_HOSTS.iter().any(|l| host.eq_ignore_ascii_case(l)) {
            return None;
        }
        let port = match authority.port() {
            Some(p) => p.as_u16(),
            None if authority.as_str().ends_with(':') => return None,
            None if tls => 443,
            None => 80,
        };
        Some(Self {
            uri: text.to_owned(),
            tls,
            host: host
                .trim_start_matches('[')
                .trim_end_matches(']')
                .to_owned(),
            port,
        })
    }

    /// The address as given.
    pub fn as_str(&self) -> &str {
        &self.uri
    }

    /// True for `wss://`.
    pub fn tls(&self) -> bool {
        self.tls
    }

    /// The host, without the brackets of an IPv6 address.
    pub fn host(&self) -> &str {
        &self.host
    }

    /// The port, explicit or the scheme's.
    pub fn port(&self) -> u16 {
        self.port
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wss_to_any_host_is_accepted() {
        let url = RelayUrl::parse("wss://gateway.example/ws").unwrap();
        assert!(url.tls());
        assert_eq!((url.host(), url.port()), ("gateway.example", 443));
        let url = RelayUrl::parse("wss://gateway.example:8443/ws").unwrap();
        assert_eq!(url.port(), 8443);
    }

    #[test]
    fn plain_ws_reaches_only_the_loopback() {
        for (text, host, port) in [
            ("ws://localhost/ws", "localhost", 80),
            ("ws://localhost:18790/ws", "localhost", 18790),
            ("ws://LOCALHOST:18790/ws", "LOCALHOST", 18790),
            ("ws://127.0.0.1:18790/ws", "127.0.0.1", 18790),
            ("ws://[::1]:18790/ws", "::1", 18790),
        ] {
            let url = RelayUrl::parse(text).unwrap_or_else(|| panic!("{text}"));
            assert!(!url.tls());
            assert_eq!((url.host(), url.port()), (host, port), "{text}");
        }
    }

    #[test]
    fn anything_else_is_refused() {
        for text in [
            "",
            "ws://gateway.example/ws",
            "ws://localhost.example/ws",
            "ws://localhost.:80/ws",
            "ws://127.0.0.1.example/ws",
            "ws://127.1/ws",
            "ws://0x7f000001/ws",
            "ws://[::ffff:127.0.0.1]/ws",
            "ws://localhost@gateway.example/ws",
            "ws://user:pass@localhost/ws",
            "wss://user@gateway.example/ws",
            "ws://localhost:/ws",
            "WSS://gateway.example/ws",
            "https://gateway.example/ws",
            "wss://",
            "wss:///ws",
            "wss://a b/ws",
            "wss://gateway.example/ws\u{7f}",
            "wss://gateway.example/ws#x",
            "wss://gateway.example/ws#",
            "wss://gateway.example#x",
            "ws://localhost:18790/ws?a=1#f",
            "ws://127.0.0.1/ws#",
        ] {
            assert_eq!(RelayUrl::parse(text), None, "{text:?}");
        }
    }
}
