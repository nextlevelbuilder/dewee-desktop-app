//! The parity run of the Linux self-test (`DEWEE_SELFTEST_PARITY=1`, X11 only): every
//! action of the desktop table on windows this run opens itself, through the control
//! session, and the stop hotkey pressed during typing and dragging, idle and with every
//! core busy.
//!
//! Pointer and key events are read back by an x11rb window of this process ([`Pad`]),
//! which records each one; text and the clipboard go to and come from a GTK 3 window in a
//! process of its own, so a real toolkit reads the key map and the selection. It replaces
//! the clipboard's contents.

use crate::common::{
    ms, same_text, trials, Load, Outcome, Report, Rng, StopRun, CJK, EMOJI, SAMPLES,
    VIETNAMESE_NFC, VIETNAMESE_NFD,
};
use crate::linux::{describe, grant, hostname, policy, Runner, ON};
use crate::picture::Picture;
use crate::revoke::{self, Action, Desk, Rig, Scenario as Revoked};
use dewee_desktop_control::{
    ActionOutput, AppId, AppInfo, CaptureTransform, Clock, ControlSession, DisplayInfo, OsPoint,
    ProviderError, RunError, TakeoverSupport, WindowInfo,
};
use dewee_device_broker::{GrantStore, LaneState, StopLane};
use dewee_device_protocol::{FailureCode, ResourceRef};
use dewee_provider_linux::x11::X11System;
use dewee_provider_linux::{
    Backend, CaptureRequest, FocusBus, GrabOwner, Hit, InputEvent, KeyboardFocus, Keysym,
    LinuxProvider, OwnProcesses, SessionKind,
};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, ExitCode, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use x11rb::connection::Connection;
use x11rb::protocol::randr::{ConnectionExt as _, MonitorInfo};
use x11rb::protocol::xproto::{
    AtomEnum, ConfigureWindowAux, ConnectionExt as _, CreateWindowAux, EventMask, GrabMode,
    GrabStatus, PropMode, Window, WindowClass, BUTTON_RELEASE_EVENT, KEY_PRESS_EVENT,
    KEY_RELEASE_EVENT,
};
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;
use x11rb::{COPY_DEPTH_FROM_PARENT, CURRENT_TIME};

const RESOURCE: &str = "desktop:this-machine";
const DESK_GRANT: &str = "selftest-desk";
const CLIP_GRANT: &str = "selftest-clip";
const DESK_ACTIONS: &[&str] = &[
    "displays.list",
    "screen.capture",
    "apps.list",
    "windows.list",
    "observe.wait",
    "pointer.move",
    "pointer.click",
    "pointer.drag",
    "pointer.scroll",
    "keyboard.type",
    "keyboard.key",
    "apps.open",
    "apps.focus",
    "windows.focus",
];
const CLIP_ACTIONS: &[&str] = &["clipboard.read", "clipboard.write"];

const PAD_TITLE: &str = "Dewee selftest: b\u{1ea3}ng v\u{1ebd}";
const GTK_TITLE: &str = "Dewee selftest: so\u{1ea1}n th\u{1ea3}o";
const GTK_FIXTURE: &str = include_str!("gtk-fixture.py");
/// The desktop entry `apps.open` launches, written under `XDG_DATA_HOME` for this run.
const OPEN_APP: &str = "dewee-selftest-open";

/// X modifier and button bits of an event's state.
const SHIFT: u16 = 1;
const CONTROL: u16 = 1 << 2;
const BUTTON1: u16 = 1 << 8;
const ANY_BUTTON: u16 = 0b1_1111 << 8;

// ---------------------------------------------------------------- the recording window

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum What {
    KeyPress,
    KeyRelease,
    Press,
    Release,
    Motion,
}

#[derive(Debug, Clone, Copy)]
struct PadEvent {
    what: What,
    /// The key code or button.
    detail: u8,
    state: u16,
    /// On the root window.
    x: i16,
    y: i16,
    /// The server's time, ms.
    time: u32,
    /// The key's unshifted keysym when the event arrived.
    keysym: u32,
}

/// A window of this process that records every key, button and motion event it gets.
struct Pad {
    conn: Arc<RustConnection>,
    window: Window,
    got: Arc<Mutex<Vec<PadEvent>>>,
}

fn keymap(conn: &RustConnection) -> Option<(u8, usize, Vec<u32>)> {
    let setup = conn.setup();
    let (min, max) = (setup.min_keycode, setup.max_keycode);
    let map = conn
        .get_keyboard_mapping(min, max - min + 1)
        .ok()?
        .reply()
        .ok()?;
    Some((min, usize::from(map.keysyms_per_keycode), map.keysyms))
}

impl Pad {
    fn open(x: i16, y: i16) -> Result<Self, String> {
        let text = |e: &dyn std::fmt::Display| e.to_string();
        let (conn, screen) = x11rb::connect(None).map_err(|e| text(&e))?;
        let s = &conn.setup().roots[screen];
        let window = conn.generate_id().map_err(|e| text(&e))?;
        let aux = CreateWindowAux::new()
            .background_pixel(s.white_pixel)
            .event_mask(
                EventMask::KEY_PRESS
                    | EventMask::KEY_RELEASE
                    | EventMask::BUTTON_PRESS
                    | EventMask::BUTTON_RELEASE
                    | EventMask::POINTER_MOTION,
            );
        conn.create_window(
            COPY_DEPTH_FROM_PARENT,
            window,
            s.root,
            x,
            y,
            400,
            300,
            0,
            WindowClass::INPUT_OUTPUT,
            0,
            &aux,
        )
        .map_err(|e| text(&e))?;
        let atom = |name: &[u8]| -> Result<u32, String> {
            Ok(conn
                .intern_atom(false, name)
                .map_err(|e| text(&e))?
                .reply()
                .map_err(|e| text(&e))?
                .atom)
        };
        let set = |prop: u32, ty: u32, v: &[u8]| {
            conn.change_property8(PropMode::REPLACE, window, prop, ty, v)
                .map(|_| ())
                .map_err(|e| text(&e))
        };
        let string = u32::from(AtomEnum::STRING);
        set(
            atom(b"_NET_WM_NAME")?,
            atom(b"UTF8_STRING")?,
            PAD_TITLE.as_bytes(),
        )?;
        set(
            u32::from(AtomEnum::WM_CLASS),
            string,
            b"dewee-selftest\0Dewee-selftest\0",
        )?;
        set(
            u32::from(AtomEnum::WM_CLIENT_MACHINE),
            string,
            hostname().as_bytes(),
        )?;
        conn.change_property32(
            PropMode::REPLACE,
            window,
            atom(b"_NET_WM_PID")?,
            AtomEnum::CARDINAL,
            &[std::process::id()],
        )
        .map_err(|e| text(&e))?;
        conn.map_window(window).map_err(|e| text(&e))?;
        conn.flush().map_err(|e| text(&e))?;
        let conn = Arc::new(conn);
        let got = Arc::new(Mutex::new(Vec::new()));
        let (c, g) = (Arc::clone(&conn), Arc::clone(&got));
        std::thread::spawn(move || {
            let mut map = keymap(&c);
            while let Ok(event) = c.wait_for_event() {
                let sym = |code: u8| {
                    map.as_ref()
                        .and_then(|(min, per, syms)| {
                            syms.get(usize::from(code.checked_sub(*min)?) * per)
                        })
                        .copied()
                        .unwrap_or(0)
                };
                let record = |what, detail, state: u16, x, y, time, keysym| PadEvent {
                    what,
                    detail,
                    state,
                    x,
                    y,
                    time,
                    keysym,
                };
                let record = match event {
                    Event::KeyPress(e) => record(
                        What::KeyPress,
                        e.detail,
                        e.state.into(),
                        e.root_x,
                        e.root_y,
                        e.time,
                        sym(e.detail),
                    ),
                    Event::KeyRelease(e) => record(
                        What::KeyRelease,
                        e.detail,
                        e.state.into(),
                        e.root_x,
                        e.root_y,
                        e.time,
                        sym(e.detail),
                    ),
                    Event::ButtonPress(e) => record(
                        What::Press,
                        e.detail,
                        e.state.into(),
                        e.root_x,
                        e.root_y,
                        e.time,
                        0,
                    ),
                    Event::ButtonRelease(e) => record(
                        What::Release,
                        e.detail,
                        e.state.into(),
                        e.root_x,
                        e.root_y,
                        e.time,
                        0,
                    ),
                    Event::MotionNotify(e) => record(
                        What::Motion,
                        0,
                        e.state.into(),
                        e.root_x,
                        e.root_y,
                        e.time,
                        0,
                    ),
                    Event::MappingNotify(_) => {
                        map = keymap(&c);
                        continue;
                    }
                    _ => continue,
                };
                if let Ok(mut g) = g.lock() {
                    g.push(record);
                }
            }
        });
        std::thread::sleep(Duration::from_millis(400));
        Ok(Self { conn, window, got })
    }

    fn take(&self) -> Vec<PadEvent> {
        self.got
            .lock()
            .map(|mut g| std::mem::take(&mut *g))
            .unwrap_or_default()
    }

