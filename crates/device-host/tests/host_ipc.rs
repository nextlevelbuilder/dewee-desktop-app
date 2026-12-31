//! The host IPC end to end: lines in, lines out, over the fake provider.

use dewee_desktop_control::{Clock, FakeProvider};
use dewee_device_broker::{GovernanceMode, Grant, LaneState, Policy, PolicyLayer, Risk};
use dewee_device_host::broker::{CommandInputs, Connection, Inbound, StopSwitch};
use dewee_device_host::host::{run, spawn_reader, Event, Exit, Flow, Host, HostOptions};
use dewee_device_host::install_key::{SecretStore, SecretStoreError};
use dewee_device_host::ipc::{parse_host_message, BrokerMessage, Hello};
use dewee_device_protocol::{GrantId, PrincipalId, ResourceRef, TenantId};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Cursor, Read, Write};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

const RELAY_KEY: &str = "rk-very-secret-relay-key";

/// Everything the broker wrote.
#[derive(Clone, Default)]
struct Output(Arc<Mutex<Vec<u8>>>);

impl Write for Output {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Output {
    fn text(&self) -> String {
        String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
    }

    fn lines(&self) -> Vec<Value> {
        self.text()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }
}

/// A secure store in memory.
#[derive(Default)]
struct MemoryStore(Mutex<HashMap<String, Zeroizing<String>>>);

impl SecretStore for MemoryStore {
    fn get(&self, entry: &str) -> Result<Option<Zeroizing<String>>, SecretStoreError> {
        Ok(self.0.lock().unwrap().get(entry).cloned())
    }

    fn set(&self, entry: &str, secret: &str) -> Result<(), SecretStoreError> {
        self.0
            .lock()
            .unwrap()
            .insert(entry.to_owned(), Zeroizing::new(secret.to_owned()));
        Ok(())
    }
}

fn platform() -> &'static str {
    "linux"
}

fn options(staging_build: bool) -> HostOptions {
    HostOptions {
        platform: platform(),
        staging_build,
        folders: true,
        clock: Clock::system(),
        secrets: Box::new(|_| Box::new(MemoryStore::default())),
        relay: None,
    }
}

fn hello_line(dir: &std::path::Path) -> String {
    json!({
        "type": "hello",
        "build": "app.dewee.desktop.test",
        "platform": platform(),
        "data_dir": dir.to_str().unwrap(),
        "server_switch_on": true,
        "device_opt_in": true,
    })
    .to_string()
}

fn connect_line() -> String {
    json!({
        "type": "connect",
        "ws_url": "wss://gateway.example/ws",
        "relay_key": RELAY_KEY,
        "device_id": "dev-1",
    })
    .to_string()
}

/// Runs the broker over `input` and returns how it ended and what it wrote.
fn run_lines(input: String) -> (Exit, Output) {
    let out = Output::default();
    let exit = run_input(Cursor::new(input.into_bytes()), out.clone());
    (exit, out)
}

fn run_input(input: impl BufRead + Send + 'static, out: Output) -> Exit {
    let (tx, rx) = mpsc::channel();
    let stop = tx.clone();
    let switch = StopSwitch::new(move || {
        let _ = stop.send(Event::Stop);
    });
    spawn_reader(input, tx, switch.clone()).unwrap();
    run(&rx, out, switch, options(true), |_| {
        Ok(FakeProvider::default())
    })
}

/// A host that writes each line once the broker has written this many: a stop takes effect
/// when it is read, ahead of lines still queued.
struct Paced {
    lines: std::vec::IntoIter<(usize, String)>,
    now: Cursor<Vec<u8>>,
    out: Output,
}

