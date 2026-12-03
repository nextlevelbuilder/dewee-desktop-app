//! The server a person signs in to. Every request URL is built here from the issuer's
//! origin and a fixed path; nothing from the WebView becomes part of a URL except
//! validated path segments.

use url::Url;

/// Dewee Cloud's production sign-in issuer (the console origin).
pub const PRODUCTION_ISSUER: &str = "https://app.dewee.sh";

/// Dewee Cloud's sign-in issuer in this build. Stable builds use production. A beta build
/// is compiled with the staging issuer as its cloud target. It is a constant: nothing at run
/// time, the WebView included, can point Dewee Cloud anywhere else.
pub const CLOUD_ISSUER: &str = cloud_issuer(option_env!("VITE_DEWEE_CLOUD_ISSUER"));

// A build whose target is not in the form `is_cloud` compares fails to compile, instead of
// labelling its Dewee Cloud accounts self-hosted.
const _: () = assert!(
    is_plain_origin(CLOUD_ISSUER),
    "the Dewee Cloud target must be a lowercase https origin with no port, path or trailing slash"
);

/// Whether `origin` is an https origin exactly as `is_cloud` compares it: a host of lowercase
/// letters, digits, `-` and `.`, with no empty label, port, path or trailing slash.
const fn is_plain_origin(origin: &str) -> bool {
    let bytes = origin.as_bytes();
    let scheme = b"https://";
    if bytes.len() <= scheme.len() {
        return false;
    }
    let mut i = 0;
    while i < scheme.len() {
        if bytes[i] != scheme[i] {
            return false;
        }
        i += 1;
    }
    // The host starts a label, and may not end one.
    let mut previous = b'.';
    while i < bytes.len() {
        let b = bytes[i];
        let in_label = b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-';
        if !in_label && !(b == b'.' && previous != b'.') {
            return false;
        }
        previous = b;
        i += 1;
    }
    previous != b'.'
}

/// The cloud issuer for a build's target: none, or empty, means production.
const fn cloud_issuer(target: Option<&'static str>) -> &'static str {
    match target {
        Some(origin) if !origin.is_empty() => origin,
        _ => PRODUCTION_ISSUER,
    }
}

/// Whether this build signs in to a Dewee Cloud other than production (a beta build).
pub fn targets_staging() -> bool {
    CLOUD_ISSUER != PRODUCTION_ISSUER
}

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
    fn stable_signs_in_to_production_and_beta_to_the_target_it_was_built_with() {
        assert_eq!(cloud_issuer(None), "https://app.dewee.sh");
        assert_eq!(cloud_issuer(Some("")), "https://app.dewee.sh");
        let staging = "https://staging.example";
        assert_eq!(cloud_issuer(Some(staging)), staging);
        // This build's issuer is the one its build environment named, fixed at compile time.
        let built = cloud_issuer(option_env!("VITE_DEWEE_CLOUD_ISSUER"));
        assert_eq!(CLOUD_ISSUER, built);
        assert_eq!(targets_staging(), built != PRODUCTION_ISSUER);
        assert!(Issuer::parse(CLOUD_ISSUER).unwrap().is_cloud());
    }

    #[test]
    fn a_cloud_target_must_be_a_plain_lowercase_https_origin() {
        assert!(is_plain_origin(PRODUCTION_ISSUER));
        assert!(is_plain_origin("https://app-1.staging.example"));
        for bad in [
            "",
            "https://",
            "http://staging.example",
            "https://staging.example/",
            "https://Staging.example",
            "https://staging.example:8443",
            "https://staging.example/path",
            "https://user@staging.example",
            "https://staging..example",
            "https://.staging.example",
            "https://staging.example.",
            " https://staging.example",
        ] {
            assert!(!is_plain_origin(bad), "{bad:?}");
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