    /// The events so far, after giving them time to arrive.
    fn settled(&self) -> Vec<PadEvent> {
        std::thread::sleep(Duration::from_millis(250));
        self.take()
    }
}

impl Drop for Pad {
    fn drop(&mut self) {
        let _ = self.conn.destroy_window(self.window);
        let _ = self.conn.flush();
    }
}

// ---------------------------------------------------------------- the GTK window

struct Gtk {
    child: Child,
    input: Option<ChildStdin>,
    answers: mpsc::Receiver<String>,
}

impl Gtk {
    fn open(x: i32, y: i32) -> Result<Self, String> {
        let python = std::env::var("DEWEE_SELFTEST_PYTHON").unwrap_or_else(|_| "python3".into());
        let mut child = Command::new(python)
            .args(["-I", "-c", GTK_FIXTURE, GTK_TITLE])
            .args([x.to_string(), y.to_string()])
            .env("GTK_IM_MODULE", "gtk-im-context-simple")
            .env("NO_AT_BRIDGE", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|e| format!("python3 could not start: {e}"))?;
        let out = child.stdout.take().ok_or("no child output")?;
        let (tx, answers) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        let input = child.stdin.take();
        let gtk = Self {
            child,
            input,
            answers,
        };
        gtk.answer()
            .map_err(|e| format!("the GTK window did not open (python3-gi, GTK 3): {e}"))?;
        std::thread::sleep(Duration::from_millis(500));
        Ok(gtk)
    }

    fn answer(&self) -> Result<Value, String> {
        let line = self
            .answers
            .recv_timeout(Duration::from_secs(15))
            .map_err(|e| format!("no answer from the GTK window: {e}"))?;
        serde_json::from_str(&line).map_err(|e| e.to_string())
    }

    fn ask(&mut self, request: Value) -> Result<Value, String> {
        let input = self.input.as_mut().ok_or("closed")?;
        writeln!(input, "{request}").map_err(|e| e.to_string())?;
        input.flush().map_err(|e| e.to_string())?;
        self.answer()
    }

    fn text(&mut self, cmd: &str) -> Result<String, String> {
        let answer = self.ask(json!({ "cmd": cmd }))?;
        answer["text"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| format!("no text in {answer}"))
    }
}

