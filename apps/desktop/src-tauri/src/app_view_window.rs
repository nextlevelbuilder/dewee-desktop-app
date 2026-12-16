//! The mini-app view window: where every mini-app view renders on desktop (#158).
//!
//! A view's content policy (`contracts/app-view/`) stops fetches, subresource loads, frames
//! and navigation, but browsers apply no policy to WebRTC ICE (STUN/TURN), to
//! `<link rel=preconnect>`/`dns-prefetch`, or to the connection and lookup a refused
//! navigation can still open. WebView2 can close those only for a whole browser
//! environment, so views never render in the main window. They render in a separate
//! window with its own WebView2 environment:
//!
//! - its own data folder, so it gets its own browser process and its own arguments;
//! - `--proxy-server` naming [`EgressProxy`], a loopback proxy in this process that answers
//!   every request with 403 and never resolves or connects to anything;
//! - `--proxy-bypass-list=<-loopback>`, without which Chromium sends loopback targets
//!   direct;
//! - `--webrtc-ip-handling-policy=disable_non_proxied_udp` (no `force-` prefix, which
//!   WebView2 ignores), so WebRTC sends no UDP at all; TURN over TCP goes to the proxy;
//! - `--disable-quic`, so no HTTP/3 or WebTransport datagram bypasses the proxy.
//!
//! The switches are not documented for WebView2 and the runtime updates on its own, so the
//! window proves them before each view: its trusted top document (`app_view_host.js`) aims
//! STUN, TURN over TCP and preconnect at loopback sinks owned here, and the proxy is
//! mounted only if neither sink saw anything and the egress proxy saw the TURN attempt.
//! Anything else closes the window and the panel reports views as unavailable. Nothing ever
//! falls back to the main window: its `frame-src` is `'none'` and the `dewee-app` scheme
//! answers this window alone (`app_view_scheme.rs`).
//!
//! The bridge. Main to view: `app_view_post` (main only) hands a message to this window's
//! top document for the current mount, which posts it to the proxy frame by exact origin.
//! View to main: the top document relays proxy messages through `app_view_reply`, the
//! only command this webview is granted; the host checks the caller, its page, the mount
//! generation and a per-mount rate limit, then emits `{generation, kind, data}` to the
//! main webview alone. The generation marks stale mounts; it is not a secret. Trusted
//! prompts (consent, approvals, sign-in) never render here.
//!
//! The window is never always on top, transparent, click-through or owned by the main
//! window, so its content cannot float over host chrome. It closes when the main window's
//! page reloads or the main window goes.
//!
//! Windows only. macOS (WKWebView) and Linux (WebKitGTK) have no proven equivalent yet, so
//! `available` is false there and panels show their "off" notice.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, EventTarget, Manager, Runtime, State, Url};

/// The label of the window and of its webview.
pub const LABEL: &str = "app-view";

/// The scheme of the window's trusted top document, `http://dewee-app-host.localhost/` on
/// Windows. Registered in `lib.rs`.
pub const HOST_SCHEME: &str = "dewee-app-host";

/// The exact origin of that document: the host origin the proxy is filled with.
pub const HOST_ORIGIN: &str = "http://dewee-app-host.localhost";

/// The event the main webview hears every view message and state change on.
pub const EVENT: &str = "dewee://app-view";

/// The main window's label, the only caller of the main-side commands.
const MAIN: &str = crate::MAIN_WINDOW;

/// The largest message either way, as serialized JSON.
const MESSAGE_LIMIT: usize = 64 * 1024;

/// Per mount: replies allowed in a burst and the refill rate per second.
const REPLY_BURST: f64 = 120.0;
const REPLY_REFILL: f64 = 60.0;

/// How long the canary sinks keep listening after the window reports its attempts, for a
/// packet or connection still in flight.
const CANARY_SETTLE: Duration = Duration::from_millis(400);

/// How long the proxy waits for a request head, and the most of it that is read.
const PROXY_READ_TIMEOUT: Duration = Duration::from_secs(5);
const PROXY_HEAD_LIMIT: usize = 8 * 1024;

