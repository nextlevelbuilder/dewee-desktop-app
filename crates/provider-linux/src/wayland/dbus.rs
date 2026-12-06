//! The xdg-desktop-portal calls over D-Bus (zbus, blocking): one RemoteDesktop session
//! with the screens the person shares (ScreenCast sources on the same session), the stop
//! hotkey through GlobalShortcuts, the clipboard through Clipboard on the RemoteDesktop
//! session, and the lock state from logind on the system bus.
//!
//! Starting asks the person once, in the compositor's own dialog, unless a restore token
//! from an earlier approval lets the portal skip it. The token is passed in and handed
//! back only to the host; nothing here prints or logs it.

use super::clipboard::{self, MAX_READ, TEXT_TYPES};
use super::{
    devices, transfer, ClipboardWriteError, NewerThan, Portal, PortalError, RawFrame, RestoreToken,
    Stream, WaylandSystem,
};
use crate::LinuxProvider;
use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::Duration;
use zbus::blocking::{Connection, MessageIterator, Proxy};
use zbus::message::Message;
use zbus::zvariant::{ObjectPath, OwnedObjectPath, OwnedValue, Value};
use zbus::MatchRule;

/// The provider over the Wayland portal backend.
pub type WaylandProvider = LinuxProvider<WaylandSystem<DbusPortal>>;

// The session runs the provider on a thread of its own: it must stay `Send`.
const _: fn() = || {
    fn send<T: Send>() {}
    send::<WaylandProvider>();
};

/// The trigger asked for the stop hotkey, in the XDG shortcuts format. The compositor may
/// let the person pick another.
pub const STOP_SHORTCUT_TRIGGER: &str = "CTRL+ALT+LOGO+period";

const DESKTOP: &str = "org.freedesktop.portal.Desktop";
const DESKTOP_PATH: &str = "/org/freedesktop/portal/desktop";
const REMOTE_DESKTOP: &str = "org.freedesktop.portal.RemoteDesktop";
const SCREEN_CAST: &str = "org.freedesktop.portal.ScreenCast";
const GLOBAL_SHORTCUTS: &str = "org.freedesktop.portal.GlobalShortcuts";
const SESSION: &str = "org.freedesktop.portal.Session";
const CLIPBOARD: &str = "org.freedesktop.portal.Clipboard";
const REQUEST: &str = "org.freedesktop.portal.Request";
const STOP_SHORTCUT_ID: &str = "dewee-stop";
/// How long the person has to answer the portal's dialog.
const DIALOG_TIMEOUT: Duration = Duration::from_secs(180);
/// How long a request that shows no dialog may take.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// `persist_mode`: until the person revokes it.
const PERSIST_UNTIL_REVOKED: u32 = 2;
/// ScreenCast source type: monitors.
const MONITOR: u32 = 1;
/// How long the clipboard's owner gets to hand over its text.
const CLIPBOARD_READ_WITHIN: Duration = Duration::from_secs(2);
/// How long a client pasting this session's clipboard gets to take the text.
const CLIPBOARD_WRITE_WITHIN: Duration = Duration::from_secs(5);

/// Why the Wayland backend could not start.
#[derive(Debug)]
pub enum ConnectError {
    /// The session bus or the portal could not be reached.
    Bus(String),
    /// The portal failed or answered something unexpected.
    Portal(String),
    /// The person cancelled the dialog.
    Cancelled,
    /// The person did not answer the dialog in time.
    TimedOut,
    /// The person shared no screen, or allowed neither keyboard nor pointer.
    NothingShared,
}

impl fmt::Display for ConnectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Bus(e) => write!(f, "the desktop portal cannot be reached: {e}"),
            Self::Portal(e) => write!(f, "the desktop portal failed: {e}"),
            Self::Cancelled => f.write_str("the person cancelled the remote desktop request"),
            Self::TimedOut => f.write_str("the remote desktop request was not answered in time"),
            Self::NothingShared => {
                f.write_str("no screen was shared, or neither keyboard nor pointer was allowed")
            }
        }
    }
}

impl std::error::Error for ConnectError {}

fn bus(e: zbus::Error) -> ConnectError {
    ConnectError::Bus(e.to_string())
}

type Results = HashMap<String, OwnedValue>;

/// The approved portal sessions.
pub struct DbusPortal {
    conn: Connection,
    remote: Proxy<'static>,
    session: OwnedObjectPath,
    shortcuts_session: Option<OwnedObjectPath>,
    closed: Arc<AtomicBool>,
    hotkey: Arc<Mutex<HotkeyState>>,
    logind: Option<Proxy<'static>>,
    capture: Capture,
    clipboard: Proxy<'static>,
    clipboard_enabled: bool,
    clipboard_state: Arc<Mutex<ClipboardState>>,
    _watcher: Watcher,
}

/// What the portal last said about the clipboard, and the text this session serves.
#[derive(Debug, Default)]
struct ClipboardState {
    /// The types the clipboard's owner offers; `None` until the portal says.
    offered: Option<Vec<String>>,
    /// This session owns the clipboard.
    owner: bool,
    /// The text this session last put on the clipboard, served to whoever pastes it.
    text: Option<String>,
}

/// The shared screens' streams, read through the portal's PipeWire remote, or why they
/// cannot be.
#[cfg(feature = "wayland-capture")]
type Capture = Result<super::pipewire::Capturer, String>;
#[cfg(not(feature = "wayland-capture"))]
type Capture = Result<std::convert::Infallible, String>;

/// Opens the session's PipeWire remote and starts reading the `shared` streams.
#[cfg(feature = "wayland-capture")]
fn open_capture(screen_cast: &Proxy<'_>, session: &OwnedObjectPath, shared: &[Stream]) -> Capture {
    let options: HashMap<&str, Value<'_>> = HashMap::new();
    let fd: zbus::zvariant::OwnedFd = screen_cast
        .call("OpenPipeWireRemote", &(session, options))
        .map_err(|e| format!("the portal did not open PipeWire: {e}"))?;
    let nodes: Vec<u32> = shared.iter().map(|s| s.node).collect();
    let capturer = super::pipewire::Capturer::start(
        super::pipewire::Remote::Portal(fd.into()),
        nodes.clone(),
    )?;
    // Each stream's first frame, all within one deadline, so the displays' scale is known
    // before they are first listed and stays the same after; a stream with none yet is
    // read later.
    capturer.wait_first(&nodes);
    Ok(capturer)
}

