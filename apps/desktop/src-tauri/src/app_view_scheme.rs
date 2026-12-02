//! The `dewee-app` scheme: the separate content origin mini-app views run in.
//!
//! The main window's page never renders a view itself. It frames the shared sandbox
//! proxy (`contracts/app-view/proxy.html`) served here, from its own origin and under its
//! own header policy, and the proxy renders the view in an inner sandboxed frame. The
//! view inherits the proxy's policy, not the host page's, and the host page's
//! `frame-src` names this scheme and nothing else (Windows only, `tauri.windows.conf.json`).
//! What this origin answers follows `contracts/app-view/README.md`.
//!
//! Windows is enabled first. On macOS and Linux the host keeps `frame-src 'none'`, every
//! request here answers 404 and `app_view_origin` reports no origin, so the panel shows
//! its "off" notice there.
//!
//! Tauri (2.13, `Webview::is_local_url`) counts every registered custom scheme, this one
//! included, as a local origin for its command ACL, and offers no way to exclude one: a
//! document served here as a top-level page would hold the window's commands, which is why
//! `guard` exists. On Windows wry also injects the init scripts, invoke key included, into
//! every frame. Neither frame reaches a command only because of two outside behaviours,
//! and both must keep holding:
//! - The proxy's policy never admits `http://ipc.localhost` (`connect-src 'none'`), so the
//!   custom-protocol IPC is refused before it is sent.
//! - A frame's `chrome.webview.postMessage` stays unhandled: wry listens only on the
//!   window's own `WebMessageReceived`, and WebView2 delivers a subframe's messages to
//!   that frame's event. A wry or WebView2 change that routes them to the window would
//!   give the proxy's origin the main window's commands.
//!
//! The desktop escape test (`tests/e2e/desktop-escape`) checks both, with a positive
//! control, on every desktop change and weekly against the current WebView2.

use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::plugin::TauriPlugin;
use tauri::{Runtime, UriSchemeContext, Url};

/// The scheme name, registered with the builder in `lib.rs`.
pub const SCHEME: &str = "dewee-app";

/// The host the scheme is served on where WebViews map custom schemes to `http(s)`.
const VIEW_HOST: &str = "dewee-app.localhost";

/// The only webview whose requests are answered.
const MAIN_WEBVIEW: &str = "main";

/// Where the main window's own page is served from in bundled builds on Windows.
const WINDOWS_HOST_ORIGIN: &str = "http://tauri.localhost";

/// The shared proxy document, the same bytes every host serves.
const PROXY_TEMPLATE: &str = include_str!("../../../../contracts/app-view/proxy.html");

/// Stands for the host page's exact origin in the proxy document; it appears there once.
const HOST_PLACEHOLDER: &str = "__DEWEE_APP_VIEW_HOST_ORIGIN__";

/// The view's content policy, without `frame-ancestors` (`APP_VIEW_CSP` in `@dewee/core`).
/// Inline script and style and `data:` images, media and fonts only; no fetches,
/// subresource loads, frames, workers, plugins, base URL or form targets. Content policy
/// does not govern WebRTC or `<link rel=preconnect>`, so those still reach the network
/// (tracked in #158). `frame-src 'none'` is what keeps the view
/// from navigating its own frame: that navigation is checked against the proxy's policy,
/// as the view's parent.
const VIEW_POLICY: [&str; 14] = [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    "img-src data:",
    "media-src data:",
    "font-src data:",
    "connect-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "manifest-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
];

/// A deny-all permissions policy for the proxy and the view.
const PERMISSIONS_POLICY: &str = "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), display-capture=(), fullscreen=()";

/// The policy of everything but the proxy: nothing loads and nothing may frame it.
const REFUSED_POLICY: &str = "default-src 'none'; frame-ancestors 'none'";

/// The origin views are served from, on platforms where they are enabled.
pub fn origin() -> Option<&'static str> {
    if cfg!(windows) {
        Some("http://dewee-app.localhost")
    } else {
        None
    }
}

/// The sandbox origin, for the WebView to decide whether panels can open. Read-only:
/// it takes nothing and changes nothing.
#[tauri::command]
pub fn app_view_origin() -> Option<&'static str> {
    origin()
}