/// Request targets the proxy keeps, for the canary only.
const PROXY_SEEN_LIMIT: usize = 64;

/// wry's own default arguments, which setting any arguments replaces.
const WRY_DEFAULT_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";

/// A loopback DevTools port for this window's environment, compiled into debug builds of
/// the desktop escape test only (`tests/e2e/desktop-escape`). Release builds never have one.
#[cfg(debug_assertions)]
const DEBUG_PORT: Option<&str> = option_env!("DEWEE_APP_VIEW_DEBUG_PORT");
#[cfg(not(debug_assertions))]
const DEBUG_PORT: Option<&str> = None;

/// Whether views can open on this platform. Anything that changes the window's data folder
/// or arguments at run time (a WebView2 environment variable or machine policy) is caught
/// by the isolation check before each view, not here: the app reads no environment.
pub fn available() -> bool {
    cfg!(windows)
}

/// The browser arguments of the window's environment, with the egress proxy on `port`.
pub fn browser_args(proxy_port: u16, debug_port: Option<&str>) -> String {
    let mut args = format!(
        "{WRY_DEFAULT_ARGS} --proxy-server=http://127.0.0.1:{proxy_port} --proxy-bypass-list=<-loopback> --webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic"
    );
    if let Some(port) = debug_port
        .and_then(|p| p.parse::<u16>().ok())
        .filter(|p| *p >= 1024)
    {
        args.push_str(&format!(
            " --remote-debugging-port={port} --remote-debugging-address=127.0.0.1"
        ));
    }
    args
}

/// The only document the window may show: its trusted top document.
pub fn navigation_allowed(url: &Url) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("dewee-app-host.localhost")
        && url.port().is_none()
        && url.path() == "/"
}

fn host_url() -> Url {
    Url::parse(&format!("{HOST_ORIGIN}/")).expect("static url")
}

/// The top document, with a policy that runs only its own script and frames only the proxy.
pub fn host_page() -> (String, String) {
    use base64::Engine as _;
    use sha2::Digest as _;
    let script = include_str!("app_view_host.js");
    let hash = base64::engine::general_purpose::STANDARD.encode(sha2::Sha256::digest(script));
    let page = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"referrer\" content=\"no-referrer\"><title>Mini-app</title><style>html,body{{margin:0;height:100%;overflow:hidden}}iframe{{display:block;border:0;width:100%;height:100%}}</style></head><body><script>{script}</script></body></html>"
    );
    let policy = format!(
        "default-src 'none'; script-src 'sha256-{hash}'; style-src 'unsafe-inline'; frame-src http://dewee-app.localhost; connect-src ipc: http://ipc.localhost; img-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'"
    );
    (page, policy)
}

/// The egress proxy of the view window's environment: it denies every request and keeps
/// the last few request targets for the canary. It never resolves a name and never
/// connects anywhere, so nothing the window sends through it leaves the machine.
pub struct EgressProxy {
    port: u16,
    seen: Arc<Mutex<VecDeque<String>>>,
}

impl EgressProxy {
    /// Binds a loopback port and serves until the process ends.
    pub async fn start() -> std::io::Result<Self> {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        let seen: Arc<Mutex<VecDeque<String>>> = Arc::default();
        let kept = seen.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    continue;
                };
                let kept = kept.clone();
                tauri::async_runtime::spawn(async move {
                    if let Some(target) = deny(stream).await {
                        let mut seen = lock(&kept);
                        if seen.len() == PROXY_SEEN_LIMIT {
                            seen.pop_front();
                        }
                        seen.push_back(target);
                    }
                });
            }
        });
        Ok(Self { port, seen })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Whether a request for `target` (`host:port`) reached the proxy.
    pub fn saw(&self, target: &str) -> bool {
        lock(&self.seen).iter().any(|seen| seen == target)
    }
}

