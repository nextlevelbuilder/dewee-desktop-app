//! Which Gateway socket the host hands the broker.
//!
//! Only the ticket names the socket (`ws_url`), and only when the Gateway has a public URL
//! configured: the server builds it from that URL, `https` giving `wss://<host>/ws` and
//! `http` giving `ws://`. The host never derives a socket from anything else. It takes
//! `wss://`, and `ws://` only to this computer itself (`localhost`, `127.0.0.1`, `::1`), for a
//! Gateway run locally in development.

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
    if raw.len() > MAX_WS_URL_BYTES || !raw.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(SocketRefused::Insecure);
    }
    let url = url::Url::parse(raw).map_err(|_| SocketRefused::Insecure)?;
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err(SocketRefused::Insecure);
    }
    let host = url.host().ok_or(SocketRefused::Insecure)?;
    let allowed = match url.scheme() {
        "wss" => true,
        "ws" => is_loopback(&host),
        _ => false,
    };
    if allowed {
        Ok(raw.to_string())
    } else {
        Err(SocketRefused::Insecure)
    }
}

/// This computer itself, named exactly.
fn is_loopback(host: &url::Host<&str>) -> bool {
    match host {
        url::Host::Domain(name) => name.eq_ignore_ascii_case("localhost"),
        url::Host::Ipv4(ip) => *ip == std::net::Ipv4Addr::LOCALHOST,
        url::Host::Ipv6(ip) => *ip == std::net::Ipv6Addr::LOCALHOST,
    }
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

    #[test]
    fn a_ticket_without_a_socket_says_the_gateway_has_none_configured() {
        assert_eq!(check(None), Err(SocketRefused::NotConfigured));
        assert_eq!(check(Some("")), Err(SocketRefused::NotConfigured));
        assert_eq!(check(Some("  ")), Err(SocketRefused::NotConfigured));
    }
}