/// Whether `value` is an exact origin the proxy may be framed by, by the shared rules
/// (`isAppViewOrigin` in `@dewee/core`): `scheme://host[:port]` in lowercase with nothing
/// after it; `https` on any host, plain `http` on a loopback host only, and a custom
/// scheme only as `scheme://localhost`, never one that names no server (`javascript`,
/// `data`, ...). The port, if any, is as a browser reports it: no default, no leading zero.
/// A host name is dot-separated DNS labels (`is_dns_label`), so no trailing dot either.
pub fn is_app_view_origin(value: &str) -> bool {
    let Some((scheme, rest)) = value.split_once("://") else {
        return false;
    };
    let mut scheme_chars = scheme.chars();
    let scheme_ok = scheme_chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && scheme_chars
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '+' | '.' | '-'));
    if !scheme_ok {
        return false;
    }
    let (host, port) = match rest.strip_prefix('[') {
        Some(bracketed) => {
            let Some((inner, after)) = bracketed.split_once(']') else {
                return false;
            };
            let inner_ok = !inner.is_empty()
                && inner.chars().all(|c| {
                    c.is_ascii_digit() || ('a'..='f').contains(&c) || matches!(c, ':' | '.')
                });
            if !inner_ok {
                return false;
            }
            let host = &rest[..inner.len() + 2];
            match after {
                "" => (host, None),
                _ => match after.strip_prefix(':') {
                    Some(port) => (host, Some(port)),
                    None => return false,
                },
            }
        }
        None => {
            let (host, port) = match rest.split_once(':') {
                Some((host, port)) => (host, Some(port)),
                None => (rest, None),
            };
            if !host.split('.').all(is_dns_label) {
                return false;
            }
            (host, port)
        }
    };
    if let Some(port) = port {
        // In the form a browser reports: no leading zero and no default port, which a
        // browser drops, so the value would never match.
        let digits = !port.is_empty()
            && port.len() <= 5
            && !port.starts_with('0')
            && port.bytes().all(|b| b.is_ascii_digit());
        let number = port.parse::<u32>().unwrap_or(0);
        let default = matches!((scheme, number), ("https", 443) | ("http", 80));
        if !digits || !(1..=65535).contains(&number) || default {
            return false;
        }
    }
    match scheme {
        "https" => true,
        "http" => is_loopback(host),
        _ if NOT_ORIGIN_SCHEMES.contains(&scheme) => false,
        _ => host == "localhost" && port.is_none(),
    }
}

/// Schemes that never name a document origin, refused even as `scheme://localhost`.
const NOT_ORIGIN_SCHEMES: [&str; 6] = ["javascript", "data", "vbscript", "blob", "file", "about"];