impl Read for Paced {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let read = self.now.read(buf)?;
        if read > 0 {
            return Ok(read);
        }
        let Some((written, line)) = self.lines.next() else {
            return Ok(0);
        };
        let until = Instant::now() + Duration::from_secs(5);
        while self.out.lines().len() < written {
            if Instant::now() > until {
                // The input ends, and the test shows what was written.
                return Ok(0);
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        self.now = Cursor::new(format!("{line}\n").into_bytes());
        self.now.read(buf)
    }
}

#[test]
fn a_session_of_host_messages_round_trips() {
    let dir = tempfile::tempdir().unwrap();
    let out = Output::default();
    let input = Paced {
        lines: vec![
            (0, hello_line(dir.path())),
            (1, json!({"type": "public_key"}).to_string()),
            (2, json!({"type": "public_key"}).to_string()),
            (3, connect_line()),
            (4, json!({"type": "stop", "scope": "all"}).to_string()),
            (6, json!({"type": "resume"}).to_string()),
            (
                7,
                json!({"type": "consent", "request_id": "req-1", "answer": "allow"}).to_string(),
            ),
            (8, json!({"type": "shutdown"}).to_string()),
            // Never answered: the broker ended.
            (8, json!({"type": "public_key"}).to_string()),
        ]
        .into_iter(),
        now: Cursor::default(),
        out: out.clone(),
    };
    let exit = run_input(BufReader::new(input), out.clone());
    assert_eq!(exit, Exit::Clean);
    let lines = out.lines();
    let types: Vec<&str> = lines.iter().map(|l| l["type"].as_str().unwrap()).collect();
    assert_eq!(
        types,
        [
            "ready",
            "public_key",
            "public_key",
            "state",
            // The stop as the reader made it, then its line.
            "state",
            "state",
            "state",
            "error"
        ]
    );
    assert_eq!(lines[0]["broker_version"], env!("CARGO_PKG_VERSION"));
    assert!(lines[0]["actions"]
        .as_array()
        .unwrap()
        .contains(&json!("screen.capture")));
    let key = lines[1]["key"].as_str().unwrap();
    assert!(key.starts_with("ed25519:") && key.len() == 52);
    // The key is made once and kept.
    assert_eq!(lines[2]["key"], lines[1]["key"]);
    assert_eq!(
        lines[3],
        json!({"type": "state", "relay": "offline", "stopped": false, "paused": false})
    );
    assert_eq!(lines[4]["stopped"], true);
    assert_eq!(lines[5]["stopped"], true);
    assert_eq!(lines[6]["stopped"], false);
    assert_eq!(lines[7]["code"], "unknown_request");
    assert!(!out.text().contains(RELAY_KEY));
}

#[test]
fn a_stop_kept_from_the_last_run_is_said_right_after_ready() {
    let dir = tempfile::tempdir().unwrap();
    let hello = hello_line(dir.path());
    let stop = json!({ "type": "stop", "scope": "all" });
    run_lines(format!("{hello}\n{stop}\n{{\"type\":\"shutdown\"}}\n"));

    // Nothing connects and nothing changes: the start alone says it.
    let (_, out) = run_lines(format!("{hello}\n"));
    let lines = out.lines();
    assert_eq!(lines[0]["type"], "ready");
    assert_eq!(lines[1]["type"], "state");
    assert_eq!(lines[1]["stopped"], true);
}

#[test]
fn refused_lines_end_the_broker_with_an_error() {
    let other = tempfile::tempdir().unwrap();
    let cases = [
        ("{\"type\":\"teleport\"}".to_string(), "unknown_type"),
        ("not json".to_string(), "malformed"),
        (
            json!({"type": "connect", "ws_url": "ws://x", "relay_key": RELAY_KEY, "device_id": "d"})
                .to_string(),
            "malformed",
        ),
        ("x".repeat(64 * 1024 + 1), "line_too_long"),
        (hello_line(other.path()), "unexpected"),
    ];
    for (bad, code) in cases {
        // A data directory of its own for each broker, as the host gives each one.
        let dir = tempfile::tempdir().unwrap();
        let input = format!(
            "{}\n{bad}\n{}\n",
            hello_line(dir.path()),
            json!({"type": "public_key"})
        );
        let (exit, out) = run_lines(input);
        assert_eq!(exit, Exit::Failed, "{code}");
        let lines = out.lines();
        assert_eq!(lines.len(), 2, "{code}: {lines:?}");
        assert_eq!(lines[0]["type"], "ready");
        assert_eq!(lines[1]["type"], "error");
        assert_eq!(lines[1]["code"], code);
        assert!(!out.text().contains(RELAY_KEY));
    }
}

#[test]
fn hello_comes_first_and_names_this_platform() {
    let (exit, out) = run_lines(format!("{}\n", json!({"type": "public_key"})));
    assert_eq!(exit, Exit::Failed);
    assert_eq!(out.lines()[0]["code"], "unexpected");

    let dir = tempfile::tempdir().unwrap();
    let mut hello: Value = serde_json::from_str(&hello_line(dir.path())).unwrap();
    hello["platform"] = json!("macos");
    let (exit, out) = run_lines(format!("{hello}\n"));
    assert_eq!(exit, Exit::Failed);
    assert_eq!(out.lines()[0]["code"], "unsupported_platform");

    // The end of input before hello is a clean end with nothing written.
    let (exit, out) = run_lines(String::new());
    assert_eq!((exit, out.text()), (Exit::Clean, String::new()));
}

#[test]
fn a_provider_that_cannot_start_is_reported() {
    let dir = tempfile::tempdir().unwrap();
    let (tx, rx) = mpsc::channel();
    spawn_reader(
        Cursor::new(format!("{}\n", hello_line(dir.path()))),
        tx,
        StopSwitch::new(|| {}),
    )
    .unwrap();
    let out = Output::default();
    let exit = run(
        &rx,
        out.clone(),
        StopSwitch::new(|| {}),
        options(true),
        |_| Err::<FakeProvider, _>("no display".to_string()),
    );
    assert_eq!(exit, Exit::Failed);
    assert_eq!(out.lines()[0]["code"], "provider_unavailable");
}

fn hello(dir: &std::path::Path) -> Hello {
    match parse_host_message(hello_line(dir).as_bytes()).unwrap() {
        dewee_device_host::ipc::HostMessage::Hello(h) => h,
        other => panic!("{other:?}"),
    }
}

fn line(text: &str) -> Event {
    Event::Line(parse_host_message(text.as_bytes()))
}

/// The consent prompt and answer through the host, then a command as the relay runs it.
#[test]
fn consent_through_the_host_then_a_command_runs() {
    let dir = tempfile::tempdir().unwrap();
    let out = Output::default();
    let switch = StopSwitch::new(|| {});
    let mut host = Host::start(
        hello(dir.path()),
        out.clone(),
        switch.clone(),
        options(true),
        |_| Ok(FakeProvider::default()),
    )
    .unwrap();
    assert_eq!(host.handle(line(&connect_line())), Flow::Continue);
    assert_eq!(host.connect_params().unwrap().relay_key.secret(), RELAY_KEY);
    host.broker_mut().set_connection(Some(Connection {
        tenant_id: TenantId::new("ws-1").unwrap(),
        principal_id: PrincipalId::new("user-1").unwrap(),
        policy: Policy {
            epoch: 3,
            layers: vec![PolicyLayer {
                mode: Some(GovernanceMode::Session),
                ..Default::default()
            }],
        },
        capability_enabled: true,
        clock_offset_ms: 0,
    }));

    // The relay hands over an agent's grant request; the host is asked.
    let request = json!({
        "device_id": "dev-1",
        "request_id": "req-1",
        "agent_id": "agent-1",
        "agent_name": "Research assistant",
        "session_id": "sess-1",
        "mode": {"access": "control", "presence": "foreground"},
        "resource": "desktop:dev-1",
        "actions": ["displays.list"],
    });
    let prompt = host
        .broker_mut()
        .consent_request(request.to_string().as_bytes())
        .unwrap();
    host.send(&BrokerMessage::ConsentRequest(prompt)).unwrap();
    let asked = out.lines().pop().unwrap();
    assert_eq!(asked["type"], "consent_request");
    assert_eq!(asked["request_id"], "req-1");
    assert!(asked.get("reason").is_none());

    let answer =
        json!({"type": "consent", "request_id": "req-1", "answer": "allow", "lifetime_s": 300});
    assert_eq!(host.handle(line(&answer.to_string())), Flow::Continue);
    let creates = host.take_grant_creates();
    assert_eq!(creates.len(), 1);
    let create = &creates[0];
    assert_eq!(create.ttl_seconds, 300);

    // The Gateway creates the grant from the consent and sends a command under it.
    let now = Clock::system().now_ms();
    let resource = ResourceRef::new("desktop:dev-1").unwrap();
    let generation = host.broker_mut().lease_generation(&resource);
    let grant = Grant {
        grant_id: GrantId::new("g-1").unwrap(),
        tenant_id: TenantId::new("ws-1").unwrap(),
        principal_id: PrincipalId::new("user-1").unwrap(),
        device_id: create.device_id.clone(),
        agent_id: create.agent_id.clone(),
        session_id: create.session_id.clone(),
        mode: create.mode,
        resource: create.resource.clone(),
        actions: create.actions.iter().cloned().collect(),
        issued_at_ms: now,
        expires_at_ms: now + 300_000,
        policy_epoch: 3,
        lease_generation: generation,
    };
    host.broker_mut()
        .accept_grant(grant, &create.consent_id)
        .unwrap();
    let shown = json!({"type": "indicator", "grant_id": "g-1", "live_grants": 1, "live_agents": 1});
    assert_eq!(host.handle(line(&shown.to_string())), Flow::Continue);
    let command = json!({
        "v": 1, "command_id": "cmd-1", "trace_id": "trace-1", "tenant_id": "ws-1",
        "principal_id": "user-1", "device_id": "dev-1", "target_id": "screen",
        "grant_id": "g-1", "agent_id": "agent-1", "session_id": "sess-1",
        "mode": {"access": "control", "presence": "foreground"}, "resource": "desktop:dev-1",
        "action": "displays.list", "args": {}, "policy_epoch": 3,
        "lease_generation": generation, "issued_at_ms": now, "deadline_ms": now + 30_000,
    });
    let Inbound::Fresh(pending) = host
        .broker_mut()
        .receive_command(command.to_string().as_bytes())
        .unwrap()
    else {
        panic!("fresh")
    };
    let outcome = host.broker_mut().run_command(
        pending,
        CommandInputs {
            gateway_risk: Risk::Low,
            approval: None,
            within_session_grant: true,
        },
    );
    let result: Value = serde_json::from_slice(outcome.message.as_bytes()).unwrap();
    assert_eq!(result["outcome"]["status"], "succeeded");
    host.send(&BrokerMessage::Activity(outcome.activity.unwrap()))
        .unwrap();
    host.send_state().unwrap();
    let lines = out.lines();
    let activity = &lines[lines.len() - 2];
    assert_eq!(activity["type"], "activity");
    assert_eq!(activity["command_id"], "cmd-1");
    let state = &lines[lines.len() - 1];
    assert_eq!(state["active_grant"]["grant_id"], "g-1");

    // The OS stop hotkey stops it from another thread; the host is told at once.
    let hotkey = switch.clone();
    std::thread::spawn(move || hotkey.trip()).join().unwrap();
    assert_eq!(host.handle(Event::Stop), Flow::Continue);
    let state = out.lines().pop().unwrap();
    assert_eq!(state["stopped"], true);
    assert!(state.get("active_grant").is_none());
    assert_eq!(host.handle(Event::End), Flow::Exit(Exit::Clean));
    host.finish();
    assert!(!out.text().contains(RELAY_KEY));
}

/// In a build that is not a beta against a non-production issuer, or with either switch
/// off, the broker answers `capability_off` and ends: no `ready`, no journal, and the
/// provider is never built.
#[test]
fn computer_use_off_starts_nothing() {
    for (flag, staging_build) in [
        ("server_switch_on", true),
        ("device_opt_in", true),
        ("staging_build", false),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let mut hello: Value = serde_json::from_str(&hello_line(&data_dir)).unwrap();
        if staging_build {
            hello[flag] = json!(false);
        }
        let (tx, rx) = mpsc::channel();
        spawn_reader(
            Cursor::new(format!("{hello}\n")),
            tx,
            StopSwitch::new(|| {}),
        )
        .unwrap();
        let out = Output::default();
        let built = Arc::new(AtomicUsize::new(0));
        let calls = Arc::clone(&built);
        let exit = run(
            &rx,
            out.clone(),
            StopSwitch::new(|| {}),
            options(staging_build),
            |_| {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(FakeProvider::default())
            },
        );
        assert_eq!(exit, Exit::Failed, "{flag}");
        let lines = out.lines();
        assert_eq!(lines.len(), 1, "{flag}: {lines:?}");
        assert_eq!(
            lines[0],
            json!({"type": "error", "code": "capability_off", "message": "computer use is off"})
        );
        assert_eq!(built.load(Ordering::SeqCst), 0, "{flag}");
        assert!(!data_dir.exists(), "{flag}: the journal was opened");
    }
}

/// A grant request whose agent name or reason is over its bound is refused when it is
/// read, so no consent prompt over the line limit is ever made.
#[test]
fn an_oversized_grant_request_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let mut host = Host::start(
        hello(dir.path()),
        Output::default(),
        StopSwitch::new(|| {}),
        options(true),
        |_| Ok(FakeProvider::default()),
    )
    .unwrap();
    host.handle(line(&connect_line()));
    let request = |key: &str, value: Value| {
        let mut r = json!({
            "device_id": "dev-1",
            "request_id": "req-1",
            "agent_id": "agent-1",
            "agent_name": "Research assistant",
            "session_id": "sess-1",
            "mode": {"access": "control", "presence": "foreground"},
            "resource": "desktop:dev-1",
            "actions": ["displays.list"],
            "reason": "Fill in the form",
        });
        r[key] = value;
        r.to_string()
    };
    for (key, value) in [
        ("reason", json!("r".repeat(70_000))),
        ("reason", json!("r".repeat(501))),
        ("agent_name", json!("a".repeat(129))),
    ] {
        assert_eq!(
            host.broker_mut()
                .consent_request(request(key, value).as_bytes()),
            Err(dewee_device_protocol::FailureCode::InvalidCommand),
            "{key}"
        );
    }
    assert!(host.broker_mut().pending_consents().is_empty());
}

