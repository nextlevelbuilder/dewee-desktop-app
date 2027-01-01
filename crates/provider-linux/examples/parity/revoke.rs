//! Revoke latency under load (`DEWEE_SELFTEST_REVOKE=1`), shared by the Linux and macOS
//! self-tests: how long after a grant's authority ends the running action stops sending
//! input and returns with held input released.
//!
//! Everything but the Gateway is the real thing: the broker's host loop, its stdin reader
//! and its relay, over the OS provider driving the run's own windows. The Gateway is a
//! fake on the loopback. Three ways of ending authority are measured while typing and
//! dragging, idle and with every core busy:
//!
//! - the Gateway revokes the grant, as after a revoke on the web or in Desktop: it cancels
//!   the command and sends `computer.grant.revoked`;
//! - the person stops the grant on this device: the host's `stop` line with `scope: grant`;
//! - the Gateway fences the lease: `computer.lease.fenced`.
//!
//! Each is timed from the moment it is sent to the broker. "Returned" is the broker's own
//! report to the host that the command ended, written after held input was released, and
//! "answer" is the command's result arriving at the Gateway. Both are held to the limit.

/// The element lanes' run, which drives the same broker and fake Gateway.
#[cfg(target_os = "linux")]
#[path = "lanes.rs"]
pub mod lanes;

use crate::common::{
    ms, percentile, trials, Load, Outcome, Report, Rng, STOP_P95_LIMIT_MS, VIETNAMESE_NFD,
};
use dewee_desktop_control::{Clock, DesktopProvider};
use dewee_device_broker::LaneState;
use dewee_device_host::broker::StopSwitch;
use dewee_device_host::host::{run, spawn_reader, Event, Exit, HostOptions, ProviderSetup};
use dewee_device_host::install_key::{SecretStore, SecretStoreError};
use dewee_device_host::relay::{RelayOptions, RelaySetup};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::{BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use tungstenite::{Message, WebSocket};

const DEVICE: &str = "selftest-device";
const RESOURCE: &str = "desktop:selftest-device";
const EPOCH: u64 = 3;
const WAIT: Duration = Duration::from_secs(20);
/// How long an action is given to send its first input, on a loaded runner.
const STARTS_WITHIN: Duration = Duration::from_secs(45);
const ACTIONS: &[&str] = &[
    "windows.list",
    "windows.focus",
    "screen.capture",
    "keyboard.type",
    "pointer.drag",
];

/// What is under way when the authority ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scenario {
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

    /// The text a typing scenario types: long enough that it is still typing when revoked.
    pub fn text(self) -> String {
        match self {
            Self::TypingVietnamese => format!("{VIETNAMESE_NFD} ").repeat(120),
            _ => "dewee revoke ".repeat(700),
        }
    }
}

/// How the authority ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum How {
    Gateway,
    Device,
    Fence,
}

impl How {
    fn name(self) -> &'static str {
        match self {
            Self::Gateway => "revoke by the Gateway",
            Self::Device => "stop of the grant on the device",
            Self::Fence => "lease fence",
        }
    }
}

const CELLS: &[(How, Scenario)] = &[
    (How::Gateway, Scenario::TypingAscii),
    (How::Gateway, Scenario::TypingVietnamese),
    (How::Gateway, Scenario::Dragging),
    (How::Device, Scenario::TypingAscii),
    (How::Device, Scenario::Dragging),
    (How::Fence, Scenario::TypingAscii),
];

/// The command of one trial.
pub struct Action {
    pub target: String,
    pub name: &'static str,
    pub args: Value,
    /// The latest moment after the first input at which the authority ends, ms.
    pub within_ms: u64,
}

/// What the platform's own windows and provider give the run.
pub trait Desk {
    /// Readies the window for one trial and says what to run.
    fn prepare(&mut self, rig: &mut Rig, scenario: Scenario) -> Result<Action, String>;
    /// Told when the action's first input event is posted.
    fn arm(&mut self, scenario: Scenario) -> Receiver<()>;
    /// When the last event that is not a release was posted.
    fn last_sent(&self) -> Option<Instant>;
    /// Fails when a key or button is still held.
    fn released(&mut self, scenario: Scenario) -> Result<(), String>;
}