#[cfg(not(feature = "wayland-capture"))]
fn open_capture(_: &Proxy<'_>, _: &OwnedObjectPath, _: &[Stream]) -> Capture {
    Err("built without the wayland-capture feature".into())
}

impl fmt::Debug for DbusPortal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DbusPortal")
            .field("session", &self.session.as_str())
            .field("closed", &self.closed.load(Ordering::SeqCst))
            .field("hotkey", &lock(&self.hotkey).trigger)
            .finish_non_exhaustive()
    }
}

/// The stop hotkey as the portal last reported it.
#[derive(Debug, Default)]
struct HotkeyState {
    /// Its trigger, while it is bound with one and its session is open.
    trigger: Option<String>,
    /// A signal set `trigger`: `BindShortcuts`' own answer is no newer then.
    signalled: bool,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Unique tokens for request and session handles.
fn token(kind: &str) -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let n = NEXT.fetch_add(1, Ordering::SeqCst);
    format!("dewee_{kind}_{}_{n}", std::process::id())
}

/// The object path of the request with `token`, as the portal derives it from the
/// caller's unique bus name.
fn request_path(unique_name: &str, token: &str) -> String {
    let sender = unique_name.trim_start_matches(':').replace('.', "_");
    format!("{DESKTOP_PATH}/request/{sender}/{token}")
}

/// Calls a portal method that answers through a `Request` object, and waits for its
/// `Response`. The `Response` subscription is made before the call, on the path the
/// portal will use, so the answer cannot be missed.
fn request(
    conn: &Connection,
    timeout: Duration,
    call: impl FnOnce(&str) -> zbus::Result<OwnedObjectPath>,
) -> Result<Results, ConnectError> {
    let handle = token("req");
    let unique = conn
        .unique_name()
        .ok_or_else(|| ConnectError::Bus("no unique bus name".into()))?
        .to_string();
    let path = request_path(&unique, &handle);
    let proxy = Proxy::new(conn, DESKTOP, path.clone(), REQUEST).map_err(bus)?;
    let mut responses = proxy.receive_signal("Response").map_err(bus)?;
    let returned = call(&handle).map_err(|e| ConnectError::Portal(e.to_string()))?;
    if returned.as_str() != path {
        return Err(ConnectError::Portal(
            "the portal answered on an unexpected request path".into(),
        ));
    }
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let answer = responses
            .next()
            .map(|m| m.body().deserialize::<(u32, Results)>());
        let _ = tx.send(answer);
    });
    match rx.recv_timeout(timeout) {
        Ok(Some(Ok((0, results)))) => Ok(results),
        Ok(Some(Ok((1, _)))) => Err(ConnectError::Cancelled),
        Ok(Some(Ok((code, _)))) => Err(ConnectError::Portal(format!(
            "the request ended with code {code}"
        ))),
        Ok(Some(Err(e))) => Err(ConnectError::Portal(e.to_string())),
        Ok(None) | Err(mpsc::RecvTimeoutError::Disconnected) => Err(ConnectError::Portal(
            "the request ended with no answer".into(),
        )),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            let _ = proxy.call_method("Close", &());
            Err(ConnectError::TimedOut)
        }
    }
}

fn result<T>(results: &Results, key: &str) -> Option<T>
where
    T: TryFrom<OwnedValue>,
{
    T::try_from(results.get(key)?.try_clone().ok()?).ok()
}

/// The session handle in `CreateSession`'s results: a string in the portal's
/// specification, an object path in some implementations; either is accepted.
fn session_handle(results: &Results) -> Result<OwnedObjectPath, ConnectError> {
    if let Some(path) = result::<OwnedObjectPath>(results, "session_handle") {
        return Ok(path);
    }
    let handle: String = result(results, "session_handle")
        .ok_or_else(|| ConnectError::Portal("no session handle".into()))?;
    OwnedObjectPath::try_from(handle).map_err(|e| ConnectError::Portal(e.to_string()))
}

/// The streams in `Start`'s results.
fn streams(results: &Results) -> Vec<Stream> {
    let Some(value) = results.get("streams") else {
        return Vec::new();
    };
    let Ok(list) = <Vec<(u32, HashMap<String, OwnedValue>)>>::try_from(
        value.try_clone().unwrap_or_else(|_| OwnedValue::from(0u32)),
    ) else {
        return Vec::new();
    };
    list.into_iter()
        .filter_map(|(node, props)| {
            let pair = |key: &str| -> Option<(i32, i32)> {
                <(i32, i32)>::try_from(props.get(key)?.try_clone().ok()?).ok()
            };
            let size = pair("size")?;
            (size.0 > 0 && size.1 > 0).then(|| Stream {
                node,
                position: pair("position").unwrap_or((0, 0)),
                size,
            })
        })
        .collect()
}

/// Shortcuts as the portal lists them: each id with its properties.
type Shortcuts = Vec<(String, HashMap<String, OwnedValue>)>;

/// The stop hotkey's trigger in `list`, when it is there with a non-empty
/// `trigger_description`: a shortcut with no trigger cannot be pressed.
fn stop_trigger(list: &Shortcuts) -> Option<String> {
    let (_, props) = list.iter().find(|(id, _)| id == STOP_SHORTCUT_ID)?;
    let trigger = String::try_from(props.get("trigger_description")?.try_clone().ok()?).ok()?;
    let trigger = trigger.trim();
    (!trigger.is_empty()).then(|| trigger.to_owned())
}

/// The stop hotkey's trigger in `BindShortcuts`' results.
fn bound_trigger(results: &Results) -> Option<String> {
    let list = Shortcuts::try_from(results.get("shortcuts")?.try_clone().ok()?).ok()?;
    stop_trigger(&list)
}

/// Closes the portal session at `path`; best effort.
fn close_session(conn: &Connection, path: &OwnedObjectPath) {
    if let Ok(p) = Proxy::new(conn, DESKTOP, path.as_str().to_owned(), SESSION) {
        let _ = p.call_method("Close", &());
    }
}