impl Drop for Gtk {
    fn drop(&mut self) {
        drop(self.input.take());
        std::thread::sleep(Duration::from_millis(100));
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

// ---------------------------------------------------------------- the tapped backend

/// Which posted event tells the presser that the action is under way.
#[derive(Clone, Copy)]
enum Underway {
    Typing,
    Dragging,
}

#[derive(Default)]
struct Log {
    /// When each event that is not a release was posted.
    sent: Vec<Instant>,
    signal: Option<(Underway, mpsc::Sender<()>)>,
}

/// The real X11 backend, noting when each event is posted.
struct Tap {
    inner: X11System,
    log: Arc<Mutex<Log>>,
}

impl Backend for Tap {
    fn session(&self) -> SessionKind {
        self.inner.session()
    }
    fn stop_hotkey_active(&self) -> bool {
        self.inner.stop_hotkey_active()
    }
    fn takeover_support(&self) -> TakeoverSupport {
        self.inner.takeover_support()
    }
    fn capture_granted(&self) -> bool {
        self.inner.capture_granted()
    }
    fn input_granted(&self) -> bool {
        self.inner.input_granted()
    }
    fn screen_locked(&self) -> bool {
        self.inner.screen_locked()
    }
    fn keyboard_grabbed(&self) -> bool {
        self.inner.keyboard_grabbed()
    }
    fn pointer_grabbed(&self) -> bool {
        self.inner.pointer_grabbed()
    }
    fn grab_owner(&self) -> Option<GrabOwner> {
        self.inner.grab_owner()
    }
    fn permission_prompt_on_screen(&self) -> bool {
        self.inner.permission_prompt_on_screen()
    }
    fn displays(&self) -> Vec<DisplayInfo> {
        self.inner.displays()
    }
    fn windows(&self) -> Vec<WindowInfo> {
        self.inner.windows()
    }
    fn drawn_apps(&self) -> Option<Vec<AppId>> {
        self.inner.drawn_apps()
    }
    fn window_at(&self, at: OsPoint) -> Hit {
        self.inner.window_at(at)
    }
    fn focus_bus(&self) -> FocusBus {
        self.inner.focus_bus()
    }
    fn keyboard_focus(&self) -> Option<KeyboardFocus> {
        self.inner.keyboard_focus()
    }
    fn apps(&self) -> Vec<AppInfo> {
        self.inner.apps()
    }
    fn cursor(&self) -> Option<OsPoint> {
        self.inner.cursor()
    }
    fn seconds_since_human_input(&self) -> Option<f64> {
        self.inner.seconds_since_human_input()
    }
    fn capture(&mut self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError> {
        self.inner.capture(request)
    }
    fn key_grabbed_elsewhere(&self, key: Keysym, held: &[Keysym]) -> bool {
        self.inner.key_grabbed_elsewhere(key, held)
    }
    fn post(&mut self, event: &InputEvent) -> Result<(), ProviderError> {
        let release = matches!(
            event,
            InputEvent::KeyUp { .. } | InputEvent::ButtonUp { .. }
        );
        let at = Instant::now();
        let result = self.inner.post(event);
        if let Ok(mut log) = self.log.lock() {
            if !release {
                log.sent.push(at);
            }
            let underway = matches!(
                (&log.signal, event),
                (Some((Underway::Typing, _)), InputEvent::Char { .. })
                    | (Some((Underway::Dragging, _)), InputEvent::ButtonDown { .. })
            );
            if underway {
                if let Some((_, tx)) = log.signal.take() {
                    let _ = tx.send(());
                }
            }
        }
        result
    }
    fn ready_to_press(&mut self) -> bool {
        self.inner.ready_to_press()
    }
    fn ready_to_type(&mut self, c: char) -> Result<bool, ProviderError> {
        self.inner.ready_to_type(c)
    }
    fn typing_unconfirmed(&mut self) -> bool {
        self.inner.typing_unconfirmed()
    }
    fn clipboard_text(&self) -> Result<Option<String>, ProviderError> {
        self.inner.clipboard_text()
    }
    fn set_clipboard_text(&mut self, text: &str) -> Result<(), ProviderError> {
        self.inner.set_clipboard_text(text)
    }
    fn open_app(&mut self, app: &dewee_desktop_control::AppId) -> Result<(), ProviderError> {
        self.inner.open_app(app)
    }
    fn activate_app(&mut self, app: &dewee_desktop_control::AppId) -> Result<(), ProviderError> {
        self.inner.activate_app(app)
    }
    fn raise_window(&mut self, window: &WindowInfo) -> Result<(), ProviderError> {
        self.inner.raise_window(window)
    }
    fn sleep_ms(&mut self, ms: u64) {
        self.inner.sleep_ms(ms);
    }
}

// ---------------------------------------------------------------- a control session

/// A control session with its own lane, grants and stop hotkey. A stopped device lane
/// never reopens, so each stop trial opens a new one.
struct Session {
    run: Runner<Tap>,
    lane: Arc<StopLane>,
    log: Arc<Mutex<Log>>,
    /// When the hotkey's press had stopped the lane.
    stopped_at: Arc<Mutex<Option<Instant>>>,
}

impl Session {
    fn open() -> Result<Self, String> {
        let mut store = GrantStore::new();
        let lane = Arc::clone(store.device_lane());
        let stopped_at = Arc::new(Mutex::new(None));
        let (hotkey_lane, at) = (Arc::clone(&lane), Arc::clone(&stopped_at));
        let system = X11System::connect(move || {
            // The time is locked before the lane stops: a reader that sees the lane stopped
            // waits here for the time instead of finding none.
            if let Ok(mut at) = at.lock() {
                hotkey_lane.stop();
                at.get_or_insert_with(Instant::now);
            }
        })
        .map_err(|e| e.to_string())?;
        if let Some(problem) = system.hotkey_problem() {
            return Err(problem);
        }
        let log = Arc::new(Mutex::new(Log::default()));
        let tap = Tap {
            inner: system,
            log: Arc::clone(&log),
        };
        let provider = LinuxProvider::new(tap)
            .own_processes(OwnProcesses::new(&[]))
            .interrupt_on(Arc::clone(&lane));
        let clock = Clock::system();
        let resource = ResourceRef::new(RESOURCE).map_err(|e| format!("{e:?}"))?;
        let consents = store.consent_window().ok_or("no consent window")?;
        for (id, actions) in [(DESK_GRANT, DESK_ACTIONS), (CLIP_GRANT, CLIP_ACTIONS)] {
            grant(
                &mut store,
                &consents,
                id,
                actions,
                &resource,
                clock.now_ms(),
            )?;
        }
        let run = Runner {
            session: ControlSession::new(provider, ON),
            store,
            policy: policy(),
            clock,
            resource,
            target: "screen".into(),
            grant: DESK_GRANT,
            sent: 0,
        };
        // The start of the input watch counts as the person's input, and the first input
        // is refused `busy` until they have been still for a second.
        std::thread::sleep(Duration::from_millis(1_050));
        Ok(Self {
            run,
            lane,
            log,
            stopped_at,
        })
    }

    fn on(&mut self, target: &str) -> &mut Runner<Tap> {
        self.run.target = target.to_owned();
        &mut self.run
    }

    fn act(&mut self, target: &str, action: &str, args: Value) -> Result<ActionOutput, String> {
        self.on(target)
            .run(action, args)
            .map_err(|e| format!("{action} {}", describe(e)))
    }

    fn clip(&mut self, action: &str, args: Value) -> Result<ActionOutput, String> {
        self.run.grant = CLIP_GRANT;
        let out = self.act("screen", action, args);
        self.run.grant = DESK_GRANT;
        out
    }

    fn windows(&mut self) -> Result<Vec<WindowInfo>, String> {
        match self.act("screen", "windows.list", json!({}))? {
            ActionOutput::Windows(w) => Ok(w),
            other => Err(format!("unexpected {other:?}")),
        }
    }

    fn window(&mut self, title: &str) -> Result<WindowInfo, String> {
        let windows = self.windows()?;
        let titles: Vec<&str> = windows.iter().map(|w| w.title.as_str()).collect();
        let found = windows.iter().find(|w| w.title == title).cloned();
        found.ok_or_else(|| format!("no window titled {title:?} among {titles:?}"))
    }

    /// Focuses `window` and waits until it has the focus. `windows.focus` only asks the
    /// window manager: one still working off earlier key map changes moves the focus
    /// later, and until then typing into `window` is refused `target_unavailable`.
    fn focus(&mut self, window: &WindowInfo) -> Result<(), String> {
        let id = window.id.as_str().to_owned();
        self.act(
            &format!("window:{id}"),
            "windows.focus",
            json!({ "window_id": id }),
        )?;
        let asked = Instant::now();
        while !self
            .windows()?
            .iter()
            .any(|w| w.id == window.id && w.focused)
        {
            if asked.elapsed() >= STARTS_WITHIN {
                return Err(format!("{:?} never got the focus", window.title));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        std::thread::sleep(Duration::from_millis(300));
        Ok(())
    }

    /// A new PNG capture as `args` ask: its id, its pixels and how they map to the screen.
    fn picture(
        &mut self,
        target: &str,
        mut args: Value,
    ) -> Result<(String, Picture, CaptureTransform), String> {
        args["format"] = json!("png");
        match self.act(target, "screen.capture", args)? {
            ActionOutput::Capture { capture_id, frame } => Ok((
                capture_id.as_str().to_owned(),
                Picture::decode(&frame.data)?,
                frame.transform,
            )),
            other => Err(format!("unexpected {other:?}")),
        }
    }

    /// Clicks pixel `(x, y)` of capture `capture`, and returns where the pad saw the press.
    fn click_in(
        &mut self,
        pad: &Pad,
        target: &str,
        capture: &str,
        (x, y): (i64, i64),
    ) -> Result<(i64, i64), String> {
        pad.take();
        self.act(
            target,
            "pointer.click",
            json!({ "capture_id": capture, "x": x, "y": y, "button": "left", "count": 1,
                    "modifiers": [] }),
        )?;
        let got = pad.settled();
        got.iter()
            .find(|e| e.what == What::Press && e.detail == 1)
            .map(at)
            .ok_or_else(|| format!("no press: {}", summary(&got)))
    }

    /// A new capture of `window`: its id.
    fn capture(&mut self, window: &WindowInfo) -> Result<String, String> {
        let id = window.id.as_str();
        let target = format!("window:{id}");
        match self.act(
            &target,
            "screen.capture",
            json!({ "target": "window", "window_id": id }),
        )? {
            ActionOutput::Capture { capture_id, .. } => Ok(capture_id.as_str().to_owned()),
            other => Err(format!("unexpected {other:?}")),
        }
    }
}

fn target(window: &WindowInfo) -> String {
    format!("window:{}", window.id.as_str())
}

// ---------------------------------------------------------------- the parity steps

/// The root coordinates of point `(x, y)` of `window`'s capture, at one pixel per point.
fn root(window: &WindowInfo, x: i64, y: i64) -> (i64, i64) {
    (window.bounds.x + x, window.bounds.y + y)
}

fn at(event: &PadEvent) -> (i64, i64) {
    (i64::from(event.x), i64::from(event.y))
}

fn summary(events: &[PadEvent]) -> String {
    let shown: Vec<String> = events
        .iter()
        .filter(|e| e.what != What::Motion)
        .take(24)
        .map(|e| {
            format!(
                "{:?} {} state {:#x} at ({}, {})",
                e.what, e.detail, e.state, e.x, e.y
            )
        })
        .collect();
    format!("[{}]", shown.join("; "))
}

/// Clicks of `button`, `count` times, at (60, 70) of the pad.
fn click(
    s: &mut Session,
    pad: &Pad,
    window: &WindowInfo,
    button: &str,
    count: u8,
    modifiers: &[&str],
) -> Result<Vec<PadEvent>, String> {
    let capture = s.capture(window)?;
    pad.take();
    s.act(
        &target(window),
        "pointer.click",
        json!({ "capture_id": capture, "x": 60, "y": 70, "button": button, "count": count,
                "modifiers": modifiers }),
    )?;
    Ok(pad.settled())
}

fn pointer_steps(report: &mut Report, s: &mut Session, pad: &Pad, window: &WindowInfo) {
    let want = root(window, 60, 70);
    let moved = s.capture(window).and_then(|capture| {
        pad.take();
        s.act(
            &target(window),
            "pointer.move",
            json!({ "capture_id": capture, "x": 30, "y": 40 }),
        )?;
        let got = pad.settled();
        let want = root(window, 30, 40);
        got.iter()
            .any(|e| e.what == What::Motion && at(e) == want)
            .then(|| format!("motion at {want:?}"))
            .ok_or_else(|| format!("no motion at {want:?}: {} events", got.len()))
    });
    report.check("pointer.move", moved);

    for (name, button, number) in [
        ("left", "left", 1u8),
        ("right", "right", 3),
        ("middle", "middle", 2),
    ] {
        let result = click(s, pad, window, button, 1, &[]).and_then(|got| {
            let presses: Vec<_> = got.iter().filter(|e| e.what == What::Press).collect();
            let releases = got.iter().filter(|e| e.what == What::Release).count();
            match presses.as_slice() {
                [p] if p.detail == number && at(p) == want && releases == 1 => {
                    Ok(format!("button {number} pressed and released at {want:?}"))
                }
                _ => Err(format!("got {}", summary(&got))),
            }
        });
        report.check(format!("pointer.click {name}"), result);
    }

    let double = click(s, pad, window, "left", 2, &[]).and_then(|got| {
        let presses: Vec<_> = got.iter().filter(|e| e.what == What::Press).collect();
        let releases = got.iter().filter(|e| e.what == What::Release).count();
        match presses.as_slice() {
            [a, b] if a.detail == 1 && b.detail == 1 && at(a) == at(b) && releases == 2 => {
                let gap = b.time.wrapping_sub(a.time);
                (gap <= 400)
                    .then(|| format!("two presses {gap} ms apart at {want:?}"))
                    .ok_or_else(|| format!("{gap} ms apart: no double click"))
            }
            _ => Err(format!("got {}", summary(&got))),
        }
    });
    report.check("pointer.click double", double);

    let shifted = click(s, pad, window, "left", 1, &["shift"]).and_then(|got| {
        got.iter()
            .any(|e| e.what == What::Press && e.detail == 1 && e.state & SHIFT != 0)
            .then(|| "the press arrived with Shift held".to_owned())
            .ok_or_else(|| format!("got {}", summary(&got)))
    });
    report.check("pointer.click with shift", shifted);

    let drag = s.capture(window).and_then(|capture| {
        pad.take();
        s.act(
            &target(window),
            "pointer.drag",
            json!({ "capture_id": capture, "from": { "x": 20, "y": 30 },
                    "to": { "x": 320, "y": 230 }, "button": "left" }),
        )?;
        let got = pad.settled();
        let (from, to) = (root(window, 20, 30), root(window, 320, 230));
        let pressed = got
            .iter()
            .position(|e| e.what == What::Press && e.detail == 1 && at(e) == from);
        let released = got
            .iter()
            .position(|e| e.what == What::Release && e.detail == 1 && at(e) == to);
        match (pressed, released) {
            (Some(p), Some(r)) if p < r => {
                let held = got[p..r]
                    .iter()
                    .filter(|e| e.what == What::Motion && e.state & BUTTON1 != 0)
                    .count();
                (held >= 5)
                    .then(|| format!("{from:?} to {to:?} with {held} moves while held"))
                    .ok_or_else(|| format!("only {held} moves with the button held"))
            }
            _ => Err(format!(
                "no press at {from:?} and release at {to:?}: {}",
                summary(&got)
            )),
        }
    });
    report.check("pointer.drag", drag);

    for (name, dx, dy, button, steps) in [
        ("down", 0, 3, 5u8, 3usize),
        ("up", 0, -2, 4, 2),
        ("right", 2, 0, 7, 2),
        ("left", -1, 0, 6, 1),
    ] {
        let result = s.capture(window).and_then(|capture| {
            pad.take();
            s.act(
                &target(window),
                "pointer.scroll",
                json!({ "capture_id": capture, "x": 60, "y": 70, "dx": dx, "dy": dy }),
            )?;
            let got = pad.settled();
            let presses: Vec<_> = got.iter().filter(|e| e.what == What::Press).collect();
            (presses.len() == steps && presses.iter().all(|e| e.detail == button))
                .then(|| format!("{steps} steps of button {button}"))
                .ok_or_else(|| format!("got {}", summary(&got)))
        });
        report.check(format!("pointer.scroll {name}"), result);
    }
}

fn key_steps(report: &mut Report, s: &mut Session, pad: &Pad, window: &WindowInfo) {
    let combos: [(&[&str], u32, u16); 10] = [
        (&["ctrl", "a"], 0x61, CONTROL),
        (&["cmd", "c"], 0x63, CONTROL),
        (&["ctrl", "shift", "t"], 0x74, CONTROL | SHIFT),
        (&["shift", "tab"], 0xff09, SHIFT),
        (&["enter"], 0xff0d, 0),
        (&["escape"], 0xff1b, 0),
        (&["left"], 0xff51, 0),
        (&["pagedown"], 0xff56, 0),
        (&["delete"], 0xffff, 0),
        (&["f5"], 0xffc2, 0),
    ];
    let mut failed = Vec::new();
    for (keys, keysym, state) in combos {
        pad.take();
        if let Err(e) = s.act(&target(window), "keyboard.key", json!({ "keys": keys })) {
            failed.push(format!("{keys:?}: {e}"));
            continue;
        }
        let got = pad.settled();
        let hit = got.iter().any(|e| {
            e.what == What::KeyPress && e.keysym == keysym && e.state & (SHIFT | CONTROL) == state
        });
        let released = got.iter().filter(|e| e.what == What::KeyPress).count()
            == got.iter().filter(|e| e.what == What::KeyRelease).count();
        if !hit || !released {
            let keys_got: Vec<_> = got
                .iter()
                .filter(|e| e.what == What::KeyPress)
                .map(|e| format!("{:#x}/{:#x}", e.keysym, e.state))
                .collect();
            failed.push(format!(
                "{keys:?}: got {keys_got:?}, all released: {released}"
            ));
        }
    }
    report.check(
        "keyboard.key combinations",
        if failed.is_empty() {
            Ok("10 combinations arrived with their modifiers and were released".into())
        } else {
            Err(failed.join("; "))
        },
    );
}

/// Types `text` into the GTK window and reads back what it holds. With `busy_ms`, the
/// window handles no event for that long from just before the typing starts.
fn type_into(
    s: &mut Session,
    gtk: &mut Gtk,
    window: &WindowInfo,
    text: &str,
    busy_ms: u64,
) -> Result<String, String> {
    gtk.ask(json!({ "cmd": "clear" }))?;
    s.focus(window)?;
    if busy_ms > 0 {
        gtk.ask(json!({ "cmd": "busy", "ms": busy_ms }))?;
        std::thread::sleep(Duration::from_millis(100));
    }
    let started = Instant::now();
    s.act(&target(window), "keyboard.type", json!({ "text": text }))?;
    let took = started.elapsed().as_millis();
    std::thread::sleep(Duration::from_millis(500 + busy_ms));
    let got = gtk.text("text")?;
    same_text(text, &got)?;
    Ok(format!(
        "{} characters exactly, in {took} ms",
        text.chars().count()
    ))
}

fn typing_steps(report: &mut Report, s: &mut Session, gtk: &mut Gtk, window: &WindowInfo) {
    let mixed = format!(
        "ASCII ~!@#$%^&*()_+ {{}}|:\"<>?\n\t{VIETNAMESE_NFC}\n{VIETNAMESE_NFD}\n{EMOJI} {CJK}"
    );
    for (name, text) in SAMPLES
        .into_iter()
        .chain([("mixed, three lines", mixed.as_str())])
    {
        let result = type_into(s, gtk, window, text, 0);
        report.check(format!("keyboard.type into GTK: {name}"), result);
    }
    // An app that reads its events late. ASCII is on the layout's keys; other characters
    // are typed on a spare key code whose mapping the provider changes for each one.
    for (name, text) in [
        ("ASCII", "plain text on the layout's own keys"),
        ("Vietnamese NFC", VIETNAMESE_NFC),
    ] {
        let result = type_into(s, gtk, window, text, 2_500);
        report.check(format!("keyboard.type into a busy app: {name}"), result);
    }
    // More characters than the layout leaves spare key codes for, so codes are reused,
    // which has to wait for the app.
    let result = type_into(s, gtk, window, &mixed, 2_500);
    report.check(
        "keyboard.type into a busy app: more characters than spare keys",
        result,
    );
    let text = format!("{VIETNAMESE_NFD} {EMOJI}");
    let loaded = Load::start().and_then(|load| {
        let mut wrong = Vec::new();
        for n in 1..=3 {
            if let Err(e) = type_into(s, gtk, window, &text, 0) {
                wrong.push(format!("run {n}: {e}"));
            }
        }
        if wrong.is_empty() {
            Ok(format!(
                "3 runs exactly, with {} processes burning CPU",
                load.processes()
            ))
        } else {
            Err(wrong.join("; "))
        }
    });
    report.check("keyboard.type into GTK under load: NFD and emoji", loaded);
}

/// Typing into a window that answers no `_NET_WM_PING`, so nothing says whether it read
/// what was typed: more characters than the layout leaves spare key codes for must still
/// arrive, and the outcome is reported unknown.
/// Another client changes the key map over and over, which keeps a window manager busy;
/// a click right after must still be released by the time the action returns.
fn busy_manager_step(report: &mut Report, s: &mut Session, pad: &Pad, window: &WindowInfo) {
    let result = Presser::open().and_then(|presser| {
        s.focus(window)?;
        presser.churn_key_map(100)?;
        click(s, pad, window, "left", 1, &[]).and_then(|got| {
            let held = presser.held()?;
            let releases = got.iter().filter(|e| e.what == What::Release).count();
            if held.1 != 0 || releases != 1 {
                return Err(format!(
                    "button mask {:#x} after the action; got {}",
                    held.1,
                    summary(&got)
                ));
            }
            Ok("after 100 key map changes, released when the action returned".to_owned())
        })
    });
    report.check("pointer.click while the window manager is busy", result);
}

fn silent_window_step(report: &mut Report, s: &mut Session, pad: &Pad, window: &WindowInfo) {
    let text: String = ('\u{4e00}'..).take(40).collect();
    let result = s.focus(window).and_then(|()| {
        pad.take();
        let outcome = s
            .on(&target(window))
            .run("keyboard.type", json!({ "text": text }));
        let got: String = pad
            .settled()
            .iter()
            .filter(|e| e.what == What::KeyPress)
            .filter_map(|e| char::from_u32(e.keysym.checked_sub(0x0100_0000)?))
            .collect();
        // What the action answered tells a refusal from characters that went astray.
        same_text(&text, &got).map_err(|e| {
            let gave = outcome
                .as_ref()
                .map(|_| "success")
                .map_err(|e| describe(*e));
            format!("{e}; the action gave {gave:?}")
        })?;
        match outcome {
            Err(RunError::OutcomeUnknown) => {
                Ok("40 characters arrived, reported as an unknown outcome".to_owned())
            }
            other => Err(format!(
                "all arrived, but the outcome was {:?}",
                other.map(|_| "success").map_err(describe)
            )),
        }
    });
    report.check("keyboard.type into a window that answers no ping", result);
}

fn clipboard_steps(report: &mut Report, s: &mut Session, gtk: &mut Gtk, window: &WindowInfo) {
    let text = format!("{VIETNAMESE_NFC}\n{VIETNAMESE_NFD}\n{EMOJI}\t{CJK}");
    let read = |s: &mut Session| match s.clip("clipboard.read", json!({}))? {
        ActionOutput::Text(t) => Ok(t),
        other => Err(format!("unexpected {other:?}")),
    };

    let own = s
        .clip("clipboard.write", json!({ "text": text }))
        .and_then(|_| read(s))
        .and_then(|got| same_text(&text, &got))
        .map(|()| "written and read back exactly".to_owned());
    report.check("clipboard.write then read", own);

    let other = gtk
        .text("paste_read")
        .and_then(|got| same_text(&text, &got))
        .map(|()| "another process read exactly what was written".to_owned());
    report.check("clipboard.write read by the GTK process", other);

    let pasted = gtk
        .ask(json!({ "cmd": "clear" }))
        .and_then(|_| s.focus(window))
        .and_then(|()| {
            s.act(
                &target(window),
                "keyboard.key",
                json!({ "keys": ["ctrl", "v"] }),
            )
        })
        .and_then(|_| {
            std::thread::sleep(Duration::from_millis(500));
            gtk.text("text")
        })
        .and_then(|got| same_text(&text, &got))
        .map(|()| "Ctrl+V put exactly the text in the GTK text view".to_owned());
    report.check("clipboard.write then keyboard.key ctrl+v", pasted);

    let theirs = format!("t\u{1eeb} \u{1ee9}ng d\u{1ee5}ng kh\u{e1}c {VIETNAMESE_NFD} {EMOJI}");
    let copied = gtk
        .ask(json!({ "cmd": "copy", "text": theirs }))
        .and_then(|_| {
            std::thread::sleep(Duration::from_millis(200));
            read(s)
        })
        .and_then(|got| same_text(&theirs, &got))
        .map(|()| "read exactly what the GTK process copied".to_owned());
    report.check("clipboard.read from the GTK process", copied);

    // The contract's limit, 16,384 characters, both ways.
    let long: String = "\u{1ec7}\u{1f600}ab".chars().cycle().take(16_384).collect();
    let big = s
        .clip("clipboard.write", json!({ "text": long }))
        .and_then(|_| gtk.text("paste_read"))
        .and_then(|got| same_text(&long, &got))
        .and_then(|()| gtk.ask(json!({ "cmd": "copy", "text": long })))
        .and_then(|_| {
            std::thread::sleep(Duration::from_millis(200));
            read(s)
        })
        .and_then(|got| same_text(&long, &got))
        .map(|()| "16,384 characters both ways".to_owned());
    report.check("clipboard at the size limit", big);
}

fn app_steps(report: &mut Report, s: &mut Session, pad: &WindowInfo, gtk: &WindowInfo) {
    let displays = s
        .act("screen", "displays.list", json!({}))
        .and_then(|out| match out {
            ActionOutput::Displays(d) if !d.is_empty() => Ok(d
                .iter()
                .map(|d| format!("{}x{}", d.bounds.width, d.bounds.height))
                .collect::<Vec<_>>()
                .join(", ")),
            other => Err(format!("unexpected {other:?}")),
        });
    report.check("displays.list", displays);

    let apps = |s: &mut Session| match s.act("screen", "apps.list", json!({}))? {
        ActionOutput::Apps(a) => Ok(a),
        other => Err(format!("unexpected {other:?}")),
    };
    let listed = apps(s).and_then(|list| {
        let has = |w: &WindowInfo| list.iter().any(|a| a.id == w.app);
        let ids: Vec<_> = list.iter().map(|a| a.id.as_str()).collect();
        (has(pad) && has(gtk))
            .then(|| format!("both apps listed: {ids:?}"))
            .ok_or_else(|| format!("missing {} or {} in {ids:?}", pad.app, gtk.app))
    });
    report.check("apps.list", listed);

    let of_app = s
        .act(
            "screen",
            "windows.list",
            json!({ "app_id": gtk.app.as_str() }),
        )
        .and_then(|out| match out {
            ActionOutput::Windows(w) if w.len() == 1 && w[0].title == GTK_TITLE => Ok(format!(
                "one window titled {GTK_TITLE:?}, bounds {:?}",
                w[0].bounds
            )),
            other => Err(format!("unexpected {other:?}")),
        });
    report.check("windows.list of one app, Vietnamese title", of_app);

    let focused = |s: &mut Session| -> Result<Vec<String>, String> {
        Ok(s.windows()?
            .into_iter()
            .filter(|w| w.focused)
            .map(|w| w.title)
            .collect())
    };
    let switched = [pad, gtk, pad].iter().try_for_each(|w| {
        s.focus(w)?;
        let now = focused(s)?;
        (now == [w.title.clone()])
            .then_some(())
            .ok_or_else(|| format!("focused {:?}, windows.list says {now:?}", w.title))
    });
    report.check(
        "windows.focus switches windows",
        switched.map(|()| "pad, GTK, pad: each reported focused".into()),
    );

    let by_app = [gtk, pad].iter().try_for_each(|w| {
        s.act("screen", "apps.focus", json!({ "app_id": w.app.as_str() }))?;
        std::thread::sleep(Duration::from_millis(300));
        let now = focused(s)?;
        (now == [w.title.clone()])
            .then_some(())
            .ok_or_else(|| format!("after apps.focus {}, focused {now:?}", w.app))
    });
    report.check(
        "apps.focus switches apps",
        by_app.map(|()| "GTK app, then the pad's".into()),
    );

    let marker = std::env::var("XDG_DATA_HOME")
        .map(|d| std::path::Path::new(&d).join("opened"))
        .map_err(|e| e.to_string());
    let opened = marker.and_then(|marker| {
        s.act("screen", "apps.open", json!({ "app_id": OPEN_APP }))?;
        let deadline = Instant::now() + Duration::from_secs(10);
        while !marker.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        marker
            .exists()
            .then(|| "the desktop entry's command ran".to_owned())
            .ok_or_else(|| "the desktop entry's command did not run within 10 s".to_owned())
    });
    report.check("apps.open", opened);
}

// ---------------------------------------------------------------- stop latency

/// Presses the stop hotkey through XTest, ready before it is needed.
struct Presser {
    conn: RustConnection,
    root: Window,
    codes: [u8; 4],
    shift: u8,
}

impl Presser {
    fn open() -> Result<Self, String> {
        let (conn, screen) = x11rb::connect(None).map_err(|e| e.to_string())?;
        let root = conn.setup().roots[screen].root;
        let (min, per, syms) = keymap(&conn).ok_or("no key map")?;
        let code = |ks: u32| {
            syms.chunks(per.max(1))
                .position(|s| s.contains(&ks))
                .and_then(|i| u8::try_from(usize::from(min) + i).ok())
                .ok_or(format!("no key for keysym {ks:#x}"))
        };
        let codes = [code(0xffe3)?, code(0xffe9)?, code(0xffeb)?, code(0x2e)?];
        let shift = code(0xffe1)?;
        Ok(Self {
            conn,
            root,
            codes,
            shift,
        })
    }

    /// Changes the key map `times` times, on a key code the layout leaves unused, and
    /// leaves it unused.
    fn churn_key_map(&self, times: usize) -> Result<(), String> {
        let (min, per, syms) = keymap(&self.conn).ok_or("no key map")?;
        let code = syms
            .chunks(per.max(1))
            .position(|s| s.iter().all(|k| *k == 0))
            .and_then(|i| u8::try_from(usize::from(min) + i).ok())
            .ok_or("no unused key code")?;
        for n in 0..times {
            // Even the count: the last change takes the keysym off again.
            let ks = if n % 2 == 0 { 0x0100_00e9 } else { 0 };
            self.conn
                .change_keyboard_mapping(1, code, per as u8, &vec![ks; per])
                .map_err(|e| e.to_string())?;
        }
        self.sync()
    }

    fn fake(&self, kind: u8, code: u8) -> Result<(), String> {
        self.conn
            .xtest_fake_input(kind, code, CURRENT_TIME, self.root, 0, 0, 0)
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    fn press(&self) -> Result<(), String> {
        for k in self.codes {
            self.fake(KEY_PRESS_EVENT, k)?;
        }
        for k in self.codes.iter().rev() {
            self.fake(KEY_RELEASE_EVENT, *k)?;
        }
        self.sync()
    }

    /// The modifier state and the keys the server holds down now.
    fn seen(&self) -> Result<String, String> {
        let (keys, _) = self.held()?;
        let pointer = self
            .conn
            .query_pointer(self.root)
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| e.to_string())?;
        Ok(format!(
            "modifier state {:#x}, key codes down {keys:?}",
            u16::from(pointer.mask)
        ))
    }

    fn sync(&self) -> Result<(), String> {
        self.conn.flush().map_err(|e| e.to_string())?;
        self.conn
            .get_input_focus()
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Whether another client holds the pointer, or has it frozen.
    fn pointer_grab(&self) -> Result<String, String> {
        let status = self
            .conn
            .grab_pointer(
                false,
                self.root,
                EventMask::NO_EVENT,
                GrabMode::ASYNC,
                GrabMode::ASYNC,
                x11rb::NONE,
                x11rb::NONE,
                x11rb::CURRENT_TIME,
            )
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| e.to_string())?
            .status;
        self.conn
            .ungrab_pointer(x11rb::CURRENT_TIME)
            .map_err(|e| e.to_string())?;
        self.sync()?;
        Ok(format!("grab by another client: {status:?}"))
    }

    /// Waits up to `limit` for every button to be up; says how long it took.
    fn release_wait(&self, limit: Duration) -> Result<String, String> {
        let from = Instant::now();
        while from.elapsed() < limit {
            if self.held()?.1 == 0 {
                return Ok(format!("released {} ms later", from.elapsed().as_millis()));
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        Ok(format!("still held {} s later", limit.as_secs()))
    }

    /// The keys and buttons the server holds down now.
    fn held(&self) -> Result<(Vec<usize>, u16), String> {
        let keys = self
            .conn
            .query_keymap()
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| e.to_string())?
            .keys;
        let down = (0..256)
            .filter(|k| keys[k / 8] & (1 << (k % 8)) != 0)
            .collect();
        let pointer = self
            .conn
            .query_pointer(self.root)
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| e.to_string())?;
        Ok((down, u16::from(pointer.mask) & ANY_BUTTON))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Scenario {
    TypingAscii,
    TypingVietnamese,
    Dragging,
}

impl Scenario {
    fn name(self) -> &'static str {
        match self {
            Self::TypingAscii => "typing ASCII",
            Self::TypingVietnamese => "typing Vietnamese NFD",
            Self::Dragging => "dragging",
        }
    }
}

/// How long a busy window manager is given: for a trial's action to send its first event,
/// and for a window to get the focus. Longer than the 30 s the provider waits for one
/// before a button goes down: under load, one still working off the key map changes of
/// the typing trials gets to the first drag late.
const STARTS_WITHIN: Duration = Duration::from_secs(45);

/// One trial: a new session, the action started, the hotkey pressed at a random moment
/// while it runs. Adds to `run`, or says what was wrong.
fn stop_trial(
    scenario: Scenario,
    pad: &Pad,
    presser: &Arc<Presser>,
    rng: &mut Rng,
    run: &mut StopRun,
) -> Result<(), String> {
    let mut s = Session::open()?;
    let window = s.window(PAD_TITLE)?;
    s.focus(&window)?;
    let (action, args, underway, delay) = match scenario {
        Scenario::TypingAscii => (
            "keyboard.type",
            json!({ "text": "dewee stop ".repeat(900) }),
            Underway::Typing,
            rng.between(10, 500),
        ),
        Scenario::TypingVietnamese => (
            "keyboard.type",
            json!({ "text": format!("{VIETNAMESE_NFD} ").repeat(20) }),
            Underway::Typing,
            rng.between(10, 800),
        ),
        Scenario::Dragging => {
            let capture = s.capture(&window)?;
            (
                "pointer.drag",
                json!({ "capture_id": capture, "from": { "x": 20, "y": 30 },
                        "to": { "x": 380, "y": 280 }, "button": "left" }),
                Underway::Dragging,
                rng.between(0, 40),
            )
        }
    };
    pad.take();
    let (tx, rx) = mpsc::channel();
    if let Ok(mut log) = s.log.lock() {
        log.signal = Some((underway, tx));
    }
    let hotkey = Arc::clone(presser);
    let pressing = std::thread::spawn(move || -> Result<(Instant, String), String> {
        rx.recv_timeout(STARTS_WITHIN)
            .map_err(|e| format!("the action never started: {e}"))?;
        std::thread::sleep(Duration::from_millis(delay));
        let before = hotkey.seen()?;
        let at = Instant::now();
        hotkey.press()?;
        Ok((at, before))
    });
    let result = s.on(&target(&window)).run(action, args);
    let returned = Instant::now();
    // Drops the sender of an action that ended without ever starting.
    if let Ok(mut log) = s.log.lock() {
        log.signal = None;
    }
    let pressed = pressing
        .join()
        .map_err(|_| "the presser panicked".to_owned())?;
    let (pressed, before) = match (pressed, &result) {
        (Ok(at), _) => at,
        (Err(e), r) => {
            let focused: Vec<String> = s
                .windows()?
                .into_iter()
                .filter(|w| w.focused)
                .map(|w| w.title)
                .collect();
            return Err(format!(
                "{e}; the action gave {:?}; focused window then {focused:?}, {}",
                r.as_ref().map_err(|e| describe(*e)),
                presser.seen()?
            ));
        }
    };
    // The watch for the person's input can pause the lane on the hotkey's own keys before
    // the hotkey's stop lands, so wait for the stop itself.
    let deadline = Instant::now() + Duration::from_secs(2);
    while s.lane.state() != LaneState::Stopped && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(1));
    }
    if s.lane.state() != LaneState::Stopped {
        run.trials += 1;
        run.missed.push(format!(
            "[{before} just before it; the action ended {:.0} ms after it with {}]",
            ms(pressed, returned),
            result
                .as_ref()
                .map_or_else(|e| describe(*e), |_| "success".into())
        ));
        return Ok(());
    }
    let events = pad.settled();
    let held = presser.held()?;
    if !held.0.is_empty() || held.1 != 0 {
        // Whether it is late or never, and whether something froze the pointer: a release
        // waits behind a window manager's grab until that manager lets the events go.
        let grab = presser.pointer_grab()?;
        let wait = presser.release_wait(Duration::from_secs(20))?;
        let later = format!("{wait}, {}; pointer {grab}", presser.seen()?);
        let posted = s.log.lock().map_or(0, |log| log.sent.len());
        // Let go of the button, so it does not decide the trials that follow.
        if held.1 != 0 {
            presser.fake(BUTTON_RELEASE_EVENT, 1)?;
            presser.sync()?;
        }
        return Err(format!(
            "still held after the stop: key codes {:?}, button mask {:#x}; {later}; \
             {posted} events posted; the action gave {:?}; the window saw {}",
            held.0,
            held.1,
            result.as_ref().map(|_| "success").map_err(|e| describe(*e)),
            summary(&events)
        ));
    }
    if scenario == Scenario::Dragging {
        let count = |what| {
            events
                .iter()
                .filter(|e| e.what == what && e.detail == 1)
                .count()
        };
        if count(What::Press) != count(What::Release) {
            return Err(format!("button not released: {}", summary(&events)));
        }
    }
    run.trials += 1;
    match result {
        Ok(_) => run.finished_first += 1,
        Err(RunError::Refused(FailureCode::Stopped) | RunError::OutcomeUnknown) => {
            let next = s
                .on(&target(&window))
                .run("keyboard.key", json!({ "keys": ["a"] }));
            if !matches!(next, Err(RunError::Refused(FailureCode::Stopped))) {
                return Err(format!(
                    "the next command was not refused as stopped: {:?}",
                    next.map_err(describe)
                ));
            }
            let stopped = s
                .stopped_at
                .lock()
                .ok()
                .and_then(|at| *at)
                .ok_or("the lane stopped without the hotkey")?;
            let last = s.log.lock().ok().and_then(|l| l.sent.iter().max().copied());
            run.to_lane.push(ms(pressed, stopped));
            run.to_return.push(ms(pressed, returned));
            run.to_last_input
                .push(last.map_or(0.0, |last| ms(pressed, last)));
        }
        Err(e) => return Err(format!("ended with {}", describe(e))),
    }
    Ok(())
}

/// The hotkey pressed while Shift is down, as it is while the agent types a capital or a
/// shifted symbol, or Shift-clicks.
fn stop_with_shift_down(presser: &Presser) -> Result<String, String> {
    let s = Session::open()?;
    presser.fake(KEY_PRESS_EVENT, presser.shift)?;
    presser.sync()?;
    let pressed = presser.press();
    let deadline = Instant::now() + Duration::from_secs(1);
    while s.lane.state() != LaneState::Stopped && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    let stopped = s.lane.state() == LaneState::Stopped;
    presser.fake(KEY_RELEASE_EVENT, presser.shift)?;
    presser.sync()?;
    pressed?;
    stopped
        .then(|| "the lane stopped".to_owned())
        .ok_or_else(|| "Ctrl+Alt+Super+Period did nothing while Shift was down".to_owned())
}

/// The hotkey pressed while another client holds the keyboard, as an open menu does, and as
/// the provider itself does for an instant before each character it types.
fn stop_with_keyboard_grabbed(presser: &Presser) -> Result<String, String> {
    let s = Session::open()?;
    let status = presser
        .conn
        .grab_keyboard(
            false,
            presser.root,
            CURRENT_TIME,
            GrabMode::ASYNC,
            GrabMode::ASYNC,
        )
        .map_err(|e| e.to_string())?
        .reply()
        .map_err(|e| e.to_string())?
        .status;
    if status != GrabStatus::SUCCESS {
        return Err(format!("the keyboard could not be grabbed: {status:?}"));
    }
    let pressed = presser.press();
    let deadline = Instant::now() + Duration::from_secs(1);
    while s.lane.state() != LaneState::Stopped && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    let stopped = s.lane.state() == LaneState::Stopped;
    presser
        .conn
        .ungrab_keyboard(CURRENT_TIME)
        .map_err(|e| e.to_string())?;
    presser.sync()?;
    pressed?;
    stopped
        .then(|| "the lane stopped".to_owned())
        .ok_or_else(|| {
            "Ctrl+Alt+Super+Period did nothing while another client held the keyboard".to_owned()
        })
}

fn stop_steps(report: &mut Report, pad: &Pad) {
    let presser = match Presser::open() {
        Ok(p) => Arc::new(p),
        Err(e) => return report.check("stop latency", Err(e)),
    };
    report.check(
        "stop hotkey while Shift is down",
        stop_with_shift_down(&presser),
    );
    report.check(
        "stop hotkey while the keyboard is grabbed",
        stop_with_keyboard_grabbed(&presser),
    );
    let before = keymap(&presser.conn);
    let mut rng = Rng::new();
    for loaded in [false, true] {
        let load = if loaded { Some(Load::start()) } else { None };
        let load_name = match &load {
            None => "idle".to_owned(),
            Some(Ok(l)) => format!("{} CPU burners", l.processes()),
            Some(Err(e)) => {
                report.check("stop latency under load", Err(e.clone()));
                continue;
            }
        };
        for scenario in [
            Scenario::TypingAscii,
            Scenario::TypingVietnamese,
            Scenario::Dragging,
        ] {
            let mut run = StopRun {
                scenario: scenario.name().into(),
                load: load_name.clone(),
                ..Default::default()
            };
            let mut wrong = Vec::new();
            for trial in 1..=trials() {
                if let Err(e) = stop_trial(scenario, pad, &presser, &mut rng, &mut run) {
                    wrong.push(format!("trial {trial}: {e}"));
                    if wrong.len() == 5 {
                        break;
                    }
                }
            }
            if !wrong.is_empty() {
                report.check(
                    format!(
                        "stop while {} ({load_name}): held input and refusals",
                        run.scenario
                    ),
                    Err(wrong.join("; ")),
                );
            }
            report.stop_run(run);
        }
    }
    let same = keymap(&presser.conn) == before;
    report.check(
        "key map restored after stopped Unicode typing",
        if same {
            Ok("the server's key map is as before the trials".into())
        } else {
            Err("a key code stayed remapped".into())
        },
    );
}

// ---------------------------------------------------------------- regions and monitors

/// `Ok` when `got` is `want`.
fn same<T: PartialEq + std::fmt::Debug>(what: &str, got: T, want: T) -> Result<(), String> {
    (got == want)
        .then_some(())
        .ok_or_else(|| format!("{what}: {got:?}, expected {want:?}"))
}

/// A capture cropped to a region shows that part of the whole, and its pixels act where
/// they show.
fn region_steps(
    report: &mut Report,
    s: &mut Session,
    pad: &Pad,
    pad_window: &WindowInfo,
    gtk_window: &WindowInfo,
) {
    // Across the recording window's corner, so the part has more than one colour.
    let across = s
        .focus(pad_window)
        .and_then(|()| s.picture("screen", json!({ "target": "screen" })))
        .and_then(|(_, whole, _)| {
            let (x, y) = (pad_window.bounds.x - 20, pad_window.bounds.y - 20);
            let (_, part, transform) = s.picture(
                "screen",
                json!({ "target": "screen",
                        "region": { "x": x, "y": y, "width": 120, "height": 80 } }),
            )?;
            same("size", (part.width, part.height), (120, 80))?;
            same(
                "origin",
                (transform.origin_x as i64, transform.origin_y as i64),
                (x, y),
            )?;
            let at = |v: i64| u32::try_from(v).map_err(|e| e.to_string());
            whole.holds(&part, at(x)?, at(y)?)
        });
    report.check("screen.capture: a region of the screen", across);

    let id = gtk_window.id.as_str();
    let of_window = json!({ "target": "window", "window_id": id });
    let within = s
        .focus(gtk_window)
        .and_then(|()| s.picture(&target(gtk_window), of_window.clone()))
        .and_then(|(_, whole, _)| {
            let mut args = of_window.clone();
            args["region"] = json!({ "x": 0, "y": 0, "width": 200, "height": 120 });
            let (_, part, transform) = s.picture(&target(gtk_window), args)?;
            same("size", (part.width, part.height), (200, 120))?;
            same(
                "origin",
                (transform.origin_x as i64, transform.origin_y as i64),
                (gtk_window.bounds.x, gtk_window.bounds.y),
            )?;
            whole.holds(&part, 0, 0)
        });
    report.check("screen.capture: a region of a window", within);

    let of_pad = json!({ "target": "window", "window_id": pad_window.id.as_str(),
                         "region": { "x": 100, "y": 80, "width": 150, "height": 90 } });
    let clicked = s
        .focus(pad_window)
        .and_then(|()| s.picture(&target(pad_window), of_pad))
        .and_then(|(capture, _, _)| {
            let got = s.click_in(pad, &target(pad_window), &capture, (5, 6))?;
            same("the press", got, root(pad_window, 105, 86))?;
            Ok(format!("(5, 6) of the region pressed at {got:?}"))
        });
    report.check("pointer.click in a region capture", clicked);

    let outside = s.on(&target(pad_window)).run(
        "screen.capture",
        json!({ "target": "window", "window_id": pad_window.id.as_str(),
                "region": { "x": 390, "y": 0, "width": 20, "height": 20 } }),
    );
    report.check(
        "screen.capture: a region outside the window",
        match outside {
            Err(RunError::Refused(code @ FailureCode::TargetUnavailable)) => {
                Ok(format!("refused {}", code.as_str()))
            }
            other => Err(format!("{:?}", other.map_err(describe))),
        },
    );
}

/// The display split into two monitors, side by side, the right one lower and shorter; put
/// back when dropped.
struct TwoMonitors {
    conn: RustConnection,
    root: Window,
    names: [u32; 2],
    /// The width of each, and the right one's top and height.
    width: u16,
    top: u16,
    height: u16,
}

impl TwoMonitors {
    fn split() -> Result<Self, String> {
        let text = |e: &dyn std::fmt::Display| e.to_string();
        let (conn, screen) = x11rb::connect(None).map_err(|e| text(&e))?;
        let s = &conn.setup().roots[screen];
        let root = s.root;
        let (width, full) = (s.width_in_pixels / 2, s.height_in_pixels);
        let (top, height) = (full / 8, full * 3 / 4);
        let output = conn
            .randr_get_screen_resources_current(root)
            .map_err(|e| text(&e))?
            .reply()
            .map_err(|e| text(&e))?
            .outputs
            .first()
            .copied()
            .ok_or("the display has no output")?;
        let name = |n: &str| -> Result<u32, String> {
            Ok(conn
                .intern_atom(false, n.as_bytes())
                .map_err(|e| text(&e))?
                .reply()
                .map_err(|e| text(&e))?
                .atom)
        };
        let names = [name("dewee-left")?, name("dewee-right")?];
        let monitors = Self {
            conn,
            root,
            names,
            width,
            top,
            height,
        };
        // The left one takes over the output, so the whole screen stops being a monitor.
        for (name, x, y, height, outputs) in [
            (names[0], 0, 0, full, vec![output]),
            (names[1], width, top, height, Vec::new()),
        ] {
            let info = MonitorInfo {
                name,
                primary: x == 0,
                automatic: false,
                x: i16::try_from(x).map_err(|e| text(&e))?,
                y: i16::try_from(y).map_err(|e| text(&e))?,
                width,
                height,
                width_in_millimeters: u32::from(width) / 4,
                height_in_millimeters: u32::from(height) / 4,
                outputs,
            };
            monitors
                .conn
                .randr_set_monitor(root, info)
                .map_err(|e| text(&e))?
                .check()
                .map_err(|e| text(&e))?;
        }
        Ok(monitors)
    }
}

impl Drop for TwoMonitors {
    fn drop(&mut self) {
        for name in self.names {
            let _ = self.conn.randr_delete_monitor(self.root, name);
        }
        let _ = self.conn.flush();
    }
}

/// Two monitors: each is listed where it is, a window is told to be on its own, and a
/// capture of either or of both maps to the right place.
fn monitor_checks(
    report: &mut Report,
    s: &mut Session,
    pad: &Pad,
    two: &TwoMonitors,
) -> Result<(), String> {
    let (width, top, height) = (
        i64::from(two.width),
        i64::from(two.top),
        i64::from(two.height),
    );
    let displays = match s.act("screen", "displays.list", json!({}))? {
        ActionOutput::Displays(d) => d,
        other => return Err(format!("unexpected {other:?}")),
    };
    let shown: Vec<(i64, i64, u32, u32)> = displays
        .iter()
        .map(|d| (d.bounds.x, d.bounds.y, d.bounds.width, d.bounds.height))
        .collect();
    let right = displays.iter().find(|d| d.bounds.x == width);
    let right = right.ok_or_else(|| format!("no monitor at x {width}: {shown:?}"))?;
    report.check(
        "monitors: displays.list",
        same("monitors", displays.len(), 2)
            .and_then(|()| {
                same(
                    "the right one",
                    (right.bounds.y, right.bounds.width, right.bounds.height),
                    (top, u32::from(two.width), u32::from(two.height)),
                )
            })
            .map(|()| format!("{shown:?}")),
    );

    // The recording window, wholly on the right monitor.
    let place = ConfigureWindowAux::new()
        .x(i32::from(two.width) + 60)
        .y(i32::from(two.top) + 80);
    pad.conn
        .configure_window(pad.window, &place)
        .map_err(|e| e.to_string())?;
    pad.conn.flush().map_err(|e| e.to_string())?;
    std::thread::sleep(Duration::from_millis(500));
    let window = s.window(PAD_TITLE)?;
    report.check(
        "monitors: windows.list names the window's monitor",
        same("monitor", &window.display, &right.id)
            .map(|()| format!("on {} at {:?}", right.id.as_str(), window.bounds)),
    );
    s.focus(&window)?;

    let point = root(&window, 60, 70);
    let display = right.id.as_str();
    let on_display =
        s.picture("screen", json!({ "target": "screen" }))
            .and_then(|(_, whole, _)| {
                let target = format!("display:{display}");
                let (capture, part, transform) = s.picture(
                    &target,
                    json!({ "target": "display", "display_id": display }),
                )?;
                same(
                    "size",
                    (i64::from(part.width), i64::from(part.height)),
                    (width, height),
                )?;
                same(
                    "origin",
                    (transform.origin_x as i64, transform.origin_y as i64),
                    (width, top),
                )?;
                let at = |v: i64| u32::try_from(v).map_err(|e| e.to_string());
                let pixels = whole.holds(&part, at(width)?, at(top)?)?;
                let got = s.click_in(pad, &target, &capture, (point.0 - width, point.1 - top))?;
                same("the press", got, point)?;
                Ok(format!("{pixels}; a click in it pressed at {got:?}"))
            });
    report.check("monitors: a capture of the right one", on_display);

    let on_screen = s.picture("screen", json!({ "target": "screen" })).and_then(
        |(capture, whole, transform)| {
            same(
                "origin",
                (transform.origin_x as i64, transform.origin_y as i64),
                (0, 0),
            )?;
            same("width", i64::from(whole.width), 2 * width)?;
            let got = s.click_in(pad, "screen", &capture, point)?;
            same("the press", got, point)?;
            Ok(format!("a click in it pressed at {got:?}"))
        },
    );
    report.check("monitors: a capture of the whole screen", on_screen);

    let of_window = s.capture(&window).and_then(|capture| {
        let got = s.click_in(pad, &target(&window), &capture, (60, 70))?;
        same("the press", got, point)?;
        Ok(format!("a click in it pressed at {got:?}"))
    });
    report.check(
        "monitors: a capture of a window on the right one",
        of_window,
    );
    Ok(())
}

fn monitor_steps(report: &mut Report, s: &mut Session, pad: &Pad, before: &WindowInfo) {
    if std::env::var("DEWEE_SELFTEST_MONITORS").as_deref() != Ok("1") {
        report.step(
            "monitors",
            Outcome::Skip("DEWEE_SELFTEST_MONITORS is not set".into()),
        );
        return;
    }
    let result = TwoMonitors::split().and_then(|two| monitor_checks(report, s, pad, &two));
    if let Err(e) = result {
        report.check("monitors", Err(e));
    }
    // Back where the other steps expect it.
    let place = ConfigureWindowAux::new()
        .x(i32::try_from(before.bounds.x).unwrap_or(60))
        .y(i32::try_from(before.bounds.y).unwrap_or(80));
    let _ = pad.conn.configure_window(pad.window, &place);
    let _ = pad.conn.flush();
}

// ---------------------------------------------------------------- revoke under load

/// The recording window and the tapped provider's log, as the revoke run uses them.
struct RevokeDesk {
    pad: Pad,
    presser: Presser,
    log: Arc<Mutex<Log>>,
    window: String,
}

impl Desk for RevokeDesk {
    fn prepare(&mut self, rig: &mut Rig, scenario: Revoked) -> Result<Action, String> {
        let target = format!("window:{}", self.window);
        rig.run(
            &target,
            "windows.focus",
            json!({ "window_id": self.window }),
        )?;
        let (name, args, within_ms) = if scenario == Revoked::Dragging {
            let capture = rig.run(
                &target,
                "screen.capture",
                json!({ "target": "window", "window_id": self.window }),
            )?;
            (
                "pointer.drag",
                json!({ "capture_id": capture["capture_id"], "from": { "x": 20, "y": 30 },
                        "to": { "x": 380, "y": 280 }, "button": "left" }),
                40,
            )
        } else {
            ("keyboard.type", json!({ "text": scenario.text() }), 500)
        };
        self.pad.take();
        Ok(Action {
            target,
            name,
            args,
            within_ms,
        })
    }

    fn arm(&mut self, scenario: Revoked) -> mpsc::Receiver<()> {
        let underway = match scenario {
            Revoked::Dragging => Underway::Dragging,
            _ => Underway::Typing,
        };
        let (tx, rx) = mpsc::channel();
        if let Ok(mut log) = self.log.lock() {
            log.sent.clear();
            log.signal = Some((underway, tx));
        }
        rx
    }

    fn last_sent(&self) -> Option<Instant> {
        self.log
            .lock()
            .ok()
            .and_then(|l| l.sent.iter().max().copied())
    }

    fn released(&mut self, scenario: Revoked) -> Result<(), String> {
        let events = self.pad.settled();
        let held = self.presser.held()?;
        if !held.0.is_empty() || held.1 != 0 {
            return Err(format!(
                "still held: key codes {:?}, button mask {:#x}",
                held.0, held.1
            ));
        }
        let count = |what| {
            events
                .iter()
                .filter(|e| e.what == what && e.detail == 1)
                .count()
        };
        if scenario == Revoked::Dragging && count(What::Press) != count(What::Release) {
            return Err(format!("button not released: {}", summary(&events)));
        }
        Ok(())
    }
}

/// The revoke run: the broker over this provider, on the recording window.
pub fn run_revoke() -> ExitCode {
    let mut report = Report::new("Linux X11, revoke latency through the broker");
    report.note(format!(
        "{} cores; {} trials per step",
        std::thread::available_parallelism().map_or(0, |n| n.get()),
        trials()
    ));
    let desk = Pad::open(60, 80).and_then(|pad| {
        Ok(RevokeDesk {
            pad,
            presser: Presser::open()?,
            log: Arc::default(),
            window: String::new(),
        })
    });
    let mut desk = match desk {
        Ok(desk) => desk,
        Err(e) => {
            report.check("setup: recording window", Err(e));
            return report.finish();
        }
    };
    let log = Arc::clone(&desk.log);
    let rig = Rig::start("linux", move |setup| {
        let switch = setup.switch.clone();
        let system = X11System::connect(move || switch.trip()).map_err(|e| e.to_string())?;
        let tap = Tap { inner: system, log };
        Ok(LinuxProvider::new(tap)
            .own_processes(OwnProcesses::new(&[]))
            .interrupt_on(setup.switch.interrupt_lane()))
    });
    let found = rig.and_then(|mut rig| {
        rig.new_grant()?;
        let windows = rig.run("screen", "windows.list", json!({}))?;
        let window = windows["windows"]
            .as_array()
            .and_then(|all| all.iter().find(|w| w["title"] == PAD_TITLE))
            .and_then(|w| w["id"].as_str())
            .ok_or_else(|| format!("the recording window is not listed: {windows}"))?;
        desk.window = window.to_owned();
        Ok(rig)
    });
    match found {
        Ok(mut rig) => revoke::steps(&mut report, &mut rig, &mut desk),
        Err(e) => report.check("setup: broker and fake Gateway", Err(e)),
    }
    report.finish()
}

/// Writes the desktop entry `apps.open` launches and points `XDG_DATA_HOME` at it. Call
/// it before any thread starts.
fn install_open_app() -> Result<tempfile::TempDir, String> {
    let dir = tempfile::Builder::new()
        .prefix("dewee-parity-")
        .tempdir()
        .map_err(|e| e.to_string())?;
    let apps = dir.path().join("applications");
    std::fs::create_dir(&apps).map_err(|e| e.to_string())?;
    let entry = format!(
        "[Desktop Entry]\nType=Application\nName=Dewee selftest open\nExec=touch {}\n",
        dir.path().join("opened").display()
    );
    std::fs::write(apps.join(format!("{OPEN_APP}.desktop")), entry).map_err(|e| e.to_string())?;
    std::env::set_var("XDG_DATA_HOME", dir.path());
    Ok(dir)
}

pub fn run() -> ExitCode {
    let mut report = Report::new("Linux X11");
    let _data = match install_open_app() {
        Ok(d) => d,
        Err(e) => {
            report.check("setup", Err(e));
            return report.finish();
        }
    };
    report.note(format!(
        "{} cores; X display {}",
        std::thread::available_parallelism().map_or(0, |n| n.get()),
        std::env::var("DISPLAY").unwrap_or_default()
    ));
    let pad = match Pad::open(60, 80) {
        Ok(p) => p,
        Err(e) => {
            report.check("setup: recording window", Err(e));
            return report.finish();
        }
    };
    let gtk = Gtk::open(620, 80);
    let session = Session::open();
    match (gtk, session) {
        (Ok(mut gtk), Ok(mut s)) => {
            let windows = s
                .window(PAD_TITLE)
                .and_then(|p| Ok((p, s.window(GTK_TITLE)?)));
            match windows {
                Ok((pad_window, gtk_window)) => {
                    app_steps(&mut report, &mut s, &pad_window, &gtk_window);
                    if let Err(e) = s.focus(&pad_window) {
                        report.check("focus the recording window", Err(e));
                    }
                    pointer_steps(&mut report, &mut s, &pad, &pad_window);
                    busy_manager_step(&mut report, &mut s, &pad, &pad_window);
                    key_steps(&mut report, &mut s, &pad, &pad_window);
                    typing_steps(&mut report, &mut s, &mut gtk, &gtk_window);
                    silent_window_step(&mut report, &mut s, &pad, &pad_window);
                    clipboard_steps(&mut report, &mut s, &mut gtk, &gtk_window);
                    // A new session: a grant lasts ten minutes.
                    drop(s);
                    match Session::open() {
                        Ok(mut s) => {
                            region_steps(&mut report, &mut s, &pad, &pad_window, &gtk_window);
                            monitor_steps(&mut report, &mut s, &pad, &pad_window);
                        }
                        Err(e) => report.check("setup: control session", Err(e)),
                    }
                }
                Err(e) => report.check("setup: both windows listed", Err(e)),
            }
            drop(gtk);
            stop_steps(&mut report, &pad);
        }
        (gtk, session) => {
            if let Err(e) = gtk {
                report.check("setup: GTK window", Err(e));
            }
            if let Err(e) = session {
                report.check("setup: control session", Err(e));
            }
        }
    }
    report.finish()
}
