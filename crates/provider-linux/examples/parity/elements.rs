//! The element actions' run of the Linux self-test (`DEWEE_SELFTEST_ELEMENTS=1`, X11): the
//! four `elements.*` actions through the control session, under a background grant, on a
//! GTK 3 window of a process of its own, read over the session's real accessibility bus
//! (AT-SPI2). It needs `python3-gi` with GTK 3, `at-spi2-core` and a session bus.
//!
//! All the while another GTK window has the keyboard focus and is typed into, standing for
//! the person. Around every action the focus, the active window, the pointer and the owner
//! of the clipboard are read, and at the end what was typed and the clipboard's text must be
//! exactly what the person put there.

#[path = "web.rs"]
mod web;

use crate::common::{
    ms, same_text, trials, Load, Report, Rng, StopRun, CJK, EMOJI, VIETNAMESE_NFC, VIETNAMESE_NFD,
};
use crate::linux::{policy, ON};
use dewee_desktop_control::{
    ActionOutput, AppId, Clock, ControlSession, DesktopProvider, ElementRole, ElementView, RunError,
};
use dewee_device_broker::{
    AuthorityContext, ConsentScope, Grant, GrantStore, LaneState, Policy, Resolved, Risk, StopLane,
    TargetState,
};
use dewee_device_protocol::{
    Access, ActionName, AgentId, CommandEnvelope, CommandId, DeviceId, FailureCode, GrantId, Mode,
    Presence, PrincipalId, ResourceRef, SessionId, TargetId, TenantId, TraceId, PROTOCOL_VERSION,
};
use dewee_provider_linux::x11::X11System;
use dewee_provider_linux::{Backend, LinuxProvider, OwnProcesses};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{
    AtomEnum, ConnectionExt as _, InputFocus, Window, KEY_PRESS_EVENT, KEY_RELEASE_EVENT,
};
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::rust_connection::RustConnection;
use x11rb::CURRENT_TIME;

const FIXTURE: &str = include_str!("elements-fixture.py");
const APP_TITLE: &str = "Dewee selftest: elements";
const PERSON_TITLE: &str = "Dewee selftest: the person";
const BIG_TITLE: &str = "Dewee selftest: a long list";
const SILENT_TITLE: &str = "Dewee selftest: no accessibility";
const PASSWORD: &str = "selftest-password";
const CLIPBOARD: &str = "the person's own clipboard";
const EPOCH: u64 = 3;
const ACTIONS: [&str; 4] = [
    "elements.find",
    "elements.read",
    "elements.press",
    "elements.set_value",
];
/// How long a toolkit has to act on what it was told.
pub(crate) const SETTLE: Duration = Duration::from_millis(400);

// ---------------------------------------------------------------- the GTK processes

pub(crate) struct Gtk {
    child: Child,
    input: ChildStdin,
    answers: mpsc::Receiver<String>,
}

impl Gtk {
    pub(crate) fn open(
        role: &str,
        title: &str,
        at: (i32, i32),
        accessible: bool,
    ) -> Result<Self, String> {
        let python = std::env::var("DEWEE_SELFTEST_PYTHON").unwrap_or_else(|_| "python3".into());
        let mut command = Command::new(python);
        command
            .args(["-I", "-c", FIXTURE, role, title])
            .args([at.0.to_string(), at.1.to_string()])
            .env("GTK_IM_MODULE", "gtk-im-context-simple")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        if accessible {
            command.env_remove("NO_AT_BRIDGE");
        } else {
            command.env("NO_AT_BRIDGE", "1");
        }
        let mut child = command
            .spawn()
            .map_err(|e| format!("python3 could not start: {e}"))?;
        let out = child.stdout.take().ok_or("no child output")?;
        let input = child.stdin.take().ok_or("no child input")?;
        let (tx, answers) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        let gtk = Self {
            child,
            input,
            answers,
        };
        gtk.answer()
            .map_err(|e| format!("the GTK window did not open (python3-gi, GTK 3): {e}"))?;
        std::thread::sleep(Duration::from_secs(1));
        Ok(gtk)
    }

    fn answer(&self) -> Result<Value, String> {
        let line = self
            .answers
            .recv_timeout(Duration::from_secs(20))
            .map_err(|e| format!("no answer from the GTK window: {e}"))?;
        serde_json::from_str(&line).map_err(|e| e.to_string())
    }

    pub(crate) fn ask(&mut self, request: Value) -> Result<Value, String> {
        writeln!(self.input, "{request}").map_err(|e| e.to_string())?;
        self.input.flush().map_err(|e| e.to_string())?;
        self.answer()
    }