/// Starts a RemoteDesktop session with keyboard and pointer on the monitors the person
/// picks, binds the stop hotkey, and returns the backend with the restore token to store.
/// `restore` is a token from an earlier approval. `on_stop` is called, from a thread of
/// its own, every time the stop hotkey is pressed; presses that come while it runs count
/// as one more press. On failure every connection opened is closed again.
pub fn connect(
    restore: Option<RestoreToken>,
    on_stop: impl Fn() + Send + 'static,
) -> Result<(WaylandSystem<DbusPortal>, Option<RestoreToken>), ConnectError> {
    let conn = Connection::session().map_err(bus)?;
    start(&conn, restore, on_stop).inspect_err(|_| {
        // Ends any thread still waiting on an unanswered request.
        let _ = conn.clone().close();
    })
}

fn start(
    conn: &Connection,
    restore: Option<RestoreToken>,
    on_stop: impl Fn() + Send + 'static,
) -> Result<(WaylandSystem<DbusPortal>, Option<RestoreToken>), ConnectError> {
    let conn = conn.clone();
    let remote = Proxy::new(&conn, DESKTOP, DESKTOP_PATH, REMOTE_DESKTOP).map_err(bus)?;
    let screen_cast = Proxy::new(&conn, DESKTOP, DESKTOP_PATH, SCREEN_CAST).map_err(bus)?;
    let clipboard_proxy = Proxy::new(&conn, DESKTOP, DESKTOP_PATH, CLIPBOARD).map_err(bus)?;

    let created = request(&conn, REQUEST_TIMEOUT, |handle| {
        let session_token = token("session");
        let options: HashMap<&str, Value<'_>> = HashMap::from([
            ("handle_token", Value::from(handle)),
            ("session_handle_token", Value::from(session_token.as_str())),
        ]);
        remote.call("CreateSession", &(options,))
    })?;
    let session = session_handle(&created)?;
    let close_on_error = |e: ConnectError| {
        close_session(&conn, &session);
        e
    };

    request(&conn, REQUEST_TIMEOUT, |handle| {
        let mut options: HashMap<&str, Value<'_>> = HashMap::from([
            ("handle_token", Value::from(handle)),
            ("types", Value::from(devices::KEYBOARD | devices::POINTER)),
            ("persist_mode", Value::from(PERSIST_UNTIL_REVOKED)),
        ]);
        if let Some(t) = &restore {
            options.insert("restore_token", Value::from(t.secret()));
        }
        remote.call("SelectDevices", &(&session, options))
    })
    .map_err(close_on_error)?;

    request(&conn, REQUEST_TIMEOUT, |handle| {
        let options: HashMap<&str, Value<'_>> = HashMap::from([
            ("handle_token", Value::from(handle)),
            ("types", Value::from(MONITOR)),
            ("multiple", Value::from(true)),
        ]);
        screen_cast.call("SelectSources", &(&session, options))
    })
    .map_err(close_on_error)?;

    // Asked before `Start`, so the person allows it in the same dialog. A portal without
    // the Clipboard interface fails this, and the session goes on without the clipboard.
    let _ = clipboard_proxy.call_method(
        "RequestClipboard",
        &(&session, HashMap::<&str, Value<'_>>::new()),
    );

    let started = request(&conn, DIALOG_TIMEOUT, |handle| {
        let options: HashMap<&str, Value<'_>> =
            HashMap::from([("handle_token", Value::from(handle))]);
        remote.call("Start", &(&session, "", options))
    })
    .map_err(close_on_error)?;
    let granted: u32 = result(&started, "devices").unwrap_or(0);
    let shared = streams(&started);
    if shared.is_empty() || granted & (devices::KEYBOARD | devices::POINTER) == 0 {
        return Err(close_on_error(ConnectError::NothingShared));
    }
    let new_token = result::<String>(&started, "restore_token").map(RestoreToken::new);
    let clipboard_enabled = result::<bool>(&started, "clipboard_enabled").unwrap_or(false);
    // Captures are optional: without them, input still works.
    let capture = open_capture(&screen_cast, &session, &shared);

    let closed = Arc::new(AtomicBool::new(false));
    let hotkey = Arc::new(Mutex::new(HotkeyState::default()));
    let clipboard_state = Arc::new(Mutex::new(ClipboardState::default()));
    let shortcuts = Proxy::new(&conn, DESKTOP, DESKTOP_PATH, GLOBAL_SHORTCUTS).ok();
    let shortcuts_session = shortcuts
        .as_ref()
        .and_then(|proxy| create_shortcuts_session(&conn, proxy).ok());
    // Watched before binding, so no change to the binding can be missed.
    // On the connection that created the sessions: the portal sends their signals to it
    // alone.
    let watcher = watch(
        conn.clone(),
        session.clone(),
        shortcuts_session.clone(),
        Arc::clone(&closed),
        Arc::clone(&hotkey),
        Arc::clone(&clipboard_state),
        on_stop,
    )
    .map_err(|e| {
        if let Some(s) = &shortcuts_session {
            close_session(&conn, s);
        }
        close_on_error(e)
    })?;
    let shortcuts_session = match (&shortcuts, shortcuts_session) {
        (Some(proxy), Some(s)) => match bind_stop_hotkey(&conn, proxy, &s) {
            Some(trigger) => {
                let mut state = lock(&hotkey);
                if !state.signalled {
                    state.trigger = Some(trigger);
                }
                Some(s)
            }
            None => {
                close_session(&conn, &s);
                None
            }
        },
        _ => None,
    };

    // Read anew on every call: a cached property would only follow `PropertiesChanged`,
    // which logind sends from the session's own path, not from `auto`.
    let logind = Connection::system().ok().and_then(|system| {
        zbus::blocking::proxy::Builder::<Proxy<'static>>::new(&system)
            .destination("org.freedesktop.login1")
            .ok()?
            .path("/org/freedesktop/login1/session/auto")
            .ok()?
            .interface("org.freedesktop.login1.Session")
            .ok()?
            .cache_properties(zbus::proxy::CacheProperties::No)
            .build()
            .ok()
    });
    let portal = DbusPortal {
        conn,
        remote,
        session,
        shortcuts_session,
        closed,
        hotkey,
        logind,
        capture,
        clipboard: clipboard_proxy,
        clipboard_enabled,
        clipboard_state,
        _watcher: watcher,
    };
    Ok((WaylandSystem::new(portal, shared, granted), new_token))
}