/// The built broker binary, spawned as the host spawns it, with no desktop session in
/// its environment so nothing can ask the person anything. In a beta build (the
/// `staging-build` feature) `hello` gets `ready` on macOS and Windows (then `shutdown` ends
/// it cleanly) and `provider_unavailable` on Linux without a session; in any other build it
/// gets `capability_off`. Other platforms get `unsupported_platform`. A switch that is
/// off gets `capability_off`.
#[test]
fn the_binary_speaks_the_contract() {
    use std::process::{Command, Stdio};
    let bin = env!("CARGO_BIN_EXE_dewee-device-broker");
    let run = |input: &str| {
        let mut child = Command::new(bin)
            .env_remove("DISPLAY")
            .env_remove("WAYLAND_DISPLAY")
            .env_remove("XDG_SESSION_TYPE")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        // The broker may end before reading; a closed pipe is fine.
        let _ = child.stdin.take().unwrap().write_all(input.as_bytes());
        let output = child.wait_with_output().unwrap();
        let lines: Vec<Value> = String::from_utf8(output.stdout)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        (output.status.success(), lines)
    };
    let dir = tempfile::tempdir().unwrap();
    let hello = |server_switch_on: bool| {
        json!({
            "type": "hello",
            "build": "app.dewee.desktop.test",
            "platform": std::env::consts::OS,
            "data_dir": dir.path().to_str().unwrap(),
            "server_switch_on": server_switch_on,
            "device_opt_in": true,
        })
    };
    let shutdown = json!({"type": "shutdown"});

    let staging = cfg!(feature = "staging-build");
    let supported = cfg!(any(target_os = "macos", target_os = "linux", windows));
    let (ok, lines) = run(&format!("{}\n{shutdown}\n", hello(true)));
    if supported && !staging {
        // Not a beta build: nothing starts.
        assert!(!ok);
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert_eq!(lines[0]["code"], "capability_off");
    } else if cfg!(any(target_os = "macos", windows)) {
        assert!(ok, "{lines:?}");
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert_eq!(lines[0]["type"], "ready");
    } else {
        let want = if cfg!(target_os = "linux") {
            "provider_unavailable"
        } else {
            "unsupported_platform"
        };
        assert!(!ok);
        assert_eq!(lines[0]["type"], "error");
        assert_eq!(lines[0]["code"], want);
    }

    let (ok, lines) = run(&format!("{}\n", hello(false)));
    assert!(!ok);
    let want = if supported {
        "capability_off"
    } else {
        "unsupported_platform"
    };
    assert_eq!(lines[0]["code"], want);

    if supported {
        let (ok, lines) = run("{\"type\":\"teleport\"}\n");
        assert!(!ok);
        assert_eq!(lines[0]["code"], "unknown_type");
        assert_eq!(run(""), (true, Vec::new()));
    }
}