    pub(crate) fn state(&mut self) -> Result<Value, String> {
        self.ask(json!({"cmd": "state"}))
    }
}

impl Drop for Gtk {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

// ---------------------------------------------------------------- the person

/// What must stay as the person left it.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Seen {
    focus: Window,
    active: Vec<u32>,
    pointer: (i16, i16),
    clipboard_owner: Window,
}

/// The person's side of the X server, on a connection of its own.
pub(crate) struct Desk {
    pub(crate) conn: RustConnection,
    pub(crate) root: Window,
}

impl Desk {
    pub(crate) fn open() -> Result<Self, String> {
        let (conn, screen) = x11rb::connect(None).map_err(|e| e.to_string())?;
        let root = conn.setup().roots[screen].root;
        Ok(Self { conn, root })
    }

    fn atom(&self, name: &str) -> Result<u32, String> {
        let cookie = self.conn.intern_atom(false, name.as_bytes());
        let reply = cookie.map_err(|e| e.to_string())?.reply();
        Ok(reply.map_err(|e| e.to_string())?.atom)
    }

    pub(crate) fn seen(&self) -> Result<Seen, String> {
        let text = |e: &dyn std::fmt::Display| e.to_string();
        let focus = self.conn.get_input_focus().map_err(|e| text(&e))?;
        let focus = focus.reply().map_err(|e| text(&e))?.focus;
        let active = self
            .conn
            .get_property(
                false,
                self.root,
                self.atom("_NET_ACTIVE_WINDOW")?,
                AtomEnum::WINDOW,
                0,
                1,
            )
            .map_err(|e| text(&e))?
            .reply()
            .map_err(|e| text(&e))?
            .value32()
            .map(Iterator::collect)
            .unwrap_or_default();
        let pointer = self.conn.query_pointer(self.root).map_err(|e| text(&e))?;
        let pointer = pointer.reply().map_err(|e| text(&e))?;
        let owner = self.conn.get_selection_owner(self.atom("CLIPBOARD")?);
        let owner = owner.map_err(|e| text(&e))?.reply().map_err(|e| text(&e))?;
        Ok(Seen {
            focus,
            active,
            pointer: (pointer.root_x, pointer.root_y),
            clipboard_owner: owner.owner,
        })
    }

    fn code(&self, keysym: u32) -> Result<u8, String> {
        let setup = self.conn.setup();
        let (min, max) = (setup.min_keycode, setup.max_keycode);
        let map = self
            .conn
            .get_keyboard_mapping(min, max - min + 1)
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| e.to_string())?;
        map.keysyms
            .chunks(usize::from(map.keysyms_per_keycode).max(1))
            .position(|s| s.first() == Some(&keysym))
            .and_then(|i| u8::try_from(usize::from(min) + i).ok())
            .ok_or_else(|| format!("no key for keysym {keysym:#x}"))
    }

    fn key(&self, kind: u8, code: u8) -> Result<(), String> {
        self.conn
            .xtest_fake_input(kind, code, CURRENT_TIME, self.root, 0, 0, 0)
            .map_err(|e| e.to_string())?;
        self.conn.flush().map_err(|e| e.to_string())
    }

    /// Puts the pointer at `(x, y)` of the screen.
    pub(crate) fn rest_pointer(&self, x: i16, y: i16) -> Result<(), String> {
        self.conn
            .warp_pointer(x11rb::NONE, self.root, 0, 0, 0, 0, x, y)
            .map_err(|e| e.to_string())?;
        self.conn.flush().map_err(|e| e.to_string())
    }

    /// Presses the stop hotkey, Ctrl+Alt+Super+Period.
    pub(crate) fn stop_hotkey(&self) -> Result<(), String> {
        let codes = [
            self.code(0xffe3)?,
            self.code(0xffe9)?,
            self.code(0xffeb)?,
            self.code(0x2e)?,
        ];
        for code in codes {
            self.key(KEY_PRESS_EVENT, code)?;
        }
        for code in codes.iter().rev() {
            self.key(KEY_RELEASE_EVENT, *code)?;
        }
        Ok(())
    }

    fn focus(&self, window: Window) -> Result<(), String> {
        self.conn
            .set_input_focus(InputFocus::PARENT, window, CURRENT_TIME)
            .map_err(|e| e.to_string())?
            .check()
            .map_err(|e| e.to_string())?;
        std::thread::sleep(SETTLE);
        Ok(())
    }
}

/// The person typing into their own window, a key at a time, until told to stop.
pub(crate) struct Typing {
    stop: Arc<AtomicBool>,
    sent: Arc<AtomicUsize>,
    thread: Option<JoinHandle<()>>,
}

