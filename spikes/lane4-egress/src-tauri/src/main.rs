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
//! A production scheme would serve `/host` only.
//!
//! The bridge. Main window to view: `lane4_post` (main only) names the lane-4 window; Rust
//! checks that the window is on its bridge page, assigns a new mount generation when the
//! message mounts a view, and hands the message to that page alone. View to main window:
//! the bridge page calls `lane4_reply`, the only command the lane-4 webview is granted,
//! with the generation it was given; Rust checks the caller, the page, the generation and
//! a per-mount rate limit, then sends main `{window, generation, message}`. Consent belongs
//! in the main window or native UI, never in the lane-4 environment (a design rule; the
//! spike tests no consent prompt).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};
use std::time::Instant;

use serde_json::{json, Value};
use tauri::http::{header, Response, StatusCode};
use tauri::ipc::CapabilityBuilder;
use tauri::{Emitter, EventTarget, Manager, State, Url, WebviewUrl, WebviewWindowBuilder};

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
const FROM_VIEW: &str = "lane4-bridge://from-view";
/// Per mount: replies allowed in a burst, the refill rate per second, and how many
/// rate-limited replies end the mount.
const REPLY_BURST: f64 = 32.0;
const REPLY_REFILL: f64 = 16.0;
const REPLY_LIMITED_MAX: u32 = 16;

fn bridge_message(raw: &str) -> Result<Value, String> {
    if raw.len() > BRIDGE_LIMIT {
        return Err("bridge message too large".into());
    }
    let value: Value =
        serde_json::from_str(raw).map_err(|_| "bridge message is not JSON".to_string())?;
    if !value.is_object() {
        return Err("bridge message must be an object".into());
    }
    Ok(value)
}

/// A view-controlled label reduced to a bounded, log-safe token: at most 32 characters,
/// each an ASCII letter, digit, `-` or `_`, others replaced by `_`. A view cannot break a
/// log line or forge another one with it.
fn log_token(raw: &str) -> String {
    raw.chars()
        .take(32)
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// The `kind` of a bridge message as a log token, or `?` when there is none.
fn message_kind(value: &Result<Value, String>) -> String {
    log_token(
        value
            .as_ref()
            .ok()
            .and_then(|v| v.get("kind"))
            .and_then(Value::as_str)
            .unwrap_or("?"),
    )
}

/// The view mounted in one lane-4 webview, and its reply budget. `limited` counts the
/// replies refused since the budget was last full again, so only sustained overflow ends a
/// mount.
struct Mount {
    generation: u64,
    tokens: f64,
    refilled: Instant,
    limited: u32,
}

impl Mount {
    fn new(generation: u64) -> Self {
        Self {
            generation,
            tokens: REPLY_BURST,
            refilled: Instant::now(),
            limited: 0,
        }
    }

    /// Takes one reply from the budget; counts the reply as limited when none is left.
    fn take(&mut self) -> bool {
        let now = Instant::now();
        let earned = now.duration_since(self.refilled).as_secs_f64() * REPLY_REFILL;
        self.tokens = (self.tokens + earned).min(REPLY_BURST);
        self.refilled = now;
        if self.tokens >= REPLY_BURST {
            // The budget recovered completely: earlier overflow has ended.
            self.limited = 0;
        }
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            self.limited += 1;
            false
        }
    }
}

/// Bridge state: the lane-4 webviews by label, and the current mount of each.
#[derive(Default)]
struct Bridge {
    views: Mutex<HashMap<String, tauri::Webview>>,
    mounts: Mutex<HashMap<String, Mount>>,
    last_generation: Mutex<u64>,
}

fn locked<T>(mutex: &Mutex<T>) -> Result<MutexGuard<'_, T>, String> {
    mutex
        .lock()
        .map_err(|_| "bridge state unavailable".to_string())
}

/// Whether the webview's current document is the bridge page. A production scheme serves
/// nothing else, so there this check cannot race a navigation.
fn on_bridge_page(webview: &tauri::Webview) -> bool {
    webview
        .url()
        .is_ok_and(|url| lane4_navigation_allowed(&url) && url.path() == "/host")
}

/// Hands an envelope to the bridge page of one lane-4 webview.
fn deliver(view: &tauri::Webview, envelope: &Value) -> Result<(), String> {
    let json = serde_json::to_string(envelope).map_err(|e| e.to_string())?;
    view.eval(format!("window.__lane4FromHost?.({json});"))
        .map_err(|e| e.to_string())
}