/// Each line the broker wrote to the host, and when.
#[derive(Clone, Default)]
struct Output {
    lines: Arc<Mutex<Vec<(Instant, Value)>>>,
    part: Vec<u8>,
}

impl Write for Output {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        for byte in buf {
            if *byte != b'\n' {
                self.part.push(*byte);
                continue;
            }
            if let (Ok(line), Ok(mut lines)) =
                (serde_json::from_slice(&self.part), self.lines.lock())
            {
                lines.push((Instant::now(), line));
            }
            self.part.clear();
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// The host's end of the broker's stdin.
struct Input {
    lines: Receiver<Value>,
    left: Vec<u8>,
}

impl Read for Input {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.left.is_empty() {
            match self.lines.recv() {
                Ok(line) => self.left = format!("{line}\n").into_bytes(),
                Err(_) => return Ok(0),
            }
        }
        let n = buf.len().min(self.left.len());
        buf[..n].copy_from_slice(&self.left[..n]);
        self.left.drain(..n);
        Ok(n)
    }
}

/// The install key is made and kept for this run only.
#[derive(Default)]
struct Memory(Mutex<Vec<(String, String)>>);

impl SecretStore for Memory {
    fn get(&self, entry: &str) -> Result<Option<zeroize::Zeroizing<String>>, SecretStoreError> {
        Ok(self.0.lock().ok().and_then(|kept| {
            kept.iter()
                .find(|(name, _)| name == entry)
                .map(|(_, secret)| secret.clone().into())
        }))
    }