/// Reads one request head and answers 403. Returns the request target's `host:port`, or
/// `None` if no request head arrived in time.
async fn deny(mut stream: tokio::net::TcpStream) -> Option<String> {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let mut head = Vec::new();
    let mut buffer = [0u8; 1024];
    let read = async {
        while head.len() < PROXY_HEAD_LIMIT && !head.windows(4).any(|w| w == b"\r\n\r\n") {
            match stream.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(n) => head.extend_from_slice(&buffer[..n]),
            }
        }
    };
    let _ = tokio::time::timeout(PROXY_READ_TIMEOUT, read).await;
    let target = request_target(&head);
    let _ = stream
        .write_all(b"HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
        .await;
    let _ = stream.shutdown().await;
    target
}

/// The `host:port` a proxy request names: the authority of `CONNECT host:port`, or of an
/// absolute `http://host[:port]/...` target. Bounded and lowercase.
pub fn request_target(head: &[u8]) -> Option<String> {
    let line = head.split(|b| *b == b'\r' || *b == b'\n').next()?;
    let line = std::str::from_utf8(line).ok()?;
    let mut parts = line.split(' ');
    let method = parts.next()?;
    let target = parts.next()?;
    let authority = if method == "CONNECT" {
        target.to_string()
    } else {
        let url = Url::parse(target).ok()?;
        format!("{}:{}", url.host_str()?, url.port_or_known_default()?)
    };
    (authority.len() <= 300).then(|| authority.to_ascii_lowercase())
}

/// Loopback sinks for one canary: a UDP socket for STUN and a TCP listener for TURN and
/// preconnect. They count what reaches them directly.
struct Canary {
    udp: Arc<tokio::net::UdpSocket>,
    tcp_port: u16,
    connections: Arc<Mutex<u32>>,
    task: tauri::async_runtime::JoinHandle<()>,
}

impl Canary {
    async fn start() -> std::io::Result<Self> {
        let udp = Arc::new(tokio::net::UdpSocket::bind(("127.0.0.1", 0)).await?);
        let tcp = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        let tcp_port = tcp.local_addr()?.port();
        let connections: Arc<Mutex<u32>> = Arc::default();
        let counted = connections.clone();
        let task = tauri::async_runtime::spawn(async move {
            while let Ok((stream, _)) = tcp.accept().await {
                *lock(&counted) += 1;
                drop(stream);
            }
        });
        Ok(Self {
            udp,
            tcp_port,
            connections,
            task,
        })
    }

    fn udp_port(&self) -> u16 {
        self.udp.local_addr().map(|a| a.port()).unwrap_or(0)
    }

    /// How many datagrams are waiting on the UDP sink, read without blocking.
    fn packets(&self) -> u32 {
        let mut buffer = [0u8; 1500];
        let mut count = 0;
        while self.udp.try_recv(&mut buffer).is_ok() {
            count += 1;
        }
        count
    }

    fn connections(&self) -> u32 {
        *lock(&self.connections)
    }
}

impl Drop for Canary {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// What the canary found, and whether it proves the window isolated.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct CanaryVerdict {
    pub stun_packets: u32,
    pub direct_connections: u32,
    pub proxy_saw_turn: bool,
}

impl CanaryVerdict {
    /// Isolated only when nothing reached the direct sinks and the egress proxy saw the
    /// TURN attempt, so the environment is known to run under the proxy.
    pub fn isolated(&self) -> bool {
        self.stun_packets == 0 && self.direct_connections == 0 && self.proxy_saw_turn
    }
}

/// A per-mount token bucket for replies from the view.
struct Bucket {
    tokens: f64,
    refilled: Instant,
}

impl Bucket {
    fn new() -> Self {
        Self {
            tokens: REPLY_BURST,
            refilled: Instant::now(),
        }
    }