impl Typing {
    pub(crate) fn start() -> Result<Self, String> {
        let desk = Desk::open()?;
        let a = desk.code(u32::from(b'a'))?;
        let stop = Arc::new(AtomicBool::new(false));
        let sent = Arc::new(AtomicUsize::new(0));
        let (quit, count) = (Arc::clone(&stop), Arc::clone(&sent));
        let thread = std::thread::spawn(move || {
            while !quit.load(Ordering::SeqCst) {
                if desk.key(KEY_PRESS_EVENT, a).is_ok() && desk.key(KEY_RELEASE_EVENT, a).is_ok() {
                    count.fetch_add(1, Ordering::SeqCst);
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        });
        Ok(Self {
            stop,
            sent,
            thread: Some(thread),
        })
    }

    /// Stops and says how many keys went out.
    pub(crate) fn finish(mut self) -> usize {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
        self.sent.load(Ordering::SeqCst)
    }
}

// ---------------------------------------------------------------- a control session

/// A control session with background grants, one for each application.
pub(crate) struct Session {
    pub(crate) session: ControlSession<LinuxProvider<X11System>>,
    store: GrantStore,
    policy: Policy,
    clock: Clock,
    pub(crate) apps: Vec<AppId>,
    lane: Arc<StopLane>,
    stopped_at: Arc<Mutex<Option<Instant>>>,
    sent: u32,
}

fn background() -> Mode {
    Mode {
        access: Access::Control,
        presence: Presence::Background,
    }
}

fn context(now: u64) -> AuthorityContext {
    AuthorityContext {
        tenant_id: TenantId::new("selftest").expect("tenant id"),
        principal_id: PrincipalId::new("selftest-user").expect("principal id"),
        device_id: DeviceId::new("this-machine").expect("device id"),
        policy_epoch: EPOCH,
        now_ms: now,
        received_at_ms: now,
        target: TargetState {
            target_id: TargetId::new("screen").expect("target id"),
            resolved: Resolved::Missing,
        },
        capability_enabled: ON.allows(),
    }
}

fn resource(app: &AppId) -> ResourceRef {
    ResourceRef::new(format!("app:{}", app.as_str())).expect("resource")
}

/// The provider over the X server, stopping `lane` on the hotkey.
fn system(
    lane: &Arc<StopLane>,
    stopped_at: &Arc<Mutex<Option<Instant>>>,
) -> Result<X11System, String> {
    let (lane, at) = (Arc::clone(lane), Arc::clone(stopped_at));
    let system = X11System::connect(move || {
        // The time is locked before the lane stops: a reader that sees the lane stopped
        // waits here for the time instead of finding none.
        if let Ok(mut at) = at.lock() {
            lane.stop();
            at.get_or_insert_with(Instant::now);
        }
    })
    .map_err(|e| e.to_string())?;
    match system.hotkey_problem() {
        Some(problem) => Err(problem),
        None => Ok(system),
    }
}

/// The app of the window titled `title`.
pub(crate) fn app_of(system: &X11System, title: &str) -> Result<AppId, String> {
    system
        .windows()
        .into_iter()
        .find(|w| w.title == title)
        .map(|w| w.app)
        .ok_or_else(|| format!("no window titled {title:?}"))
}

impl Session {
    fn open(titles: &[&str], more: &[&str]) -> Result<Self, String> {
        Self::granting(titles, more, &ACTIONS)
    }

    /// A session whose grants, one for each application, name `actions`.
    pub(crate) fn granting(
        titles: &[&str],
        more: &[&str],
        actions: &[&str],
    ) -> Result<Self, String> {
        let mut store = GrantStore::new();
        let lane = Arc::clone(store.device_lane());
        let stopped_at = Arc::new(Mutex::new(None));
        let system = system(&lane, &stopped_at)?;
        let mut apps = Vec::new();
        for title in titles {
            apps.push(app_of(&system, title)?);
        }
        for id in more {
            apps.push(AppId::new(*id).map_err(|e| format!("{e:?}"))?);
        }
        let clock = Clock::system();
        let consents = store.consent_window().ok_or("no consent window")?;
        for (i, app) in apps.iter().enumerate() {
            let now = clock.now_ms();
            let grant = Grant {
                grant_id: GrantId::new(format!("elements-{i}")).expect("grant id"),
                tenant_id: TenantId::new("selftest").expect("tenant id"),
                principal_id: PrincipalId::new("selftest-user").expect("principal id"),
                device_id: DeviceId::new("this-machine").expect("device id"),
                agent_id: AgentId::new("selftest-agent").expect("agent id"),
                session_id: SessionId::new("selftest-session").expect("session id"),
                mode: background(),
                resource: resource(app),
                actions: actions
                    .iter()
                    .map(|a| ActionName::new(*a).expect("action name"))
                    .collect(),
                issued_at_ms: now,
                expires_at_ms: now + 10 * 60_000,
                policy_epoch: EPOCH,
                lease_generation: 0,
            };
            let scope = ConsentScope {
                agent: grant.agent_id.clone(),
                session: grant.session_id.clone(),
                resource: grant.resource.clone(),
                mode: grant.mode,
                actions: grant.actions.clone(),
                max_ttl_ms: grant.expires_at_ms - grant.issued_at_ms,
            };
            let consent = store
                .mint_consent(&consents, scope, now)
                .map_err(|e| format!("consent refused: {e:?}"))?;
            store
                .insert(grant, consent.as_str(), &context(now))
                .map_err(|e| format!("grant refused: {e:?}"))?;
        }
        // The fixtures are processes this one started; only for them, none counts as
        // Dewee's own.
        let provider = LinuxProvider::new(system)
            .own_processes(OwnProcesses::new(&[]))
            .interrupt_on(Arc::clone(&lane));
        Ok(Self {
            session: ControlSession::new(provider, ON),
            store,
            policy: policy(),
            clock,
            apps,
            lane,
            stopped_at,
            sent: 0,
        })
    }

    /// Runs `action` on application `app`, with `args`.
    pub(crate) fn run(
        &mut self,
        app: usize,
        action: &str,
        args: Value,
    ) -> Result<ActionOutput, RunError> {
        self.sent += 1;
        let now = self.clock.now_ms();
        let Value::Object(args) = args else {
            unreachable!("args are objects")
        };
        let resource = resource(&self.apps[app]);
        let target = args
            .get("window_id")
            .and_then(Value::as_str)
            .map_or_else(|| resource.as_str().to_owned(), |w| format!("window:{w}"));
        let cmd = CommandEnvelope {
            v: PROTOCOL_VERSION,
            command_id: CommandId::new(format!("elements-{}", self.sent)).expect("command id"),
            trace_id: TraceId::new("selftest").expect("trace id"),
            tenant_id: TenantId::new("selftest").expect("tenant id"),
            principal_id: PrincipalId::new("selftest-user").expect("principal id"),
            device_id: DeviceId::new("this-machine").expect("device id"),
            target_id: TargetId::new(target.as_str()).expect("target id"),
            grant_id: GrantId::new(format!("elements-{app}")).expect("grant id"),
            agent_id: AgentId::new("selftest-agent").expect("agent id"),
            session_id: SessionId::new("selftest-session").expect("session id"),
            mode: background(),
            resource,
            action: ActionName::new(action).expect("action name"),
            args,
            policy_epoch: EPOCH,
            lease_generation: 0,
            issued_at_ms: now,
            deadline_ms: now + 30_000,
            approval: None,
        };
        let received = self.clock.receive();
        let ctx = context(received.at_ms());
        self.session.run(dewee_desktop_control::Request {
            cmd: &cmd,
            received: &received,
            ctx: &ctx,
            store: &self.store,
            policy: &self.policy,
            approval: None,
            gateway_risk: Risk::Low,
            within_session_grant: true,
            takeover_promised: false,
        })
    }
}

pub(crate) fn describe(e: &RunError) -> String {
    match e {
        RunError::Refused(code) => format!("refused: {}", code.as_str()),
        other => format!("{other:?}"),
    }
}

// ---------------------------------------------------------------- the steps

/// The run: the session, the fixtures and what has been seen to move.
struct Run {
    session: Session,
    app: Gtk,
    desk: Desk,
    moved: Vec<String>,
    checked: usize,
    leaked: bool,
}

const APP: usize = 0;

impl Run {
    /// One element command, with the person's side read before and after it.
    fn act(&mut self, app: usize, action: &str, args: Value) -> Result<ActionOutput, RunError> {
        let before = self.desk.seen();
        let out = self.session.run(app, action, args);
        std::thread::sleep(SETTLE);
        let after = self.desk.seen();
        self.checked += 1;
        if before.is_err() || before != after {
            self.moved
                .push(format!("{action}: before {before:?}, after {after:?}"));
        }
        let shown = |e: &ElementView| {
            e.name.contains(PASSWORD) || e.value.as_deref().is_some_and(|v| v.contains(PASSWORD))
        };
        self.leaked |= match &out {
            Ok(ActionOutput::Elements { elements, .. }) => elements.iter().any(shown),
            Ok(ActionOutput::Element(e)) => shown(e),
            _ => false,
        };
        out
    }

    fn find(&mut self) -> Result<Vec<ElementView>, String> {
        match self.act(APP, "elements.find", json!({})) {
            Ok(ActionOutput::Elements { elements, .. }) => Ok(elements),
            Ok(other) => Err(format!("unexpected {other:?}")),
            Err(e) => Err(format!("elements.find {}", describe(&e))),
        }
    }

    fn named(&mut self, name: &str) -> Result<ElementView, String> {
        let elements = self.find()?;
        elements
            .iter()
            .find(|e| e.name == name)
            .cloned()
            .ok_or_else(|| {
                let names: Vec<&str> = elements.iter().map(|e| e.name.as_str()).collect();
                format!("no element {name:?} among {names:?}")
            })
    }

    fn on(
        &mut self,
        action: &str,
        element: &ElementView,
        value: Option<&str>,
    ) -> Result<ActionOutput, RunError> {
        let mut args = json!({
            "window_id": element.window.as_str(),
            "element_id": element.element_id,
        });
        if let Some(value) = value {
            args["value"] = json!(value);
        }
        self.act(APP, action, args)
    }

    fn press(&mut self, element: &ElementView) -> Result<(), String> {
        self.on("elements.press", element, None)
            .map(drop)
            .map_err(|e| format!("press {}", describe(&e)))
    }

    fn set(&mut self, element: &ElementView, value: &str) -> Result<(), String> {
        self.on("elements.set_value", element, Some(value))
            .map(drop)
            .map_err(|e| format!("set_value {}", describe(&e)))
    }

    /// The command must be refused with `code`.
    fn refused(
        &mut self,
        action: &str,
        element: &ElementView,
        value: Option<&str>,
        code: FailureCode,
    ) -> Result<String, String> {
        match self.on(action, element, value) {
            Err(RunError::Refused(got)) if got == code => {
                Ok(format!("{action} refused {}", code.as_str()))
            }
            Err(e) => Err(format!(
                "{action}: wanted {}, got {}",
                code.as_str(),
                describe(&e)
            )),
            Ok(out) => Err(format!("{action}: wanted {}, got {out:?}", code.as_str())),
        }
    }

    fn count(&mut self, key: &str) -> Result<u64, String> {
        let state = self.app.state()?;
        state[key]
            .as_u64()
            .ok_or_else(|| format!("no {key} in {state}"))
    }

    fn expect(&mut self, key: &str, want: u64) -> Result<String, String> {
        let got = self.count(key)?;
        if got == want {
            Ok(format!("{key} {want}"))
        } else {
            Err(format!("{key}: wanted {want}, got {got}"))
        }
    }
}

fn capability_step(run: &mut Run) -> Result<String, String> {
    let support = run.session.session.provider().background_support();
    let detail = format!(
        "{:?}, session {}, window manager {:?}, OS {:?} {:?}",
        support.actions,
        support.session.as_str(),
        support.compositor,
        support.os_version,
        support.os_build
    );
    let listed: Vec<&str> = support
        .actions
        .iter()
        .copied()
        .filter(|a| *a != "elements.capture")
        .collect();
    if listed == ACTIONS && support.session.as_str() == "x11" {
        Ok(detail)
    } else {
        Err(detail)
    }
}

fn find_step(run: &mut Run) -> Result<String, String> {
    let started = Instant::now();
    let elements = run.find()?;
    let took = started.elapsed().saturating_sub(SETTLE);
    use ElementRole as R;
    // Name, role, press, set_value, secure.
    let wanted = [
        (APP_TITLE, R::Window, false, false, false),
        ("Title:", R::Label, false, false, false),
        ("Title", R::TextField, false, true, false),
        ("Password", R::TextField, false, false, true),
        ("Notes", R::TextArea, false, true, false),
        ("Enable", R::Checkbox, true, false, false),
        ("Volume", R::Slider, false, true, false),
        ("More", R::Button, false, false, false),
        ("Open dialog", R::Button, true, false, false),
        ("Save", R::Button, true, false, false),
        ("report.txt", R::Label, false, false, false),
        ("Delete", R::Button, true, false, false),
        ("Help online", R::Button, false, false, false),
    ];
    let listed: Vec<String> = elements
        .iter()
        .map(|e| {
            format!(
                "{} {:?}{}{}{}",
                e.role.as_str(),
                e.name,
                if e.press { " press" } else { "" },
                if e.set_value { " set_value" } else { "" },
                if e.secure { " secure" } else { "" },
            )
        })
        .collect();
    for (name, role, press, set_value, secure) in wanted {
        let ok = elements.iter().any(|e| {
            e.name == name
                && e.role == role
                && e.press == press
                && e.set_value == set_value
                && e.secure == secure
                && e.enabled
        });
        if !ok {
            return Err(format!("{name:?} is not as expected among {listed:?}"));
        }
    }
    if !elements
        .iter()
        .any(|e| e.role == R::Combobox && !e.press && !e.set_value)
    {
        return Err(format!("the combo box is not as expected among {listed:?}"));
    }
    if elements.iter().any(|e| e.name == "Menu entry") {
        return Err("an entry of a closed menu was listed".into());
    }
    Ok(format!(
        "{} elements in {} ms: {}",
        elements.len(),
        took.as_millis(),
        listed.join(", ")
    ))
}

fn value_steps(report: &mut Report, run: &mut Run) {
    let samples = [
        (
            "Vietnamese NFC",
            "Title",
            "title",
            VIETNAMESE_NFC.to_owned(),
        ),
        (
            "Vietnamese NFD",
            "Title",
            "title",
            VIETNAMESE_NFD.to_owned(),
        ),
        ("emoji", "Title", "title", EMOJI.to_owned()),
        (
            "CJK on two lines",
            "Notes",
            "notes",
            format!("{CJK}\n{VIETNAMESE_NFD}"),
        ),
    ];
    for (name, element, key, value) in samples {
        let result = run.named(element).and_then(|e| {
            run.set(&e, &value)?;
            let state = run.app.state()?;
            same_text(&value, state[key].as_str().unwrap_or_default())?;
            match run.on("elements.read", &e, None) {
                Ok(ActionOutput::Element(read)) => {
                    same_text(&value, read.value.as_deref().unwrap_or_default())?;
                }
                other => return Err(format!("elements.read: {other:?}")),
            }
            Ok(format!("{} characters", value.chars().count()))
        });
        report.check(format!("set_value: {name}"), result);
    }
    let slider = run.named("Volume").and_then(|e| {
        run.set(&e, "55")?;
        let state = run.app.state()?;
        match state["volume"].as_f64() {
            Some(v) if (v - 55.0).abs() < 0.5 => Ok(format!("the slider is at {v}")),
            other => Err(format!("the slider is at {other:?}")),
        }
    });
    report.check("set_value: a slider", slider);
}

fn press_steps(report: &mut Report, run: &mut Run) {
    let save = run.named("Save").and_then(|e| {
        run.press(&e)?;
        run.expect("saved", 1)
    });
    report.check("press: a button", save);
    let check = run.named("Enable").and_then(|e| {
        run.press(&e)?;
        let state = run.app.state()?;
        if state["checked"] != json!(true) {
            return Err(format!("the box is not checked: {state}"));
        }
        match run.on("elements.read", &e, None) {
            Ok(ActionOutput::Element(read)) if read.value.as_deref() == Some("checked") => {
                Ok("checked, and read back as checked".into())
            }
            other => Err(format!("elements.read: {other:?}")),
        }
    });
    report.check("press: a check box", check);
    let password = run.named("Password").and_then(|e| {
        run.refused(
            "elements.set_value",
            &e,
            Some("overwritten"),
            FailureCode::SecureInput,
        )?;
        run.refused("elements.press", &e, None, FailureCode::SecureInput)?;
        let state = run.app.state()?;
        same_text(PASSWORD, state["password"].as_str().unwrap_or_default())?;
        Ok("neither set nor pressed, and unchanged".to_owned())
    });
    report.check("password field", password);
    let popups = run.named("More").and_then(|more| {
        run.refused(
            "elements.press",
            &more,
            None,
            FailureCode::TargetUnavailable,
        )?;
        let elements = run.find()?;
        let combo = elements
            .iter()
            .find(|e| e.role == ElementRole::Combobox)
            .cloned()
            .ok_or("no combo box")?;
        run.refused(
            "elements.press",
            &combo,
            None,
            FailureCode::TargetUnavailable,
        )?;
        Ok("neither the menu button nor the combo box is pressed".to_owned())
    });
    report.check("what would open a menu", popups);
}

fn modal_step(run: &mut Run) -> Result<String, String> {
    let save = run.named("Save")?;
    let open = run.named("Open dialog")?;
    let saved = run.count("saved")?;
    run.press(&open)?;
    let elements = run.find()?;
    let confirm = elements
        .iter()
        .find(|e| e.name == "Confirm")
        .cloned()
        .ok_or("the dialog is not listed")?;
    let behind = elements
        .iter()
        .find(|e| e.name == "Save")
        .ok_or("Save is not listed")?;
    if !confirm.enabled || behind.enabled {
        return Err(format!(
            "Confirm enabled: {}, Save behind the dialog enabled: {}",
            confirm.enabled, behind.enabled
        ));
    }
    run.refused(
        "elements.press",
        &save,
        None,
        FailureCode::TargetUnavailable,
    )?;
    run.expect("saved", saved)?;
    run.press(&confirm)?;
    run.expect("confirmed", 1)?;
    if !run.named("Save")?.enabled {
        return Err("Save stayed disabled once the dialog closed".into());
    }
    Ok("the dialog opened without the focus; only it was enabled until it closed".into())
}

fn identity_steps(report: &mut Report, run: &mut Run) {
    let replaced = run.named("Save").and_then(|old| {
        let saved = run.count("saved")?;
        run.app.ask(json!({"cmd": "replace"}))?;
        std::thread::sleep(SETTLE);
        run.refused("elements.press", &old, None, FailureCode::TargetUnavailable)?;
        run.expect("saved", saved)?;
        let new = run.named("Save")?;
        if new.element_id == old.element_id {
            return Err("the new button has the old one's id".into());
        }
        run.press(&new)?;
        run.expect("saved", saved + 1)?;
        Ok("the old id reaches nothing; the new button has its own".to_owned())
    });
    report.check("a button replaced by another in its place", replaced);
    let reused = run.named("Delete").and_then(|delete| {
        run.app
            .ask(json!({"cmd": "relabel", "text": "keep-me.txt"}))?;
        std::thread::sleep(SETTLE);
        run.refused(
            "elements.press",
            &delete,
            None,
            FailureCode::TargetUnavailable,
        )?;
        run.expect("deleted", 0)
    });
    report.check("a list row reused for another item", reused);
}

fn steps(report: &mut Report, run: &mut Run, person: &mut Gtk) -> Result<(), String> {
    report.check("capabilities", capability_step(run));
    report.check("the person's window has the focus", {
        let seen = run.desk.seen()?;
        match run.session.session.provider().backend().keyboard_focus() {
            Some(focus) if focus.app != run.session.apps[APP] => Ok(format!("{seen:?}")),
            other => Err(format!("{other:?}, {seen:?}")),
        }
    });
    person.ask(json!({"cmd": "copy", "text": CLIPBOARD}))?;
    std::thread::sleep(SETTLE);
    let typing = Typing::start()?;
    report.check("find", find_step(run));
    value_steps(report, run);
    press_steps(report, run);
    report.check("a modal dialog", modal_step(run));
    identity_steps(report, run);

    // What the person typed all along, and their clipboard, are exactly as they left them.
    let sent = typing.finish();
    // A busy machine may still be delivering the last keys.
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut typed = person.state()?;
    while typed["title"].as_str().map_or(0, str::len) < sent && Instant::now() < deadline {
        std::thread::sleep(SETTLE);
        typed = person.state()?;
    }
    report.check(
        "the person kept typing",
        same_text(
            &"a".repeat(sent),
            typed["title"].as_str().unwrap_or_default(),
        )
        .map(|()| format!("all {sent} keys arrived in their window, in order")),
    );
    let clipboard = person.ask(json!({"cmd": "paste_read"}))?;
    report.check(
        "the clipboard",
        same_text(CLIPBOARD, clipboard["text"].as_str().unwrap_or_default())
            .map(|()| "still what the person copied".to_owned()),
    );
    Ok(())
}

/// While the person is in the application, nothing is changed in it.
fn busy_step(run: &mut Run) -> Result<String, String> {
    let save = run.named("Save")?;
    let saved = run.count("saved")?;
    let own = run.desk.seen()?.focus;
    let window = run
        .session
        .session
        .provider()
        .backend()
        .windows()
        .into_iter()
        .find(|w| w.title == APP_TITLE)
        .ok_or("the window is not listed")?;
    let xid = dewee_provider_linux::window_xid(&window.id).ok_or("no X window id")?;
    run.desk.focus(xid)?;
    let refused = run.refused("elements.press", &save, None, FailureCode::Busy);
    run.desk.focus(own)?;
    refused?;
    run.expect("saved", saved)
}

fn unsupported_steps(report: &mut Report, run: &mut Run) {
    let silent = run.act(1, "elements.find", json!({}));
    report.check(
        "an application without an accessibility tree",
        match silent {
            Err(RunError::Refused(FailureCode::UnsupportedEnvironment)) => {
                Ok("unsupported_environment".into())
            }
            other => Err(format!("{other:?}")),
        },
    );
    let gone = run.act(2, "elements.find", json!({}));
    report.check(
        "an application that is not running",
        match gone {
            Err(RunError::Refused(FailureCode::TargetUnavailable)) => {
                Ok("target_unavailable".into())
            }
            other => Err(format!("{other:?}")),
        },
    );
}

fn hotkey_step(run: &mut Run) -> Result<String, String> {
    let save = run.named("Save")?;
    let saved = run.count("saved")?;
    run.desk.stop_hotkey()?;
    std::thread::sleep(SETTLE);
    if run.session.lane.state() == LaneState::Running {
        return Err("the hotkey did not stop the lane".into());
    }
    match run.on("elements.press", &save, None) {
        Err(RunError::Refused(code)) => {
            run.expect("saved", saved)?;
            Ok(format!("press refused {}", code.as_str()))
        }
        other => Err(format!("{other:?}")),
    }
}

/// The hotkey pressed while a long list is being read: how long until the action returns.
fn stop_run(load: &str) -> Result<StopRun, String> {
    let trials = trials();
    let mut run = StopRun {
        scenario: "reading a long list".into(),
        load: load.to_owned(),
        trials,
        ..StopRun::default()
    };
    // How long one read takes, so that the press lands inside it.
    let whole = {
        let mut session = Session::open(&[BIG_TITLE], &[])?;
        let started = Instant::now();
        session
            .run(0, "elements.find", json!({}))
            .map_err(|e| describe(&e))?;
        u64::try_from(started.elapsed().as_millis()).unwrap_or(1_000)
    };
    let mut rng = Rng::new();
    let desk = Arc::new(Desk::open()?);
    for _ in 0..trials {
        let mut session = Session::open(&[BIG_TITLE], &[])?;
        let wait = Duration::from_millis(rng.between(5, (whole * 3 / 4).max(6)));
        let presser = Arc::clone(&desk);
        let pressed = std::thread::spawn(move || {
            std::thread::sleep(wait);
            let at = Instant::now();
            presser.stop_hotkey().map(|()| at)
        });
        let out = session.run(0, "elements.find", json!({}));
        let returned = Instant::now();
        let at = pressed.join().map_err(|_| "the press failed")??;
        std::thread::sleep(Duration::from_millis(100));
        let stopped = session.stopped_at.lock().ok().and_then(|at| *at);
        match (stopped, out) {
            (None, _) => run.missed.push("the lane kept running".into()),
            (Some(_), Ok(_)) => run.finished_first += 1,
            (Some(stopped), Err(_)) => {
                run.to_lane.push(ms(at, stopped));
                run.to_return.push(ms(at, returned));
                run.to_last_input.push(0.0);
            }
        }
    }
    Ok(run)
}

pub fn run() -> ExitCode {
    let mut report = Report::new("Linux X11, element actions over AT-SPI");
    if let Err(e) = scenario(&mut report) {
        report.check("setup", Err(e));
    }
    report.finish()
}

fn scenario(report: &mut Report) -> Result<(), String> {
    report.note(format!(
        "X display {}; a GTK 3 window in its own process, read over the session's \
         accessibility bus",
        std::env::var("DISPLAY").unwrap_or_default()
    ));
    let app = Gtk::open("app", APP_TITLE, (600, 40), true)?;
    let silent = Gtk::open("person", SILENT_TITLE, (200, 500), false)?;
    // Opened last, so it has the focus.
    let mut person = Gtk::open("person", PERSON_TITLE, (20, 40), true)?;
    let desk = Desk::open()?;
    // The pointer rests on the person's window.
    desk.rest_pointer(100, 100)?;
    let session = Session::open(&[APP_TITLE, SILENT_TITLE], &["dev.dewee.selftest.absent"])?;
    // The start of the input watch counts as the person's input.
    std::thread::sleep(Duration::from_secs(4));
    let mut run = Run {
        session,
        app,
        desk,
        moved: Vec::new(),
        checked: 0,
        leaked: false,
    };
    steps(report, &mut run, &mut person)?;
    unsupported_steps(report, &mut run);
    let moved = std::mem::take(&mut run.moved);
    report.check(
        "focus, active window, pointer and clipboard owner around every action",
        if moved.is_empty() {
            Ok(format!("unchanged around all {} actions", run.checked))
        } else {
            Err(moved.join("; "))
        },
    );
    report.check(
        "the password",
        if run.leaked {
            Err("it appeared in a result".into())
        } else {
            Ok("in no result".into())
        },
    );
    report.check("the person in the application", busy_step(&mut run));
    report.check("the stop hotkey", hotkey_step(&mut run));
    // The session holds the hotkey's grab; each trial takes its own.
    drop(run);
    drop(silent);
    web::steps(report);
    drop(person);
    let _big = Gtk::open("big", BIG_TITLE, (600, 40), true)?;
    report.stop_run(stop_run("idle")?);
    let load = Load::start()?;
    let name = format!("{} CPU burners", load.processes());
    report.stop_run(stop_run(&name)?);
    Ok(())
}