    fn set(&self, entry: &str, secret: &str) -> Result<(), SecretStoreError> {
        if let Ok(mut kept) = self.0.lock() {
            kept.retain(|(name, _)| name != entry);
            kept.push((entry.to_owned(), secret.to_owned()));
        }
        Ok(())
    }
}

/// The broker, the test as its host, and the fake Gateway it is attached to.
pub struct Rig {
    host: Sender<Value>,
    switch: StopSwitch,
    out: Output,
    seen: usize,
    socket: WebSocket<TcpStream>,
    requests: VecDeque<Value>,
    generation: u64,
    n: u64,
    /// The grant commands run under.
    grant: String,
    /// What the broker last declared it can do.
    #[cfg(target_os = "linux")]
    declared: Option<Value>,
    broker: Option<JoinHandle<Exit>>,
    _dir: tempfile::TempDir,
}

fn now() -> u64 {
    Clock::system().now_ms()
}

impl Rig {
    /// Starts a broker over the provider `make` builds, attached to a fake Gateway.
    pub fn start<P: DesktopProvider + 'static>(
        platform: &'static str,
        make: impl FnOnce(ProviderSetup<'_>) -> Result<P, String> + Send + 'static,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let (events, queue) = mpsc::channel();
        let woken = events.clone();
        let switch = StopSwitch::new(move || {
            let _ = woken.send(Event::Stop);
        });
        let (host, lines) = mpsc::channel();
        let input = BufReader::new(Input {
            lines,
            left: Vec::new(),
        });
        spawn_reader(input, events.clone(), switch.clone()).map_err(|e| e.to_string())?;
        let out = Output::default();
        let (writer, stop) = (out.clone(), switch.clone());
        let broker = std::thread::spawn(move || {
            let options = HostOptions {
                platform,
                staging_build: true,
                folders: false,
                clock: Clock::system(),
                secrets: Box::new(|_| Box::new(Memory::default())),
                relay: Some(RelaySetup {
                    events,
                    options: RelayOptions::default(),
                }),
            };
            run(&queue, writer, stop, options, make)
        });
        let say = |line: Value| host.send(line).map_err(|e| e.to_string());
        say(json!({
            "type": "hello", "build": "app.dewee.desktop.selftest", "platform": platform,
            "data_dir": dir.path(), "server_switch_on": true, "device_opt_in": true,
        }))?;
        say(json!({
            "type": "connect", "ws_url": format!("ws://127.0.0.1:{port}/ws"),
            "relay_key": "selftest-relay-key", "device_id": DEVICE,
        }))?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let until = Instant::now() + WAIT;
        let stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if broker.is_finished() || Instant::now() >= until {
                        let said = out.lines.lock().map(|l| format!("{l:?}"));
                        return Err(format!(
                            "the broker never connected: {}",
                            said.unwrap_or_default()
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(e) => return Err(e.to_string()),
            }
        };
        stream.set_nonblocking(false).map_err(|e| e.to_string())?;
        // As the Gateway sends (Go turns Nagle's algorithm off): a revoke sent right after
        // its cancel is not held until the first is acknowledged.
        stream.set_nodelay(true).map_err(|e| e.to_string())?;
        let socket = tungstenite::accept(stream).map_err(|e| e.to_string())?;
        socket
            .get_ref()
            .set_nonblocking(true)
            .map_err(|e| e.to_string())?;
        let mut rig = Self {
            host,
            switch,
            out,
            seen: 0,
            socket,
            requests: VecDeque::new(),
            generation: 1,
            n: 0,
            grant: String::new(),
            #[cfg(target_os = "linux")]
            declared: None,
            broker: Some(broker),
            _dir: dir,
        };
        rig.attach()?;
        // The start of the input watch counts as the person's input, and input is refused
        // `busy` until they have been still for a second.
        std::thread::sleep(Duration::from_millis(1_100));
        Ok(rig)
    }

    fn attach(&mut self) -> Result<(), String> {
        let connect = self.request("connect")?;
        self.ok(
            &connect,
            json!({"protocol": 3, "role": "viewer", "user_id": "usr_selftest",
                   "tenant_id": "selftest", "is_owner": false,
                   "server": {"name": "dewee", "version": "selftest"}}),
        )?;
        let challenge = self.request("computer.device.challenge")?;
        self.ok(
            &challenge,
            json!({"nonce": "n-6f1c2a9e4b7d0a5c3e8f1b2d4a6c8e0f", "expires_at_ms": now() + 60_000}),
        )?;
        let attach = self.request("computer.device.attach")?;
        self.ok(
            &attach,
            json!({"device_id": DEVICE, "policy_epoch": EPOCH,
                   "lease": {"generation": self.generation, "state": "running"},
                   "grants": [], "server_time_ms": now()}),
        )?;
        self.line(|l| l["type"] == "state" && l["relay"] == "attached")
            .map(|_| ())
    }

    fn send(&mut self, frame: &Value) -> Result<(), String> {
        let until = Instant::now() + WAIT;
        let mut sent = self.socket.send(Message::text(frame.to_string()));
        loop {
            match sent {
                Ok(()) => return Ok(()),
                Err(tungstenite::Error::Io(e))
                    if e.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < until =>
                {
                    std::thread::sleep(Duration::from_millis(1));
                    sent = self.socket.flush();
                }
                Err(e) => return Err(format!("the socket: {e}")),
            }
        }
    }

    fn ok(&mut self, request: &Value, payload: Value) -> Result<(), String> {
        self.send(&json!({"type": "res", "id": request["id"], "ok": true, "payload": payload}))
    }

    fn event(&mut self, name: &str, payload: Value) -> Result<(), String> {
        self.send(&json!({"type": "event", "event": name, "payload": payload, "seq": 1}))
    }

    /// Reads what has arrived, answering what the Gateway answers by itself.
    fn pump(&mut self) -> Result<(), String> {
        loop {
            match self.socket.read() {
                Ok(Message::Text(text)) => {
                    let frame: Value =
                        serde_json::from_str(text.as_str()).map_err(|e| e.to_string())?;
                    #[cfg(target_os = "linux")]
                    if frame["method"] == "computer.device.capabilities" {
                        self.declared = Some(frame["params"].clone());
                    }
                    match frame["method"].as_str().unwrap_or_default() {
                        "computer.device.heartbeat" => {
                            self.ok(&frame, json!({"server_time_ms": now()}))?;
                        }
                        // As a Gateway without these methods answers: its own checks are
                        // then the only policy.
                        "computer.device.capabilities"
                        | "computer.device.policy"
                        | "computer.device.rules" => self.send(&json!({
                            "type": "res", "id": frame["id"], "ok": false,
                            "error": {"code": "INVALID_REQUEST", "message": "unknown method"},
                        }))?,
                        "computer.control.state" | "computer.device.displays" => {
                            self.ok(&frame, json!({}))?;
                        }
                        _ => self.requests.push_back(frame),
                    }
                }
                Ok(_) => {}
                Err(tungstenite::Error::Io(e)) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    let _ = self.socket.flush();
                    return Ok(());
                }
                Err(e) => return Err(format!("the socket: {e}")),
            }
        }
    }