/// An input that never ends, as the host's while it runs.
struct StaysOpen;

impl Read for StaysOpen {
    fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
        loop {
            std::thread::park();
        }
    }
}

/// Reads `input` until one event came, and returns that with the interrupt lane's state and
/// how often the switch was tripped.
fn read_first(input: impl BufRead + Send + 'static) -> (Event, LaneState, usize) {
    let (tx, rx) = mpsc::channel();
    let trips = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&trips);
    let switch = StopSwitch::new(move || {
        count.fetch_add(1, Ordering::SeqCst);
    });
    spawn_reader(input, tx, switch.clone()).unwrap();
    let event = rx.recv().unwrap();
    let lane = switch.interrupt_lane().state();
    (event, lane, trips.load(Ordering::SeqCst))
}

/// The host's `line`, with more still to come.
fn open_input(line: &str) -> impl BufRead + Send + 'static {
    BufReader::new(Cursor::new(format!("{line}\n").into_bytes()).chain(StaysOpen))
}

/// The reader's thread stops the device itself, before the broker's thread, which may be busy
/// with a long action, gets to the line.
#[test]
fn a_stop_does_not_wait_for_the_action_that_is_running() {
    let read = |line: Value| {
        let (event, lane, trips) = read_first(open_input(&line.to_string()));
        assert!(matches!(event, Event::Line(Ok(_))));
        (lane, trips)
    };
    let stop = json!({"type": "stop", "scope": "all"});
    assert_eq!(read(stop), (LaneState::Paused, 1));
    // Ending the broker ends its action too, but it is not the person's stop: that one is
    // kept across launches.
    assert_eq!(read(json!({"type": "shutdown"})), (LaneState::Paused, 0));
    assert_eq!(read(json!({"type": "public_key"})), (LaneState::Running, 0));
}

