//! The host IPC end to end: lines in, lines out, over the fake provider.

use dewee_desktop_control::{Clock, FakeProvider};
use dewee_device_broker::{GovernanceMode, Grant, Policy, PolicyLayer, Risk};
use dewee_device_host::broker::{CommandInputs, Connection, Inbound, StopSwitch};
use dewee_device_host::host::{run, spawn_reader, Event, Exit, Flow, Host, HostOptions};
use dewee_device_host::install_key::MemorySecretStore;
use dewee_device_host::ipc::{parse_host_message, BrokerMessage, Hello};
use dewee_device_protocol::{GrantId, PrincipalId, ResourceRef, TenantId};
use serde_json::{json, Value};
use std::io::{Cursor, Write};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};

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

fn platform() -> &'static str {
    "linux"
}

fn options(staging_build: bool) -> HostOptions {
    HostOptions {
        platform: platform(),
        staging_build,
        clock: Clock::system(),
        secrets: Box::new(|_| Box::new(MemorySecretStore::new())),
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
    let (tx, rx) = mpsc::channel();
    let stop = tx.clone();
    let switch = StopSwitch::new(move || {
        let _ = stop.send(Event::Stop);
    });
    spawn_reader(Cursor::new(input.into_bytes()), tx).unwrap();
    let out = Output::default();
    let exit = run(&rx, out.clone(), switch, options(true), |_| {
        Ok(FakeProvider::default())
    });
    (exit, out)
}

#[test]
fn a_session_of_host_messages_round_trips() {
    let dir = tempfile::tempdir().unwrap();
    let input = [
        hello_line(dir.path()),
        json!({"type": "public_key"}).to_string(),
        json!({"type": "public_key"}).to_string(),
        connect_line(),
        json!({"type": "stop", "scope": "all"}).to_string(),
        json!({"type": "resume"}).to_string(),
        json!({"type": "consent", "request_id": "req-1", "answer": "allow"}).to_string(),
        json!({"type": "shutdown"}).to_string(),
        // Never read: the broker ended.
        json!({"type": "public_key"}).to_string(),
    ]
    .join("\n");
    let (exit, out) = run_lines(input);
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
    assert_eq!(lines[5]["stopped"], false);
    assert_eq!(lines[6]["code"], "unknown_request");
    assert!(!out.text().contains(RELAY_KEY));
}

#[test]
fn refused_lines_end_the_broker_with_an_error() {
    let dir = tempfile::tempdir().unwrap();
    let cases = [
        ("{\"type\":\"teleport\"}".to_string(), "unknown_type"),
        ("not json".to_string(), "malformed"),
        (
            json!({"type": "connect", "ws_url": "ws://x", "relay_key": RELAY_KEY, "device_id": "d"})
                .to_string(),
            "malformed",
        ),
        ("x".repeat(64 * 1024 + 1), "line_too_long"),
        (hello_line(dir.path()), "unexpected"),
    ];
    for (bad, code) in cases {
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
    spawn_reader(Cursor::new(format!("{}\n", hello_line(dir.path()))), tx).unwrap();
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

/// The broker binary itself: on an OS without a provider it says so and ends; elsewhere
/// it ends cleanly when stdin closes before `hello`, and refuses an unknown message.
#[test]
fn the_binary_speaks_the_contract() {
    use std::process::{Command, Stdio};
    let bin = env!("CARGO_BIN_EXE_dewee-device-broker");
    let run = |input: &str| {
        let mut child = Command::new(bin)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        // The broker may end before reading; a closed pipe is fine.
        let _ = child.stdin.take().unwrap().write_all(input.as_bytes());
        let output = child.wait_with_output().unwrap();
        (
            output.status.success(),
            String::from_utf8(output.stdout).unwrap(),
        )
    };
    let supported = cfg!(any(target_os = "macos", target_os = "linux"));
    let (ok, out) = run("{\"type\":\"teleport\"}\n");
    assert!(!ok);
    let reply: Value = serde_json::from_str(out.lines().next().unwrap()).unwrap();
    let want = if supported {
        "unknown_type"
    } else {
        "unsupported_platform"
    };
    assert_eq!(reply["code"], want);
    if supported {
        assert_eq!(run(""), (true, String::new()));
    }
}
