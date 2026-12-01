//! The server a person signs in to. Every request URL is built here from the issuer's
//! origin and a fixed path; nothing from the WebView becomes part of a URL except
//! validated path segments.

use url::Url;

/// Dewee Cloud's sign-in issuer (the console origin).
pub const CLOUD_ISSUER: &str = "https://app.dewee.sh";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Issuer {
    origin: Url,
}

impl Issuer {
    /// An https origin with a host and nothing else: no user info, path, query or fragment.
    pub fn parse(raw: &str) -> Result<Self, String> {
        let url = Url::parse(raw.trim()).map_err(|_| "invalid server address".to_string())?;
        if url.scheme() != "https" {
            return Err("the server must use https".into());
        }
        Self::from_url(url)
    }

    /// The issuer for a sign-in choice: Dewee Cloud always uses its fixed issuer.
    pub fn for_choice(kind: &str, origin: &str) -> Result<Self, String> {
        match kind {
            "cloud" => Self::parse(CLOUD_ISSUER),
            "self-hosted" => Self::parse(origin),
            _ => Err("unknown server kind".into()),
        }
    }

    /// A plain-http loopback issuer for tests against a local fake server.
    #[cfg(test)]
    pub fn local_for_tests(port: u16) -> Self {
        Self::from_url(Url::parse(&format!("http://127.0.0.1:{port}")).unwrap()).unwrap()
    }

    fn from_url(url: Url) -> Result<Self, String> {
        if url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() {
            return Err("invalid server address".into());
        }
        if url.path() != "/" || url.query().is_some() || url.fragment().is_some() {
            return Err("the server address must be an origin".into());
        }
        Ok(Self { origin: url })
    }

    pub fn is_cloud(&self) -> bool {
        self.origin.as_str().trim_end_matches('/') == CLOUD_ISSUER
    }

    /// The origin without a trailing slash, as stored with an account.
    pub fn as_str(&self) -> &str {
        self.origin.as_str().trim_end_matches('/')
    }

    /// Host and port for display.
    pub fn host(&self) -> String {
        match (self.origin.host_str(), self.origin.port()) {
            (Some(host), Some(port)) => format!("{host}:{port}"),
            (Some(host), None) => host.to_string(),
            _ => String::new(),
        }
    }

    /// `path` must be one of the fixed client paths, with any dynamic segment already validated.
    pub fn url(&self, path: &str) -> Url {
        let mut url = self.origin.clone();
        url.set_path(path);
        url
    }
}

/// A workspace id as a path segment: letters, digits, `-` and `_`, at most 64.
pub fn valid_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// The Gateway's agent key shape: `^[a-z0-9][a-z0-9_-]{0,63}$`.
pub fn valid_agent_key(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-' || *b == b'_')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_https_origins() {
        assert!(Issuer::parse("https://dewee.acme.example").is_ok());
        assert!(Issuer::parse("https://dewee.acme.example:8443/").is_ok());
        for bad in [
            "http://dewee.acme.example",
            "https://user@dewee.acme.example",
            "https://dewee.acme.example/path",
            "https://dewee.acme.example/?q=1",
            "https://dewee.acme.example/#x",
            "javascript:alert(1)",
            "not a url",
        ] {
            assert!(Issuer::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn cloud_uses_the_fixed_issuer() {
        let issuer = Issuer::for_choice("cloud", "https://evil.example").unwrap();
        assert!(issuer.is_cloud());
        assert_eq!(issuer.as_str(), CLOUD_ISSUER);
        assert!(Issuer::for_choice("other", "https://x.example").is_err());
    }

    #[test]
    fn builds_urls_from_fixed_paths() {
        let issuer = Issuer::parse("https://dewee.acme.example:8443").unwrap();
        assert_eq!(
            issuer.url("/api/client/v1/me").as_str(),
            "https://dewee.acme.example:8443/api/client/v1/me"
        );
        assert_eq!(issuer.host(), "dewee.acme.example:8443");
    }

    #[test]
    fn validates_path_segments_and_agent_keys() {
        assert!(valid_segment("ws_01-AB"));
        assert!(!valid_segment("../x"));
        assert!(!valid_segment(""));
        assert!(valid_agent_key("super-agent_1"));
        assert!(!valid_agent_key("Super"));
        assert!(!valid_agent_key("-x"));
        assert!(!valid_agent_key(&"a".repeat(65)));
    }
}