/// The host died or sent what the broker refuses: the broker ends, and its action with it.
#[test]
fn the_end_of_input_interrupts_the_action_that_is_running() {
    let (event, lane, trips) = read_first(Cursor::new(Vec::new()));
    assert!(matches!(event, Event::End));
    assert_eq!((lane, trips), (LaneState::Paused, 0));
    let (event, lane, trips) = read_first(open_input("{}"));
    assert!(matches!(event, Event::Line(Err(_))));
    assert_eq!((lane, trips), (LaneState::Paused, 0));
}

/// A host with a grant for `displays.list` that lasts five minutes on `now`.
fn host_with_grant(
    dir: &std::path::Path,
    out: &Output,
    switch: &StopSwitch,
    now: &Arc<AtomicU64>,
) -> Host<FakeProvider, Output> {
    let read = Arc::clone(now);
    let options = HostOptions {
        clock: Clock::new(move || read.load(Ordering::SeqCst)),
        ..options(true)
    };
    let mut host = Host::start(hello(dir), out.clone(), switch.clone(), options, |_| {
        Ok(FakeProvider::default())
    })
    .unwrap();
    assert_eq!(host.handle(line(&connect_line())), Flow::Continue);
    host.broker_mut().set_connection(Some(Connection {
        tenant_id: TenantId::new("ws-1").unwrap(),
        principal_id: PrincipalId::new("user-1").unwrap(),
        policy: Policy {
            epoch: 3,
            layers: vec![PolicyLayer {
                mode: Some(GovernanceMode::Session),
                ..Default::default()
            }],
        },
        capability_enabled: true,
        clock_offset_ms: 0,
    }));
    let request = json!({
        "device_id": "dev-1", "request_id": "req-1", "agent_id": "agent-1",
        "agent_name": "Research assistant", "session_id": "sess-1",
        "mode": {"access": "control", "presence": "foreground"},
        "resource": "desktop:dev-1", "actions": ["displays.list"],
    });
    host.broker_mut()
        .consent_request(request.to_string().as_bytes())
        .unwrap();
    let answer =
        json!({"type": "consent", "request_id": "req-1", "answer": "allow", "lifetime_s": 300});
    assert_eq!(host.handle(line(&answer.to_string())), Flow::Continue);
    let create = host.take_grant_creates().remove(0);
    let at = now.load(Ordering::SeqCst);
    let grant = Grant {
        grant_id: GrantId::new("g-1").unwrap(),
        tenant_id: TenantId::new("ws-1").unwrap(),
        principal_id: PrincipalId::new("user-1").unwrap(),
        device_id: create.device_id.clone(),
        agent_id: create.agent_id.clone(),
        session_id: create.session_id.clone(),
        mode: create.mode,
        resource: create.resource.clone(),
        actions: create.actions.iter().cloned().collect(),
        issued_at_ms: at,
        expires_at_ms: at + 300_000,
        policy_epoch: 3,
        lease_generation: host.broker_mut().lease_generation(&create.resource),
    };
    host.broker_mut()
        .accept_grant(grant, &create.consent_id)
        .unwrap();
    host
}

