//! The `dewee-app` scheme: the separate content origin mini-app views run in.
//!
//! The main window's page never renders a view itself. It frames the sandbox proxy
//! served here, from its own origin and under its own header policy, and the proxy
//! renders the view in an inner sandboxed frame. The view inherits the proxy's policy,
//! not the host page's, and the host page's `frame-src` names this scheme and nothing
//! else (Windows only, `tauri.windows.conf.json`).
//!
//! Windows is enabled first. On macOS and Linux the host keeps `frame-src 'none'`, every
//! request here answers 404 and `app_view_origin` reports no origin, so the panel shows
//! its "off" notice there.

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

/// Stands in for the shared sandbox proxy document until the web lane publishes it as
/// one embeddable source; then this becomes an `include_str!` of that file. It renders
/// nothing and runs nothing, so serving it grants a frame nothing. `{{HOST_ORIGIN}}` is
/// replaced with the origin allowed to frame it.
const PROXY_DOCUMENT: &str = "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>Dewee app view</title><meta name=\"dewee-host-origin\" content=\"{{HOST_ORIGIN}}\"></html>";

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

/// The policy the proxy, and the view it renders, run under: inline script and style
/// only; no network, images, fonts, media, nested navigation, workers, form targets or
/// base URL; and only `host_origin` may frame it. `frame-src 'none'` is what keeps the
/// view from navigating its own frame: that navigation is checked against the proxy's
/// policy, as the view's parent.
pub fn policy(host_origin: &str) -> String {
    format!(
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors {host_origin}"
    )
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
/// the window's commands; the scheme is only ever meant to be framed. Navigation hooks
/// see top-level navigations only, so frame loads are untouched.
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
        None => not_found(),
    }
}

/// `GET /` from the main webview gets the proxy; everything else gets an empty 404.
pub fn respond(webview: &str, request: &Request<Vec<u8>>, host_origin: &str) -> Response<Vec<u8>> {
    let uri = request.uri();
    let wanted = origin().is_some()
        && webview == MAIN_WEBVIEW
        && request.method() == Method::GET
        && uri.path() == "/"
        && uri.query().is_none();
    if !wanted {
        return not_found();
    }
    let body = PROXY_DOCUMENT.replace("{{HOST_ORIGIN}}", host_origin);
    with_headers(Response::builder().status(StatusCode::OK))
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_SECURITY_POLICY, policy(host_origin))
        .body(body.into_bytes())
        .unwrap_or_else(|_| not_found())
}

fn not_found() -> Response<Vec<u8>> {
    let mut response = Response::new(Vec::new());
    *response.status_mut() = StatusCode::NOT_FOUND;
    for (name, value) in BASE_HEADERS {
        response
            .headers_mut()
            .insert(name, header::HeaderValue::from_static(value));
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

    const HOST: &str = "http://tauri.localhost";

    fn get(uri: &str) -> Request<Vec<u8>> {
        Request::builder().uri(uri).body(Vec::new()).unwrap()
    }

    fn header<'a>(response: &'a Response<Vec<u8>>, name: &str) -> Option<&'a str> {
        response.headers().get(name).and_then(|v| v.to_str().ok())
    }

    #[test]
    fn pins_the_view_policy() {
        assert_eq!(
            policy(HOST),
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors http://tauri.localhost"
        );
    }

    #[cfg(windows)]
    #[test]
    fn serves_the_proxy_to_the_main_webview_with_its_own_policy() {
        let response = respond("main", &get("http://dewee-app.localhost/"), HOST);
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            header(&response, "content-type"),
            Some("text/html; charset=utf-8")
        );
        assert_eq!(
            header(&response, "content-security-policy"),
            Some(policy(HOST).as_str())
        );
        assert_eq!(header(&response, "cache-control"), Some("no-store"));
        assert_eq!(header(&response, "x-content-type-options"), Some("nosniff"));
        assert_eq!(header(&response, "referrer-policy"), Some("no-referrer"));
        let body = String::from_utf8(response.body().clone()).unwrap();
        assert!(
            body.contains("content=\"http://tauri.localhost\""),
            "{body}"
        );
        assert!(!body.contains("{{HOST_ORIGIN}}"));
    }

    #[test]
    fn answers_404_to_anything_else() {
        let other_method = Request::builder()
            .method(Method::POST)
            .uri("http://dewee-app.localhost/")
            .body(Vec::new())
            .unwrap();
        let cases = [
            ("main", other_method),
            ("main", get("http://dewee-app.localhost/index.html")),
            ("main", get("http://dewee-app.localhost/?view=x")),
            ("main", get("http://dewee-app.localhost/bff")),
            ("other", get("http://dewee-app.localhost/")),
            ("", get("http://dewee-app.localhost/")),
        ];
        for (webview, request) in cases {
            let response = respond(webview, &request, HOST);
            assert_eq!(
                response.status(),
                StatusCode::NOT_FOUND,
                "{webview} {request:?}"
            );
            assert!(response.body().is_empty());
            assert_eq!(header(&response, "cache-control"), Some("no-store"));
            assert_eq!(header(&response, "content-security-policy"), None);
        }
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

    #[test]
    fn no_capability_reaches_beyond_the_main_window() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
        let mut seen = 0;
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let capability: Value =
                serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            let name = path.display();
            assert!(
                capability.get("remote").is_none(),
                "{name} grants remote URLs"
            );
            assert!(
                capability.get("webviews").is_none(),
                "{name} names webviews"
            );
            assert_eq!(capability["windows"], serde_json::json!(["main"]), "{name}");
            seen += 1;
        }
        assert!(
            seen >= 2,
            "capability files were not found in {}",
            dir.display()
        );
    }
}