    fn take(&mut self, now: Instant) -> bool {
        let earned = now.duration_since(self.refilled).as_secs_f64() * REPLY_REFILL;
        self.tokens = (self.tokens + earned).min(REPLY_BURST);
        self.refilled = now;
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

/// The one view mounted now, if any.
struct Mount {
    generation: u64,
    title: String,
    canary: Option<Canary>,
    verified: bool,
    bucket: Bucket,
}

/// The view window's state, managed by the app.
#[derive(Default)]
pub struct AppViews {
    proxy: tokio::sync::OnceCell<EgressProxy>,
    inner: Mutex<Inner>,
    /// One open at a time: each replaces the window, which has a fixed label.
    opening: tokio::sync::Mutex<()>,
}

#[derive(Default)]
struct Inner {
    last_generation: u64,
    mount: Option<Mount>,
    /// Windows the host closed whose `Destroyed` event has not arrived yet. Those events
    /// say nothing new: the host already told main, and a new mount must not end with them.
    closing: usize,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// One message to the main webview.
#[derive(Clone, Serialize)]
pub struct Notice {
    pub generation: u64,
    /// `ready`, `message`, `navigated`, `closed` or `refused`.
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

fn notify<R: Runtime>(app: &AppHandle<R>, notice: Notice) {
    let _ = app.emit_to(EventTarget::webview(MAIN), EVENT, notice);
}

/// A message, checked: JSON no larger than `MESSAGE_LIMIT` when serialized.
fn bounded(message: &Value) -> Result<String, String> {
    let json = serde_json::to_string(message).map_err(|_| "message is not JSON".to_string())?;
    if json.len() > MESSAGE_LIMIT {
        return Err("message too large".into());
    }
    Ok(json)
}

fn eval_in<R: Runtime>(app: &AppHandle<R>, envelope: &Value) -> Result<(), String> {
    let window = app
        .get_webview_window(LABEL)
        .ok_or("the view window is not open")?;
    let json = serde_json::to_string(envelope).map_err(|_| "message is not JSON".to_string())?;
    window
        .eval(format!("window.__deweeAppView?.({json});"))
        .map_err(|_| "the view window did not take the message".into())
}

fn require_main(webview: &tauri::Webview<impl Runtime>) -> Result<(), String> {
    if webview.label() == MAIN {
        Ok(())
    } else {
        Err("only the main window opens views".into())
    }
}

/// Whether the window's lone webview is on its top document.
fn on_host_page<R: Runtime>(webview: &tauri::Webview<R>) -> bool {
    webview.label() == LABEL && webview.url().is_ok_and(|url| navigation_allowed(&url))
}

/// Closes the view window, if open, forgets its mount and tells main it closed.
pub fn close_window<R: Runtime>(app: &AppHandle<R>) {
    let Some(state) = app.try_state::<AppViews>() else {
        return;
    };
    let gone = lock(&state.inner).mount.take();
    if let Some(window) = app.get_webview_window(LABEL) {
        // Counted before the window goes, and never with the lock held across `destroy`,
        // whose event may arrive on this thread.
        lock(&state.inner).closing += 1;
        if window.destroy().is_err() {
            let mut inner = lock(&state.inner);
            inner.closing = inner.closing.saturating_sub(1);
        }
    }
    if let Some(mount) = gone {
        notify(
            app,
            Notice {
                generation: mount.generation,
                kind: "closed",
                data: None,
            },
        );
    }
}

/// Waits until a window the host closed is gone, so a new one can take its label and
/// its late `Destroyed` event cannot end the new mount.
async fn closed<R: Runtime>(app: &AppHandle<R>, state: &AppViews) -> Result<(), String> {
    for _ in 0..150 {
        if app.get_webview_window(LABEL).is_none() && lock(&state.inner).closing == 0 {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    if app.get_webview_window(LABEL).is_none() {
        // The window is gone and its event never came; nothing is left to wait for.
        lock(&state.inner).closing = 0;
        return Ok(());
    }
    Err("the previous view window did not close".into())
}

/// The view window went away: tell main, unless the host closed it (and said so).
pub fn window_destroyed<R: Runtime>(app: &AppHandle<R>) {
    let Some(state) = app.try_state::<AppViews>() else {
        return;
    };
    let gone = {
        let mut inner = lock(&state.inner);
        if inner.closing > 0 {
            inner.closing -= 1;
            None
        } else {
            inner.mount.take()
        }
    };
    if let Some(mount) = gone {
        notify(
            app,
            Notice {
                generation: mount.generation,
                kind: "closed",
                data: None,
            },
        );
    }
}

/// Refuses to run with a window that could float over host chrome or let clicks through.
#[cfg(windows)]
fn check_window_flags<R: Runtime>(window: &tauri::WebviewWindow<R>) -> Result<(), String> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, GWL_EXSTYLE, WS_EX_TOPMOST, WS_EX_TRANSPARENT,
    };
    if window.is_always_on_top().unwrap_or(true) {
        return Err("the view window is always on top".into());
    }
    let hwnd = window.hwnd().map_err(|_| "no window handle")?;
    // SAFETY: a live window handle owned by this process; reading its style changes nothing.
    let style = unsafe { GetWindowLongPtrW(hwnd.0 as _, GWL_EXSTYLE) } as u32;
    if style & (WS_EX_TOPMOST | WS_EX_TRANSPARENT) != 0 {
        return Err("the view window is topmost or click-through".into());
    }
    Ok(())
}

#[cfg(not(windows))]
fn check_window_flags<R: Runtime>(_window: &tauri::WebviewWindow<R>) -> Result<(), String> {
    Err("views are off on this platform".into())
}

/// Opens a view window for a new mount and returns its generation. The window first runs
/// the isolation canary; main hears `ready` once the proxy is mounted, or `refused` (and
/// the window closes) if the canary fails. Opening again replaces the previous mount.
#[tauri::command]
pub async fn app_view_open<R: Runtime>(
    app: AppHandle<R>,
    webview: tauri::Webview<R>,
    state: State<'_, AppViews>,
    title: String,
) -> Result<u64, String> {
    require_main(&webview)?;
    if !available() {
        return Err("views are off on this device".into());
    }
    let _opening = state.opening.lock().await;
    let proxy = state
        .proxy
        .get_or_try_init(EgressProxy::start)
        .await
        .map_err(|_| "the view window's network guard did not start")?;
    close_window(&app);
    closed(&app, &state).await?;
    let canary = Canary::start()
        .await
        .map_err(|_| "the view window's isolation check did not start")?;
    let (udp, tcp) = (canary.udp_port(), canary.tcp_port);
    let title: String = title
        .chars()
        .filter(|c| !c.is_control())
        .take(120)
        .collect();
    let generation = {
        let mut inner = lock(&state.inner);
        inner.last_generation += 1;
        let generation = inner.last_generation;
        inner.mount = Some(Mount {
            generation,
            title: title.clone(),
            canary: Some(canary),
            verified: false,
            bucket: Bucket::new(),
        });
        generation
    };
    let data_directory = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "no data folder for the view window")?
        .join("app-view-webview");
    // The label is written out: `tests/capabilities.rs` reviews every window built in code.
    let url = tauri::WebviewUrl::External(host_url());
    let window = tauri::WebviewWindowBuilder::new(&app, "app-view", url)
        .title(if title.is_empty() {
            "Mini-app".to_string()
        } else {
            title
        })
        .inner_size(480.0, 720.0)
        .min_inner_size(320.0, 320.0)
        .always_on_top(false)
        .transparent(false)
        .decorations(true)
        .skip_taskbar(false)
        .data_directory(data_directory)
        .additional_browser_args(&browser_args(proxy.port(), DEBUG_PORT))
        .on_navigation(navigation_allowed)
        .on_page_load(move |window, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Finished
                && navigation_allowed(payload.url())
            {
                let envelope =
                    json!({ "op": "canary", "generation": generation, "udp": udp, "tcp": tcp });
                let _ = window.eval(format!("window.__deweeAppView?.({envelope});"));
            }
        })
        .build()
        .map_err(|_| {
            let mut inner = lock(&state.inner);
            if inner
                .mount
                .as_ref()
                .is_some_and(|m| m.generation == generation)
            {
                inner.mount = None;
            }
            "the view window did not open".to_string()
        })?;
    if let Err(error) = check_window_flags(&window) {
        close_window(&app);
        return Err(error);
    }
    Ok(generation)
}

/// Main to the view: one message for the current mount.
#[tauri::command]
pub fn app_view_post<R: Runtime>(
    app: AppHandle<R>,
    webview: tauri::Webview<R>,
    state: State<'_, AppViews>,
    generation: u64,
    message: Value,
) -> Result<(), String> {
    require_main(&webview)?;
    bounded(&message)?;
    let current = lock(&state.inner)
        .mount
        .as_ref()
        .is_some_and(|m| m.generation == generation && m.verified);
    if !current {
        return Err("stale or unknown view".into());
    }
    eval_in(
        &app,
        &json!({ "op": "deliver", "generation": generation, "message": message }),
    )
}

/// Brings the view window forward.
#[tauri::command]
pub fn app_view_focus<R: Runtime>(
    app: AppHandle<R>,
    webview: tauri::Webview<R>,
    state: State<'_, AppViews>,
    generation: u64,
) -> Result<(), String> {
    require_main(&webview)?;
    let current = lock(&state.inner)
        .mount
        .as_ref()
        .is_some_and(|m| m.generation == generation);
    let window = app.get_webview_window(LABEL).filter(|_| current);
    let window = window.ok_or("stale or unknown view")?;
    let _ = window.unminimize();
    window
        .set_focus()
        .map_err(|_| "the view window cannot take focus".into())
}

/// Closes the view window if it still holds `generation`.
#[tauri::command]
pub fn app_view_close<R: Runtime>(
    app: AppHandle<R>,
    webview: tauri::Webview<R>,
    state: State<'_, AppViews>,
    generation: u64,
) -> Result<(), String> {
    require_main(&webview)?;
    let current = lock(&state.inner)
        .mount
        .as_ref()
        .is_some_and(|m| m.generation == generation);
    if current {
        // Says "closed" for this generation, so the panel shows the window as closed.
        close_window(&app);
    }
    Ok(())
}

/// The view window's top document to the host: the canary result, a message from the
/// proxy, or that the proxy frame navigated. The only command that webview is granted.
#[tauri::command]
pub async fn app_view_reply<R: Runtime>(
    app: AppHandle<R>,
    webview: tauri::Webview<R>,
    state: State<'_, AppViews>,
    generation: u64,
    kind: String,
    message: Value,
) -> Result<(), String> {
    if !on_host_page(&webview) {
        return Err("only the view window's own page replies".into());
    }
    match kind.as_str() {
        "canary" => {
            let canary = {
                let mut inner = lock(&state.inner);
                let mount = inner
                    .mount
                    .as_mut()
                    .filter(|m| m.generation == generation && !m.verified)
                    .ok_or("stale or unknown view")?;
                mount.canary.take().ok_or("stale or unknown view")?
            };
            tokio::time::sleep(CANARY_SETTLE).await;
            let proxy_saw_turn = state
                .proxy
                .get()
                .is_some_and(|proxy| proxy.saw(&format!("127.0.0.1:{}", canary.tcp_port)));
            let verdict = CanaryVerdict {
                stun_packets: canary.packets(),
                direct_connections: canary.connections(),
                proxy_saw_turn,
            };
            drop(canary);
            let title = {
                let mut inner = lock(&state.inner);
                match inner.mount.as_mut().filter(|m| m.generation == generation) {
                    Some(mount) if verdict.isolated() => {
                        mount.verified = true;
                        Some(mount.title.clone())
                    }
                    _ => None,
                }
            };
            let Some(title) = title else {
                // Fixed, bounded fields only: nothing the page chose reaches the log.
                eprintln!(
                    "dewee: the mini-app view window failed its isolation check: {verdict:?}"
                );
                // Refused first, so main reads the refusal before the window's close.
                notify(
                    &app,
                    Notice {
                        generation,
                        kind: "refused",
                        data: Some(json!({ "reason": "isolation" })),
                    },
                );
                close_window(&app);
                return Err("the view window is not isolated".into());
            };
            eval_in(
                &app,
                &json!({ "op": "mount", "generation": generation, "title": title }),
            )?;
            notify(
                &app,
                Notice {
                    generation,
                    kind: "ready",
                    data: None,
                },
            );
            Ok(())
        }
        "message" | "navigated" => {
            if kind == "message" {
                bounded(&message)?;
            }
            {
                let mut inner = lock(&state.inner);
                let mount = inner
                    .mount
                    .as_mut()
                    .filter(|m| m.generation == generation && m.verified)
                    .ok_or("stale or unknown view")?;
                if !mount.bucket.take(Instant::now()) {
                    return Err("rate limited".into());
                }
            }
            let (kind, data) = if kind == "message" {
                ("message", Some(message))
            } else {
                ("navigated", None)
            };
            notify(
                &app,
                Notice {
                    generation,
                    kind,
                    data,
                },
            );
            Ok(())
        }
        _ => Err("unknown reply".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    #[test]
    fn the_label_is_the_one_the_window_is_built_with() {
        assert_eq!(LABEL, "app-view");
        let code = include_str!("app_view_window.rs");
        assert!(code.contains("WebviewWindowBuilder::new(&app, \"app-view\", url)"));
    }

    #[test]
    fn the_arguments_route_everything_through_the_proxy_and_disable_direct_udp() {
        let args = browser_args(54321, None);
        assert!(args.starts_with(WRY_DEFAULT_ARGS));
        for wanted in [
            "--proxy-server=http://127.0.0.1:54321",
            "--proxy-bypass-list=<-loopback>",
            // Unprefixed: WebView2 ignores --force-webrtc-ip-handling-policy.
            "--webrtc-ip-handling-policy=disable_non_proxied_udp",
            "--disable-quic",
        ] {
            assert!(args.split(' ').any(|a| a == wanted), "{wanted} in {args}");
        }
        assert!(!args.contains("force-webrtc"));
        assert!(!args.contains("remote-debugging"));
    }

    #[test]
    fn a_debug_port_is_added_only_when_it_is_a_valid_unprivileged_port() {
        assert!(browser_args(1, Some("9334"))
            .ends_with(" --remote-debugging-port=9334 --remote-debugging-address=127.0.0.1"));
        for bad in ["", "80", "99999", "9334 --proxy-server=x", "x"] {
            assert!(
                !browser_args(1, Some(bad)).contains("remote-debugging"),
                "{bad}"
            );
        }
    }

    #[cfg(not(debug_assertions))]
    #[test]
    fn release_builds_never_open_a_debug_port() {
        assert_eq!(DEBUG_PORT, None);
    }

    #[test]
    fn the_window_shows_only_its_own_top_document() {
        let allowed = |raw: &str| navigation_allowed(&Url::parse(raw).unwrap());
        assert!(allowed("http://dewee-app-host.localhost/"));
        assert!(allowed("http://dewee-app-host.localhost/?x#y"));
        for refused in [
            "http://dewee-app-host.localhost/other",
            "http://dewee-app-host.localhost:8080/",
            "https://dewee-app-host.localhost/",
            "http://dewee-app.localhost/",
            "http://tauri.localhost/",
            "http://127.0.0.1/",
            "about:blank",
        ] {
            assert!(!allowed(refused), "{refused}");
        }
    }

    #[test]
    fn the_top_document_runs_only_its_own_script() {
        let (page, policy) = host_page();
        assert!(page.contains(include_str!("app_view_host.js")));
        assert!(policy.starts_with("default-src 'none'; script-src 'sha256-"));
        assert!(!policy.contains("script-src 'unsafe-inline'"));
        assert!(policy.contains("frame-src http://dewee-app.localhost;"));
        assert!(policy.contains("frame-ancestors 'none'"));
        // The script names the proxy's exact origin and nothing else to post to.
        assert!(include_str!("app_view_host.js")
            .contains("const PROXY_ORIGIN = \"http://dewee-app.localhost\";"));
    }

    #[test]
    fn the_canary_passes_only_when_nothing_went_direct_and_the_proxy_saw_turn() {
        let ok = CanaryVerdict {
            stun_packets: 0,
            direct_connections: 0,
            proxy_saw_turn: true,
        };
        assert!(ok.isolated());
        assert!(!CanaryVerdict {
            stun_packets: 1,
            ..ok
        }
        .isolated());
        assert!(!CanaryVerdict {
            direct_connections: 1,
            ..ok
        }
        .isolated());
        assert!(!CanaryVerdict {
            proxy_saw_turn: false,
            ..ok
        }
        .isolated());
    }

    #[test]
    fn request_targets_are_read_from_connect_and_absolute_forms() {
        assert_eq!(
            request_target(b"CONNECT 127.0.0.1:4433 HTTP/1.1\r\nHost: x\r\n\r\n").as_deref(),
            Some("127.0.0.1:4433")
        );
        assert_eq!(
            request_target(b"GET http://Example.COM/a HTTP/1.1\r\n\r\n").as_deref(),
            Some("example.com:80")
        );
        assert_eq!(request_target(b"GET /relative HTTP/1.1\r\n\r\n"), None);
        assert_eq!(request_target(b""), None);
        let long = format!("CONNECT {}:1 HTTP/1.1\r\n\r\n", "a".repeat(400));
        assert_eq!(request_target(long.as_bytes()), None);
    }

    #[test]
    fn replies_are_rate_limited_per_mount() {
        let mut bucket = Bucket::new();
        let now = bucket.refilled;
        let taken = (0..500).filter(|_| bucket.take(now)).count();
        assert_eq!(taken, REPLY_BURST as usize);
        assert!(bucket.take(now + Duration::from_millis(100)));
    }

    #[test]
    fn messages_are_bounded() {
        assert!(bounded(&json!({ "a": 1 })).is_ok());
        assert!(bounded(&json!({ "a": "x".repeat(MESSAGE_LIMIT) })).is_err());
    }

    /// The proxy answers 403 to every request and never connects to the target, even when
    /// something listens there.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_egress_proxy_denies_and_never_connects() {
        let target = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let target_port = target.local_addr().unwrap().port();
        let proxy = EgressProxy::start().await.unwrap();
        for request in [
            format!(
                "CONNECT 127.0.0.1:{target_port} HTTP/1.1\r\nHost: 127.0.0.1:{target_port}\r\n\r\n"
            ),
            format!("GET http://127.0.0.1:{target_port}/x HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
        ] {
            let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", proxy.port()))
                .await
                .unwrap();
            stream.write_all(request.as_bytes()).await.unwrap();
            let mut answer = String::new();
            stream.read_to_string(&mut answer).await.unwrap();
            assert!(answer.starts_with("HTTP/1.1 403 "), "{answer}");
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(proxy.saw(&format!("127.0.0.1:{target_port}")));
        assert!(!proxy.saw("127.0.0.1:1"));
        let connected = tokio::time::timeout(Duration::from_millis(300), target.accept()).await;
        assert!(connected.is_err(), "the proxy connected to the target");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_canary_sinks_count_what_reaches_them() {
        let canary = Canary::start().await.unwrap();
        assert_eq!((canary.packets(), canary.connections()), (0, 0));
        let sender = tokio::net::UdpSocket::bind(("127.0.0.1", 0)).await.unwrap();
        sender
            .send_to(b"stun", ("127.0.0.1", canary.udp_port()))
            .await
            .unwrap();
        drop(
            tokio::net::TcpStream::connect(("127.0.0.1", canary.tcp_port))
                .await
                .unwrap(),
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(canary.packets(), 1);
        assert_eq!(canary.connections(), 1);
    }
}