/// Runs `displays.list` as command `id` and returns its outcome.
fn displays(host: &mut Host<FakeProvider, Output>, id: &str, now: u64) -> Value {
    let resource = ResourceRef::new("desktop:dev-1").unwrap();
    let command = json!({
        "v": 1, "command_id": id, "trace_id": "trace-1", "tenant_id": "ws-1",
        "principal_id": "user-1", "device_id": "dev-1", "target_id": "screen",
        "grant_id": "g-1", "agent_id": "agent-1", "session_id": "sess-1",
        "mode": {"access": "control", "presence": "foreground"}, "resource": "desktop:dev-1",
        "action": "displays.list", "args": {}, "policy_epoch": 3,
        "lease_generation": host.broker_mut().lease_generation(&resource),
        "issued_at_ms": now, "deadline_ms": now + 30_000,
    });
    let bytes = command.to_string().into_bytes();
    let Inbound::Fresh(pending) = host.broker_mut().receive_command(&bytes).unwrap() else {
        panic!("fresh")
    };
    let inputs = CommandInputs {
        gateway_risk: Risk::Low,
        approval: None,
        within_session_grant: true,
    };
    let outcome = host.broker_mut().run_command(pending, inputs);
    let result: Value = serde_json::from_slice(outcome.message.as_bytes()).unwrap();
    result["outcome"].clone()
}

