//! The virtual session beside the person's desktop, both brokers run as the binary runs
//! them: the person's on an X server standing for their screen, the virtual one through its
//! keeper, each with a fake Gateway of its own. It proves that neither reaches the other's
//! screen, keyboard, pointer or clipboard, that the two are two installations, and that
//! ending the virtual one leaves nothing running.
//!
//! It needs `Xvfb`, `dbus-daemon`, `openbox`, `xterm`, `xdotool` and a session bus with an
//! unlocked secret service (`.github/scripts/with-test-keyring.sh`), so it runs only when
//! asked:
//!
//! ```text
//! with-test-keyring.sh cargo test -p dewee-device-host --features staging-build \
//!     --test virtual_session -- --ignored --test-threads=1
//! ```

#![cfg(all(target_os = "linux", feature = "staging-build"))]

use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tungstenite::{Message, WebSocket};

const BROKER: &str = env!("CARGO_BIN_EXE_dewee-device-broker");
const BUILD: &str = "app.dewee.desktop.virtual-test";
const TENANT: &str = "0193a5b0-7000-7000-8000-000000000223";
const MEMBER: &str = "usr_0123456789abcdef0123456789abcdef";
const EPOCH: u64 = 7;
const GENERATION: u64 = 3;
const WAIT: Duration = Duration::from_secs(30);
// The clipboard is granted on its own, so each installation holds two grants.
const SCREEN_ACTIONS: [&str; 6] = [
    "screen.capture",
    "displays.list",
    "windows.list",
    "pointer.move",
    "pointer.click",
    "keyboard.type",
];
const CLIPBOARD_ACTIONS: [&str; 2] = ["clipboard.read", "clipboard.write"];

fn now() -> u64 {
    u64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis(),
    )
    .unwrap()
}

fn until(what: &str, mut done: impl FnMut() -> bool) {
    let end = Instant::now() + WAIT;
    while !done() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// A process of the test's own, ended with it.
struct Fixture(Child);

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// The environment of one X session, for the test's own programs on it.
#[derive(Clone)]
struct Display(HashMap<String, String>);

impl Display {
    fn command(&self, program: &str) -> Command {
        let mut command = Command::new(program);
        command.env_clear().envs(&self.0);
        command
    }

    fn xdotool(&self, args: &[&str]) -> Option<String> {
        let out = self.command("xdotool").args(args).output().ok()?;
        out.status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
    }

    fn pointer(&self) -> (i64, i64) {
        let text = self.xdotool(&["getmouselocation"]).expect("a pointer");
        let value = |key: &str| {
            text.split_whitespace()
                .find_map(|part| part.strip_prefix(key))
                .unwrap()
                .parse()
                .unwrap()
        };
        (value("x:"), value("y:"))
    }

    /// A terminal that writes every line typed into it to `file`, at the top left.
    fn terminal(&self, title: &str, file: &Path) -> Fixture {
        let terminal = self
            .command("xterm")
            .args([
                "-title",
                title,
                "-geometry",
                "60x10+40+40",
                "-e",
                "sh",
                "-c",
            ])
            .arg("stty -echo; exec cat >> \"$0\"")
            .arg(file)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("xterm");
        until("the terminal", || {
            file.exists()
                && self
                    .xdotool(&["search", "--onlyvisible", "--name", title])
                    .is_some()
        });
        Fixture(terminal)
    }
}

/// An X server standing for the person's screen, which lets in only its cookie.
struct Person {
    display: Display,
    _server: Fixture,
}

impl Person {
    fn start(dir: &Path) -> Self {
        let authority = dir.join("person-xauthority");
        let mut entry = 0xffff_u16.to_be_bytes().to_vec();
        for part in [&[][..], &[], b"MIT-MAGIC-COOKIE-1", &[7; 16]] {
            entry.extend_from_slice(&u16::try_from(part.len()).unwrap().to_be_bytes());
            entry.extend_from_slice(part);
        }
        std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&authority)
            .unwrap()
            .write_all(&entry)
            .unwrap();
        let mut server = Command::new("Xvfb")
            .args(["-displayfd", "1", "-screen", "0", "1024x768x24"])
            .args(["-nolisten", "tcp", "-s", "0", "-auth"])
            .arg(&authority)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("Xvfb");
        let mut number = String::new();
        BufReader::new(server.stdout.take().unwrap())
            .read_line(&mut number)
            .unwrap();
        let mut env: HashMap<String, String> = std::env::vars().collect();
        env.remove("WAYLAND_DISPLAY");
        env.insert("DISPLAY".into(), format!(":{}", number.trim()));
        env.insert("XAUTHORITY".into(), authority.to_str().unwrap().into());
        env.insert("XDG_SESSION_TYPE".into(), "x11".into());
        Self {
            display: Display(env),
            _server: Fixture(server),
        }
    }
}