/// Main window to a lane-4 bridge page. Mounting a view starts a new generation, which the
/// call returns; any other message goes to the current mount.
#[tauri::command]
fn lane4_post(
    webview: tauri::Webview,
    bridge: State<'_, Bridge>,
    window: String,
    message: String,
) -> Result<u64, String> {
    let value = bridge_message(&message);
    // Logged on entry, before any check, so every call that reached this command is seen.
    eprintln!(
        "lane4-egress-spike: lane4_post ran for webview {} (window {}, kind {})",
        webview.label(),
        log_token(&window),
        message_kind(&value)
    );
    if webview.label() != MAIN {
        return Err("only the main window posts to a lane-4 view".into());
    }
    let value = value?;
    let view = locked(&bridge.views)?
        .get(&window)
        .cloned()
        .ok_or("no such lane-4 window")?;
    if !on_bridge_page(&view) {
        return Err("the lane-4 bridge page is not loaded".into());
    }
    let mount_html = (value.get("kind").and_then(Value::as_str) == Some("mount"))
        .then(|| value.get("html").and_then(Value::as_str))
        .flatten();
    let mut mounts = locked(&bridge.mounts)?;
    let (generation, envelope) = match mount_html {
        Some(html) => {
            let mut last = locked(&bridge.last_generation)?;
            *last += 1;
            let generation = *last;
            mounts.insert(window, Mount::new(generation));
            let envelope = json!({ "op": "mount", "generation": generation, "html": html });
            (generation, envelope)
        }
        None => {
            let generation = mounts
                .get(&window)
                .map(|mount| mount.generation)
                .ok_or("no view is mounted in that lane-4 window")?;
            let envelope = json!({ "op": "deliver", "generation": generation, "message": value });
            (generation, envelope)
        }
    };
    drop(mounts);
    deliver(&view, &envelope)?;
    Ok(generation)
}