    /// Pumps the socket until `done` gives a value.
    fn until<T>(
        &mut self,
        what: &str,
        limit: Duration,
        mut done: impl FnMut(&mut Self) -> Option<T>,
    ) -> Result<T, String> {
        let until = Instant::now() + limit;
        loop {
            self.pump()?;
            if let Some(found) = done(self) {
                return Ok(found);
            }
            if Instant::now() >= until {
                return Err(format!("no {what} within {} s", limit.as_secs()));
            }
            std::thread::sleep(Duration::from_micros(200));
        }
    }

    fn request(&mut self, method: &str) -> Result<Value, String> {
        self.until(method, WAIT, |rig| {
            let at = rig.requests.iter().position(|r| r["method"] == method)?;
            rig.requests.remove(at)
        })
    }

    /// The next line the broker wrote to the host that `matches`.
    fn line(&mut self, matches: impl Fn(&Value) -> bool) -> Result<(Instant, Value), String> {
        self.until("matching line from the broker", WAIT, |rig| {
            let lines = rig.out.lines.lock().ok()?;
            while rig.seen < lines.len() {
                rig.seen += 1;
                if matches(&lines[rig.seen - 1].1) {
                    return Some(lines[rig.seen - 1].clone());
                }
            }
            None
        })
    }

    /// Consents to a new grant on the desktop and has the Gateway create it.
    pub fn new_grant(&mut self) -> Result<(), String> {
        self.n += 1;
        let (request_id, grant_id) = (format!("req-{}", self.n), format!("g-{}", self.n));
        self.event(
            "computer.grant.request",
            json!({"device_id": DEVICE, "request_id": request_id, "agent_id": "selftest-agent",
                   "agent_name": "Self-test", "session_id": "selftest-session",
                   "mode": {"access": "control", "presence": "foreground"},
                   "resource": RESOURCE, "actions": ACTIONS}),
        )?;
        self.line(|l| l["type"] == "consent_request" && l["request_id"] == request_id.as_str())?;
        self.host
            .send(
                json!({"type": "consent", "request_id": request_id, "answer": "allow",
                         "lifetime_s": 600}),
            )
            .map_err(|e| e.to_string())?;
        let create = self.request("computer.grant.create")?;
        let issued = now();
        self.ok(
            &create,
            json!({"grant": {
                "grant_id": grant_id, "device_id": DEVICE, "agent_id": "selftest-agent",
                "session_id": "selftest-session", "mode": create["params"]["mode"],
                "resource": RESOURCE, "actions": ACTIONS,
                "consent_id": create["params"]["consent_id"], "policy_epoch": EPOCH,
                "lease_generation": self.generation, "issued_at_ms": issued,
                "expires_at_ms": issued + 600_000,
            }}),
        )?;
        let (_, state) = self.line(|l| {
            l["type"] == "grant_failed"
                || (l["type"] == "state" && l["active_grant"]["grant_id"] == grant_id.as_str())
        })?;
        if state["type"] != "state" {
            return Err(format!("the grant was refused: {state}"));
        }
        let mut indicator = json!({"type": "indicator"});
        for key in ["grant_id", "live_grants", "live_agents"] {
            if let Some(value) = state["active_grant"].get(key) {
                indicator[key] = value.clone();
            }
        }
        self.host.send(indicator).map_err(|e| e.to_string())?;
        // Answered in order, so the broker has read the indicator line before a command
        // from the socket can reach it.
        self.host
            .send(json!({"type": "public_key"}))
            .map_err(|e| e.to_string())?;
        self.line(|l| l["type"] == "public_key")?;
        self.grant = grant_id;
        Ok(())
    }

    /// Sends a command under the current grant; its id.
    fn command(&mut self, target: &str, action: &str, args: &Value) -> Result<String, String> {
        self.n += 1;
        let id = format!("cmd-{}", self.n);
        let access = match action {
            "windows.list" | "screen.capture" => "observe",
            _ => "control",
        };
        let issued = now();
        self.event(
            "computer.command",
            json!({
                "v": 1, "command_id": id, "trace_id": "selftest", "tenant_id": "selftest",
                "principal_id": "usr_selftest", "device_id": DEVICE, "target_id": target,
                "grant_id": self.grant, "agent_id": "selftest-agent",
                "session_id": "selftest-session",
                "mode": {"access": access, "presence": "foreground"}, "resource": RESOURCE,
                "action": action, "args": args, "policy_epoch": EPOCH,
                "lease_generation": self.generation,
                "issued_at_ms": issued, "deadline_ms": issued + 30_000,
            }),
        )?;
        Ok(id)
    }