/// A broker process, with the test as its desktop host.
struct Broker {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: Receiver<Value>,
    seen: Vec<Value>,
}

impl Drop for Broker {
    fn drop(&mut self) {
        self.stdin = None;
        let end = Instant::now() + Duration::from_secs(5);
        while matches!(self.child.try_wait(), Ok(None)) && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Broker {
    fn start(person: &Person, args: &[&str], data_dir: &Path) -> Self {
        let mut child = person
            .display
            .command(BROKER)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("the broker");
        let stdout = child.stdout.take().unwrap();
        let (tx, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if tx.send(serde_json::from_str(&line).unwrap()).is_err() {
                    return;
                }
            }
        });
        let mut broker = Self {
            stdin: child.stdin.take(),
            child,
            lines,
            seen: Vec::new(),
        };
        broker.send(&json!({
            "type": "hello", "build": BUILD, "platform": "linux",
            "data_dir": data_dir, "server_switch_on": true, "device_opt_in": true,
        }));
        broker
    }

    fn send(&mut self, line: &Value) {
        writeln!(self.stdin.as_mut().unwrap(), "{line}").unwrap();
    }

    /// The next message of `kind` that `matches`, running `pump` meanwhile; others are
    /// passed over.
    fn expect_pumping(
        &mut self,
        kind: &str,
        matches: impl Fn(&Value) -> bool,
        mut pump: impl FnMut(),
    ) -> Value {
        let end = Instant::now() + WAIT;
        loop {
            match self.lines.recv_timeout(Duration::from_millis(10)) {
                Ok(line) => {
                    self.seen.push(line.clone());
                    if line["type"] == kind && matches(&line) {
                        return line;
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => pump(),
                Err(e) => panic!("no {kind}: {e}; got {:#?}", self.seen),
            }
            assert!(Instant::now() < end, "no {kind} in {:#?}", self.seen);
        }
    }

    fn expect(&mut self, kind: &str) -> Value {
        self.expect_pumping(kind, |_| true, || {})
    }
}

/// The Gateway's side of one installation's socket.
struct Peer {
    ws: WebSocket<TcpStream>,
    device: &'static str,
    requests: VecDeque<Value>,
    commands: u32,
}

impl Peer {
    fn pump(&mut self) {
        match self.ws.read() {
            Ok(Message::Text(text)) => {
                let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                match frame["method"].as_str() {
                    Some("computer.device.heartbeat") => {
                        self.ok(&frame, json!({"server_time_ms": now()}));
                    }
                    // A Gateway without the method.
                    Some("computer.device.policy") => self.send(json!({
                        "type": "res", "id": frame["id"], "ok": false,
                        "error": {"code": "INVALID_REQUEST", "message": "refused"},
                    })),
                    _ => self.requests.push_back(frame),
                }
            }
            Ok(_) => {}
            Err(tungstenite::Error::Io(e)) if e.kind() == std::io::ErrorKind::WouldBlock => {
                let _ = self.ws.flush();
                std::thread::sleep(Duration::from_millis(2));
            }
            Err(e) => panic!("{}: the socket ended: {e}", self.device),
        }
    }

    fn expect(&mut self, method: &str) -> Value {
        let end = Instant::now() + WAIT;
        loop {
            if let Some(i) = self.requests.iter().position(|r| r["method"] == method) {
                return self.requests.remove(i).unwrap();
            }
            assert!(Instant::now() < end, "{}: no {method}", self.device);
            self.pump();
        }
    }

    fn send(&mut self, frame: Value) {
        self.ws.send(Message::text(frame.to_string())).unwrap();
    }

    fn ok(&mut self, req: &Value, payload: Value) {
        self.send(json!({"type": "res", "id": req["id"], "ok": true, "payload": payload}));
    }

    fn event(&mut self, name: &str, payload: Value) {
        self.send(json!({"type": "event", "event": name, "payload": payload, "seq": 1}));
    }
}

/// One installation: its broker and the Gateway socket it attached on.
struct Installation {
    broker: Broker,
    peer: Peer,
    device: &'static str,
    public_key: String,
}

impl Installation {
    /// The broker's next message of `kind`, with its Gateway socket served meanwhile.
    fn told(&mut self, kind: &str, matches: impl Fn(&Value) -> bool) -> Value {
        let peer = &mut self.peer;
        self.broker.expect_pumping(kind, matches, || peer.pump())
    }

    /// Enrols the broker as `device` and attaches it to a fake Gateway of its own.
    fn attach(mut broker: Broker, device: &'static str) -> Self {
        broker.expect("ready");
        broker.send(&json!({"type": "public_key"}));
        let public_key = broker.expect("public_key")["key"]
            .as_str()
            .unwrap()
            .to_owned();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!(
            "ws://127.0.0.1:{}/ws",
            listener.local_addr().unwrap().port()
        );
        broker.send(&json!({
            "type": "connect", "ws_url": url, "relay_key": "rk-test", "device_id": device,
        }));
        listener.set_nonblocking(true).unwrap();
        let mut stream = None;
        until("the broker to connect", || {
            stream = listener.accept().ok();
            stream.is_some()
        });
        let stream = stream.unwrap().0;
        stream.set_nonblocking(false).unwrap();
        let ws = tungstenite::accept(stream).unwrap();
        ws.get_ref().set_nonblocking(true).unwrap();
        let mut peer = Peer {
            ws,
            device,
            requests: VecDeque::new(),
            commands: 0,
        };
        let connect = peer.expect("connect");
        peer.ok(
            &connect,
            json!({"protocol": 3, "role": "viewer", "user_id": MEMBER, "tenant_id": TENANT,
                   "is_owner": false, "server": {"name": "dewee", "version": "test"}}),
        );
        let challenge = peer.expect("computer.device.challenge");
        peer.ok(
            &challenge,
            json!({"nonce": "n-6f1c2a9e4b7d0a5c3e8f1b2d4a6c8e0f", "expires_at_ms": now() + 60_000}),
        );
        let attach = peer.expect("computer.device.attach");
        peer.ok(
            &attach,
            json!({"device_id": device, "policy_epoch": EPOCH,
                   "lease": {"generation": GENERATION, "state": "running"},
                   "grants": [], "server_time_ms": now()}),
        );
        let mut installation = Self {
            broker,
            peer,
            device,
            public_key,
        };
        installation.told("state", |s| s["relay"] == "attached");
        installation
    }

    /// The id of this installation's grant of `kind`.
    fn grant_id(&self, kind: &str) -> String {
        format!("g-{}-{kind}", self.device)
    }

    /// The person allows `actions` on this installation, as its `kind` grant.
    fn grant(&mut self, kind: &str, actions: &[&str]) {
        let resource = format!("desktop:{}", self.device);
        let request_id = format!("req-{kind}");
        self.peer.event(
            "computer.grant.request",
            json!({"device_id": self.device, "request_id": request_id, "agent_id": "agent-1",
                   "agent_name": "Research assistant", "session_id": "sess-1",
                   "mode": {"access": "control", "presence": "foreground"},
                   "resource": resource, "actions": actions}),
        );
        self.told("consent_request", |_| true);
        self.broker.send(&json!({
            "type": "consent", "request_id": request_id, "answer": "allow", "lifetime_s": 600,
        }));
        let create = self.peer.expect("computer.grant.create");
        let p = create["params"].clone();
        let grant_id = self.grant_id(kind);
        // One reading of the clock: a millisecond between two would give the grant a
        // longer life than the consent, and the broker refuses that.
        let issued = now();
        self.peer.ok(
            &create,
            json!({"grant": {
                "grant_id": grant_id, "device_id": self.device, "agent_id": "agent-1",
                "session_id": "sess-1", "mode": p["mode"], "resource": resource,
                "actions": actions, "consent_id": p["consent_id"], "policy_epoch": EPOCH,
                "lease_generation": GENERATION, "issued_at_ms": issued,
                "expires_at_ms": issued + 600_000,
            }}),
        );
        let state = self.told("state", |s| {
            s["grants"]
                .as_array()
                .is_some_and(|g| g.iter().any(|g| g["grant_id"] == grant_id.as_str()))
        });
        // As the desktop host does: its indicator says what is live now.
        let mut indicator = json!({"type": "indicator"});
        for key in ["grant_id", "live_grants", "live_agents"] {
            indicator[key] = state["active_grant"][key].clone();
        }
        self.broker.send(&indicator);
    }

    /// Runs one command under `grant_id` and returns its outcome.
    fn run_under(&mut self, grant_id: &str, action: &str, args: Value) -> Value {
        self.peer.commands += 1;
        let id = format!("cmd-{}-{}", self.device, self.peer.commands);
        self.peer.event(
            "computer.command",
            json!({"v": 1, "command_id": id, "trace_id": "trace-1", "tenant_id": TENANT,
                   "principal_id": MEMBER, "device_id": self.device, "target_id": "screen",
                   "grant_id": grant_id, "agent_id": "agent-1", "session_id": "sess-1",
                   "mode": {"access": "control", "presence": "foreground"},
                   "resource": format!("desktop:{}", self.device), "action": action,
                   "args": args, "policy_epoch": EPOCH, "lease_generation": GENERATION,
                   "issued_at_ms": now(), "deadline_ms": now() + 30_000}),
        );
        let result = self.peer.expect("computer.command.result");
        assert_eq!(result["params"]["command_id"], id.as_str());
        self.peer.ok(&result, json!({}));
        result["params"]["outcome"].clone()
    }

    fn run(&mut self, action: &str, args: Value) -> Value {
        let grant_id = self.grant_id(if action.starts_with("clipboard.") {
            "clipboard"
        } else {
            "screen"
        });
        let outcome = self.run_under(&grant_id, action, args);
        assert_eq!(outcome["status"], "succeeded", "{action}: {outcome}");
        outcome["output"].clone()
    }

    /// Clicks at `x`, `y` on the screen: a capture first, whose pixels the click names.
    fn click(&mut self, x: i64, y: i64) {
        let width = self.run("displays.list", json!({}))["displays"][0]["bounds"]["width"]
            .as_i64()
            .unwrap();
        let capture = self.run("screen.capture", json!({"target": "screen"}));
        let scale = |v: i64| v * capture["width"].as_i64().unwrap() / width;
        self.run(
            "pointer.click",
            json!({"capture_id": capture["capture_id"], "x": scale(x), "y": scale(y),
                   "button": "left", "count": 1}),
        );
    }
}

/// `name=value` pairs of a process's environment.
fn environment(pid: u32) -> HashMap<String, String> {
    std::fs::read(format!("/proc/{pid}/environ"))
        .unwrap_or_default()
        .split(|b| *b == 0)
        .filter_map(|v| {
            let (name, value) = std::str::from_utf8(v).ok()?.split_once('=')?;
            Some((name.to_owned(), value.to_owned()))
        })
        .collect()
}

fn pids() -> Vec<u32> {
    std::fs::read_dir("/proc")
        .unwrap()
        .filter_map(|e| e.ok()?.file_name().to_str()?.parse().ok())
        .collect()
}

/// The running processes that carry the session's marker, in their environment or, as the
/// broker does, among their arguments.
fn marked(marker: &str) -> Vec<String> {
    let argument = format!("DEWEE_VIRTUAL_SESSION={marker}");
    pids()
        .into_iter()
        .filter_map(|pid| {
            let cmdline = std::fs::read_to_string(format!("/proc/{pid}/cmdline")).ok()?;
            let carries = environment(pid)
                .get("DEWEE_VIRTUAL_SESSION")
                .is_some_and(|m| m == marker)
                || cmdline.split('\0').any(|a| a == argument);
            carries.then(|| cmdline.replace('\0', " "))
        })
        .collect()
}

/// The processes the keeper `pid` started, each with its command line.
fn children(keeper: u32) -> Vec<(u32, String)> {
    pids()
        .into_iter()
        .filter(|pid| {
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
            let parent = stat
                .rfind(')')
                .and_then(|i| stat[i + 1..].split_whitespace().nth(1));
            parent == Some(keeper.to_string().as_str())
        })
        .filter_map(|pid| {
            let cmdline = std::fs::read_to_string(format!("/proc/{pid}/cmdline")).ok()?;
            Some((pid, cmdline))
        })
        .collect()
}

/// The environment the keeper gives the session, read from its bus daemon: the broker gets
/// the same one, but closes its own to other programs.
fn inner_environment(keeper: u32) -> HashMap<String, String> {
    children(keeper)
        .into_iter()
        .find(|(_, cmdline)| cmdline.contains("dbus-daemon"))
        .map(|(pid, _)| environment(pid))
        .expect("the bus inside the session")
}

/// The broker the keeper `pid` started.
fn inner_broker(keeper: u32) -> u32 {
    children(keeper)
        .into_iter()
        .find(|(_, cmdline)| cmdline.contains("--virtual-broker"))
        .map(|(pid, _)| pid)
        .expect("the broker inside the session")
}

/// Another program of the same user cannot read the process's `/proc` files, and so cannot
/// attach to it either. Root reads them all the same, so there is nothing to see as root.
fn closed_to_other_programs(pid: u32) {
    if rustix::process::getuid().is_root() {
        return;
    }
    let read = std::fs::read(format!("/proc/{pid}/environ"));
    assert_eq!(
        read.map_err(|e| e.kind()),
        Err(std::io::ErrorKind::PermissionDenied),
        "process {pid}"
    );
}

/// A temporary folder for everything the test writes, the runtime folder included.
fn workspace() -> (tempfile::TempDir, PathBuf, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let person = dir.path().join("person");
    let virtual_dir = dir.path().join("virtual");
    std::fs::create_dir_all(&person).unwrap();
    std::fs::create_dir_all(&virtual_dir).unwrap();
    (dir, person, virtual_dir)
}

#[test]
#[ignore = "needs an X server, a session bus and a secret service; see the module docs"]
fn neither_session_reaches_the_others_screen_keyboard_pointer_or_clipboard() {
    let (dir, person_data, virtual_data) = workspace();
    let person = Person::start(dir.path());
    let mut desktop = Installation::attach(Broker::start(&person, &[], &person_data), "dev-person");
    let mut screen = Installation::attach(
        Broker::start(&person, &["--virtual-session"], &virtual_data),
        "dev-virtual",
    );
    assert_ne!(
        desktop.public_key, screen.public_key,
        "the virtual session is an installation of its own"
    );

    // Nothing of the person's session is handed to the broker inside the virtual one.
    let env = inner_environment(screen.broker.child.id());
    for name in ["DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "HOME"] {
        assert_ne!(env.get(name), person.display.0.get(name), "{name}");
    }
    // Neither broker, nor the keeper, lets the agent's programs into its memory.
    let keeper = screen.broker.child.id();
    for pid in [desktop.broker.child.id(), keeper, inner_broker(keeper)] {
        closed_to_other_programs(pid);
    }
    let session = Display(env.clone());
    let stranger = {
        let mut env = env.clone();
        env.insert("XAUTHORITY".into(), "/dev/null".into());
        Display(env)
    };
    assert!(
        stranger.xdotool(&["getmouselocation"]).is_none(),
        "the virtual screen lets in only its cookie"
    );

    for installation in [&mut desktop, &mut screen] {
        installation.grant("screen", &SCREEN_ACTIONS);
        installation.grant("clipboard", &CLIPBOARD_ACTIONS);
    }

    // A grant of one covers nothing of the other.
    let desktop_grant = desktop.grant_id("clipboard");
    let screen_grant = screen.grant_id("clipboard");
    for (installation, other) in [
        (&mut desktop, screen_grant.as_str()),
        (&mut screen, desktop_grant.as_str()),
    ] {
        let outcome = installation.run_under(other, "clipboard.read", json!({}));
        assert_eq!(outcome["status"], "failed", "{outcome}");
    }

    // Each lists its own screen.
    let size = |installation: &mut Installation| {
        let displays = installation.run("displays.list", json!({}));
        let bounds = displays["displays"][0]["bounds"].clone();
        (bounds["width"].clone(), bounds["height"].clone())
    };
    assert_eq!(size(&mut desktop), (json!(1024), json!(768)));
    assert_eq!(size(&mut screen), (json!(1280), json!(800)));

    // Clipboards, both directions.
    desktop.run("clipboard.write", json!({"text": "of the person"}));
    screen.run("clipboard.write", json!({"text": "of the virtual screen"}));
    assert_eq!(
        desktop.run("clipboard.read", json!({}))["text"],
        "of the person"
    );
    assert_eq!(
        screen.run("clipboard.read", json!({}))["text"],
        "of the virtual screen"
    );

    // Keyboard and pointer, both directions, into a terminal at the same place on each.
    let typed_by_desktop = dir.path().join("person-typed");
    let typed_by_screen = dir.path().join("virtual-typed");
    let _person_terminal = person
        .display
        .terminal("person-terminal", &typed_by_desktop);
    let _virtual_terminal = session.terminal("virtual-terminal", &typed_by_screen);
    let person_pointer = person.display.pointer();
    // A broker counts the person as active for a second from when it starts watching, and
    // refuses a session's first input until then.
    std::thread::sleep(Duration::from_millis(1_100));
    screen.click(120, 90);
    screen.run(
        "keyboard.type",
        json!({"text": "from the virtual screen\n"}),
    );
    until("the virtual terminal", || {
        std::fs::read_to_string(&typed_by_screen).unwrap() == "from the virtual screen\n"
    });
    assert_eq!(person.display.pointer(), person_pointer);
    assert_eq!(std::fs::read_to_string(&typed_by_desktop).unwrap(), "");

    let virtual_pointer = session.pointer();
    desktop.click(130, 100);
    desktop.run("keyboard.type", json!({"text": "from the desktop\n"}));
    until("the person's terminal", || {
        std::fs::read_to_string(&typed_by_desktop).unwrap() == "from the desktop\n"
    });
    assert_eq!(session.pointer(), virtual_pointer);
    assert_eq!(
        std::fs::read_to_string(&typed_by_screen).unwrap(),
        "from the virtual screen\n"
    );

    // The person's stop: the virtual session refuses what comes next, the desktop goes on.
    screen.broker.send(&json!({"type": "stop", "scope": "all"}));
    screen.told("state", |s| s["stopped"] == true);
    let outcome = screen.run_under(&screen_grant, "clipboard.read", json!({}));
    assert_eq!(outcome["status"], "failed", "{outcome}");
    assert_eq!(
        desktop.run("clipboard.read", json!({}))["text"],
        "of the person"
    );
}

#[test]
#[ignore = "needs an X server, a session bus and a secret service; see the module docs"]
fn ending_the_session_or_killing_its_keeper_leaves_nothing_running() {
    let (dir, _, virtual_data) = workspace();
    let person = Person::start(dir.path());
    for kill_keeper in [false, true] {
        let mut screen = Broker::start(&person, &["--virtual-session"], &virtual_data);
        screen.expect("ready");
        let env = inner_environment(screen.child.id());
        let marker = env["DEWEE_VIRTUAL_SESSION"].clone();
        let session = Display(env);
        // A program on the virtual screen, and one that left it: its own process group,
        // and a parent that ended.
        let typed = dir.path().join(format!("typed-{kill_keeper}"));
        let mut terminal = session.terminal("virtual-terminal", &typed);
        let detached = session
            .command("sh")
            .args(["-c", "setsid sleep 300 >/dev/null 2>&1 &"])
            .status()
            .unwrap();
        assert!(detached.success());
        until("the detached program", || {
            marked(&marker).iter().any(|c| c.contains("sleep 300"))
        });
        let folders = [
            PathBuf::from(&session.0["TMPDIR"]),
            PathBuf::from(&session.0["HOME"]),
            PathBuf::from(&session.0["XAUTHORITY"]),
        ];
        assert!(folders.iter().all(|f| f.exists()));

        if kill_keeper {
            screen.child.kill().unwrap();
        } else {
            screen.send(&json!({"type": "shutdown"}));
        }
        let ended = Instant::now();
        until("every process of the session to end", || {
            let _ = terminal.0.try_wait();
            marked(&marker).is_empty()
        });
        // Within the time the host gives the broker to end.
        assert!(
            ended.elapsed() < Duration::from_secs(3),
            "{:?}",
            ended.elapsed()
        );
        if !kill_keeper {
            until("the keeper", || screen.child.try_wait().unwrap().is_some());
            assert!(folders.iter().all(|f| !f.exists()), "{folders:?}");
        }
        assert!(session.xdotool(&["getmouselocation"]).is_none());
    }
    // A killed keeper leaves its folders; the next session removes them.
    let mut screen = Broker::start(&person, &["--virtual-session"], &virtual_data);
    screen.expect("ready");
    let sessions = std::fs::read_dir(virtual_data.join("sessions"))
        .unwrap()
        .count();
    assert_eq!(sessions, 1);
}