/// A lane-4 bridge page back to the main window. Granted to the lane-4 webview alone and
/// answered only for the bridge page, the current mount generation and within the rate
/// limit. A mount refused `REPLY_LIMITED_MAX` times before its budget is full again is
/// unmounted, and main gets a `blocked` outcome.
#[tauri::command]
fn lane4_reply(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    bridge: State<'_, Bridge>,
    generation: u64,
    message: String,
) -> Result<(), String> {
    let label = webview.label().to_string();
    let on_bridge = on_bridge_page(&webview);
    let value = bridge_message(&message);
    let kind = message_kind(&value);
    eprintln!(
        "lane4-egress-spike: lane4_reply ran for webview {label} (bridge page {on_bridge}, generation {generation}, kind {kind})"
    );
    let view = locked(&bridge.views)?.get(&label).cloned();
    let Some(view) = view.filter(|_| on_bridge) else {
        return Err("only a lane-4 bridge page replies".into());
    };
    let value = value?;
    let mut mounts = locked(&bridge.mounts)?;
    let mount = mounts
        .get_mut(&label)
        .filter(|mount| mount.generation == generation)
        .ok_or("stale or unknown mount generation")?;
    if mount.take() {
        drop(mounts);
        let reply = json!({ "window": label, "generation": generation, "message": value });
        return app
            .emit_to(EventTarget::webview(MAIN), FROM_VIEW, reply)
            .map_err(|e| e.to_string());
    }
    if mount.limited < REPLY_LIMITED_MAX {
        return Err("rate limited".into());
    }
    mounts.remove(&label);
    drop(mounts);
    eprintln!(
        "lane4-egress-spike: unmounted generation {generation} in webview {label}: rate limit"
    );
    deliver(&view, &json!({ "op": "unmount", "generation": generation }))?;
    let outcome = json!({
        "window": label,
        "generation": generation,
        "outcome": "blocked",
        "reason": "rate limit",
    });
    app.emit_to(EventTarget::webview(MAIN), FROM_VIEW, outcome)
        .map_err(|e| e.to_string())?;
    Err("rate limit exceeded; the view was unmounted".into())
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

/// Navigation policy of the lane-4 webview: it may stay on its own origin only. This is a
/// UX and navigation rule, not an egress control. Egress is controlled by the host proxy,
/// set in the lane-4 browser arguments with `--proxy-server` and
/// `--proxy-bypass-list=<-loopback>`.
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
fn add_child_view(main: &tauri::WebviewWindow, config: &Config) -> tauri::Result<tauri::Webview> {
    use tauri::{LogicalPosition, LogicalSize};
    let builder = lane4_settings!(
        tauri::webview::WebviewBuilder::new(LANE4, WebviewUrl::External(lane4_url())),
        config
    );
    main.as_ref().window().add_child(
        builder,
        LogicalPosition::new(720.0, 0.0),
        LogicalSize::new(720.0, 900.0),
    )
}

#[cfg(not(feature = "child-webview"))]
fn add_child_view(_main: &tauri::WebviewWindow, _config: &Config) -> tauri::Result<tauri::Webview> {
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
        .manage(Bridge::default())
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
            // The lane-4 webview: the relay command and nothing else.
            app.add_capability(
                CapabilityBuilder::new("lane4-bridge")
                    .webview(LANE4)
                    .permission("allow-lane4-reply"),
            )?;

            let main = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into()))
                .title("lane-4 spike: main")
                .inner_size(1440.0, 900.0)
                .data_directory(config.profile.join("main"))
                .additional_browser_args(&config.main_args)
                .build()?;

            let view = match config.shape {
                Shape::None => None,
                Shape::Window => {
                    let window = lane4_settings!(
                        WebviewWindowBuilder::new(app, LANE4, WebviewUrl::External(lane4_url())),
                        config
                    )
                    .title("lane-4 spike: view")
                    .inner_size(720.0, 900.0)
                    .always_on_top(false)
                    .build()?;
                    Some(window.as_ref().clone())
                }
                Shape::Child => Some(add_child_view(&main, &config)?),
            };
            if let Some(view) = &view {
                // Lane-4 content must never float above host chrome. Tauri reads back only
                // this flag; transparency and click-through have no getter to check.
                let on_top = view.window().is_always_on_top()?;
                eprintln!("lane4-egress-spike: lane-4 window flags: always on top {on_top}");
                if on_top {
                    return Err("the lane-4 window must not be always on top".into());
                }
            }
            if let Some(view) = view {
                locked(&app.state::<Bridge>().views)?.insert(LANE4.to_string(), view);
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the lane-4 spike");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bridge_message_accepts_objects_only() {
        assert!(bridge_message("{\"kind\":\"ping\"}").is_ok());
        assert!(bridge_message("[1]").is_err());
        assert!(bridge_message("not json").is_err());
        let large = format!("{{\"pad\":\"{}\"}}", "x".repeat(BRIDGE_LIMIT));
        assert!(bridge_message(&large).is_err());
    }

    #[test]
    fn mount_budget_limits_a_burst() {
        let mut mount = Mount::new(1);
        let taken = (0..64).filter(|_| mount.take()).count();
        // The whole burst within microseconds: the burst size, plus at most one refill.
        assert!((32..=33).contains(&taken), "took {taken}");
        assert!(mount.limited >= REPLY_LIMITED_MAX);
    }

    #[test]
    fn mount_overflow_count_resets_once_the_budget_is_full() {
        let mut mount = Mount::new(1);
        while mount.take() {}
        assert_eq!(mount.limited, 1);
        // Two seconds later the budget is full again, so the earlier overflow no longer counts.
        mount.refilled -= std::time::Duration::from_secs(2);
        assert!(mount.take());
        assert_eq!(mount.limited, 0);
    }

    #[test]
    fn log_token_cannot_break_or_forge_a_log_line() {
        assert_eq!(log_token("pong"), "pong");
        assert_eq!(log_token("forged-frame_1"), "forged-frame_1");
        assert_eq!(
            log_token("x)\nlane4-egress-spike: auth_session ran"),
            "x__lane4-egress-spike__auth_sess"
        );
        assert_eq!(log_token(&"a".repeat(100)).len(), 32);
    }

    #[test]
    fn navigation_policy_keeps_the_lane4_origin_only() {
        let allowed = |raw: &str| lane4_navigation_allowed(&Url::parse(raw).unwrap());
        assert!(allowed("http://dewee-lane4.localhost/host"));
        assert!(!allowed("http://dewee-lane4.localhost:8080/host"));
        assert!(!allowed("https://dewee-lane4.localhost/host"));
        assert!(!allowed("http://tauri.localhost/index.html"));
    }
}