/// One DNS label: lowercase letters, digits and inner hyphens, never empty. So a host has
/// no empty label (`a..b`, `.example`) and no trailing dot; punycode (`xn--...`) passes.
fn is_dns_label(label: &str) -> bool {
    !label.is_empty()
        && !label.starts_with('-')
        && !label.ends_with('-')
        && label
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn is_loopback(host: &str) -> bool {
    let subdomain = |label: &str| {
        !label.is_empty()
            && label
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    };
    matches!(host, "localhost" | "127.0.0.1" | "[::1]")
        || host.strip_suffix(".localhost").is_some_and(subdomain)
}

/// The policy the proxy, and the view it renders, run under, framed only by `host_origin`.
pub fn policy(host_origin: &str) -> String {
    format!("{}; frame-ancestors {host_origin}", VIEW_POLICY.join("; "))
}

/// The proxy document for the page at `host_origin`, or `None` if the origin is not one
/// exact origin or the template does not hold its placeholder exactly once.
fn proxy_document(host_origin: &str) -> Option<String> {
    if !is_app_view_origin(host_origin) || PROXY_TEMPLATE.matches(HOST_PLACEHOLDER).count() != 1 {
        return None;
    }
    Some(PROXY_TEMPLATE.replacen(HOST_PLACEHOLDER, host_origin, 1))
}

/// The origin of the page that frames the proxy: the dev server in development, the
/// bundled assets otherwise.
fn host_origin<R: Runtime>(ctx: &UriSchemeContext<'_, R>) -> Option<String> {
    if tauri::is_dev() {
        let dev = ctx.app_handle().config().build.dev_url.as_ref()?;
        return Some(dev.origin().ascii_serialization());
    }
    cfg!(windows).then(|| WINDOWS_HOST_ORIGIN.to_string())
}

/// Whether `url` is on this scheme, in either form the WebViews use: `http(s)://dewee-app.localhost`
/// on Windows and `dewee-app://` elsewhere. Hosts are compared after URL parsing, which
/// lowercases them; a trailing dot is ignored.
fn is_view_url(url: &Url) -> bool {
    if url.scheme() == SCHEME {
        return true;
    }
    let host = url.host_str().map(|host| host.trim_end_matches('.'));
    matches!(url.scheme(), "http" | "https") && host == Some(VIEW_HOST)
}

/// Refuses every top-level navigation to this scheme, in every window. Tauri counts a
/// registered scheme as a local origin, so a top-level document served here would hold
/// the window's commands; the scheme is only ever meant to be framed. On Windows the hook
/// sees top-level navigations only (WebView2 `NavigationStarting`), so frame loads are
/// untouched. On macOS and Linux, where views are off, wry's hook may also see frame
/// navigations; enabling views there needs a frame-aware guard and its own evidence.
pub fn guard<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("app-view-guard")
        .on_navigation(|_, url| !is_view_url(url))
        .build()
}

/// The scheme handler registered in `lib.rs`.
pub fn serve<R: Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    match host_origin(&ctx) {
        Some(host) => respond(ctx.webview_label(), &request, &host),
        None => refused(request.method(), StatusCode::NOT_FOUND),
    }
}

/// Whether `uri` names this origin exactly, with no port. wry hands every URI that starts
/// with `http://dewee-app.` to this handler, rewritten to `dewee-app://<rest>`, so
/// `http://dewee-app.example/` arrives as `dewee-app://example/`; only `localhost` is ours.
/// The unrewritten `http://dewee-app.localhost` form is accepted too.
fn is_proxy_uri(uri: &tauri::http::Uri) -> bool {
    let (Some(scheme), Some(host)) = (uri.scheme_str(), uri.host()) else {
        return false;
    };
    let ours = (scheme.eq_ignore_ascii_case(SCHEME) && host.eq_ignore_ascii_case("localhost"))
        || (scheme.eq_ignore_ascii_case("http") && host.eq_ignore_ascii_case(VIEW_HOST));
    ours && uri.port().is_none()
}

/// `GET` or `HEAD` of `/` on this exact origin from the main webview gets the proxy; any
/// other method there gets 405 and everything else 404, so this origin serves no app code,
/// API or asset. The query is not part of the path.
pub fn respond(webview: &str, request: &Request<Vec<u8>>, host_origin: &str) -> Response<Vec<u8>> {
    let method = request.method();
    let uri = request.uri();
    let document =
        (origin().is_some() && webview == MAIN_WEBVIEW && is_proxy_uri(uri) && uri.path() == "/")
            .then(|| proxy_document(host_origin))
            .flatten();
    let Some(document) = document else {
        return refused(method, StatusCode::NOT_FOUND);
    };
    if method != Method::GET && method != Method::HEAD {
        return refused(method, StatusCode::METHOD_NOT_ALLOWED);
    }
    let body = if method == Method::HEAD {
        Vec::new()
    } else {
        document.into_bytes()
    };
    with_headers(Response::builder().status(StatusCode::OK))
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_SECURITY_POLICY, policy(host_origin))
        .header("permissions-policy", PERMISSIONS_POLICY)
        .body(body)
        .unwrap_or_else(|_| refused(method, StatusCode::NOT_FOUND))
}