const SHOWN: &str = r#"{"type":"indicator","grant_id":"g-1","live_grants":1,"live_agents":1}"#;
const NOW: u64 = 1_800_000_000_000;

/// The host takes its window down when told that no grant is live, so a grant that a clock
/// set back brings to life again waits for a new one.
#[test]
fn a_grant_live_again_waits_for_the_indicator_again() {
    let dir = tempfile::tempdir().unwrap();
    let (out, now) = (Output::default(), Arc::new(AtomicU64::new(NOW)));
    let mut host = host_with_grant(dir.path(), &out, &StopSwitch::new(|| {}), &now);
    assert_eq!(host.handle(line(SHOWN)), Flow::Continue);
    assert_eq!(displays(&mut host, "c-1", NOW)["status"], "succeeded");
    host.send_state().unwrap();

    now.store(NOW + 301_000, Ordering::SeqCst);
    host.check_grants().unwrap();
    assert!(out.lines().pop().unwrap().get("active_grant").is_none());
    now.store(NOW, Ordering::SeqCst);
    host.check_grants().unwrap();
    assert_eq!(
        out.lines().pop().unwrap()["active_grant"]["grant_id"],
        "g-1"
    );
    assert_eq!(displays(&mut host, "c-2", NOW)["code"], "busy");
    assert_eq!(host.handle(line(SHOWN)), Flow::Continue);
    assert_eq!(displays(&mut host, "c-3", NOW)["status"], "succeeded");
}