/// Creates a GlobalShortcuts session; `Err` when the portal has no GlobalShortcuts.
fn create_shortcuts_session(
    conn: &Connection,
    shortcuts: &Proxy<'_>,
) -> Result<OwnedObjectPath, ConnectError> {
    let created = request(conn, REQUEST_TIMEOUT, |handle| {
        let session_token = token("shortcuts");
        let options: HashMap<&str, Value<'_>> = HashMap::from([
            ("handle_token", Value::from(handle)),
            ("session_handle_token", Value::from(session_token.as_str())),
        ]);
        shortcuts.call("CreateSession", &(options,))
    })?;
    session_handle(&created)
}

/// Binds the stop hotkey in the GlobalShortcuts `session`; its trigger, or `None` when it
/// was not bound or has no trigger.
fn bind_stop_hotkey(
    conn: &Connection,
    shortcuts: &Proxy<'_>,
    session: &OwnedObjectPath,
) -> Option<String> {
    let bound = request(conn, DIALOG_TIMEOUT, |handle| {
        let props: HashMap<&str, Value<'_>> = HashMap::from([
            (
                "description",
                Value::from("Stop Dewee's control of this computer"),
            ),
            ("preferred_trigger", Value::from(STOP_SHORTCUT_TRIGGER)),
        ]);
        let list = vec![(STOP_SHORTCUT_ID, props)];
        let options: HashMap<&str, Value<'_>> =
            HashMap::from([("handle_token", Value::from(handle))]);
        shortcuts.call("BindShortcuts", &(session, list, "", options))
    });
    bound.ok().as_ref().and_then(bound_trigger)
}

/// A portal signal the backend acts on.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Signal {
    /// The stop hotkey was pressed.
    Stop,
    /// The RemoteDesktop session was closed.
    SessionClosed,
    /// The stop hotkey's trigger is now this, or it has none.
    Hotkey(Option<String>),
    /// The clipboard has a new owner, offering `types` (`None` when not said); `ours` when
    /// it is this session.
    ClipboardOwner {
        types: Option<Vec<String>>,
        ours: bool,
    },
    /// A client pastes the clipboard this session owns, as `mime`.
    ClipboardTransfer { mime: String, serial: u32 },
}

/// The `mime_types` of `SelectionOwnerChanged`: a list of strings, or that list in a
/// one-field struct, as some backends pass it.
fn mime_types(value: &OwnedValue) -> Option<Vec<String>> {
    if let Ok(list) = <Vec<String>>::try_from(value.try_clone().ok()?) {
        return Some(list);
    }
    <(Vec<String>,)>::try_from(value.try_clone().ok()?)
        .ok()
        .map(|(list,)| list)
}

/// What `message` means for the sessions, if anything.
fn signal(
    message: &Message,
    session: &OwnedObjectPath,
    shortcuts_session: Option<&OwnedObjectPath>,
) -> Option<Signal> {
    let header = message.header();
    let path = header.path().map(ObjectPath::as_str);
    let member = header.member().map(|m| m.as_str());
    let interface = header.interface().map(|i| i.as_str());
    let shortcuts_session = shortcuts_session.map(|s| s.as_str());
    let ours = |s: &OwnedObjectPath| Some(s.as_str()) == shortcuts_session;
    match (interface?, member?) {
        (GLOBAL_SHORTCUTS, "Activated") => {
            let (s, id, _, _) = message
                .body()
                .deserialize::<(OwnedObjectPath, String, u64, Results)>()
                .ok()?;
            (ours(&s) && id == STOP_SHORTCUT_ID).then_some(Signal::Stop)
        }
        (GLOBAL_SHORTCUTS, "ShortcutsChanged") => {
            let (s, list) = message
                .body()
                .deserialize::<(OwnedObjectPath, Shortcuts)>()
                .ok()?;
            ours(&s).then(|| Signal::Hotkey(stop_trigger(&list)))
        }
        (CLIPBOARD, "SelectionOwnerChanged") => {
            let (s, options) = message
                .body()
                .deserialize::<(OwnedObjectPath, Results)>()
                .ok()?;
            (s == *session).then(|| Signal::ClipboardOwner {
                types: options.get("mime_types").and_then(mime_types),
                ours: result(&options, "session_is_owner").unwrap_or(false),
            })
        }
        (CLIPBOARD, "SelectionTransfer") => {
            let (s, mime, serial) = message
                .body()
                .deserialize::<(OwnedObjectPath, String, u32)>()
                .ok()?;
            (s == *session).then_some(Signal::ClipboardTransfer { mime, serial })
        }
        (SESSION, "Closed") if path == Some(session.as_str()) => Some(Signal::SessionClosed),
        (SESSION, "Closed") if path.is_some() && path == shortcuts_session => {
            Some(Signal::Hotkey(None))
        }
        _ => None,
    }
}

/// Reads the portal's signals on one thread and runs the stop callback on another, so a
/// slow callback never holds them up. Dropping it closes the connection, which ends the
/// reading thread, and waits for that thread.
struct Watcher {
    conn: Connection,
    thread: Option<JoinHandle<()>>,
}