/// A short plain-text refusal that loads nothing and may not be framed.
fn refused(method: &Method, status: StatusCode) -> Response<Vec<u8>> {
    let text = if status == StatusCode::METHOD_NOT_ALLOWED {
        "Method not allowed"
    } else {
        "Not found"
    };
    let body = if method == Method::HEAD {
        Vec::new()
    } else {
        text.as_bytes().to_vec()
    };
    let mut response = Response::new(body);
    *response.status_mut() = status;
    let headers = response.headers_mut();
    for (name, value) in BASE_HEADERS {
        headers.insert(name, header::HeaderValue::from_static(value));
    }
    headers.insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        header::HeaderValue::from_static(REFUSED_POLICY),
    );
    if status == StatusCode::METHOD_NOT_ALLOWED {
        headers.insert(header::ALLOW, header::HeaderValue::from_static("GET, HEAD"));
    }
    response
}

/// Sent with every answer: nothing is cached, sniffed or told where it came from.
const BASE_HEADERS: [(header::HeaderName, &str); 3] = [
    (header::CACHE_CONTROL, "no-store"),
    (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
    (header::REFERRER_POLICY, "no-referrer"),
];

fn with_headers(mut builder: tauri::http::response::Builder) -> tauri::http::response::Builder {
    for (name, value) in BASE_HEADERS {
        builder = builder.header(name, value);
    }
    builder
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};

    const HOST: &str = "http://tauri.localhost";

    /// The shared test vectors every host that serves the proxy checks itself against.
    fn vectors() -> Value {
        serde_json::from_str(include_str!("../../../../contracts/app-view/vectors.json")).unwrap()
    }

    fn request(method: Method, uri: &str) -> Request<Vec<u8>> {
        Request::builder()
            .method(method)
            .uri(uri)
            .body(Vec::new())
            .unwrap()
    }

    fn get(uri: &str) -> Request<Vec<u8>> {
        request(Method::GET, uri)
    }

    fn header<'a>(response: &'a Response<Vec<u8>>, name: &str) -> Option<&'a str> {
        response.headers().get(name).and_then(|v| v.to_str().ok())
    }

    #[test]
    fn the_view_policy_matches_the_shared_vectors() {
        let vectors = vectors();
        assert_eq!(vectors["placeholder"], HOST_PLACEHOLDER);
        let cases = vectors["csp"].as_array().unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let frame_ancestors = case["frameAncestors"].as_str().unwrap();
            assert_eq!(policy(frame_ancestors), case["header"].as_str().unwrap());
        }
    }

    #[test]
    fn origins_follow_the_shared_vectors() {
        let cases = vectors()["origins"].as_array().unwrap().clone();
        assert!(!cases.is_empty());
        for case in cases {
            let value = case["value"].as_str().unwrap();
            assert_eq!(
                is_app_view_origin(value),
                case["valid"].as_bool().unwrap(),
                "{value:?}"
            );
        }
    }

    #[test]
    fn embeds_the_shared_proxy_with_the_host_origin_filled_in_once() {
        assert_eq!(PROXY_TEMPLATE.matches(HOST_PLACEHOLDER).count(), 1);
        let document = proxy_document(HOST).unwrap();
        assert!(!document.contains(HOST_PLACEHOLDER));
        assert_eq!(document.matches("\"http://tauri.localhost\"").count(), 1);
        // Never filled with something that is not one exact origin.
        for bad in [
            "",
            "null",
            "*",
            "http://tauri.localhost/",
            "https://a.example\"; x",
        ] {
            assert!(proxy_document(bad).is_none(), "{bad:?}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn serves_the_proxy_with_the_shared_contract_headers() {
        let tauri_vector = vectors()["csp"]
            .as_array()
            .unwrap()
            .iter()
            .find(|case| case["frameAncestors"] == HOST)
            .expect("the vectors cover the Windows host origin")
            .clone();
        // As wry hands it over (`dewee-app://localhost/`), and in the form the page asked for.
        for uri in [
            "dewee-app://localhost/",
            "dewee-app://localhost/?view=x",
            "DEWEE-APP://LOCALHOST/",
            "http://dewee-app.localhost/",
        ] {
            let response = respond("main", &get(uri), HOST);
            assert_eq!(response.status(), StatusCode::OK, "{uri}");
            assert_eq!(
                header(&response, "content-type"),
                Some("text/html; charset=utf-8")
            );
            assert_eq!(
                header(&response, "content-security-policy"),
                tauri_vector["header"].as_str()
            );
            assert_eq!(header(&response, "cache-control"), Some("no-store"));
            assert_eq!(header(&response, "x-content-type-options"), Some("nosniff"));
            assert_eq!(header(&response, "referrer-policy"), Some("no-referrer"));
            assert_eq!(
                header(&response, "permissions-policy"),
                Some(PERMISSIONS_POLICY)
            );
            assert_eq!(header(&response, "x-frame-options"), None);
            assert_eq!(header(&response, "set-cookie"), None);
            assert_eq!(
                String::from_utf8(response.body().clone()).unwrap(),
                proxy_document(HOST).unwrap()
            );
        }
        let head = respond(
            "main",
            &request(Method::HEAD, "dewee-app://localhost/"),
            HOST,
        );
        assert_eq!(head.status(), StatusCode::OK);
        assert!(head.body().is_empty());
        assert_eq!(
            header(&head, "content-security-policy"),
            tauri_vector["header"].as_str()
        );
    }

    #[cfg(windows)]
    #[test]
    fn answers_405_to_other_methods_on_the_proxy() {
        for method in [Method::POST, Method::PUT, Method::DELETE, Method::OPTIONS] {
            let response = respond(
                "main",
                &request(method.clone(), "dewee-app://localhost/"),
                HOST,
            );
            assert_eq!(
                response.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "{method}"
            );
            assert_eq!(header(&response, "allow"), Some("GET, HEAD"));
            assert_eq!(
                header(&response, "content-security-policy"),
                Some(REFUSED_POLICY)
            );
            assert_eq!(response.body().as_slice(), b"Method not allowed");
        }
    }

    #[test]
    fn answers_404_to_anything_else() {
        let cases = [
            ("main", get("dewee-app://localhost/index.html")),
            // Other hosts and ports that wry routes here: `http://dewee-app.example/`
            // arrives as `dewee-app://example/`.
            ("main", get("dewee-app://example/")),
            ("main", get("dewee-app://localhost:8080/")),
            ("main", get("dewee-app://localhost.example/")),
            ("main", get("http://dewee-app.localhost:8080/")),
            ("main", get("http://dewee-app.example/")),
            ("main", get("https://dewee-app.localhost/")),
            ("main", get("http://localhost/")),
            ("main", request(Method::POST, "dewee-app://example/")),
            ("main", get("http://dewee-app.localhost/bff")),
            ("main", get("http://dewee-app.localhost//")),
            (
                "main",
                request(Method::POST, "http://dewee-app.localhost/x"),
            ),
            ("other", get("http://dewee-app.localhost/")),
            (
                "other",
                request(Method::POST, "http://dewee-app.localhost/"),
            ),
            ("", get("http://dewee-app.localhost/")),
        ];
        for (webview, request) in cases {
            let response = respond(webview, &request, HOST);
            assert_eq!(
                response.status(),
                StatusCode::NOT_FOUND,
                "{webview} {request:?}"
            );
            assert_eq!(response.body().as_slice(), b"Not found");
            assert_eq!(
                header(&response, "content-type"),
                Some("text/plain; charset=utf-8")
            );
            assert_eq!(
                header(&response, "content-security-policy"),
                Some(REFUSED_POLICY)
            );
            assert_eq!(header(&response, "cache-control"), Some("no-store"));
            assert_eq!(header(&response, "x-content-type-options"), Some("nosniff"));
            assert_eq!(header(&response, "referrer-policy"), Some("no-referrer"));
        }
        // A host origin that is not one exact origin serves nothing.
        let response = respond(
            "main",
            &get("http://dewee-app.localhost/"),
            "http://tauri.localhost/",
        );
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let head = respond(
            "main",
            &request(Method::HEAD, "http://dewee-app.localhost/x"),
            HOST,
        );
        assert_eq!(head.status(), StatusCode::NOT_FOUND);
        assert!(head.body().is_empty());
    }

    #[test]
    fn the_guard_refuses_the_scheme_as_a_top_level_page() {
        let url = |raw: &str| Url::parse(raw).unwrap();
        for refused in [
            "http://dewee-app.localhost/",
            "http://dewee-app.localhost",
            "http://dewee-app.localhost/index.html",
            "http://dewee-app.localhost/?view=x#top",
            "http://dewee-app.localhost:80/",
            "http://dewee-app.localhost./",
            "HTTP://DEWEE-APP.LOCALHOST/Index.html",
            "http://Dewee-App.Localhost/",
            "https://dewee-app.localhost/",
            "dewee-app://localhost/",
            "DEWEE-APP://localhost/x",
        ] {
            assert!(is_view_url(&url(refused)), "{refused} must be refused");
        }
        for allowed in [
            "http://tauri.localhost/",
            "https://tauri.localhost/settings",
            "tauri://localhost/",
            "http://localhost:1420/",
            "http://dewee-app.localhost.example/",
            "http://dewee-app.example/",
            "http://ipc.localhost/",
            "https://dewee.sh/",
            "about:blank",
        ] {
            assert!(!is_view_url(&url(allowed)), "{allowed} must stay allowed");
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn stays_off_outside_windows() {
        assert_eq!(app_view_origin(), None);
        let response = respond("main", &get("dewee-app://localhost/"), HOST);
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    /// A content policy as directive name to its value.
    fn directives(csp: &str) -> BTreeMap<String, String> {
        csp.split(';')
            .map(str::trim)
            .filter(|d| !d.is_empty())
            .map(|d| {
                let (name, value) = d.split_once(' ').unwrap_or((d, ""));
                (name.to_string(), value.trim().to_string())
            })
            .collect()
    }

    fn csp(config: &str) -> String {
        let config: Value = serde_json::from_str(config).unwrap();
        config["app"]["security"]["csp"]
            .as_str()
            .expect("csp is a string")
            .to_string()
    }

    #[test]
    fn the_windows_host_policy_differs_only_in_frame_src() {
        let base = directives(&csp(include_str!("../tauri.conf.json")));
        let windows_config: Value =
            serde_json::from_str(include_str!("../tauri.windows.conf.json")).unwrap();
        // The override touches the content policy and nothing else.
        assert_eq!(
            windows_config,
            serde_json::json!({ "app": { "security": { "csp": windows_config["app"]["security"]["csp"] } } })
        );
        let windows = directives(&csp(include_str!("../tauri.windows.conf.json")));
        assert_eq!(base["frame-src"], "'none'");
        assert_eq!(windows["frame-src"], "http://dewee-app.localhost");
        let without = |mut d: BTreeMap<String, String>| {
            d.remove("frame-src");
            d
        };
        assert_eq!(without(base), without(windows));
        if let Some(origin) = origin() {
            assert_eq!(origin, "http://dewee-app.localhost");
        }
    }

    /// Every file under `dir`, at any depth.
    fn files_under(dir: &Path) -> Vec<PathBuf> {
        let mut files = Vec::new();
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                files.extend(files_under(&path));
            } else {
                files.push(path);
            }
        }
        files
    }

    fn manifest_dir() -> &'static Path {
        Path::new(env!("CARGO_MANIFEST_DIR"))
    }

    /// The Tauri config files next to the manifest, in any of the forms Tauri reads.
    fn config_files() -> Vec<PathBuf> {
        let mut configs: Vec<PathBuf> = std::fs::read_dir(manifest_dir())
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| {
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                path.is_file()
                    && name.starts_with("tauri")
                    && (name.ends_with(".conf.json")
                        || name.ends_with(".conf.json5")
                        || name.ends_with(".toml"))
            })
            .collect();
        configs.sort();
        configs
    }

    /// `tauri-build` compiles every `capabilities/**/*` file in JSON, JSON5 or TOML, and
    /// any capability written inline in a config. Only top-level-style JSON files are
    /// allowed, so this test can read every capability the app is built with.
    #[test]
    fn no_capability_reaches_beyond_the_main_window() {
        let dir = manifest_dir().join("capabilities");
        let mut seen = 0;
        for path in files_under(&dir) {
            let name = path.display();
            assert_eq!(
                path.extension().and_then(|e| e.to_str()),
                Some("json"),
                "{name}: capabilities must be JSON files so this test reads them"
            );
            let text = std::fs::read_to_string(&path).unwrap();
            let capability: Value = serde_json::from_str(&text).unwrap();
            assert!(capability.is_object(), "{name} is not one capability");
            assert!(
                capability.get("remote").is_none(),
                "{name} grants remote URLs"
            );
            assert!(
                capability.get("webviews").is_none(),
                "{name} names webviews"
            );
            assert_eq!(capability["windows"], serde_json::json!(["main"]), "{name}");
            assert!(
                !text.to_ascii_lowercase().contains(SCHEME),
                "{name} names the view origin"
            );
            seen += 1;
        }
        assert!(
            seen >= 2,
            "capability files were not found in {}",
            dir.display()
        );

        let configs = config_files();
        assert!(
            configs.len() >= 2,
            "config files were not found in {}",
            manifest_dir().display()
        );
        for path in configs {
            let name = path.display();
            assert_eq!(
                path.extension().and_then(|e| e.to_str()),
                Some("json"),
                "{name}: configs must be JSON so this test reads them"
            );
            let config: Value =
                serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            // A config may enable capability files by identifier, never define one inline.
            match &config["app"]["security"]["capabilities"] {
                Value::Null => {}
                Value::Array(entries) => assert!(
                    entries.iter().all(Value::is_string),
                    "{name} defines a capability inline"
                ),
                other => panic!("{name}: unexpected capabilities {other}"),
            }
        }

        // Nor may the app add one at run time.
        let call = concat!("add_", "capability");
        for path in files_under(&manifest_dir().join("src")) {
            let text = std::fs::read_to_string(&path).unwrap_or_default();
            assert!(!text.contains(call), "{} adds a capability", path.display());
        }
    }

    /// The test build opens a DevTools port through a `--config` overlay; no shipped config
    /// may carry one.
    #[test]
    fn no_config_opens_a_devtools_port() {
        for path in config_files() {
            let text = std::fs::read_to_string(&path).unwrap().to_ascii_lowercase();
            assert!(
                !text.contains("remote-debugging") && !text.contains("additionalbrowserargs"),
                "{} sets WebView2 browser arguments",
                path.display()
            );
        }
    }

    /// The guard is a plugin on the builder; a test cannot reach Tauri's registered
    /// navigation hooks, so this checks the line that installs it, and the scheme, in `run`.
    #[test]
    fn the_app_installs_the_guard_and_the_scheme() {
        let code: Vec<&str> = include_str!("lib.rs")
            .lines()
            .map(str::trim)
            .filter(|line| !line.starts_with("//"))
            .collect();
        for wanted in [
            ".plugin(app_view_scheme::guard())",
            ".register_uri_scheme_protocol(app_view_scheme::SCHEME, app_view_scheme::serve)",
        ] {
            assert_eq!(
                code.iter().filter(|line| **line == wanted).count(),
                1,
                "lib.rs must contain `{wanted}` once"
            );
        }
    }

    #[test]
    fn refuses_schemes_that_name_no_document_origin() {
        for scheme in NOT_ORIGIN_SCHEMES {
            assert!(
                !is_app_view_origin(&format!("{scheme}://localhost")),
                "{scheme}"
            );
        }
        assert!(is_app_view_origin("dewee-app://localhost"));
        assert!(is_app_view_origin("tauri://localhost"));
    }

    #[test]
    fn host_names_are_whole_dns_labels() {
        for value in [
            "https://.",
            "https://a..b",
            "https://.example",
            "https://-a.example",
            "https://a-.example",
            "https://apps.example.",
            "http://dewee-app.localhost.",
            "http://-x.localhost",
        ] {
            assert!(!is_app_view_origin(value), "{value}");
        }
        for value in [
            "https://xn--bcher-kva.example",
            "https://a-b.example",
            "http://dewee-app.localhost",
        ] {
            assert!(is_app_view_origin(value), "{value}");
        }
    }

    #[test]
    fn refuses_ports_a_browser_would_never_report() {
        for value in [
            "https://example.com:443",
            "http://localhost:80",
            "https://example.com:08443",
            "http://localhost:0080",
        ] {
            assert!(!is_app_view_origin(value), "{value}");
        }
        assert!(is_app_view_origin("http://localhost:443"));
        assert!(is_app_view_origin("https://example.com:80"));
    }
}
