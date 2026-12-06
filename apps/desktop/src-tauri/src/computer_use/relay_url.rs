//! Which Gateway socket the host hands the broker.
//!
//! Only the ticket names the socket (`ws_url`), and only when the Gateway has a public URL
//! configured: the server builds it from that URL, `https` giving `wss://<host>/ws` and
//! `http` giving `ws://`. The host never derives a socket from anything else. The address
//! rule is the broker's own (`dewee-relay-url`), so the host refuses exactly what the broker
//! would: `wss://`, and `ws://` only to this computer itself (`localhost`, `127.0.0.1`,
//! `[::1]`), for a Gateway run locally in development.

use dewee_relay_url::RelayUrl;

use super::wire::MAX_WS_URL_BYTES;

/// Why a ticket's socket is not used.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SocketRefused {
    /// The ticket names no socket: the Gateway has no public URL configured.
    NotConfigured,
    /// The socket is not `wss://` (or `ws://` to this computer), or cannot be read.
    Insecure,
}

/// The socket to hand the broker, from a ticket's `ws_url`.
pub fn check(ws_url: Option<&str>) -> Result<String, SocketRefused> {
    let raw = match ws_url.map(str::trim) {
        None | Some("") => return Err(SocketRefused::NotConfigured),
        Some(raw) => raw,
    };
    if raw.len() > MAX_WS_URL_BYTES {
        return Err(SocketRefused::Insecure);
    }
    RelayUrl::parse(raw)
        .map(|url| url.as_str().to_string())
        .ok_or(SocketRefused::Insecure)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_a_secure_socket() {
        assert_eq!(
            check(Some("wss://gateway.example/ws")),
            Ok("wss://gateway.example/ws".to_string())
        );
        assert!(check(Some("wss://gateway.example:8443/base/ws")).is_ok());
    }

    #[test]
    fn takes_a_plain_socket_only_to_this_computer() {
        for url in [
            "ws://localhost/ws",
            "ws://localhost:18790/ws",
            "ws://LOCALHOST/ws",
            "ws://127.0.0.1:18790/ws",
            "ws://[::1]:18790/ws",
        ] {
            assert!(check(Some(url)).is_ok(), "{url}");
        }
        for url in [
            "ws://gateway.example/ws",
            "ws://localhost.evil.example/ws",
            "ws://evil.localhost.example/ws",
            "ws://127.0.0.2/ws",
            "ws://10.0.0.1/ws",
            "ws://[::2]/ws",
            "ws://localhost@evil.example/ws",
            "ws://user:pass@localhost/ws",
            "wss://user@gateway.example/ws",
            "https://gateway.example/ws",
            "http://localhost/ws",
            "wss://",
            "wss://a b/ws",
            "not a url",
        ] {
            assert_eq!(check(Some(url)), Err(SocketRefused::Insecure), "{url}");
        }
        let long = format!("wss://gateway.example/{}", "a".repeat(MAX_WS_URL_BYTES));
        assert_eq!(check(Some(&long)), Err(SocketRefused::Insecure));
    }

    /// Spellings a general URL parser would read as this computer or as `wss://`, and any
    /// fragment, which the broker refuses: the host refuses them too, so they never reach it.
    #[test]
    fn refuses_every_spelling_the_broker_refuses() {
        for url in [
            "ws://127.1/ws",
            "ws://0x7f000001/ws",
            "WSS://gateway.example/ws",
            "Ws://localhost/ws",
            "ws://localhost:/ws",
            "wss://gateway.example:/ws",
            "wss://gateway.example/ws#x",
            "wss://gateway.example/ws#",
        ] {
            assert_eq!(check(Some(url)), Err(SocketRefused::Insecure), "{url}");
            assert_eq!(RelayUrl::parse(url), None, "{url}");
        }
    }

    #[test]
    fn a_ticket_without_a_socket_says_the_gateway_has_none_configured() {
        assert_eq!(check(None), Err(SocketRefused::NotConfigured));
        assert_eq!(check(Some("")), Err(SocketRefused::NotConfigured));
        assert_eq!(check(Some("  ")), Err(SocketRefused::NotConfigured));
    }
}