impl Drop for Watcher {
    fn drop(&mut self) {
        let _ = self.conn.clone().close();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Starts watching, on `conn`, which must be the connection that created the sessions (the
/// portal sends their signals to it alone), the stop hotkey's `Activated` and `ShortcutsChanged` and
/// `Closed` for either session. Once the connection ends, the session counts as closed
/// and the hotkey as unbound: nothing more can be seen, so nothing more may be sent.
fn watch(
    conn: Connection,
    session: OwnedObjectPath,
    shortcuts_session: Option<OwnedObjectPath>,
    closed: Arc<AtomicBool>,
    hotkey: Arc<Mutex<HotkeyState>>,
    clipboard_state: Arc<Mutex<ClipboardState>>,
    on_stop: impl Fn() + Send + 'static,
) -> Result<Watcher, ConnectError> {
    let rule = MatchRule::builder()
        .msg_type(zbus::message::Type::Signal)
        .sender(DESKTOP)
        .map_err(bus)?
        .build();
    let messages = MessageIterator::for_match_rule(rule, &conn, Some(64)).map_err(bus)?;
    let spawn_error = |e: std::io::Error| ConnectError::Portal(e.to_string());
    // At most one press waits while the callback runs: more presses are the same stop.
    let (press, presses) = mpsc::sync_channel::<()>(1);
    std::thread::Builder::new()
        .name("dewee-stop-hotkey".into())
        .spawn(move || {
            for () in presses {
                on_stop();
            }
        })
        .map_err(spawn_error)?;
    let conn_for_thread = conn.clone();
    let thread = std::thread::Builder::new()
        .name("dewee-portal-signals".into())
        .spawn(move || {
            let conn = conn_for_thread;
            for message in messages {
                let Ok(message) = message else {
                    break;
                };
                match signal(&message, &session, shortcuts_session.as_ref()) {
                    Some(Signal::Stop) => {
                        let _ = press.try_send(());
                    }
                    Some(Signal::SessionClosed) => closed.store(true, Ordering::SeqCst),
                    Some(Signal::Hotkey(trigger)) => {
                        let mut state = lock(&hotkey);
                        state.trigger = trigger;
                        state.signalled = true;
                    }
                    Some(Signal::ClipboardOwner { types, ours }) => {
                        let mut state = lock(&clipboard_state);
                        state.offered = types;
                        state.owner = ours;
                    }
                    Some(Signal::ClipboardTransfer { mime, serial }) => {
                        // The request is itself proof this session owns the clipboard.
                        let text = lock(&clipboard_state).text.clone();
                        let (conn, session) = (conn.clone(), session.clone());
                        // On a thread of its own: a slow paste never holds up the stop
                        // hotkey. It ends within `CLIPBOARD_WRITE_WITHIN`.
                        let spawned = std::thread::Builder::new()
                            .name("dewee-clipboard".into())
                            .spawn(move || serve(&conn, &session, text, &mime, serial));
                        drop(spawned);
                    }
                    None => {}
                }
            }
            closed.store(true, Ordering::SeqCst);
            lock(&hotkey).trigger = None;
        })
        .map_err(spawn_error)?;
    Ok(Watcher {
        conn,
        thread: Some(thread),
    })
}

/// Hands `text` to the client pasting as `mime` for the transfer `serial`, then tells the
/// portal whether it succeeded; a type that is not text, or no text, is a failure.
fn serve(
    conn: &Connection,
    session: &OwnedObjectPath,
    text: Option<String>,
    mime: &str,
    serial: u32,
) {
    let Ok(proxy) = Proxy::new(conn, DESKTOP, DESKTOP_PATH, CLIPBOARD) else {
        return;
    };
    let served = match text {
        Some(text) if clipboard::is_text(mime) => proxy
            .call::<_, _, zbus::zvariant::OwnedFd>("SelectionWrite", &(session, serial))
            .ok()
            .is_some_and(|fd| {
                // Closed by `write_all`, before the portal hears it is done.
                transfer::write_all(
                    fd.into(),
                    &clipboard::encode(mime, &text),
                    CLIPBOARD_WRITE_WITHIN,
                )
                .is_ok()
            }),
        _ => false,
    };
    let _ = proxy.call_method("SelectionWriteDone", &(session, serial, served));
}

impl DbusPortal {
    /// Why captures are not available, or `None` when they are.
    pub fn capture_problem(&self) -> Option<&str> {
        self.capture.as_ref().err().map(String::as_str)
    }

    /// Sends an input call; once the session is closed, only a release is still tried.
    fn notify<B>(&self, method: &str, body: &B, release: bool) -> Result<(), PortalError>
    where
        B: serde::Serialize + zbus::zvariant::DynamicType,
    {
        if !release && self.session_closed() {
            return Err(PortalError("the remote desktop session is closed".into()));
        }
        self.remote
            .call_method(method, body)
            .map(|_| ())
            .map_err(|e| PortalError(e.to_string()))
    }

    fn options() -> HashMap<&'static str, Value<'static>> {
        HashMap::new()
    }

    /// The clipboard's content as `mime`, decoded.
    fn read_selection(&self, mime: &str) -> Result<String, PortalError> {
        let fd: zbus::zvariant::OwnedFd = self
            .clipboard
            .call("SelectionRead", &(&self.session, mime))
            .map_err(|e| PortalError(e.to_string()))?;
        let bytes = transfer::read_to_end(fd.into(), MAX_READ, CLIPBOARD_READ_WITHIN)
            .map_err(|e| PortalError(e.to_string()))?;
        Ok(clipboard::decode(mime, &bytes))
    }
}

impl Drop for DbusPortal {
    /// Closes both sessions and the connection; the watcher then closes its own
    /// connection and ends.
    fn drop(&mut self) {
        if let Some(s) = &self.shortcuts_session {
            close_session(&self.conn, s);
        }
        close_session(&self.conn, &self.session);
        let _ = self.conn.clone().close();
    }
}

impl Portal for DbusPortal {
    fn session_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    fn stop_hotkey_trigger(&self) -> Option<String> {
        lock(&self.hotkey).trigger.clone()
    }

    fn locked(&self) -> Option<bool> {
        self.logind
            .as_ref()?
            .get_property::<bool>("LockedHint")
            .ok()
    }

    fn pointer_motion_absolute(&self, node: u32, x: f64, y: f64) -> Result<(), PortalError> {
        let body = (&self.session, Self::options(), node, x, y);
        self.notify("NotifyPointerMotionAbsolute", &body, false)
    }

    fn pointer_button(&self, button: i32, pressed: bool) -> Result<(), PortalError> {
        let body = (&self.session, Self::options(), button, u32::from(pressed));
        self.notify("NotifyPointerButton", &body, !pressed)
    }

    fn pointer_axis_discrete(&self, axis: u32, steps: i32) -> Result<(), PortalError> {
        let body = (&self.session, Self::options(), axis, steps);
        self.notify("NotifyPointerAxisDiscrete", &body, false)
    }

    fn keyboard_keysym(&self, keysym: u32, pressed: bool) -> Result<(), PortalError> {
        let keysym =
            i32::try_from(keysym).map_err(|_| PortalError("keysym out of range".into()))?;
        let body = (&self.session, Self::options(), keysym, u32::from(pressed));
        self.notify("NotifyKeyboardKeysym", &body, !pressed)
    }

    fn can_capture(&self) -> bool {
        self.capture.is_ok()
    }

    #[cfg(feature = "wayland-capture")]
    fn frame(
        &self,
        node: u32,
        newer: Option<NewerThan>,
    ) -> Result<std::sync::Arc<RawFrame>, PortalError> {
        let capturer = self.capture.as_ref().map_err(|e| PortalError(e.clone()))?;
        capturer.frame(node, newer).map_err(PortalError)
    }

    #[cfg(feature = "wayland-capture")]
    fn frame_seq(&self, node: u32) -> u64 {
        self.capture.as_ref().map_or(0, |c| c.frame_seq(node))
    }

    #[cfg(not(feature = "wayland-capture"))]
    fn frame_seq(&self, _node: u32) -> u64 {
        0
    }

    #[cfg(not(feature = "wayland-capture"))]
    fn frame(
        &self,
        _node: u32,
        _newer: Option<NewerThan>,
    ) -> Result<std::sync::Arc<RawFrame>, PortalError> {
        Err(PortalError(
            "built without the wayland-capture feature".into(),
        ))
    }

    #[cfg(feature = "wayland-capture")]
    fn frame_size(&self, node: u32) -> Option<(u32, u32)> {
        self.capture.as_ref().ok()?.frame_size(node)
    }

    #[cfg(not(feature = "wayland-capture"))]
    fn frame_size(&self, _node: u32) -> Option<(u32, u32)> {
        None
    }

    fn clipboard_enabled(&self) -> bool {
        self.clipboard_enabled
    }

    fn clipboard_text(&self) -> Result<Option<String>, PortalError> {
        let offered = {
            let state = lock(&self.clipboard_state);
            // The session's own text, without asking the portal to read it back to it.
            if state.owner {
                if let Some(text) = &state.text {
                    return Ok(Some(text.clone()));
                }
            }
            state.offered.clone()
        };
        let text = match offered {
            Some(types) => match clipboard::text_type(&types) {
                Some(mime) => Some(self.read_selection(mime)?),
                None => None,
            },
            // Nothing said yet, as when the clipboard was set before the session started:
            // each text type in turn, and an owner refusing them all holds no text.
            None => TEXT_TYPES
                .iter()
                .find_map(|mime| self.read_selection(mime).ok()),
        };
        Ok(text.filter(|t| !t.is_empty()))
    }

    fn set_clipboard_text(&self, text: &str) -> Result<(), ClipboardWriteError> {
        if self.session_closed() {
            return Err(ClipboardWriteError::NotSent(PortalError(
                "the remote desktop session is closed".into(),
            )));
        }
        // Set before the call: the portal may ask for the text as soon as it takes it.
        let previous = lock(&self.clipboard_state).text.replace(text.to_owned());
        let options: HashMap<&str, Value<'_>> =
            HashMap::from([("mime_types", Value::from(TEXT_TYPES.to_vec()))]);
        match self
            .clipboard
            .call_method("SetSelection", &(&self.session, options))
        {
            Ok(_) => {}
            // An error answer: the portal refuses before it passes the call on to the
            // compositor, so the clipboard is as it was.
            Err(e @ (zbus::Error::MethodError(..) | zbus::Error::FDO(_))) => {
                lock(&self.clipboard_state).text = previous;
                return Err(ClipboardWriteError::NotSent(PortalError(e.to_string())));
            }
            // No answer: the portal may still have taken the selection. The text stays,
            // to be served if it asks, and reads go to the portal, as this session may not
            // own it.
            Err(e) => {
                lock(&self.clipboard_state).owner = false;
                return Err(ClipboardWriteError::Unknown(PortalError(e.to_string())));
            }
        }
        let mut state = lock(&self.clipboard_state);
        state.owner = true;
        state.offered = Some(TEXT_TYPES.iter().map(|t| (*t).to_owned()).collect());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_path_follows_the_caller_s_unique_name() {
        assert_eq!(
            request_path(":1.42", "dewee_req_7_0"),
            "/org/freedesktop/portal/desktop/request/1_42/dewee_req_7_0"
        );
    }

    fn owned(v: Value<'_>) -> OwnedValue {
        OwnedValue::try_from(v).unwrap()
    }

    #[test]
    fn the_shared_streams_are_read_from_start_s_results() {
        let stream = |node: u32, position: (i32, i32), size: (i32, i32)| {
            let props: HashMap<&str, Value<'_>> = HashMap::from([
                ("position", Value::from(position)),
                ("size", Value::from(size)),
                ("source_type", Value::from(MONITOR)),
            ]);
            (node, props)
        };
        let list = vec![
            stream(41, (0, 0), (1920, 1080)),
            stream(42, (1920, 0), (1280, 1024)),
            stream(43, (0, 0), (0, 0)),
        ];
        let results: Results = HashMap::from([
            ("streams".to_owned(), owned(Value::from(list))),
            ("devices".to_owned(), owned(Value::from(3u32))),
            ("restore_token".to_owned(), owned(Value::from("t"))),
        ]);
        assert_eq!(
            streams(&results),
            [
                Stream {
                    node: 41,
                    position: (0, 0),
                    size: (1920, 1080)
                },
                Stream {
                    node: 42,
                    position: (1920, 0),
                    size: (1280, 1024)
                },
            ]
        );
        assert_eq!(result::<u32>(&results, "devices"), Some(3));
        assert_eq!(
            result::<String>(&results, "restore_token").as_deref(),
            Some("t")
        );
        assert!(streams(&HashMap::new()).is_empty());
    }

    #[test]
    fn a_session_handle_is_read_as_a_string_or_an_object_path() {
        let path = "/org/freedesktop/portal/desktop/session/1_42/dewee_session_7_0";
        let as_string: Results =
            HashMap::from([("session_handle".to_owned(), owned(Value::from(path)))]);
        let object = ObjectPath::try_from(path).unwrap();
        let as_path: Results =
            HashMap::from([("session_handle".to_owned(), owned(Value::from(object)))]);
        for results in [as_string, as_path] {
            assert_eq!(session_handle(&results).unwrap().as_str(), path);
        }
        assert!(session_handle(&HashMap::new()).is_err());
        let bad: Results = HashMap::from([(
            "session_handle".to_owned(),
            owned(Value::from("not a path")),
        )]);
        assert!(session_handle(&bad).is_err());
    }

    fn shortcut(
        id: &'static str,
        trigger: Option<&'static str>,
    ) -> (&'static str, HashMap<&'static str, Value<'static>>) {
        let mut props = HashMap::from([("description", Value::from("d"))]);
        if let Some(t) = trigger {
            props.insert("trigger_description", Value::from(t));
        }
        (id, props)
    }

    #[test]
    fn the_stop_hotkey_counts_as_bound_only_with_a_trigger() {
        let with = |list: Vec<(&'static str, HashMap<&'static str, Value<'static>>)>| -> Results {
            HashMap::from([("shortcuts".to_owned(), owned(Value::from(list)))])
        };
        let trigger = Some("Ctrl+Alt+Super+.");
        assert_eq!(
            bound_trigger(&with(vec![
                shortcut("other", trigger),
                shortcut(STOP_SHORTCUT_ID, trigger)
            ]))
            .as_deref(),
            trigger
        );
        // Bound with no trigger, or an empty one: it cannot be pressed.
        assert_eq!(
            bound_trigger(&with(vec![shortcut(STOP_SHORTCUT_ID, None)])),
            None
        );
        assert_eq!(
            bound_trigger(&with(vec![shortcut(STOP_SHORTCUT_ID, Some(" "))])),
            None
        );
        assert_eq!(bound_trigger(&with(vec![shortcut("other", trigger)])), None);
        assert_eq!(bound_trigger(&with(Vec::new())), None);
        assert_eq!(bound_trigger(&HashMap::new()), None);
    }

    const REMOTE: &str = "/org/freedesktop/portal/desktop/session/1_7/dewee_session_1_0";
    const KEYS: &str = "/org/freedesktop/portal/desktop/session/1_7/dewee_shortcuts_1_1";
    const ME: &str = ":1.7";

    fn path(p: &str) -> OwnedObjectPath {
        OwnedObjectPath::try_from(p).unwrap()
    }

    /// The portal sends its signals to the connection that created the session, `to`.
    fn activated(to: &str, session: &str, id: &str) -> Message {
        Message::signal(DESKTOP_PATH, GLOBAL_SHORTCUTS, "Activated")
            .unwrap()
            .destination(to.to_owned())
            .unwrap()
            .build(&(path(session), id, 7u64, HashMap::<&str, Value<'_>>::new()))
            .unwrap()
    }

    fn changed(to: &str, session: &str, trigger: Option<&'static str>) -> Message {
        Message::signal(DESKTOP_PATH, GLOBAL_SHORTCUTS, "ShortcutsChanged")
            .unwrap()
            .destination(to.to_owned())
            .unwrap()
            .build(&(path(session), vec![shortcut(STOP_SHORTCUT_ID, trigger)]))
            .unwrap()
    }

    fn closed(to: &str, session: &str) -> Message {
        Message::signal(session, SESSION, "Closed")
            .unwrap()
            .destination(to.to_owned())
            .unwrap()
            .build(&(HashMap::<&str, Value<'_>>::new(),))
            .unwrap()
    }

    #[test]
    fn portal_signals_are_read_for_the_backend_s_own_sessions_only() {
        let (remote, keys) = (path(REMOTE), path(KEYS));
        let read = |m: Message| signal(&m, &remote, Some(&keys));
        assert_eq!(
            read(activated(ME, KEYS, STOP_SHORTCUT_ID)),
            Some(Signal::Stop)
        );
        assert_eq!(read(activated(ME, KEYS, "other")), None);
        assert_eq!(read(activated(ME, REMOTE, STOP_SHORTCUT_ID)), None);
        assert_eq!(
            read(changed(ME, KEYS, Some("Super+Escape"))),
            Some(Signal::Hotkey(Some("Super+Escape".into())))
        );
        assert_eq!(
            read(changed(ME, KEYS, Some(""))),
            Some(Signal::Hotkey(None))
        );
        assert_eq!(read(changed(ME, KEYS, None)), Some(Signal::Hotkey(None)));
        assert_eq!(read(changed(ME, REMOTE, Some("Super+Escape"))), None);
        assert_eq!(read(closed(ME, REMOTE)), Some(Signal::SessionClosed));
        assert_eq!(read(closed(ME, KEYS)), Some(Signal::Hotkey(None)));
        assert_eq!(
            read(closed(ME, "/org/freedesktop/portal/desktop/session/1_7/x")),
            None
        );
        // Without a hotkey session, no hotkey signal is anyone's.
        assert_eq!(
            signal(&activated(ME, KEYS, STOP_SHORTCUT_ID), &remote, None),
            None
        );
    }

    fn owner_changed(session: &str, types: Option<Value<'static>>, ours: bool) -> Message {
        let mut options = HashMap::from([("session_is_owner", Value::from(ours))]);
        if let Some(t) = types {
            options.insert("mime_types", t);
        }
        Message::signal(DESKTOP_PATH, CLIPBOARD, "SelectionOwnerChanged")
            .unwrap()
            .destination(ME)
            .unwrap()
            .build(&(path(session), options))
            .unwrap()
    }

    fn transfer(to: &str, session: &str, mime: &str, serial: u32) -> Message {
        Message::signal(DESKTOP_PATH, CLIPBOARD, "SelectionTransfer")
            .unwrap()
            .destination(to.to_owned())
            .unwrap()
            .build(&(path(session), mime, serial))
            .unwrap()
    }

    #[test]
    fn clipboard_signals_are_read_for_the_remote_desktop_session_only() {
        let remote = path(REMOTE);
        let read = |m: Message| signal(&m, &remote, None);
        let types = || vec!["UTF8_STRING".to_owned(), "text/html".to_owned()];
        // A list, or the list in a one-field struct: both are read.
        assert_eq!(
            read(owner_changed(REMOTE, Some(Value::from(types())), false)),
            Some(Signal::ClipboardOwner {
                types: Some(types()),
                ours: false
            })
        );
        assert_eq!(
            read(owner_changed(REMOTE, Some(Value::from((types(),))), true)),
            Some(Signal::ClipboardOwner {
                types: Some(types()),
                ours: true
            })
        );
        assert_eq!(
            read(owner_changed(REMOTE, None, false)),
            Some(Signal::ClipboardOwner {
                types: None,
                ours: false
            })
        );
        assert_eq!(read(owner_changed(KEYS, None, false)), None);
        assert_eq!(
            read(transfer(ME, REMOTE, "text/plain", 9)),
            Some(Signal::ClipboardTransfer {
                mime: "text/plain".into(),
                serial: 9
            })
        );
        assert_eq!(read(transfer(ME, KEYS, "text/plain", 9)), None);
    }

    /// Held by each test that plays the portal: they take its name on the same bus, and
    /// one taking it from another would leave that one's signals unread.
    static PORTAL_NAME: Mutex<()> = Mutex::new(());

    /// The threads of this process whose name starts with `prefix`.
    fn threads(prefix: &str) -> usize {
        std::fs::read_dir("/proc/self/task")
            .unwrap()
            .filter_map(|t| std::fs::read_to_string(t.ok()?.path().join("comm")).ok())
            .filter(|name| name.starts_with(prefix))
            .count()
    }

    fn eventually(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !done() {
            assert!(std::time::Instant::now() < deadline, "never: {what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Plays the portal on a private session bus: run it with
    /// `dbus-run-session -- cargo test -p dewee-provider-linux --lib -- --ignored`.
    #[test]
    #[ignore = "needs a private session bus: run under dbus-run-session"]
    fn the_watcher_follows_the_portal_and_leaves_nothing_behind_when_dropped() {
        let _name = lock(&PORTAL_NAME);
        let portal = Connection::session().unwrap();
        // Fails on a desktop session, where the real portal owns the name.
        portal.request_name(DESKTOP).unwrap();
        let dbus = zbus::blocking::fdo::DBusProxy::new(&portal).unwrap();
        let emit = |m: Message| portal.send(&m).unwrap();
        let before = (threads("dewee-"), threads("zbus"));
        for _ in 0..20 {
            let closed_flag = Arc::new(AtomicBool::new(false));
            let hotkey = Arc::new(Mutex::new(HotkeyState::default()));
            let (tx, rx) = mpsc::channel();
            let owner = Connection::session().unwrap();
            let me = owner.unique_name().unwrap().to_string();
            let watcher = watch(
                owner,
                path(REMOTE),
                Some(path(KEYS)),
                Arc::clone(&closed_flag),
                Arc::clone(&hotkey),
                Arc::default(),
                move || {
                    let _ = tx.send(());
                },
            )
            .unwrap();
            let name = watcher.conn.unique_name().unwrap().to_owned();
            emit(changed(&me, KEYS, Some("Super+Escape")));
            eventually("the trigger is read", || {
                lock(&hotkey).trigger.as_deref() == Some("Super+Escape")
            });
            emit(activated(&me, KEYS, STOP_SHORTCUT_ID));
            rx.recv_timeout(Duration::from_secs(5)).unwrap();
            emit(changed(&me, KEYS, None));
            eventually("the lost trigger is seen", || {
                lock(&hotkey).trigger.is_none()
            });
            emit(closed(&me, REMOTE));
            eventually("the closed session is seen", || {
                closed_flag.load(Ordering::SeqCst)
            });
            let (dropped, done) = mpsc::channel();
            std::thread::spawn(move || {
                drop(watcher);
                let _ = dropped.send(());
            });
            done.recv_timeout(Duration::from_secs(5))
                .expect("dropping the watcher ends its thread");
            assert!(!dbus.name_has_owner(name.as_ref().into()).unwrap());
        }
        // At most as many as before: threads another test left may end meanwhile.
        eventually("every thread ended", || {
            threads("dewee-") <= before.0 && threads("zbus") <= before.1
        });
        portal.release_name(DESKTOP).unwrap();
    }

    /// Plays the portal's side of two pastes on a private session bus: run it with
    /// `dbus-run-session -- cargo test -p dewee-provider-linux --lib -- --ignored`.
    #[test]
    #[ignore = "needs a private session bus: run under dbus-run-session"]
    fn a_paste_of_this_session_s_text_is_written_and_reported_done() {
        use std::io::Read as _;
        use std::os::unix::net::UnixStream;
        let _name = lock(&PORTAL_NAME);
        let portal = Connection::session().unwrap();
        // Fails on a desktop session, where the real portal owns the name.
        portal.request_name(DESKTOP).unwrap();
        let mut calls = MessageIterator::from(&portal);
        let owner = Connection::session().unwrap();
        let me = owner.unique_name().unwrap().to_string();
        let text = "Dewee é €";
        let state = Arc::new(Mutex::new(ClipboardState {
            text: Some(text.into()),
            ..ClipboardState::default()
        }));
        let watcher = watch(
            owner,
            path(REMOTE),
            None,
            Arc::default(),
            Arc::default(),
            Arc::clone(&state),
            || {},
        )
        .unwrap();
        // The next clipboard call the backend makes, answered with `reply`.
        let mut next_call = |reply: &mut dyn FnMut(&Message)| -> (String, Message) {
            loop {
                let m = calls.next().unwrap().unwrap();
                let header = m.header();
                if header.message_type() == zbus::message::Type::MethodCall
                    && header.interface().map(|i| i.as_str()) == Some(CLIPBOARD)
                {
                    let member = header.member().unwrap().to_string();
                    reply(&m);
                    return (member, m);
                }
            }
        };

        // A paste as UTF-8: the text arrives, its end closed, before the portal hears done.
        portal
            .send(&transfer(&me, REMOTE, "UTF8_STRING", 7))
            .unwrap();
        let (ours, theirs) = UnixStream::pair().unwrap();
        let mut theirs = Some(theirs);
        let (member, m) = next_call(&mut |m| {
            let fd = zbus::zvariant::Fd::from(std::os::fd::OwnedFd::from(theirs.take().unwrap()));
            portal.reply(&m.header(), &(fd,)).unwrap();
        });
        assert_eq!(member, "SelectionWrite");
        let (s, serial) = m.body().deserialize::<(OwnedObjectPath, u32)>().unwrap();
        assert_eq!((s.as_str(), serial), (REMOTE, 7));
        ours.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut got = String::new();
        (&ours).read_to_string(&mut got).unwrap();
        assert_eq!(got, text);
        let (member, m) = next_call(&mut |m| portal.reply(&m.header(), &()).unwrap());
        assert_eq!(member, "SelectionWriteDone");
        let (_, serial, done) = m
            .body()
            .deserialize::<(OwnedObjectPath, u32, bool)>()
            .unwrap();
        assert_eq!((serial, done), (7, true));

        // A paste as a type that is not text: refused at once, with nothing written.
        portal.send(&transfer(&me, REMOTE, "image/png", 8)).unwrap();
        let (member, m) = next_call(&mut |m| portal.reply(&m.header(), &()).unwrap());
        assert_eq!(member, "SelectionWriteDone");
        let (_, serial, done) = m
            .body()
            .deserialize::<(OwnedObjectPath, u32, bool)>()
            .unwrap();
        assert_eq!((serial, done), (8, false));
        drop(watcher);
        portal.release_name(DESKTOP).unwrap();
    }

    #[test]
    fn tokens_are_unique_and_valid_path_elements() {
        let (a, b) = (token("req"), token("req"));
        assert_ne!(a, b);
        assert!(a.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'));
    }
}
