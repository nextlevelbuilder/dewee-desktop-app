//! Lane-4 egress isolation spike (#158), Windows only, never shipped.
//!
//! A main window stands in for Dewee Desktop's: its own WebView2 environment, a command
//! (`auth_session`) gated by an app manifest and granted by a runtime capability, as the
//! app's `capabilities/default.json` does. The lane-4 view gets a second environment with
//! its own data folder and the browser arguments under test, in one of two shapes:
//! - `window`: a separate window (stable Tauri APIs);
//! - `child`: a child webview inside the main window (`Window::add_child`, Tauri
//!   `unstable`, only with the `child-webview` cargo feature).
//!
//! Everything is configured by environment variables, set by `../run.mjs`:
//! - `LANE4_PROFILE` (required): an empty directory; each environment gets a subfolder.
//! - `LANE4_SHAPE`: `window` (default), `child` or `none`.
//! - `LANE4_MAIN_ARGS`, `LANE4_VIEW_ARGS`: the full WebView2 browser arguments of each
//!   environment. Setting them replaces wry's defaults, so the runner restates those.
//! - `LANE4_PROXY_URL`: also passes Tauri's `proxy_url` to the lane-4 view.
//!
//! The lane-4 scheme serves `/open` (no policy) and `/policy` (the view policy) for the
//! probes, and `/host`, the trusted bridge page (`bridge.html`) that holds the view frame.
//! Main window to view: `lane4_post` (main only) emits an event scoped to the lane-4
//! webview; the bridge page relays it to the frame with its session nonce. View to main
//! window: the bridge page calls `lane4_reply` (lane-4 webview on `/host` only), which
//! emits an event scoped to the main webview. Consent belongs in the main window or native
//! UI, never in the lane-4 environment.

use std::path::PathBuf;

use tauri::http::{header, Response, StatusCode};
use tauri::ipc::CapabilityBuilder;
use tauri::{Emitter, EventTarget, Manager, Url, WebviewUrl, WebviewWindowBuilder};

const MAIN: &str = "main";
const LANE4: &str = "lane4";
const SCHEME: &str = "dewee-lane4";
const LANE4_HOST: &str = "dewee-lane4.localhost";

/// The view policy of the app's `dewee-app` scheme (PR #134), for navigation probes that
/// CSP blocks. `/open` sends no policy, so every other probe tests the network controls.
const VIEW_POLICY: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; manifest-src 'none'; base-uri 'none'; form-action 'none'";

/// The trusted bridge page the lane-4 window holds the view in (`/host`).
const BRIDGE_PAGE: &str = include_str!("bridge.html");

const PAGE: &str = "<!doctype html><meta charset=\"utf-8\"><title>lane-4 view</title><body><p>lane-4 view</p></body>";

/// Read-only stand-in for the app's session query. Answers with the calling webview's
/// label, so a leak shows which webview was served.
#[tauri::command]
fn auth_session(webview: tauri::Webview) -> String {
    // Logged too, so a command that ran is seen even when its answer reaches no frame.
    eprintln!(
        "lane4-egress-spike: auth_session ran for webview {}",
        webview.label()
    );
    format!("answered for {}", webview.label())
}

/// The largest bridge message either way.
const BRIDGE_LIMIT: usize = 64 * 1024;
const TO_VIEW: &str = "lane4-bridge://to-view";
const FROM_VIEW: &str = "lane4-bridge://from-view";

fn bridge_message(raw: &str) -> Result<serde_json::Value, String> {
    if raw.len() > BRIDGE_LIMIT {
        return Err("bridge message too large".into());
    }
    let value: serde_json::Value =
        serde_json::from_str(raw).map_err(|_| "bridge message is not JSON".to_string())?;
    if !value.is_object() {
        return Err("bridge message must be an object".into());
    }
    Ok(value)
}

/// Main window to the lane-4 bridge page: an event scoped to the lane-4 webview only.
#[tauri::command]
fn lane4_post(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    message: String,
) -> Result<(), String> {
    if webview.label() != MAIN {
        return Err("only the main window posts to the lane-4 view".into());
    }
    let value = bridge_message(&message)?;
    app.emit_to(EventTarget::webview(LANE4), TO_VIEW, value)
        .map_err(|e| e.to_string())
}