    /// The outcome of command `id`, if the broker has sent it.
    fn answered(&mut self, id: &str) -> Option<Value> {
        while let Some(request) = self.requests.pop_front() {
            let _ = self.ok(&request, json!({}));
            let method = request["method"].as_str().unwrap_or_default();
            if method == "computer.command.ack" || request["params"]["command_id"] != id {
                continue;
            }
            return Some(match method {
                "computer.command.outcome_unknown" => json!({"status": "outcome_unknown"}),
                _ => request["params"]["outcome"].clone(),
            });
        }
        None
    }

    fn outcome(&mut self, id: &str) -> Result<Value, String> {
        self.until("command result", STARTS_WITHIN, |rig| rig.answered(id))
    }

    /// Runs a command and returns its output.
    pub fn run(&mut self, target: &str, action: &str, args: Value) -> Result<Value, String> {
        let id = self.command(target, action, &args)?;
        let outcome = self.outcome(&id)?;
        match outcome["status"].as_str() {
            Some("succeeded") => Ok(outcome["output"].clone()),
            _ => Err(format!("{action} gave {outcome}")),
        }
    }

    /// Ends the authority of the current grant; the moment it was sent.
    fn end_authority(&mut self, how: How, command: &str) -> Result<Instant, String> {
        match how {
            // As the Gateway does it: the cancel of what is in flight, then the revoke.
            How::Gateway => {
                let at = Instant::now();
                self.event(
                    "computer.command.cancel",
                    json!({"command_id": command, "code": "grant_revoked"}),
                )?;
                self.event(
                    "computer.grant.revoked",
                    json!({"grant_id": self.grant, "device_id": DEVICE,
                           "reason": "grant_revoked"}),
                )?;
                Ok(at)
            }
            How::Device => {
                let at = Instant::now();
                self.host
                    .send(json!({"type": "stop", "scope": "grant", "grant_id": self.grant}))
                    .map_err(|e| e.to_string())?;
                Ok(at)
            }
            How::Fence => {
                self.generation += 1;
                let at = Instant::now();
                self.event(
                    "computer.lease.fenced",
                    json!({"device_id": DEVICE, "lease_generation": self.generation,
                           "reason": "taken_over"}),
                )?;
                Ok(at)
            }
        }
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = self.host.send(json!({"type": "shutdown"}));
        if let Some(broker) = self.broker.take() {
            let _ = broker.join();
        }
    }
}

/// The samples of one cell.
#[derive(Default)]
struct Samples {
    trials: usize,
    finished_first: usize,
    missed: Vec<String>,
    to_interrupt: Vec<f64>,
    to_returned: Vec<f64>,
    to_last_input: Vec<f64>,
    to_answer: Vec<f64>,
}

fn trial(
    rig: &mut Rig,
    desk: &mut impl Desk,
    how: How,
    scenario: Scenario,
    rng: &mut Rng,
    samples: &mut Samples,
) -> Result<(), String> {
    rig.new_grant()?;
    let action = desk.prepare(rig, scenario)?;
    let underway = desk.arm(scenario);
    let id = rig.command(&action.target, action.name, &action.args)?;
    let mut early = None;
    rig.until("first input", STARTS_WITHIN, |rig| {
        match underway.try_recv() {
            Ok(()) => return Some(()),
            Err(TryRecvError::Disconnected) | Err(TryRecvError::Empty) => {}
        }
        early = rig.answered(&id);
        early.is_some().then_some(())
    })?;
    if let Some(outcome) = early {
        return Err(format!("the action ended before any input: {outcome}"));
    }
    let delay = Duration::from_millis(rng.between(0, action.within_ms));
    let from = Instant::now();
    while from.elapsed() < delay {
        rig.pump()?;
        std::thread::sleep(Duration::from_micros(500));
    }
    let lane = rig.switch.interrupt_lane();
    let ended = rig.end_authority(how, &id)?;
    let mut interrupted = None;
    let outcome = rig.until("command result", STARTS_WITHIN, |rig| {
        if interrupted.is_none() && lane.state() != LaneState::Running {
            interrupted = Some(Instant::now());
        }
        rig.answered(&id)
    })?;
    let answered = Instant::now();
    let status = outcome["status"].as_str().unwrap_or_default().to_owned();
    // The line telling the host what ran is written as soon as the command returns, after
    // held input was released; a command that sent input always has one.
    let (returned, _) = rig.line(|l| l["type"] == "activity" && l["command_id"] == id.as_str())?;
    samples.trials += 1;
    let after = returned.saturating_duration_since(ended);
    if status == "succeeded" {
        // Either it was done before the authority ended, or nothing ended it.
        if after.as_secs_f64() * 1000.0 > STOP_P95_LIMIT_MS {
            samples.missed.push(format!(
                "[ran on for {:.0} ms and succeeded]",
                ms(ended, returned)
            ));
        } else {
            samples.finished_first += 1;
        }
    } else {
        samples.to_returned.push(ms(ended, returned));
        samples.to_answer.push(ms(ended, answered));
        samples.to_interrupt.push(interrupted.map_or_else(
            || ms(ended, returned),
            |at| ms(ended, at).min(ms(ended, returned)),
        ));
        samples
            .to_last_input
            .push(desk.last_sent().map_or(0.0, |last| ms(ended, last)));
    }
    desk.released(scenario)?;
    // Nothing runs under that grant any more.
    let next = rig.command(&action.target, "windows.list", &json!({}))?;
    let refused = rig.outcome(&next)?;
    if refused["status"] != "failed" {
        return Err(format!("the next command was not refused: {refused}"));
    }
    Ok(())
}

fn cell(samples: &[f64]) -> String {
    let at = |p: f64| percentile(samples, p).map_or("-".into(), |v| format!("{v:.1}"));
    format!("{} / {} / {}", at(50.0), at(95.0), at(100.0))
}

/// Runs every cell idle and loaded, adding one step each.
pub fn steps(report: &mut Report, rig: &mut Rig, desk: &mut impl Desk) {
    let mut rng = Rng::new();
    for loaded in [false, true] {
        let load = match loaded.then(Load::start).transpose() {
            Ok(load) => load,
            Err(e) => return report.step("CPU load", Outcome::Fail(e)),
        };
        let load_name = load.as_ref().map_or_else(
            || "idle".to_owned(),
            |l| format!("{} CPU burners", l.processes()),
        );
        for &(how, scenario) in CELLS {
            let name = format!("{} while {} ({load_name})", how.name(), scenario.name());
            let mut samples = Samples::default();
            let mut wrong = Vec::new();
            for n in 1..=trials() {
                if let Err(e) = trial(rig, desk, how, scenario, &mut rng, &mut samples) {
                    wrong.push(format!("trial {n}: {e}"));
                    if wrong.len() == 3 {
                        break;
                    }
                }
            }
            let measured = samples.to_returned.len();
            let detail = format!(
                "{measured} of {} trials ended mid-action ({} finished first); ms p50/p95/max: \
                 to interrupt {}, to returned and released {}, to last input {}, to answer at \
                 the Gateway {}",
                samples.trials,
                samples.finished_first,
                cell(&samples.to_interrupt),
                cell(&samples.to_returned),
                cell(&samples.to_last_input),
                cell(&samples.to_answer),
            );
            let within = |samples: &[f64]| {
                percentile(samples, 95.0).is_some_and(|p95| p95 <= STOP_P95_LIMIT_MS)
            };
            let outcome = if !wrong.is_empty() {
                Outcome::Fail(format!("{detail}; {}", wrong.join("; ")))
            } else if !samples.missed.is_empty() {
                Outcome::Fail(format!(
                    "{detail}; {} not ended: {}",
                    samples.missed.len(),
                    samples.missed.join(", ")
                ))
            } else if measured * 2 < trials() {
                Outcome::Fail(format!("{detail}; too few ended mid-action to judge"))
            } else if within(&samples.to_returned) && within(&samples.to_answer) {
                Outcome::Pass(detail)
            } else {
                Outcome::Fail(format!("{detail}; over {STOP_P95_LIMIT_MS} ms"))
            };
            report.step(name, outcome);
        }
    }
}