/// Commands already queued when the indicator goes away do not run ahead of that line.
#[test]
fn a_command_queued_before_the_indicator_went_away_does_not_run() {
    let dir = tempfile::tempdir().unwrap();
    let (out, now) = (Output::default(), Arc::new(AtomicU64::new(NOW)));
    let switch = StopSwitch::new(|| {});
    let mut host = host_with_grant(dir.path(), &out, &switch, &now);
    assert_eq!(host.handle(line(SHOWN)), Flow::Continue);

    let (tx, rx) = mpsc::channel();
    spawn_reader(open_input(r#"{"type":"indicator"}"#), tx, switch.clone()).unwrap();
    let gone = rx.recv().unwrap();
    assert_eq!(displays(&mut host, "c-1", NOW)["code"], "busy");
    // The action that runs meanwhile is not cut short.
    assert_eq!(switch.interrupt_lane().state(), LaneState::Running);

    assert_eq!(host.handle(gone), Flow::Continue);
    assert_eq!(displays(&mut host, "c-2", NOW)["code"], "busy");
    assert_eq!(host.handle(line(SHOWN)), Flow::Continue);
    assert_eq!(displays(&mut host, "c-3", NOW)["status"], "succeeded");
}

/// Where the provider cannot read other programs' windows, neither can the host tell what
/// covers its indicator.
#[test]
fn ready_says_whether_windows_can_be_read() {
    for reads in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let out = Output::default();
        let provider = FakeProvider {
            reads_window_owners: reads,
            ..FakeProvider::default()
        };
        let host = Host::start(
            hello(dir.path()),
            out.clone(),
            StopSwitch::new(|| {}),
            options(true),
            |_| Ok(provider),
        );
        assert!(host.is_ok());
        assert_eq!(out.lines()[0]["reads_windows"], reads);
    }
}

#[test]
fn a_shutdown_leaves_the_device_running_for_the_next_launch() {
    let dir = tempfile::tempdir().unwrap();
    let ended = [
        hello_line(dir.path()),
        json!({"type": "shutdown"}).to_string(),
    ];
    assert_eq!(run_lines(ended.join("\n") + "\n").0, Exit::Clean);
    let next = [hello_line(dir.path()), connect_line()];
    let (_, out) = run_lines(next.join("\n") + "\n");
    let state = out.lines().pop().unwrap();
    assert_eq!(state["type"], "state");
    assert_eq!(state["stopped"], false);
}

/// The last `state` the host was told.
fn last_state(out: &Output) -> Value {
    out.lines()
        .into_iter()
        .rfind(|l| l["type"] == "state")
        .expect("a state")
}

#[test]
fn a_pause_and_a_grant_stop_do_not_wait_for_the_action_that_is_running() {
    let read = |line: Value| read_first(open_input(&line.to_string())).1;
    assert_eq!(read(json!({"type": "pause"})), LaneState::Paused);
    // A stop of a grant that runs nothing cuts nothing short.
    let stop = json!({"type": "stop", "scope": "grant", "grant_id": "g-1"});
    assert_eq!(read(stop), LaneState::Running);
}

#[test]
fn the_host_pauses_resumes_and_stops_one_grant() {
    let dir = tempfile::tempdir().unwrap();
    let (out, now) = (Output::default(), Arc::new(AtomicU64::new(NOW)));
    let mut host = host_with_grant(dir.path(), &out, &StopSwitch::new(|| {}), &now);
    assert_eq!(host.handle(line(SHOWN)), Flow::Continue);

    assert_eq!(host.handle(line(r#"{"type":"pause"}"#)), Flow::Continue);
    let state = last_state(&out);
    assert_eq!(state["paused"], true);
    assert_eq!(state["paused_by"], "person");
    assert_eq!(state["grants"][0]["grant_id"], "g-1");
    assert_eq!(displays(&mut host, "c-1", NOW)["code"], "paused");

    assert_eq!(host.handle(line(r#"{"type":"resume"}"#)), Flow::Continue);
    assert!(last_state(&out).get("paused_by").is_none());
    assert_eq!(displays(&mut host, "c-2", NOW)["status"], "succeeded");

    let stop = r#"{"type":"stop","scope":"grant","grant_id":"g-1"}"#;
    assert_eq!(host.handle(line(stop)), Flow::Continue);
    let state = last_state(&out);
    assert_eq!(state["stopped"], false);
    assert!(state.get("grants").is_none() && state.get("active_grant").is_none());
    assert_eq!(displays(&mut host, "c-3", NOW)["code"], "grant_revoked");
}

/// The reader pauses ahead of the queue, so a resume still waiting there is older than the
/// pause and does nothing.
#[test]
fn a_resume_queued_before_a_pause_does_not_undo_it() {
    let dir = tempfile::tempdir().unwrap();
    let (out, now) = (Output::default(), Arc::new(AtomicU64::new(NOW)));
    let switch = StopSwitch::new(|| {});
    let mut host = host_with_grant(dir.path(), &out, &switch, &now);
    assert_eq!(host.handle(line(SHOWN)), Flow::Continue);
    assert_eq!(host.handle(line(r#"{"type":"pause"}"#)), Flow::Continue);

    let (tx, rx) = mpsc::channel();
    spawn_reader(open_input(r#"{"type":"pause"}"#), tx, switch.clone()).unwrap();
    let pause = rx.recv().unwrap();
    assert_eq!(host.handle(line(r#"{"type":"resume"}"#)), Flow::Continue);
    assert_eq!(displays(&mut host, "c-1", NOW)["code"], "paused");
    assert_eq!(switch.interrupt_lane().state(), LaneState::Paused);

    assert_eq!(host.handle(pause), Flow::Continue);
    assert_eq!(host.handle(line(r#"{"type":"resume"}"#)), Flow::Continue);
    assert_eq!(displays(&mut host, "c-2", NOW)["status"], "succeeded");
}

#[test]
fn new_pins_replace_those_connect_named() {
    let dir = tempfile::tempdir().unwrap();
    let (out, now) = (Output::default(), Arc::new(AtomicU64::new(NOW)));
    let mut host = host_with_grant(dir.path(), &out, &StopSwitch::new(|| {}), &now);
    assert!(host.connect_params().unwrap().pins.is_empty());
    let pins = json!({"type": "pins", "pins": [format!("sha256/{}", "A".repeat(43) + "=")]});
    assert_eq!(host.handle(line(&pins.to_string())), Flow::Continue);
    assert_eq!(host.connect_params().unwrap().pins.len(), 1);
    let none = r#"{"type":"pins","pins":[]}"#;
    assert_eq!(host.handle(line(none)), Flow::Continue);
    assert!(host.connect_params().unwrap().pins.is_empty());
}