/// The lane-4 bridge page back to the main window. Only the lane-4 webview's top-level
/// document on the bridge page is answered; the capability grants it to that webview alone.
#[tauri::command]
fn lane4_reply(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    message: String,
) -> Result<(), String> {
    let on_bridge = webview
        .url()
        .is_ok_and(|url| lane4_navigation_allowed(&url) && url.path() == "/host");
    let value = bridge_message(&message);
    let kind = value
        .as_ref()
        .ok()
        .and_then(|v| v.get("kind"))
        .and_then(|k| k.as_str())
        .unwrap_or("?")
        .chars()
        .take(32)
        .collect::<String>();
    eprintln!(
        "lane4-egress-spike: lane4_reply ran for webview {} (bridge page {on_bridge}, kind {kind})",
        webview.label()
    );
    if webview.label() != LANE4 || !on_bridge {
        return Err("only the lane-4 bridge page replies".into());
    }
    app.emit_to(EventTarget::webview(MAIN), FROM_VIEW, value?)
        .map_err(|e| e.to_string())
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Shape {
    Window,
    Child,
    None,
}

struct Config {
    profile: PathBuf,
    shape: Shape,
    main_args: String,
    view_args: String,
    proxy_url: Option<Url>,
}

fn config() -> Result<Config, String> {
    let profile = std::env::var_os("LANE4_PROFILE")
        .map(PathBuf::from)
        .ok_or("LANE4_PROFILE must name an empty directory")?;
    if !profile.is_absolute() || !profile.is_dir() {
        return Err("LANE4_PROFILE must be an absolute path to an existing directory".into());
    }
    let shape = match std::env::var("LANE4_SHAPE").as_deref() {
        Err(_) | Ok("window") => Shape::Window,
        Ok("child") => Shape::Child,
        Ok("none") => Shape::None,
        Ok(other) => return Err(format!("unknown LANE4_SHAPE {other:?}")),
    };
    let args = |name: &str| std::env::var(name).map_err(|_| format!("{name} must be set"));
    let proxy_url = match std::env::var("LANE4_PROXY_URL") {
        Ok(raw) => Some(Url::parse(&raw).map_err(|e| format!("LANE4_PROXY_URL: {e}"))?),
        Err(_) => None,
    };
    Ok(Config {
        profile,
        shape,
        main_args: args("LANE4_MAIN_ARGS")?,
        view_args: args("LANE4_VIEW_ARGS")?,
        proxy_url,
    })
}

/// The lane-4 view may stay on its own origin only: every other top-level navigation is
/// cancelled before it starts.
fn lane4_navigation_allowed(url: &Url) -> bool {
    url.scheme() == "http" && url.host_str() == Some(LANE4_HOST) && url.port().is_none()
}

fn lane4_url() -> Url {
    Url::parse(&format!("http://{LANE4_HOST}/open")).expect("static url")
}

/// The same lane-4 settings on either builder type.
macro_rules! lane4_settings {
    ($builder:expr, $config:expr) => {{
        let builder = $builder
            .data_directory($config.profile.join("lane4"))
            .additional_browser_args(&$config.view_args)
            .on_navigation(lane4_navigation_allowed);
        match &$config.proxy_url {
            Some(url) => builder.proxy_url(url.clone()),
            None => builder,
        }
    }};
}

#[cfg(feature = "child-webview")]
fn add_child_view(main: &tauri::WebviewWindow, config: &Config) -> tauri::Result<()> {
    use tauri::{LogicalPosition, LogicalSize};
    let builder = lane4_settings!(
        tauri::webview::WebviewBuilder::new(LANE4, WebviewUrl::External(lane4_url())),
        config
    );
    main.as_ref().window().add_child(
        builder,
        LogicalPosition::new(720.0, 0.0),
        LogicalSize::new(720.0, 900.0),
    )?;
    Ok(())
}

#[cfg(not(feature = "child-webview"))]
fn add_child_view(_main: &tauri::WebviewWindow, _config: &Config) -> tauri::Result<()> {
    Err(tauri::Error::Io(std::io::Error::other(
        "LANE4_SHAPE=child needs the child-webview cargo feature",
    )))
}

fn html(body: &str, policy: Option<&str>) -> Response<Vec<u8>> {
    let mut response = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store");
    if let Some(policy) = policy {
        response = response.header(header::CONTENT_SECURITY_POLICY, policy);
    }
    response
        .body(body.as_bytes().to_vec())
        .expect("static response")
}

fn not_found() -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .body(Vec::new())
        .expect("static response")
}

fn main() {
    let config = match config() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("lane4-egress-spike: {error}");
            std::process::exit(2);
        }
    };
    eprintln!(
        "lane4-egress-spike: shape {:?}, tauri proxy_url {}",
        config.shape,
        config.proxy_url.is_some()
    );

    tauri::Builder::default()
        // Lane-4 documents, answered for the lane-4 webview only.
        .register_uri_scheme_protocol(SCHEME, |context, request| {
            if context.webview_label() != LANE4 {
                return not_found();
            }
            match request.uri().path() {
                "/open" => html(PAGE, None),
                "/policy" => html(PAGE, Some(VIEW_POLICY)),
                "/host" => html(BRIDGE_PAGE, Some(VIEW_POLICY)),
                _ => not_found(),
            }
        })
        .invoke_handler(tauri::generate_handler![
            auth_session,
            lane4_post,
            lane4_reply
        ])
        .setup(move |app| {
            // As the app's capabilities/default.json, plus the bridge command.
            app.add_capability(
                CapabilityBuilder::new("main")
                    .window(MAIN)
                    .permission("core:default")
                    .permission("allow-auth-session")
                    .permission("allow-lane4-post"),
            )?;
            // The lane-4 webview: its bridge page listens for host events and replies.
            app.add_capability(
                CapabilityBuilder::new("lane4-bridge")
                    .webview(LANE4)
                    .permission("core:event:allow-listen")
                    .permission("core:event:allow-unlisten")
                    .permission("allow-lane4-reply"),
            )?;

            let main = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into()))
                .title("lane-4 spike: main")
                .inner_size(1440.0, 900.0)
                .data_directory(config.profile.join("main"))
                .additional_browser_args(&config.main_args)
                .build()?;

            match config.shape {
                Shape::None => {}
                Shape::Window => {
                    lane4_settings!(
                        WebviewWindowBuilder::new(app, LANE4, WebviewUrl::External(lane4_url())),
                        config
                    )
                    .title("lane-4 spike: view")
                    .inner_size(720.0, 900.0)
                    .build()?;
                }
                Shape::Child => add_child_view(&main, &config)?,
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the lane-4 spike");
}
