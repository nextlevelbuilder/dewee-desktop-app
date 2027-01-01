//! The Gateway relay against a fake Gateway: an in-process WebSocket server on the
//! loopback that plays the Gateway's side of the Computer Use device protocol, while the
//! test also plays the desktop host on the broker's IPC.

mod support {
    pub mod pki;
}
// How soon a revoke stops real input, on a Windows desktop.
#[cfg(all(windows, feature = "staging-build"))]
#[path = "support/windows_revoke.rs"]
mod windows_revoke;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use dewee_desktop_control::{
    AppId, BackgroundReason, BackgroundSupport, Bounds, Clock, DesktopProvider, DisplayId,
    DisplayInfo, ElementHandle, ElementLanes, FakeProvider, Hook, LiveDisplays, LiveTakeover,
    ProviderError, TakeoverSupport, WindowId,
};
use dewee_device_broker::{LaneState, StopLane, CONSENT_TTL_MS, MAX_CONSENTS};
use dewee_device_host::broker::StopSwitch;
use dewee_device_host::host::{run, spawn_reader, Event, Exit, HostOptions, ProviderSetup};
use dewee_device_host::install_key::{SecretStore, SecretStoreError};
use dewee_device_host::ipc::parse_host_message;
use dewee_device_host::relay::pin::pin_of;
use dewee_device_host::relay::{RelayOptions, RelaySetup, MAX_EARLY_EVENTS};
use dewee_device_protocol::{attach_message, params_digest, DeviceId};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use rustls::client::danger::ServerCertVerifier;
use rustls::client::WebPkiServerVerifier;
use rustls::{RootCertStore, ServerConfig, ServerConnection, StreamOwned};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use tungstenite::{Message, WebSocket};
use zeroize::Zeroizing;

const RELAY_KEY: &str = "rk-relay-key-never-shown";
const DEVICE: &str = "dev-1";
const TENANT: &str = "0193a5b0-7000-7000-8000-000000000223";
const MEMBER: &str = "usr_0123456789abcdef0123456789abcdef";
const EPOCH: u64 = 7;
const GENERATION: u64 = 3;
const WAIT: Duration = Duration::from_secs(10);
/// How often the broker under test sends a heartbeat. Three without an answer end its
/// socket, and the Gateway here answers only while a test reads from it.
const HEARTBEAT: Duration = Duration::from_millis(500);

/// Everything the broker wrote to the host, and when it finished each line: how long
/// there was of it then, and the time.
#[derive(Clone, Default)]
// The times are read by the Windows revoke measurement alone.
#[cfg_attr(not(all(windows, feature = "staging-build")), allow(dead_code))]
struct Output(Arc<Mutex<Vec<u8>>>, Arc<Mutex<Vec<(usize, Instant)>>>);

impl Write for Output {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let mut out = self.0.lock().unwrap();
        out.extend_from_slice(buf);
        if buf.ends_with(b"\n") {
            self.1.lock().unwrap().push((out.len(), Instant::now()));
        }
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

struct Shared(Arc<MemoryStore>);

impl SecretStore for Shared {
    fn get(&self, entry: &str) -> Result<Option<Zeroizing<String>>, SecretStoreError> {
        self.0.get(entry)
    }

    fn set(&self, entry: &str, secret: &str) -> Result<(), SecretStoreError> {
        self.0.set(entry, secret)
    }
}

/// How often the test broker compares the display generation while attached.
const DISPLAY_POLL: Duration = Duration::from_millis(20);
/// How long its displays must settle before an update.
const DEBOUNCE: Duration = Duration::from_millis(300);
/// Its first wait after an update over the Gateway's limit.
const RETRY_MIN: Duration = Duration::from_millis(600);

/// The broker, run as the binary runs it, with the test as its host.
/// The host's end of the reader's input.
struct Lines {
    input: mpsc::Receiver<Value>,
    left: Vec<u8>,
}

impl Read for Lines {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.left.is_empty() {
            match self.input.recv() {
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

struct Broker {
    events: Sender<Event>,
    switch: StopSwitch,
    out: Output,
    seen: usize,
    thread: Option<JoinHandle<Exit>>,
    _dir: tempfile::TempDir,
}

impl Broker {
    fn start(provider: FakeProvider) -> Self {
        Self::with_backoff(
            provider,
            Duration::from_millis(50),
            Duration::from_millis(200),
        )
    }

    /// A broker whose relay backs off from `backoff_min` doubling to `backoff_max`.
    fn with_backoff(provider: FakeProvider, backoff_min: Duration, backoff_max: Duration) -> Self {
        Self::with_clock(provider, backoff_min, backoff_max, Clock::system())
    }

    /// A broker on `clock`, whose relay backs off from `backoff_min` to `backoff_max`.
    fn with_clock(
        provider: FakeProvider,
        backoff_min: Duration,
        backoff_max: Duration,
        clock: Clock,
    ) -> Self {
        Self::with_trust(provider, backoff_min, backoff_max, clock, None)
    }

    /// Like [`Broker::with_clock`], trusting `wss://` chains as `base_verifier` does.
    fn with_trust(
        provider: FakeProvider,
        backoff_min: Duration,
        backoff_max: Duration,
        clock: Clock,
        base_verifier: Option<Arc<dyn ServerCertVerifier>>,
    ) -> Self {
        Self::with_factory(
            "linux",
            HEARTBEAT,
            (backoff_min, backoff_max),
            clock,
            base_verifier,
            move |_| Ok(provider),
        )
    }

    /// A broker whose provider `make_provider` builds on the broker's thread, on the
    /// `platform` it says it is, sending a heartbeat every `heartbeat`.
    fn with_factory<P: DesktopProvider + 'static>(
        platform: &'static str,
        heartbeat: Duration,
        backoff: (Duration, Duration),
        clock: Clock,
        base_verifier: Option<Arc<dyn ServerCertVerifier>>,
        make_provider: impl FnOnce(ProviderSetup<'_>) -> Result<P, String> + Send + 'static,
    ) -> Self {
        let poll = (Duration::from_millis(10), Duration::from_millis(5));
        Self::polled(
            poll,
            platform,
            heartbeat,
            backoff,
            clock,
            base_verifier,
            make_provider,
        )
    }

    /// Like [`Broker::with_factory`], with a relay that waits at most `poll` at a time
    /// while idle and `poll_running` while a command waits for its answer.
    #[allow(clippy::too_many_arguments)]
    fn polled<P: DesktopProvider + 'static>(
        (poll, poll_running): (Duration, Duration),
        platform: &'static str,
        heartbeat: Duration,
        (backoff_min, backoff_max): (Duration, Duration),
        clock: Clock,
        base_verifier: Option<Arc<dyn ServerCertVerifier>>,
        make_provider: impl FnOnce(ProviderSetup<'_>) -> Result<P, String> + Send + 'static,
    ) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let (tx, rx) = mpsc::channel();
        let stop = tx.clone();
        let switch = StopSwitch::new(move || {
            let _ = stop.send(Event::Stop);
        });
        let relay = tx.clone();
        let reader_switch = switch.clone();
        let out = Output::default();
        let writer = out.clone();
        // Built on the broker's thread, as the binary builds them: the secure-store
        // factory stays on the thread that uses it.
        let thread = std::thread::spawn(move || {
            let store = Arc::new(MemoryStore::default());
            let options = HostOptions {
                platform,
                staging_build: true,
                folders: true,
                clock,
                secrets: Box::new(move |_| Box::new(Shared(Arc::clone(&store)))),
                relay: Some(RelaySetup {
                    events: relay,
                    options: RelayOptions {
                        heartbeat,
                        backoff_min,
                        backoff_max,
                        io_timeout: Duration::from_secs(5),
                        poll,
                        poll_running,
                        display_poll: DISPLAY_POLL,
                        capabilities_poll: DISPLAY_POLL,
                        displays_debounce: DEBOUNCE,
                        displays_retry_min: RETRY_MIN,
                        displays_retry_max: RETRY_MIN * 2,
                        base_verifier,
                    },
                }),
            };
            run(&rx, writer, switch, options, make_provider)
        });
        let broker = Self {
            events: tx,
            switch: reader_switch,
            out,
            seen: 0,
            thread: Some(thread),
            _dir: dir,
        };
        let data_dir = broker._dir.path().to_str().unwrap().to_owned();
        broker.host(json!({
            "type": "hello", "build": "app.dewee.desktop.test", "platform": platform,
            "data_dir": data_dir, "server_switch_on": true, "device_opt_in": true,
        }));
        broker
    }

    /// Sends host messages through the reader, as the binary reads them: what the reader
    /// does itself happens before the broker's thread gets to the line.
    fn read_by_reader(&self) -> Sender<Value> {
        let (lines, input) = mpsc::channel::<Value>();
        let input = BufReader::new(Lines {
            input,
            left: Vec::new(),
        });
        spawn_reader(input, self.events.clone(), self.switch.clone()).unwrap();
        lines
    }

    /// Sends a host message.
    fn host(&self, message: Value) {
        let line = message.to_string();
        self.events
            .send(Event::Line(parse_host_message(line.as_bytes())))
            .unwrap();
    }

    /// The host's indicator shows what `state` says.
    fn indicate(&self, state: &Value) {
        let mut line = json!({"type": "indicator"});
        for key in ["grant_id", "live_grants", "live_agents"] {
            if let Some(value) = state["active_grant"].get(key) {
                line[key] = value.clone();
            }
        }
        self.host(line);
    }

    /// The next message the broker wrote that `matches`, pumping the Gateway meanwhile so
    /// heartbeats are answered. Earlier messages that do not match are skipped.
    fn expect(
        &mut self,
        gateway: &mut Option<&mut Peer>,
        matches: impl Fn(&Value) -> bool,
    ) -> Value {
        self.expect_pumping(
            || match gateway {
                Some(peer) => peer.pump(Duration::from_millis(20)),
                None => std::thread::sleep(Duration::from_millis(20)),
            },
            matches,
        )
    }

    /// Like [`Broker::expect`], running `pump` while nothing matches.
    fn expect_pumping(
        &mut self,
        mut pump: impl FnMut(),
        matches: impl Fn(&Value) -> bool,
    ) -> Value {
        let until = Instant::now() + WAIT;
        loop {
            let lines = self.out.lines();
            while self.seen < lines.len() {
                let line = lines[self.seen].clone();
                self.seen += 1;
                if matches(&line) {
                    return line;
                }
            }
            assert!(Instant::now() < until, "no matching message in {lines:#?}");
            pump();
        }
    }

    fn public_key(&mut self) -> VerifyingKey {
        self.host(json!({"type": "public_key"}));
        let line = self.expect(&mut None, |l| l["type"] == "public_key");
        let text = line["key"]
            .as_str()
            .unwrap()
            .strip_prefix("ed25519:")
            .unwrap();
        let bytes: [u8; 32] = STANDARD.decode(text).unwrap().try_into().unwrap();
        VerifyingKey::from_bytes(&bytes).unwrap()
    }

    fn connect(&self, url: &str) {
        self.host(json!({
            "type": "connect", "ws_url": url, "relay_key": RELAY_KEY, "device_id": DEVICE,
        }));
    }

    fn finish(mut self) -> Output {
        self.host(json!({"type": "shutdown"}));
        let exit = self.thread.take().unwrap().join().unwrap();
        assert_eq!(exit, Exit::Clean);
        let text = self.out.text();
        assert!(!text.contains(RELAY_KEY), "the relay key reached the host");
        self.out.clone()
    }
}

/// The fake Gateway's listening socket.
struct Gateway {
    listener: TcpListener,
}

impl Gateway {
    fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        Self { listener }
    }

    fn url(&self) -> String {
        format!(
            "ws://127.0.0.1:{}/ws",
            self.listener.local_addr().unwrap().port()
        )
    }

    fn try_accept(&self, within: Duration) -> Option<Peer> {
        let until = Instant::now() + within;
        loop {
            match self.listener.accept() {
                Ok((stream, _)) => {
                    stream.set_nonblocking(false).unwrap();
                    // As the Gateway sends (Go turns Nagle's algorithm off).
                    stream.set_nodelay(true).unwrap();
                    stream
                        .set_read_timeout(Some(Duration::from_secs(5)))
                        .unwrap();
                    let ws = tungstenite::accept(stream).unwrap();
                    // Polled without a read timeout: on Windows a timed-out blocking read
                    // can fail with os error 997 and leave the socket unusable.
                    ws.get_ref().set_read_timeout(None).unwrap();
                    ws.get_ref().set_nonblocking(true).unwrap();
                    return Some(Peer {
                        ws,
                        requests: VecDeque::new(),
                        heartbeats: 0,
                        pongs: 0,
                        answer_heartbeats: true,
                        answer_policy: true,
                        closed: false,
                        declared: None,
                        refuses_pictures: false,
                        policy: None,
                        rules: None,
                        displays: reported(&FakeProvider::default().displays),
                        platform: "linux",
                    });
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if Instant::now() >= until {
                        return None;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(e) => panic!("accept: {e}"),
            }
        }
    }

    fn accept(&self) -> Peer {
        self.try_accept(WAIT).expect("the broker never connected")
    }
}

/// One broker socket, as the Gateway sees it.
struct Peer<S: Read + Write = TcpStream> {
    ws: WebSocket<S>,
    requests: VecDeque<Value>,
    heartbeats: usize,
    /// Pongs received.
    pongs: usize,
    /// Heartbeats are answered as they come; when false they are kept as requests.
    answer_heartbeats: bool,
    /// Policy reads are answered as they come; when false they are kept as requests.
    answer_policy: bool,
    closed: bool,
    /// The capability declaration received last. A Gateway without the policy method is
    /// an older one, which refuses it.
    declared: Option<Value>,
    /// A Gateway from before window pictures: it refuses a declaration that offers them.
    refuses_pictures: bool,
    /// The workspace policy's effects and epoch, answered as asked for. `None` is a Gateway
    /// without `computer.device.policy`.
    policy: Option<(u64, Value)>,
    /// The workspace rules and the epoch they are answered for, asked for after each
    /// policy. `None` is a Gateway without `computer.device.rules`.
    rules: Option<(u64, Value)>,
    /// The displays the attach must report.
    displays: Value,
    /// The platform the attach must report.
    platform: &'static str,
}

impl<S: Read + Write> Peer<S> {
    /// Reads for up to `within`, answering heartbeats and keeping other requests.
    fn pump(&mut self, within: Duration) {
        let until = Instant::now() + within;
        thread_local!(static PUMPED: std::cell::Cell<Option<Instant>> = Default::default());
        while !self.closed && Instant::now() < until {
            if let Some(gap) = PUMPED.with(|p| p.replace(Some(Instant::now()))).map(|at| at.elapsed())
            {
                if gap > Duration::from_millis(700) {
                    eprintln!("TMP fake gateway: not read for {} ms", gap.as_millis());
                }
            }
            match self.ws.read() {
                Ok(Message::Text(text)) => {
                    let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                    assert_eq!(frame["type"], "req", "{frame}");
                    if frame["method"] == "computer.device.heartbeat" && self.answer_heartbeats {
                        assert_eq!(frame["params"], json!({"device_id": DEVICE}));
                        self.heartbeats += 1;
                        self.ok(&frame, json!({"server_time_ms": now()}));
                    } else if frame["method"] == "computer.device.policy" && self.answer_policy {
                        assert_eq!(frame["params"], json!({"device_id": DEVICE}));
                        match self.policy.clone() {
                            Some((epoch, capabilities)) => self.ok(
                                &frame,
                                json!({"device_id": DEVICE, "policy_epoch": epoch,
                                       "preset": "adaptive", "capabilities": capabilities}),
                            ),
                            None => self.fail(&frame, "INVALID_REQUEST"),
                        }
                    } else if frame["method"] == "computer.device.capabilities" {
                        assert_eq!(frame["params"]["device_id"], DEVICE);
                        self.declared = Some(frame["params"].clone());
                        let pictures = frame["params"]["background"]["actions"]
                            .as_array()
                            .is_some_and(|a| a.contains(&json!("elements.capture")));
                        match self.policy {
                            Some(_) if !(pictures && self.refuses_pictures) => {
                                self.ok(&frame, json!({}))
                            }
                            _ => self.fail(&frame, "INVALID_REQUEST"),
                        }
                    } else if frame["method"] == "computer.device.rules" && self.answer_policy {
                        assert_eq!(frame["params"], json!({"device_id": DEVICE}));
                        match self.rules.clone() {
                            Some((epoch, rules)) => self.ok(
                                &frame,
                                json!({"device_id": DEVICE, "policy_epoch": epoch, "rules": rules}),
                            ),
                            None => self.fail(&frame, "INVALID_REQUEST"),
                        }
                    } else {
                        self.requests.push_back(frame);
                    }
                }
                Ok(Message::Close(frame)) => {
                    eprintln!("fake gateway: the device closed the socket: {frame:?}");
                    self.closed = true;
                }
                Ok(Message::Pong(_)) => self.pongs += 1,
                Ok(_) => {}
                Err(tungstenite::Error::Io(e))
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) =>
                {
                    let _ = self.ws.flush();
                    std::thread::sleep(Duration::from_millis(1));
                }
                Err(e) => {
                    eprintln!("fake gateway: the socket ended: {e}");
                    self.closed = true;
                }
            }
        }
    }

    /// The next request, which must call `method`.
    fn expect(&mut self, method: &str) -> Value {
        let until = Instant::now() + WAIT;
        loop {
            if let Some(req) = self.requests.pop_front() {
                assert_eq!(req["method"], method, "{req}");
                return req;
            }
            assert!(!self.closed, "the socket closed waiting for {method}");
            assert!(Instant::now() < until, "no {method}");
            self.pump(Duration::from_millis(20));
        }
    }

    /// The next request, whatever its method.
    fn next_request(&mut self) -> Value {
        let until = Instant::now() + WAIT;
        loop {
            if let Some(req) = self.requests.pop_front() {
                return req;
            }
            assert!(!self.closed, "the socket closed waiting for a request");
            assert!(Instant::now() < until, "no request");
            self.pump(Duration::from_millis(20));
        }
    }

    /// Waits until the device's relay has read everything sent so far: it answers a ping
    /// only once it has read it, after what came before.
    fn read_by_device(&mut self) {
        let answered = self.pongs;
        self.ws.send(Message::Ping(Default::default())).unwrap();
        let until = Instant::now() + WAIT;
        while self.pongs == answered {
            assert!(!self.closed, "the socket closed waiting for a pong");
            assert!(Instant::now() < until, "no pong");
            self.pump(Duration::from_millis(5));
        }
    }

    /// Nothing but heartbeats arrives for `within`.
    fn quiet(&mut self, within: Duration) {
        self.pump(within);
        assert!(self.requests.is_empty(), "{:?}", self.requests);
    }

    /// Sends `frame`, waiting out a full socket buffer (the socket does not block).
    fn send(&mut self, frame: Value) {
        let mut sent = self.ws.send(Message::text(frame.to_string()));
        let until = Instant::now() + WAIT;
        while let Err(tungstenite::Error::Io(e)) = &sent {
            if e.kind() != std::io::ErrorKind::WouldBlock || Instant::now() >= until {
                break;
            }
            std::thread::sleep(Duration::from_millis(1));
            sent = self.ws.flush();
        }
        sent.unwrap();
    }

    fn ok(&mut self, req: &Value, payload: Value) {
        self.send(json!({"type": "res", "id": req["id"], "ok": true, "payload": payload}));
    }

    fn fail(&mut self, req: &Value, code: &str) {
        self.send(json!({
            "type": "res", "id": req["id"], "ok": false,
            "error": {"code": code, "message": "refused"},
        }));
    }

    fn event(&mut self, name: &str, payload: Value) {
        self.send(json!({"type": "event", "event": name, "payload": payload, "seq": 1}));
    }

    /// Plays connect, challenge and attach, checking the proof against `key`.
    fn attach(&mut self, key: &VerifyingKey, generation: u64, state: &str, grants: Value) {
        let attach = self.attach_request(key);
        self.ok(
            &attach,
            json!({"device_id": DEVICE, "policy_epoch": EPOCH,
                   "lease": {"generation": generation, "state": state},
                   "grants": grants, "server_time_ms": now()}),
        );
    }

    /// Answers `connect` and the challenge, checks the signed attach request and returns
    /// it, unanswered.
    fn attach_request(&mut self, key: &VerifyingKey) -> Value {
        let connect = self.expect("connect");
        assert_eq!(connect["params"], json!({"token": RELAY_KEY}));
        self.ok(
            &connect,
            json!({"protocol": 3, "role": "viewer", "user_id": MEMBER, "tenant_id": TENANT,
                   "is_owner": false, "server": {"name": "dewee", "version": "test"}}),
        );
        let challenge = self.expect("computer.device.challenge");
        assert_eq!(challenge["params"], json!({"device_id": DEVICE}));
        let nonce = "n-6f1c2a9e4b7d0a5c3e8f1b2d4a6c8e0f";
        self.ok(
            &challenge,
            json!({"nonce": nonce, "expires_at_ms": now() + 60_000}),
        );
        let attach = self.expect("computer.device.attach");
        let p = &attach["params"];
        assert_eq!(p["device_id"], DEVICE);
        assert_eq!(p["nonce"], nonce);
        assert_eq!(p["platform"], self.platform);
        assert!(!p["broker_version"].as_str().unwrap().is_empty());
        assert!(!p["actions"].as_array().unwrap().is_empty());
        assert_eq!(p["displays"], self.displays);
        let signature = p["signature"]
            .as_str()
            .unwrap()
            .strip_prefix("ed25519:")
            .unwrap();
        let signature: [u8; 64] = STANDARD.decode(signature).unwrap().try_into().unwrap();
        let message = attach_message(&DeviceId::new(DEVICE).unwrap(), nonce).unwrap();
        key.verify(&message, &Signature::from_bytes(&signature))
            .expect("the attach signature verifies against the install key");
        attach
    }
}

fn now() -> u64 {
    Clock::system().now_ms()
}

fn is_state(relay: &'static str) -> impl Fn(&Value) -> bool {
    move |l| l["type"] == "state" && l["relay"] == relay
}

/// A broker attached to the fake Gateway at generation 3.
/// `list` as an attach reports it.
fn reported(list: &[DisplayInfo]) -> Value {
    list.iter()
        .map(|d| {
            json!({"id": d.id.as_str(),
                   "bounds": {"x": d.bounds.x, "y": d.bounds.y,
                              "width": d.bounds.width, "height": d.bounds.height},
                   "scale_factor": d.scale_factor, "primary": d.primary})
        })
        .collect()
}

fn attached(provider: FakeProvider) -> (Broker, Gateway, Peer, VerifyingKey) {
    let mut broker = Broker::start(provider);
    let key = broker.public_key();
    let gateway = Gateway::new();
    broker.connect(&gateway.url());
    let mut peer = gateway.accept();
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    (broker, gateway, peer, key)
}

/// Relays a grant request, consents to it in the host, and creates the grant at
/// `generation` as the Gateway would. Returns the grant id.
fn grant(
    broker: &mut Broker,
    peer: &mut Peer,
    n: u32,
    access: &str,
    actions: Value,
    generation: u64,
) -> String {
    grant_lasting(broker, peer, n, access, actions, generation, 600_000)
}

/// As [`grant`], with the Gateway giving it only `lifetime_ms`.
fn grant_lasting(
    broker: &mut Broker,
    peer: &mut Peer,
    n: u32,
    access: &str,
    actions: Value,
    generation: u64,
    lifetime_ms: u64,
) -> String {
    let request_id = format!("req-{n}");
    peer.event(
        "computer.grant.request",
        json!({"device_id": DEVICE, "request_id": request_id, "agent_id": "agent-1",
               "agent_name": "Research assistant", "session_id": "sess-1",
               "mode": {"access": access, "presence": "foreground"},
               "resource": "desktop:dev-1", "actions": actions}),
    );
    let prompt = broker.expect(&mut Some(&mut *peer), |l| l["type"] == "consent_request");
    assert_eq!(prompt["request_id"], request_id);
    broker.host(
        json!({"type": "consent", "request_id": request_id, "answer": "allow",
                       "lifetime_s": 600}),
    );
    let create = peer.expect("computer.grant.create");
    let p = &create["params"];
    assert_eq!(p["device_id"], DEVICE);
    assert_eq!(p["actions"], actions);
    assert_eq!(p["ttl_seconds"], 600);
    let consent_id = p["consent_id"].as_str().unwrap();
    let grant_id = format!("g-{n}");
    let issued = now();
    let written = broker.out.lines().len();
    peer.ok(
        &create,
        json!({"grant": {
            "grant_id": grant_id, "device_id": DEVICE, "agent_id": "agent-1",
            "session_id": "sess-1", "mode": p["mode"], "resource": "desktop:dev-1",
            "actions": actions, "consent_id": consent_id, "policy_epoch": EPOCH,
            "lease_generation": generation, "issued_at_ms": issued,
            "expires_at_ms": issued + lifetime_ms,
        }}),
    );
    // As the desktop host does: it reads the grant in the state, and says its indicator shows.
    let until = Instant::now() + WAIT;
    let told = loop {
        let lines = broker.out.lines();
        let told = lines[written..]
            .iter()
            .find(|l| l["type"] == "state" || l["type"] == "grant_failed");
        if let Some(told) = told {
            break told.clone();
        }
        assert!(Instant::now() < until, "the grant was not reported");
        peer.pump(Duration::from_millis(5));
    };
    if told["type"] == "state" {
        broker.indicate(&told);
    }
    grant_id
}

fn command(
    id: &str,
    grant_id: &str,
    access: &str,
    action: &str,
    args: Value,
    epoch: u64,
    generation: u64,
) -> Value {
    let issued = now();
    json!({
        "v": 1, "command_id": id, "trace_id": "trace-1", "tenant_id": TENANT,
        "principal_id": MEMBER, "device_id": DEVICE, "target_id": "screen",
        "grant_id": grant_id, "agent_id": "agent-1", "session_id": "sess-1",
        "mode": {"access": access, "presence": "foreground"}, "resource": "desktop:dev-1",
        "action": action, "args": args, "policy_epoch": epoch, "lease_generation": generation,
        "issued_at_ms": issued, "deadline_ms": issued + 30_000,
    })
}

/// Sends a command and returns the result's outcome after its ACK.
fn run_command(peer: &mut Peer, cmd: Value) -> Value {
    let id = cmd["command_id"].clone();
    peer.event("computer.command", cmd);
    let ack = peer.expect("computer.command.ack");
    assert_eq!(ack["params"]["kind"], "ack");
    assert_eq!(ack["params"]["command_id"], id);
    let result = peer.expect("computer.command.result");
    assert_eq!(result["params"]["command_id"], id);
    peer.ok(&ack, json!({}));
    peer.ok(&result, json!({}));
    result["params"]["outcome"].clone()
}

fn refused(outcome: &Value, code: &str) {
    assert_eq!(outcome["status"], "failed", "{outcome}");
    assert_eq!(outcome["code"], code, "{outcome}");
}

const FIXTURE_APP: &str = "app:dev.dewee.fixture";

fn background_request(request_id: &str) -> Value {
    json!({"device_id": DEVICE, "request_id": request_id, "agent_id": "agent-1",
           "agent_name": "Research assistant", "session_id": "sess-1",
           "mode": {"access": "control", "presence": "background"},
           "resource": FIXTURE_APP,
           "actions": ["elements.find", "elements.read", "elements.press",
                       "elements.set_value"]})
}

/// A background element command on `target`, under the grant `g-bg`.
fn element_command(id: &str, target: &str, action: &str, args: Value) -> Value {
    let mut cmd = command(id, "g-bg", "control", action, args, EPOCH, GENERATION);
    cmd["mode"]["presence"] = json!("background");
    cmd["resource"] = json!(FIXTURE_APP);
    cmd["target_id"] = json!(target);
    cmd
}

#[test]
fn a_device_without_background_actions_says_so_and_asks_the_person_nothing() {
    let (mut broker, _gateway, mut peer, _key) = attached(FakeProvider::default());
    let until = Instant::now() + WAIT;
    while peer.declared.is_none() {
        assert!(Instant::now() < until, "no capability declaration");
        peer.pump(Duration::from_millis(20));
    }
    let background = &peer.declared.as_ref().unwrap()["background"];
    assert_eq!(background["actions"], json!([]));
    assert_eq!(background["reason"], "not_implemented");
    assert_eq!(background["isolation"], "none");

    peer.event("computer.grant.request", background_request("req-bg"));
    peer.event(
        "computer.grant.request",
        json!({"device_id": DEVICE, "request_id": "req-fg", "agent_id": "agent-1",
               "agent_name": "Research assistant", "session_id": "sess-1",
               "mode": {"access": "observe", "presence": "foreground"},
               "resource": "desktop:dev-1", "actions": ["screen.capture"]}),
    );
    let prompt = broker.expect(&mut Some(&mut peer), |l| l["type"] == "consent_request");
    assert_eq!(prompt["request_id"], "req-fg");
}

/// The background grant `g-bg`, consented to in the host and created at the Gateway's
/// generation.
fn background_grant(broker: &mut Broker, peer: &mut Peer) {
    background_grant_of(broker, peer, "req-bg", FIXTURE_APP, "g-bg");
}

/// As [`background_grant`], of the application `resource`, asked as `request_id`.
fn background_grant_of(
    broker: &mut Broker,
    peer: &mut Peer,
    request_id: &str,
    resource: &str,
    grant_id: &str,
) {
    let mut request = background_request(request_id);
    request["resource"] = json!(resource);
    background_grant_with(broker, peer, request, grant_id);
}

/// As [`background_grant_of`], of what `request` asks for.
fn background_grant_with(broker: &mut Broker, peer: &mut Peer, request: Value, grant_id: &str) {
    let request_id = request["request_id"].clone();
    let resource = request["resource"].clone();
    peer.event("computer.grant.request", request);
    let prompt = broker.expect(&mut Some(&mut *peer), |l| l["type"] == "consent_request");
    assert_eq!(prompt["mode"]["presence"], "background");
    broker.host(
        json!({"type": "consent", "request_id": request_id, "answer": "allow", "lifetime_s": 600}),
    );
    let create = peer.expect("computer.grant.create");
    let p = &create["params"];
    let issued = now();
    let written = broker.out.lines().len();
    peer.ok(
        &create,
        json!({"grant": {
            "grant_id": grant_id, "device_id": DEVICE, "agent_id": "agent-1",
            "session_id": "sess-1", "mode": p["mode"], "resource": resource,
            "actions": p["actions"], "consent_id": p["consent_id"], "policy_epoch": EPOCH,
            "lease_generation": GENERATION, "issued_at_ms": issued,
            "expires_at_ms": issued + 600_000,
        }}),
    );
    let until = Instant::now() + WAIT;
    let state = loop {
        if let Some(l) = broker.out.lines()[written..]
            .iter()
            .find(|l| l["type"] == "state")
        {
            break l.clone();
        }
        assert!(Instant::now() < until, "the grant was not reported");
        peer.pump(Duration::from_millis(5));
    };
    broker.indicate(&state);
}

#[test]
fn background_element_commands_run_through_the_relay() {
    let (mut broker, _gateway, mut peer, _key) = attached(FakeProvider::with_background());
    background_grant(&mut broker, &mut peer);
    let declared = peer.declared.clone().expect("declared after the attach");
    assert_eq!(declared["background"]["isolation"], "application");
    assert_eq!(declared["background"]["max_concurrent"], 1);

    let found = run_command(
        &mut peer,
        element_command(
            "c-find",
            FIXTURE_APP,
            "elements.find",
            json!({"name": "Save"}),
        ),
    );
    assert_eq!(found["status"], "succeeded", "{found}");
    let element = &found["output"]["elements"][0];
    assert_eq!(element["actions"], json!(["press"]));
    let pressed = run_command(
        &mut peer,
        element_command(
            "c-press",
            "window:fixture-1",
            "elements.press",
            json!({"window_id": "fixture-1", "element_id": element["element_id"]}),
        ),
    );
    assert_eq!(pressed, json!({"status": "succeeded", "output": {}}));
}

#[test]
fn waiting_background_commands_run_in_order_within_the_queue_bound_and_honour_a_cancel() {
    let (release, held) = std::sync::mpsc::channel::<()>();
    let mut provider = FakeProvider::with_background();
    provider.during_element_preflight = Some(Hook(Box::new(move || {
        let _ = held.recv_timeout(WAIT);
    })));
    let (mut broker, _gateway, mut peer, _key) = attached(provider);
    background_grant(&mut broker, &mut peer);
    let find = |id: &str| element_command(id, FIXTURE_APP, "elements.find", json!({}));

    peer.event("computer.command", find("q-1"));
    assert_eq!(
        peer.expect("computer.command.ack")["params"]["command_id"],
        "q-1"
    );
    // Ten more arrive while the first is held in the provider, and one is cancelled.
    for n in 2..=11 {
        peer.event("computer.command", find(&format!("q-{n}")));
    }
    peer.event(
        "computer.command.cancel",
        json!({"command_id": "q-3", "code": "cancelled"}),
    );
    peer.quiet(Duration::from_millis(300));
    release.send(()).unwrap();

    let mut answered = Vec::new();
    while answered.len() < 11 {
        let frame = peer.next_request();
        let id = frame["params"]["command_id"].as_str().unwrap().to_owned();
        peer.ok(&frame, json!({}));
        if frame["method"] == "computer.command.result" {
            let outcome = &frame["params"]["outcome"];
            let code = outcome["code"].as_str().unwrap_or("succeeded").to_owned();
            answered.push((id, code));
        }
    }
    let expected: Vec<(String, String)> = [
        (1, "succeeded"),
        (3, "cancelled"),
        (11, "busy"),
        (2, "succeeded"),
        (4, "succeeded"),
        (5, "succeeded"),
        (6, "succeeded"),
        (7, "succeeded"),
        (8, "succeeded"),
        (9, "succeeded"),
        (10, "succeeded"),
    ]
    .map(|(n, code)| (format!("q-{n}"), code.to_owned()))
    .into();
    assert_eq!(answered, expected);
}

#[test]
fn a_waiting_command_sent_again_after_its_cancel_still_does_not_run() {
    let hold = || {
        let (release, held) = std::sync::mpsc::channel::<()>();
        let (holding, is_holding) = std::sync::mpsc::channel::<()>();
        let hook = Hook(Box::new(move || {
            let _ = holding.send(());
            let _ = held.recv_timeout(WAIT);
        }));
        (hook, is_holding, release)
    };
    let (first, holding_first, release_first) = hold();
    let (second, holding_second, release_second) = hold();
    let mut provider = FakeProvider::with_background();
    provider.during_element_preflight = Some(first);
    provider.during_next_element_preflight = Some(second);
    let (mut broker, _gateway, mut peer, _key) = attached(provider);
    background_grant(&mut broker, &mut peer);
    let find = |id: &str| element_command(id, FIXTURE_APP, "elements.find", json!({}));
    // The second and third commands reach the broker while it is held in the first, so it
    // takes both before it runs the second.
    peer.event("computer.command", find("q-1"));
    holding_first.recv_timeout(WAIT).expect("the first command");
    peer.event("computer.command", find("q-2"));
    peer.event("computer.command", find("q-3"));
    peer.read_by_device();
    release_first.send(()).unwrap();
    // Now the second is held and the third waits behind it.
    holding_second
        .recv_timeout(WAIT)
        .expect("the second command");
    peer.event(
        "computer.command.cancel",
        json!({"command_id": "q-3", "code": "cancelled"}),
    );
    peer.event("computer.command", find("q-3"));
    peer.read_by_device();
    release_second.send(()).unwrap();
    let mut results = Vec::new();
    while results.len() < 3 {
        let frame = peer.next_request();
        peer.ok(&frame, json!({}));
        if frame["method"] == "computer.command.result" {
            let params = &frame["params"];
            let code = params["outcome"]["code"].as_str().unwrap_or("succeeded");
            results.push(format!("{} {code}", params["command_id"].as_str().unwrap()));
        }
    }
    assert_eq!(results, ["q-1 succeeded", "q-2 succeeded", "q-3 cancelled"]);
    peer.pump(Duration::from_millis(300));
    assert!(
        !peer
            .requests
            .iter()
            .any(|r| r["method"] == "computer.command.result"),
        "{:?}",
        peer.requests
    );
    broker.finish();
}

const OTHER_APP: &str = "app:dev.dewee.other";

/// A fake with background actions that lists the second application too.
fn two_apps() -> FakeProvider {
    let mut fake = FakeProvider::with_background();
    let mut other = fake.apps[0].clone();
    other.id = AppId::new("dev.dewee.other").unwrap();
    other.running = true;
    fake.apps.push(other);
    fake
}

/// A provider whose element commands run on as many lanes as `lanes` holds providers,
/// each lane taking the next one for its first command.
fn with_lanes(lanes: Vec<FakeProvider>) -> FakeProvider {
    let count = lanes.len();
    let lanes = Mutex::new(VecDeque::from(lanes));
    let mut provider = two_apps();
    provider.element_lanes = Some(ElementLanes {
        count,
        factory: Arc::new(move |_interrupt| {
            let next = lanes.lock().unwrap().pop_front();
            match next {
                Some(fake) => Ok(Box::new(fake) as Box<dyn DesktopProvider>),
                None => Err(ProviderError::FailedAfterStart),
            }
        }),
    });
    provider
}

/// Holds the next element preflight of the fake it is given to: says when it is held, and
/// goes on once told to.
fn held() -> (Hook, mpsc::Receiver<()>, Sender<()>) {
    let (release, held) = mpsc::channel::<()>();
    let (holding, is_holding) = mpsc::channel::<()>();
    let hook = Hook(Box::new(move || {
        let _ = holding.send(());
        let _ = held.recv_timeout(WAIT);
    }));
    (hook, is_holding, release)
}

fn find_in(id: &str, app: &str, grant_id: &str) -> Value {
    let mut cmd = element_command(id, app, "elements.find", json!({}));
    cmd["resource"] = json!(app);
    cmd["grant_id"] = json!(grant_id);
    cmd
}

/// The next `count` results, as `<command> <code>`, in the order they were sent.
fn results(peer: &mut Peer, count: usize) -> Vec<String> {
    let mut results = Vec::new();
    while results.len() < count {
        let frame = peer.next_request();
        peer.ok(&frame, json!({}));
        if frame["method"] == "computer.command.result" {
            let params = &frame["params"];
            let code = params["outcome"]["code"].as_str().unwrap_or("succeeded");
            results.push(format!("{} {code}", params["command_id"].as_str().unwrap()));
        }
    }
    results
}

/// Two lanes, each grant on its own application.
fn two_lanes(first: FakeProvider, second: FakeProvider) -> (Broker, Gateway, Peer) {
    let (mut broker, gateway, mut peer, _key) = attached(with_lanes(vec![first, second]));
    background_grant(&mut broker, &mut peer);
    background_grant_of(&mut broker, &mut peer, "req-other", OTHER_APP, "g-other");
    (broker, gateway, peer)
}

#[test]
fn a_held_application_holds_back_only_its_own_commands() {
    let (hook, holding, release) = held();
    let mut first = two_apps();
    first.during_element_preflight = Some(hook);
    let (broker, _gateway, mut peer) = two_lanes(first, two_apps());
    assert_eq!(
        peer.declared.as_ref().unwrap()["background"]["max_concurrent"],
        2
    );

    peer.event("computer.command", find_in("a-1", FIXTURE_APP, "g-bg"));
    holding.recv_timeout(WAIT).expect("the first command");
    // The same application waits behind the held one; the other application does not.
    peer.event("computer.command", find_in("a-2", FIXTURE_APP, "g-bg"));
    peer.event("computer.command", find_in("b-1", OTHER_APP, "g-other"));
    assert_eq!(results(&mut peer, 1), ["b-1 succeeded"]);
    // Sent again while it runs, it is acknowledged and runs once.
    peer.event("computer.command", find_in("a-1", FIXTURE_APP, "g-bg"));
    peer.read_by_device();
    release.send(()).unwrap();
    assert_eq!(results(&mut peer, 2), ["a-1 succeeded", "a-2 succeeded"]);
    broker.finish();
}

/// Two names for one application, and one the OS cannot tell apart, never run beside
/// another command.
#[test]
fn an_alias_or_an_unknown_application_waits_for_the_lane_in_use() {
    for (other, alias) in [(OTHER_APP, true), ("app:dev.dewee.closed", false)] {
        let (hook, holding, release) = held();
        let mut first = two_apps();
        first.during_element_preflight = Some(hook);
        let mut provider = with_lanes(vec![first, two_apps()]);
        if alias {
            provider.aliases = vec![(
                AppId::new("dev.dewee.other").unwrap(),
                AppId::new("dev.dewee.fixture").unwrap(),
            )];
        }
        let (mut broker, _gateway, mut peer, _key) = attached(provider);
        background_grant(&mut broker, &mut peer);
        background_grant_of(&mut broker, &mut peer, "req-other", other, "g-other");

        peer.event("computer.command", find_in("a-1", FIXTURE_APP, "g-bg"));
        holding.recv_timeout(WAIT).expect("the first command");
        peer.event("computer.command", find_in("b-1", other, "g-other"));
        peer.read_by_device();
        peer.pump(Duration::from_millis(300));
        assert!(
            !peer
                .requests
                .iter()
                .any(|r| r["method"] == "computer.command.result"),
            "{other}: {:?}",
            peer.requests
        );
        release.send(()).unwrap();
        assert_eq!(results(&mut peer, 2)[0], "a-1 succeeded", "{other}");
        broker.finish();
    }
}

/// [`two_apps`] where the second application shows a window with a button too.
fn two_windows() -> FakeProvider {
    let mut fake = two_apps();
    let mut window = fake.windows[0].clone();
    window.id = WindowId::new("second-1").unwrap();
    window.app = AppId::new("dev.dewee.other").unwrap();
    window.focused = false;
    let mut button = fake
        .elements
        .iter()
        .find(|e| e.name == "Save")
        .unwrap()
        .clone();
    button.window = window.id.clone();
    button.handle = ElementHandle("second-save".into());
    fake.windows.push(window);
    fake.elements.push(button);
    fake
}

/// A find of the Save button of `app`, then the command that presses it.
fn press_of_save(peer: &mut Peer, id: &str, app: &str, grant_id: &str, window: &str) -> Value {
    let mut find = find_in(&format!("find-{id}"), app, grant_id);
    find["args"] = json!({"name": "Save"});
    let found = run_command(peer, find);
    let element = &found["output"]["elements"][0]["element_id"];
    let args = json!({"window_id": window, "element_id": element});
    let target = format!("window:{window}");
    let mut press = element_command(id, &target, "elements.press", args);
    press["resource"] = json!(app);
    press["grant_id"] = json!(grant_id);
    press
}

/// A document open in two applications is one thing: its writes do not run at once, while
/// writes to two documents do.
#[test]
fn writes_to_one_document_through_two_applications_run_one_at_a_time() {
    for (other, one_document) in [("/home/u/report.txt", true), ("/home/u/notes.txt", false)] {
        let (hook, holding, release) = held();
        let mut first = two_windows();
        // The two finds pass; the first press is held.
        first.element_preflights_before_hook = 2;
        first.during_element_preflight = Some(hook);
        let mut provider = with_lanes(vec![first, two_windows()]);
        provider.documents = vec![
            (
                WindowId::new("fixture-1").unwrap(),
                "/home/u/report.txt".into(),
            ),
            (WindowId::new("second-1").unwrap(), other.into()),
        ];
        let (mut broker, _gateway, mut peer, _key) = attached(provider);
        background_grant(&mut broker, &mut peer);
        background_grant_of(&mut broker, &mut peer, "req-other", OTHER_APP, "g-other");
        let a = press_of_save(&mut peer, "a-1", FIXTURE_APP, "g-bg", "fixture-1");
        let b = press_of_save(&mut peer, "b-1", OTHER_APP, "g-other", "second-1");
        peer.event("computer.command", a);
        holding.recv_timeout(WAIT).expect("the first press");
        peer.event("computer.command", b);
        if one_document {
            peer.read_by_device();
            peer.pump(Duration::from_millis(300));
            assert!(
                !peer
                    .requests
                    .iter()
                    .any(|r| r["method"] == "computer.command.result"),
                "{:?}",
                peer.requests
            );
            release.send(()).unwrap();
            assert_eq!(results(&mut peer, 2), ["a-1 succeeded", "b-1 succeeded"]);
        } else {
            assert_eq!(results(&mut peer, 1), ["b-1 succeeded"]);
            release.send(()).unwrap();
            assert_eq!(results(&mut peer, 1), ["a-1 succeeded"]);
        }
        broker.finish();
    }
}

#[test]
fn a_command_for_the_whole_desktop_waits_for_every_lane_and_holds_new_ones_back() {
    let (hook, holding, release) = held();
    let mut first = two_apps();
    first.during_element_preflight = Some(hook);
    let (broker, _gateway, mut peer) = two_lanes(first, two_apps());

    peer.event("computer.command", find_in("a-1", FIXTURE_APP, "g-bg"));
    holding.recv_timeout(WAIT).expect("the first command");
    // A foreground command (refused: the grant is of one application) and then work for
    // the other application, which a free lane could take.
    peer.event(
        "computer.command",
        command(
            "fg",
            "g-bg",
            "observe",
            "screen.capture",
            json!({"target": "screen"}),
            EPOCH,
            GENERATION,
        ),
    );
    peer.event("computer.command", find_in("b-1", OTHER_APP, "g-other"));
    peer.read_by_device();
    peer.pump(Duration::from_millis(300));
    assert!(
        !peer
            .requests
            .iter()
            .any(|r| r["method"] == "computer.command.result"),
        "{:?}",
        peer.requests
    );
    release.send(()).unwrap();
    let answered = results(&mut peer, 3);
    assert_eq!(answered[0], "a-1 succeeded");
    assert!(answered[1].starts_with("fg "), "{answered:?}");
    assert_eq!(answered[2], "b-1 succeeded");
    broker.finish();
}

#[test]
fn a_stop_ends_every_lane_before_its_effect() {
    let log = Arc::new(Mutex::new(Vec::new()));
    let (hook_a, holding_a, release_a) = held();
    let (hook_b, holding_b, release_b) = held();
    let lane = |hook| {
        let mut fake = two_apps();
        fake.element_log = Some(Arc::clone(&log));
        fake.during_element_preflight = Some(hook);
        fake
    };
    let (mut broker, _gateway, mut peer) = two_lanes(lane(hook_a), lane(hook_b));

    peer.event("computer.command", find_in("a-1", FIXTURE_APP, "g-bg"));
    holding_a.recv_timeout(WAIT).expect("the first command");
    peer.event("computer.command", find_in("b-1", OTHER_APP, "g-other"));
    holding_b.recv_timeout(WAIT).expect("the second command");
    broker.host(json!({"type": "stop", "scope": "all"}));
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "state" && l["stopped"] == true
    });
    release_a.send(()).unwrap();
    release_b.send(()).unwrap();
    let mut answered = results(&mut peer, 2);
    answered.sort();
    assert_eq!(answered, ["a-1 stopped", "b-1 stopped"]);
    assert!(log.lock().unwrap().is_empty());
    broker.finish();
}

#[test]
fn a_grant_revoked_while_its_lane_is_held_presses_nothing() {
    let log = Arc::new(Mutex::new(Vec::new()));
    let (hook, holding, release) = held();
    let mut first = two_apps();
    first.element_log = Some(Arc::clone(&log));
    // The find passes; the press is held.
    first.element_preflights_before_hook = 1;
    first.during_element_preflight = Some(hook);
    let (broker, _gateway, mut peer) = two_lanes(first, two_apps());

    let found = run_command(
        &mut peer,
        element_command(
            "c-find",
            FIXTURE_APP,
            "elements.find",
            json!({"name": "Save"}),
        ),
    );
    assert_eq!(found["status"], "succeeded", "{found}");
    let press = element_command(
        "c-press",
        "window:fixture-1",
        "elements.press",
        json!({"window_id": "fixture-1",
               "element_id": found["output"]["elements"][0]["element_id"]}),
    );
    peer.event("computer.command", press);
    holding.recv_timeout(WAIT).expect("the press");
    peer.event(
        "computer.grant.revoked",
        json!({"grant_id": "g-bg", "device_id": DEVICE, "reason": "grant_revoked"}),
    );
    peer.read_by_device();
    release.send(()).unwrap();
    assert_eq!(results(&mut peer, 1), ["c-press grant_revoked"]);
    assert!(log.lock().unwrap().is_empty());
    broker.finish();
}

/// What an attach answers while the background grant `grant_id` still authorizes.
fn live_background_grant(grant_id: &str) -> Value {
    json!([{"grant_id": grant_id, "device_id": DEVICE, "agent_id": "agent-1",
        "session_id": "sess-1", "mode": {"access": "control", "presence": "background"},
        "resource": FIXTURE_APP, "actions": ["elements.find", "elements.press"],
        "consent_id": "cns-x", "policy_epoch": EPOCH, "lease_generation": GENERATION,
        "issued_at_ms": now(), "expires_at_ms": now() + 600_000}])
}

#[test]
fn a_command_whose_socket_ended_while_its_lane_was_held_does_not_act() {
    let log = Arc::new(Mutex::new(Vec::new()));
    let (hook, holding, release) = held();
    let mut first = two_apps();
    first.element_log = Some(Arc::clone(&log));
    first.element_preflights_before_hook = 1;
    first.during_element_preflight = Some(hook);
    let (mut broker, gateway, mut peer, key) = attached(with_lanes(vec![first, two_apps()]));
    background_grant(&mut broker, &mut peer);
    let found = run_command(
        &mut peer,
        element_command(
            "c-find",
            FIXTURE_APP,
            "elements.find",
            json!({"name": "Save"}),
        ),
    );
    let press = element_command(
        "c-press",
        "window:fixture-1",
        "elements.press",
        json!({"window_id": "fixture-1",
               "element_id": found["output"]["elements"][0]["element_id"]}),
    );
    peer.event("computer.command", press);
    holding.recv_timeout(WAIT).expect("the press");
    drop(peer);
    // The relay has told the broker the socket ended by the time it connects again.
    let mut peer = gateway.accept();
    release.send(()).unwrap();
    // The broker attaches again, with the grant still live at the Gateway.
    peer.attach(&key, GENERATION, "running", live_background_grant("g-bg"));
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    peer.pump(Duration::from_millis(300));
    assert!(!peer.closed, "the attach was not taken");
    assert!(log.lock().unwrap().is_empty());
    broker.finish();
}

#[test]
fn a_command_sent_again_on_a_new_socket_while_its_lane_holds_it_is_answered_there() {
    let log = Arc::new(Mutex::new(Vec::new()));
    let (hook, holding, release) = held();
    let mut first = two_apps();
    first.element_log = Some(Arc::clone(&log));
    first.element_preflights_before_hook = 1;
    first.during_element_preflight = Some(hook);
    let (mut broker, gateway, mut peer, key) = attached(with_lanes(vec![first, two_apps()]));
    background_grant(&mut broker, &mut peer);
    let found = run_command(
        &mut peer,
        element_command(
            "c-find",
            FIXTURE_APP,
            "elements.find",
            json!({"name": "Save"}),
        ),
    );
    let press = element_command(
        "c-press",
        "window:fixture-1",
        "elements.press",
        json!({"window_id": "fixture-1",
               "element_id": found["output"]["elements"][0]["element_id"]}),
    );
    peer.event("computer.command", press.clone());
    holding.recv_timeout(WAIT).expect("the press");
    peer.expect("computer.command.ack");
    drop(peer);
    let mut peer = gateway.accept();
    peer.attach(&key, GENERATION, "running", live_background_grant("g-bg"));
    // The link reads the policy before it serves commands.
    peer.pump(Duration::from_millis(200));
    peer.event("computer.command", press);
    peer.expect("computer.command.ack");
    release.send(()).unwrap();
    // One answer, on the socket that asked last, and nothing was pressed.
    assert_eq!(results(&mut peer, 1), ["c-press capability_off"]);
    assert!(log.lock().unwrap().is_empty());
    broker.finish();
}

#[test]
fn a_grant_that_expires_while_its_lane_acts_interrupts_that_lane() {
    // The broker's clock, moved past the grant's end while the press is in the provider.
    let ahead = Arc::new(AtomicU64::new(0));
    let read = Arc::clone(&ahead);
    let clock = Clock::new(move || now() + read.load(Ordering::SeqCst));
    let lane: Arc<OnceLock<Arc<StopLane>>> = Arc::default();
    let interrupted = Arc::new(AtomicBool::new(false));
    let (watched, seen) = (Arc::clone(&lane), Arc::clone(&interrupted));
    let mut acting = two_apps();
    acting.element_error = Some(ProviderError::TargetGone);
    acting.during_element_effect = Some(Hook(Box::new(move || {
        ahead.store(3_600_000, Ordering::SeqCst);
        let until = Instant::now() + WAIT;
        while watched.get().unwrap().state() == LaneState::Running && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(5));
        }
        seen.store(
            watched.get().unwrap().state() != LaneState::Running,
            Ordering::SeqCst,
        );
    })));
    let acting = Mutex::new(Some(acting));
    let mut provider = two_apps();
    provider.element_lanes = Some(ElementLanes {
        count: 2,
        factory: Arc::new(move |interrupt| {
            // Only the lane that takes the first command acts.
            let _ = lane.set(interrupt);
            let fake = acting.lock().unwrap().take().unwrap_or_else(two_apps);
            Ok(Box::new(fake) as Box<dyn DesktopProvider>)
        }),
    });
    let mut broker = Broker::with_clock(
        provider,
        Duration::from_millis(50),
        Duration::from_millis(200),
        clock,
    );
    let key = broker.public_key();
    let gateway = Gateway::new();
    broker.connect(&gateway.url());
    let mut peer = gateway.accept();
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    background_grant(&mut broker, &mut peer);

    let found = run_command(
        &mut peer,
        element_command(
            "c-find",
            FIXTURE_APP,
            "elements.find",
            json!({"name": "Save"}),
        ),
    );
    let press = element_command(
        "c-press",
        "window:fixture-1",
        "elements.press",
        json!({"window_id": "fixture-1",
               "element_id": found["output"]["elements"][0]["element_id"]}),
    );
    let outcome = run_command(&mut peer, press);
    refused(&outcome, "grant_expired");
    assert!(
        interrupted.load(Ordering::SeqCst),
        "the lane was not interrupted"
    );
    broker.finish();
}

#[test]
fn a_lane_whose_provider_panics_answers_and_takes_the_next_command_with_a_new_one() {
    let mut first = two_apps();
    first.during_element_preflight = Some(Hook(Box::new(|| panic!("the provider failed"))));
    // One lane: the second provider replaces the first.
    let provider = {
        let mut provider = with_lanes(vec![first, two_apps()]);
        provider.element_lanes.as_mut().unwrap().count = 1;
        provider
    };
    let (mut broker, _gateway, mut peer, _key) = attached(provider);
    background_grant(&mut broker, &mut peer);
    let find = |id: &str| find_in(id, FIXTURE_APP, "g-bg");
    refused(&run_command(&mut peer, find("c-1")), "provider_failed");
    assert_eq!(run_command(&mut peer, find("c-2"))["status"], "succeeded");
    broker.finish();
}

#[test]
fn the_workspace_policy_and_its_rules_reach_element_actions() {
    let find = || element_command("c-find", FIXTURE_APP, "elements.find", json!({}));
    let press = || {
        element_command(
            "c-press",
            "window:fixture-1",
            "elements.press",
            json!({"window_id": "fixture-1", "element_id": "el-unknown"}),
        )
    };
    // `input: ask` covers pressing and not looking; a rule on the granted application
    // covers both.
    let app_rule = json!([{"effect": "ask", "resource": "app:Dev.Dewee.Fixture"}]);
    for (input, rules, found) in [
        ("ask", None, "succeeded"),
        ("allow", Some((EPOCH, app_rule)), "approval_required"),
    ] {
        let (mut broker, _gateway, mut peer, _key) =
            attached_providing(FakeProvider::with_background(), effects(input), rules);
        background_grant(&mut broker, &mut peer);
        let outcome = run_command(&mut peer, find());
        let code = outcome["code"].as_str().unwrap_or("succeeded");
        assert_eq!(code, found, "{outcome}");
        if input == "ask" {
            let element = &outcome["output"]["elements"][0]["element_id"];
            let mut cmd = press();
            cmd["args"]["element_id"] = element.clone();
            refused(&run_command(&mut peer, cmd), "approval_required");
        }
        broker.finish();
    }
}

#[test]
fn an_approval_of_an_element_action_names_the_element_read_from_the_application() {
    let (mut broker, _gateway, mut peer, _key) =
        attached_providing(FakeProvider::with_background(), effects("ask"), None);
    background_grant(&mut broker, &mut peer);
    // Looking is allowed here; pressing and setting a value are asked about.
    let found = run_command(
        &mut peer,
        element_command("c-find", FIXTURE_APP, "elements.find", json!({})),
    );
    assert_eq!(found["status"], "succeeded", "{found}");
    let id_of = |name: &str| {
        found["output"]["elements"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["name"] == name)
            .unwrap()["element_id"]
            .clone()
    };
    let ask = |approval_id: &str, action: &str, preview: Value| {
        json!({"device_id": DEVICE, "approval_id": approval_id, "agent_id": "agent-1",
               "agent_name": "Research assistant", "session_id": "sess-1",
               "grant_id": "g-bg", "resource": FIXTURE_APP, "action": action,
               "params_digest": "a".repeat(64), "preview": preview,
               "expires_at_ms": now() + 60_000, "required_by": "policy"})
    };
    // A secure field and an element the broker does not know open no prompt.
    peer.event(
        "computer.approval.request",
        ask(
            "apr-secure",
            "elements.set_value",
            json!({"element_id": id_of("Password"), "text_head": "x", "truncated": false}),
        ),
    );
    peer.event(
        "computer.approval.request",
        ask(
            "apr-unknown",
            "elements.press",
            json!({"element_id": "el-000000000000"}),
        ),
    );
    peer.event(
        "computer.approval.request",
        ask(
            "apr-title",
            "elements.set_value",
            json!({"element_id": id_of("Title"), "text_head": "Draft", "truncated": false}),
        ),
    );
    let prompt = broker.expect(&mut Some(&mut peer), |l| l["type"] == "approval_request");
    assert_eq!(prompt["approval_id"], "apr-title");
    assert_eq!(
        prompt["target"],
        json!({"role": "textfield", "name": "Title"})
    );
    // Nothing the field holds reaches the host.
    assert!(!prompt.to_string().contains("Quarterly report"), "{prompt}");
    broker.finish();
}

/// The Gateway's request to approve a background element action under `g-bg`.
fn element_approval(approval_id: &str, action: &str, args: &Value) -> Value {
    let mut preview = json!({"element_id": args["element_id"]});
    if let Some(value) = args.get("value") {
        preview["text_head"] = value.clone();
        preview["truncated"] = json!(false);
    }
    json!({"device_id": DEVICE, "approval_id": approval_id, "agent_id": "agent-1",
           "agent_name": "Research assistant", "session_id": "sess-1",
           "grant_id": "g-bg", "resource": FIXTURE_APP, "action": action,
           "params_digest": params_digest(args.as_object().unwrap()), "preview": preview,
           "expires_at_ms": now() + 60_000, "required_by": "policy"})
}

/// A second approval arrives while the first prompt is up, and the OS reports that prompt
/// as one of its own, as macOS does: nothing can be named then. It is put to the person
/// once the first is answered and its command has run, which the second prompt must not
/// refuse.
#[test]
fn a_second_element_approval_waits_for_the_first_prompt_and_its_command() {
    let os_prompt = Arc::new(AtomicBool::new(false));
    let mut provider = FakeProvider::with_background();
    provider.os_prompt = Some(Arc::clone(&os_prompt));
    let (mut broker, _gateway, mut peer, _key) = attached_providing(provider, effects("ask"), None);
    background_grant(&mut broker, &mut peer);
    let found = run_command(
        &mut peer,
        element_command("c-find", FIXTURE_APP, "elements.find", json!({})),
    );
    assert_eq!(found["status"], "succeeded", "{found}");
    let args = |name: &str| {
        let element = found["output"]["elements"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["name"] == name)
            .unwrap();
        json!({"window_id": "fixture-1", "element_id": element["element_id"]})
    };
    let save = args("Save");
    let mut title = args("Title");
    title["value"] = json!("Draft");
    let approved_command = |id: &str, approval_id: &str, action: &str, args: &Value| {
        let mut cmd = element_command(id, "window:fixture-1", action, args.clone());
        cmd["approval"] = json!({"approval_id": approval_id,
                                 "params_digest": params_digest(args.as_object().unwrap())});
        cmd
    };

    peer.event(
        "computer.approval.request",
        element_approval("apr-1", "elements.press", &save),
    );
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "approval_request" && l["approval_id"] == "apr-1"
    });
    os_prompt.store(true, Ordering::SeqCst);
    peer.event(
        "computer.approval.request",
        element_approval("apr-2", "elements.set_value", &title),
    );
    // A command answered after it shows the request was handled, and no prompt went up.
    let refusal = run_command(
        &mut peer,
        approved_command("c-early", "apr-2", "elements.set_value", &title),
    );
    assert_eq!(refusal["status"], "failed", "{refusal}");
    let prompts = |lines: &[Value]| {
        lines
            .iter()
            .filter(|l| l["type"] == "approval_request")
            .count()
    };
    assert_eq!(prompts(&broker.out.lines()), 1);

    broker.host(json!({"type": "approval", "approval_id": "apr-1", "answer": "allow"}));
    peer.expect("computer.approval.resolve");
    // The answered prompt is gone; the second still waits, for the approved command.
    os_prompt.store(false, Ordering::SeqCst);
    let pressed = run_command(
        &mut peer,
        approved_command("c-press", "apr-1", "elements.press", &save),
    );
    assert_eq!(pressed, json!({"status": "succeeded", "output": {}}));
    let prompt = broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "approval_request" && l["approval_id"] == "apr-2"
    });
    assert_eq!(
        prompt["target"],
        json!({"role": "textfield", "name": "Title"})
    );
    broker.host(json!({"type": "approval", "approval_id": "apr-2", "answer": "allow"}));
    peer.expect("computer.approval.resolve");
    let set = run_command(
        &mut peer,
        approved_command("c-set", "apr-2", "elements.set_value", &title),
    );
    assert_eq!(set, json!({"status": "succeeded", "output": {}}));
    broker.finish();
}

/// What stood in the way of naming a waiting element may outlast the answer: the prompt
/// goes up once the element can be read.
#[test]
fn a_waiting_element_approval_is_shown_once_its_element_can_be_named() {
    let os_prompt = Arc::new(AtomicBool::new(false));
    let mut provider = FakeProvider::with_background();
    provider.os_prompt = Some(Arc::clone(&os_prompt));
    let (mut broker, _gateway, mut peer, _key) = attached_providing(provider, effects("ask"), None);
    background_grant(&mut broker, &mut peer);
    let found = run_command(
        &mut peer,
        element_command(
            "c-find",
            FIXTURE_APP,
            "elements.find",
            json!({"name": "Save"}),
        ),
    );
    let save = json!({"element_id": found["output"]["elements"][0]["element_id"]});
    peer.event(
        "computer.approval.request",
        element_approval("apr-1", "elements.press", &save),
    );
    broker.expect(&mut Some(&mut peer), |l| l["type"] == "approval_request");
    os_prompt.store(true, Ordering::SeqCst);
    peer.event(
        "computer.approval.request",
        element_approval("apr-2", "elements.press", &save),
    );
    // A command answered after the request shows it was handled, while the first prompt was
    // still up.
    let barrier = run_command(
        &mut peer,
        element_command("c-late", FIXTURE_APP, "elements.press", save.clone()),
    );
    assert_eq!(barrier["status"], "failed", "{barrier}");
    // Denied, so no command is waited for; the OS still shows a prompt.
    broker.host(json!({"type": "approval", "approval_id": "apr-1", "answer": "deny"}));
    peer.expect("computer.approval.resolve");
    peer.pump(Duration::from_millis(700));
    assert!(!broker
        .out
        .lines()
        .iter()
        .any(|l| l["approval_id"] == "apr-2"));
    os_prompt.store(false, Ordering::SeqCst);
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "approval_request" && l["approval_id"] == "apr-2"
    });
    broker.finish();
}

/// Granting or removing the permission while the broker runs is declared on the same
/// socket, and again after the next attach.
#[test]
fn a_change_in_background_support_is_declared_again() {
    let support = FakeProvider::with_background().background;
    let without = BackgroundSupport::unsupported(BackgroundReason::PermissionMissing);
    let live = Arc::new(Mutex::new(without));
    let provider = FakeProvider {
        live_background: Some(Arc::clone(&live)),
        ..FakeProvider::default()
    };
    let (mut broker, gateway, mut peer, key) = attached(provider);
    let declaration = |peer: &mut Peer, actions: usize| {
        let until = Instant::now() + WAIT;
        loop {
            let declared = peer.declared.as_ref();
            if declared
                .is_some_and(|d| d["background"]["actions"].as_array().unwrap().len() == actions)
            {
                return peer.declared.clone().unwrap();
            }
            assert!(Instant::now() < until, "not declared: {declared:?}");
            peer.pump(Duration::from_millis(20));
        }
    };
    let first = declaration(&mut peer, 0);
    assert_eq!(first["background"]["reason"], "permission_missing");

    // A Gateway that knows the policy methods takes pictures too.
    peer.policy = Some((EPOCH, effects("allow")));
    *live.lock().unwrap() = support;
    let granted = declaration(&mut peer, 5);
    assert_eq!(granted["background"]["isolation"], "application");

    drop(peer);
    let mut peer = gateway.accept();
    peer.policy = Some((EPOCH, effects("allow")));
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    declaration(&mut peer, 5);

    *live.lock().unwrap() = BackgroundSupport::unsupported(BackgroundReason::PermissionMissing);
    let removed = declaration(&mut peer, 0);
    assert_eq!(removed["background"]["reason"], "permission_missing");
    broker.finish();
}

#[test]
fn a_gateway_from_before_window_pictures_is_told_of_the_elements_alone() {
    let support = FakeProvider::with_background().background;
    let live = Arc::new(Mutex::new(BackgroundSupport::unsupported(
        BackgroundReason::PermissionMissing,
    )));
    let provider = FakeProvider {
        live_background: Some(Arc::clone(&live)),
        ..FakeProvider::default()
    };
    let (broker, _gateway, mut peer, _key) = attached(provider);
    peer.policy = Some((EPOCH, effects("allow")));
    peer.refuses_pictures = true;
    *live.lock().unwrap() = support;
    let until = Instant::now() + WAIT;
    loop {
        let actions = peer
            .declared
            .as_ref()
            .and_then(|d| d["background"]["actions"].as_array());
        if actions.is_some_and(|a| a.len() == 4) {
            assert!(!actions.unwrap().contains(&json!("elements.capture")));
            break;
        }
        assert!(Instant::now() < until, "not declared again: {actions:?}");
        peer.pump(Duration::from_millis(20));
    }
    broker.finish();
}

#[test]
fn a_window_picture_runs_through_the_relay_under_its_own_grant() {
    let (mut broker, _gateway, mut peer, _key) = attached(FakeProvider::with_background());
    let mut request = background_request("req-bg");
    request["actions"] = json!(["elements.find", "elements.read", "elements.capture"]);
    background_grant_with(&mut broker, &mut peer, request, "g-bg");
    let cmd = element_command(
        "cmd-pic",
        "window:fixture-1",
        "elements.capture",
        json!({"window_id": "fixture-1", "max_width": 320}),
    );
    let outcome = run_command(&mut peer, cmd);
    assert_eq!(outcome["status"], "succeeded", "{outcome}");
    let output = outcome["output"].as_object().unwrap();
    assert_eq!(output["window_id"], "fixture-1");
    assert_eq!(output["width"], 320);
    assert_eq!(output["image"]["mime"], "image/png");
    let mut members: Vec<&str> = output.keys().map(String::as_str).collect();
    members.sort_unstable();
    assert_eq!(
        members,
        ["captured_at_ms", "height", "image", "width", "window_id"]
    );
    broker.finish();
}

#[test]
fn a_background_request_the_workspace_denies_is_never_shown() {
    let screen_denied = json!({"screen": "deny", "input": "allow", "clipboard_read": "allow",
                               "clipboard_write": "allow", "files_read": "allow",
                               "files_write": "ask"});
    for (policy, rules) in [
        (effects("deny"), None),
        (screen_denied, None),
        (
            effects("allow"),
            Some((EPOCH, json!([{"effect": "deny", "resource": FIXTURE_APP}]))),
        ),
    ] {
        let (mut broker, _gateway, mut peer, _key) =
            attached_providing(FakeProvider::with_background(), policy, rules);
        peer.event("computer.grant.request", background_request("req-denied"));
        peer.event(
            "computer.grant.request",
            json!({"device_id": DEVICE, "request_id": "req-allowed", "agent_id": "agent-1",
                   "agent_name": "Research assistant", "session_id": "sess-1",
                   "mode": {"access": "control", "presence": "foreground"},
                   "resource": "desktop:dev-1", "actions": ["clipboard.write"]}),
        );
        let prompt = broker.expect(&mut Some(&mut peer), |l| l["type"] == "consent_request");
        assert_eq!(prompt["request_id"], "req-allowed");
        broker.finish();
    }
}

#[test]
fn attach_heartbeat_consent_and_a_command_run_through_the_relay() {
    let (mut broker, _gateway, mut peer, _key) = attached(FakeProvider::default());
    // Heartbeats keep coming while attached.
    peer.pump(Duration::from_millis(1200));
    assert!(peer.heartbeats >= 2, "{} heartbeats", peer.heartbeats);

    // The Gateway is at generation 3, and a grant made there is accepted.
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["displays.list", "keyboard.type"]),
        GENERATION,
    );
    let state = broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "state" && l.get("active_grant").is_some()
    });
    assert_eq!(state["active_grant"]["grant_id"], grant_id);

    let outcome = run_command(
        &mut peer,
        command(
            "cmd-1",
            &grant_id,
            "control",
            "displays.list",
            json!({}),
            EPOCH,
            GENERATION,
        ),
    );
    assert_eq!(outcome["status"], "succeeded", "{outcome}");
    let activity = broker.expect(&mut Some(&mut peer), |l| l["type"] == "activity");
    assert_eq!(activity["command_id"], "cmd-1");

    // A control command sent again is answered with its first outcome, without an ACK,
    // and does not act twice.
    let typed = command(
        "cmd-2",
        &grant_id,
        "control",
        "keyboard.type",
        json!({"text": "hi"}),
        EPOCH,
        GENERATION,
    );
    let outcome = run_command(&mut peer, typed.clone());
    assert_eq!(outcome["status"], "succeeded", "{outcome}");
    peer.event("computer.command", typed);
    let again = peer.expect("computer.command.result");
    assert_eq!(again["params"]["outcome"], outcome);
    peer.quiet(Duration::from_millis(200));
    broker.finish();
}

#[test]
fn the_device_runs_only_what_the_grant_epoch_and_generation_allow() {
    let (mut broker, _gateway, mut peer, _key) = attached(FakeProvider::default());
    let control = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["displays.list"]),
        GENERATION,
    );
    let observe = grant(
        &mut broker,
        &mut peer,
        2,
        "observe",
        json!(["displays.list"]),
        GENERATION,
    );

    // An action outside the grant.
    let outcome = run_command(
        &mut peer,
        command(
            "cmd-1",
            &control,
            "observe",
            "apps.list",
            json!({}),
            EPOCH,
            GENERATION,
        ),
    );
    refused(&outcome, "action_not_granted");
    // A control action under an observe grant.
    let outcome = run_command(
        &mut peer,
        command(
            "cmd-2",
            &observe,
            "control",
            "keyboard.type",
            json!({"text": "hi"}),
            EPOCH,
            GENERATION,
        ),
    );
    refused(&outcome, "wrong_mode");
    // An older policy epoch. The device's policy pass is decided at the connection's
    // epoch and names it, so a command at another epoch fails that pass before the grant
    // check (which would say `stale_policy_epoch`).
    let outcome = run_command(
        &mut peer,
        command(
            "cmd-3",
            &control,
            "control",
            "displays.list",
            json!({}),
            EPOCH - 1,
            GENERATION,
        ),
    );
    refused(&outcome, "policy_denied");
    // A grant at a generation the Gateway already moved past is refused when created.
    let stale = grant(
        &mut broker,
        &mut peer,
        3,
        "control",
        json!(["displays.list"]),
        GENERATION - 1,
    );
    let outcome = run_command(
        &mut peer,
        command(
            "cmd-4",
            &stale,
            "control",
            "displays.list",
            json!({}),
            EPOCH,
            GENERATION - 1,
        ),
    );
    refused(&outcome, "grant_unknown");

    // An approval runs only the exact args it was given for.
    let typing = grant(
        &mut broker,
        &mut peer,
        4,
        "control",
        json!(["keyboard.type"]),
        GENERATION,
    );
    let approved = |id, approved_args: Value| {
        let mut cmd = command(
            id,
            &typing,
            "control",
            "keyboard.type",
            json!({"text": "hi"}),
            EPOCH,
            GENERATION,
        );
        cmd["approval"] = json!({
            "approval_id": "apr-1",
            "params_digest": params_digest(approved_args.as_object().unwrap()),
        });
        cmd
    };
    let outcome = run_command(
        &mut peer,
        approved("cmd-approved-1", json!({"text": "bye"})),
    );
    refused(&outcome, "approval_mismatch");
    let outcome = run_command(&mut peer, approved("cmd-approved-2", json!({"text": "hi"})));
    assert_eq!(outcome["status"], "succeeded", "{outcome}");

    // A new epoch from the Gateway: commands at the old one are stale.
    peer.event(
        "computer.policy.epoch",
        json!({"device_id": DEVICE, "policy_epoch": EPOCH + 1}),
    );
    let outcome = run_command(
        &mut peer,
        command(
            "cmd-5",
            &control,
            "control",
            "displays.list",
            json!({}),
            EPOCH,
            GENERATION,
        ),
    );
    refused(&outcome, "policy_denied");
    broker.finish();
}

#[test]
fn a_fence_makes_earlier_grants_stale_and_a_lower_generation_changes_nothing() {
    let (mut broker, _gateway, mut peer, _key) = attached(FakeProvider::default());
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["displays.list"]),
        GENERATION,
    );
    let outcome = run_command(
        &mut peer,
        command(
            "cmd-1",
            &grant_id,
            "control",
            "displays.list",
            json!({}),
            EPOCH,
            GENERATION,
        ),
    );
    assert_eq!(outcome["status"], "succeeded", "{outcome}");

    peer.event(
        "computer.lease.fenced",
        json!({"device_id": DEVICE, "lease_generation": GENERATION + 1, "reason": "signed_out"}),
    );
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "state" && l.get("active_grant").is_none()
    });
    let outcome = run_command(
        &mut peer,
        command(
            "cmd-2",
            &grant_id,
            "control",
            "displays.list",
            json!({}),
            EPOCH,
            GENERATION,
        ),
    );
    refused(&outcome, "stale_generation");

    // A generation lower than the adopted one is ignored: a grant at the new one still
    // works, one at the lower one does not.
    peer.event(
        "computer.lease.fenced",
        json!({"device_id": DEVICE, "lease_generation": GENERATION, "reason": "stopped"}),
    );
    // The host learns that grants at the Gateway's generation will not run.
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "grant_failed" && l["code"] == "lease_behind" && l.get("request_id").is_none()
    });
    let current = grant(
        &mut broker,
        &mut peer,
        2,
        "control",
        json!(["displays.list"]),
        GENERATION + 1,
    );
    let outcome = run_command(
        &mut peer,
        command(
            "cmd-3",
            &current,
            "control",
            "displays.list",
            json!({}),
            EPOCH,
            GENERATION + 1,
        ),
    );
    assert_eq!(outcome["status"], "succeeded", "{outcome}");
    broker.finish();
}

#[test]
fn a_cancelled_command_never_starts_and_a_revoked_grant_stops_authorizing() {
    let (mut broker, _gateway, mut peer, _key) = attached(FakeProvider::default());
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["displays.list"]),
        GENERATION,
    );

    peer.event(
        "computer.command.cancel",
        json!({"command_id": "cmd-1", "code": "grant_revoked"}),
    );
    peer.event(
        "computer.command",
        command(
            "cmd-1",
            &grant_id,
            "control",
            "displays.list",
            json!({}),
            EPOCH,
            GENERATION,
        ),
    );
    // No ACK: the command is answered `cancelled` without starting.
    let result = peer.expect("computer.command.result");
    assert_eq!(result["params"]["command_id"], "cmd-1");
    refused(&result["params"]["outcome"], "cancelled");

    peer.event(
        "computer.grant.revoked",
        json!({"grant_id": grant_id, "device_id": DEVICE, "reason": "grant_revoked"}),
    );
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "state" && l.get("active_grant").is_none()
    });
    let outcome = run_command(
        &mut peer,
        command(
            "cmd-2",
            &grant_id,
            "control",
            "displays.list",
            json!({}),
            EPOCH,
            GENERATION,
        ),
    );
    refused(&outcome, "grant_revoked");
    broker.finish();
}

/// A broker running `keyboard.type` under a grant, held in the middle of its input until
/// the returned sender says to go on: the grant's id, and the command still in flight.
fn typing_in_flight() -> (Broker, Gateway, Peer, String, mpsc::Sender<()>) {
    let (started, running) = mpsc::channel::<()>();
    let (go, wait) = mpsc::channel::<()>();
    let provider = FakeProvider {
        during_input: Some(Hook(Box::new(move || {
            started.send(()).unwrap();
            wait.recv_timeout(WAIT).unwrap();
        }))),
        ..FakeProvider::default()
    };
    let (mut broker, gateway, mut peer, _key) = attached(provider);
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["displays.list", "keyboard.type"]),
        GENERATION,
    );
    peer.event(
        "computer.command",
        command(
            "cmd-1",
            &grant_id,
            "control",
            "keyboard.type",
            json!({"text": "hi"}),
            EPOCH,
            GENERATION,
        ),
    );
    running.recv_timeout(WAIT).unwrap();
    (broker, gateway, peer, grant_id, go)
}

/// Waits for the lane that ends a running action between two input events to be paused,
/// while the broker's own thread is still inside the action.
fn interrupted_within(broker: &Broker, peer: &mut Peer, limit: Duration) -> bool {
    let lane = broker.switch.interrupt_lane();
    let until = Instant::now() + limit;
    while lane.state() == LaneState::Running {
        if Instant::now() >= until {
            return false;
        }
        peer.pump(Duration::from_millis(5));
    }
    true
}

/// The result of the command that was held, after its ACK.
fn held_result(peer: &mut Peer) -> Value {
    let ack = peer.expect("computer.command.ack");
    let result = peer.expect("computer.command.result");
    peer.ok(&ack, json!({}));
    peer.ok(&result, json!({}));
    result["params"]["outcome"].clone()
}

#[test]
fn a_grant_the_gateway_revokes_ends_its_running_action_at_once() {
    let (mut broker, _gateway, mut peer, grant_id, go) = typing_in_flight();
    peer.event(
        "computer.grant.revoked",
        json!({"grant_id": grant_id, "device_id": DEVICE, "reason": "grant_revoked"}),
    );
    assert!(
        interrupted_within(&broker, &mut peer, Duration::from_secs(2)),
        "the revoke waited behind the running action"
    );
    go.send(()).unwrap();
    held_result(&mut peer);
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "state" && l.get("active_grant").is_none()
    });
    let outcome = run_command(
        &mut peer,
        command(
            "cmd-2",
            &grant_id,
            "control",
            "displays.list",
            json!({}),
            EPOCH,
            GENERATION,
        ),
    );
    refused(&outcome, "grant_revoked");
    assert_eq!(
        broker.switch.interrupt_lane().state(),
        LaneState::Running,
        "other grants still run"
    );
    broker.finish();
}

#[test]
fn a_fenced_lease_or_a_new_policy_epoch_ends_the_running_action_at_once() {
    for (event, payload) in [
        (
            "computer.lease.fenced",
            json!({"device_id": DEVICE, "lease_generation": GENERATION + 1,
                   "reason": "stopped"}),
        ),
        (
            "computer.policy.epoch",
            json!({"device_id": DEVICE, "policy_epoch": EPOCH + 1}),
        ),
    ] {
        let (broker, _gateway, mut peer, _grant_id, go) = typing_in_flight();
        peer.event(event, payload);
        assert!(
            interrupted_within(&broker, &mut peer, Duration::from_secs(2)),
            "{event} waited behind the running action"
        );
        go.send(()).unwrap();
        held_result(&mut peer);
        broker.finish();
    }
}

/// The broker's loop takes events in order, so a command that was already waiting comes
/// before the fence that ended it.
#[test]
fn a_command_already_waiting_when_the_lease_is_fenced_answers_stale() {
    let (broker, _gateway, mut peer, grant_id, go) = typing_in_flight();
    peer.event(
        "computer.command",
        command(
            "cmd-2",
            &grant_id,
            "control",
            "displays.list",
            json!({}),
            EPOCH,
            GENERATION,
        ),
    );
    peer.event(
        "computer.lease.fenced",
        json!({"device_id": DEVICE, "lease_generation": GENERATION + 1, "reason": "stopped"}),
    );
    assert!(interrupted_within(
        &broker,
        &mut peer,
        Duration::from_secs(2)
    ));
    go.send(()).unwrap();
    let mut outcomes = HashMap::new();
    while outcomes.len() < 2 {
        let request = peer.next_request();
        if request["method"] == "computer.command.result" {
            outcomes.insert(
                request["params"]["command_id"].as_str().unwrap().to_owned(),
                request["params"]["outcome"].clone(),
            );
        }
        peer.ok(&request, json!({}));
    }
    refused(&outcomes["cmd-2"], "stale_generation");
    broker.finish();
}

/// The relay reads ahead of the broker's loop, so the loop can reach a command after its
/// lease was fenced and before it has taken the fence: the command must not start, also
/// when its effect sends no input that a provider could be interrupted in.
#[test]
fn a_command_the_broker_reaches_after_the_fence_does_not_start() {
    let (broker, _gateway, mut peer, grant_id, go) = typing_in_flight();
    peer.event(
        "computer.command",
        command(
            "cmd-2",
            &grant_id,
            "control",
            "keyboard.type",
            json!({"text": "after the fence"}),
            EPOCH,
            GENERATION,
        ),
    );
    peer.event(
        "computer.lease.fenced",
        json!({"device_id": DEVICE, "lease_generation": GENERATION + 1, "reason": "stopped"}),
    );
    peer.read_by_device();
    go.send(()).unwrap();
    let mut outcomes = HashMap::new();
    while outcomes.len() < 2 {
        let request = peer.next_request();
        if request["method"] == "computer.command.result" {
            outcomes.insert(
                request["params"]["command_id"].as_str().unwrap().to_owned(),
                request["params"]["outcome"].clone(),
            );
        }
        peer.ok(&request, json!({}));
    }
    refused(&outcomes["cmd-2"], "stale_generation");
    broker.finish();
}

#[test]
fn what_the_gateway_ends_for_others_leaves_the_running_action_alone() {
    let (broker, _gateway, mut peer, _grant_id, go) = typing_in_flight();
    for (event, payload) in [
        (
            "computer.grant.revoked",
            json!({"grant_id": "g-other", "device_id": DEVICE, "reason": "grant_revoked"}),
        ),
        (
            "computer.grant.revoked",
            json!({"grant_id": "g-1", "device_id": "dev-other", "reason": "grant_revoked"}),
        ),
        (
            "computer.lease.fenced",
            json!({"device_id": DEVICE, "lease_generation": GENERATION, "reason": "taken_over"}),
        ),
        (
            "computer.policy.epoch",
            json!({"device_id": DEVICE, "policy_epoch": EPOCH}),
        ),
    ] {
        peer.event(event, payload);
    }
    assert!(!interrupted_within(
        &broker,
        &mut peer,
        Duration::from_millis(500)
    ));
    go.send(()).unwrap();
    let outcome = held_result(&mut peer);
    assert_eq!(outcome["status"], "succeeded", "{outcome}");
    broker.finish();
}

/// A provider whose watch reports the person, who has been still, and the person.
fn watched_person() -> (FakeProvider, Arc<Mutex<LiveTakeover>>) {
    let person = Arc::new(Mutex::new(LiveTakeover {
        support: TakeoverSupport::Reliable,
        human_idle_ms: Some(60_000),
    }));
    let provider = FakeProvider {
        live_takeover: Some(Arc::clone(&person)),
        ..FakeProvider::default()
    };
    (provider, person)
}

/// The person uses the mouse or keyboard from now on.
fn acts(person: &Mutex<LiveTakeover>) {
    person.lock().unwrap().human_idle_ms = Some(0);
}

/// The person has left the mouse and keyboard alone for a second.
fn is_still(person: &Mutex<LiveTakeover>) {
    person.lock().unwrap().human_idle_ms = Some(1_000);
}

#[test]
fn stop_takeover_and_resume_are_reported_as_the_control_state() {
    let (provider, person) = watched_person();
    let (mut broker, _gateway, mut peer, _key) = attached(provider);

    broker.host(json!({"type": "stop", "scope": "all"}));
    let state = peer.expect("computer.control.state");
    assert_eq!(
        state["params"],
        json!({"device_id": DEVICE, "state": "stopped"})
    );
    peer.ok(
        &state,
        json!({"lease": {"generation": GENERATION + 1, "state": "stopped"}}),
    );
    peer.event(
        "computer.lease.fenced",
        json!({"device_id": DEVICE, "lease_generation": GENERATION + 1, "reason": "stopped"}),
    );
    broker.host(json!({"type": "resume"}));
    let state = peer.expect("computer.control.state");
    assert_eq!(
        state["params"],
        json!({"device_id": DEVICE, "state": "running"})
    );
    peer.ok(
        &state,
        json!({"lease": {"generation": GENERATION + 1, "state": "running"}}),
    );

    // After the stop only new consent runs, at the Gateway's new generation.
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["keyboard.type"]),
        GENERATION + 1,
    );
    let typed = |id| {
        command(
            id,
            &grant_id,
            "control",
            "keyboard.type",
            json!({"text": "hi"}),
            EPOCH,
            GENERATION + 1,
        )
    };
    // Until the person is still, the first input is refused as retryable, and no control
    // state is reported: the next one below is the takeover's.
    acts(&person);
    let outcome = run_command(&mut peer, typed("cmd-early"));
    refused(&outcome, "busy");
    is_still(&person);
    let outcome = run_command(&mut peer, typed("cmd-1"));
    assert_eq!(outcome["status"], "succeeded", "{outcome}");
    acts(&person);
    let outcome = run_command(&mut peer, typed("cmd-2"));
    refused(&outcome, "taken_over");
    let state = peer.expect("computer.control.state");
    assert_eq!(
        state["params"],
        json!({"device_id": DEVICE, "state": "paused", "reason": "taken_over"})
    );
    peer.ok(
        &state,
        json!({"lease": {"generation": GENERATION + 2, "state": "paused"}}),
    );

    broker.host(json!({"type": "resume"}));
    let state = peer.expect("computer.control.state");
    assert_eq!(
        state["params"],
        json!({"device_id": DEVICE, "state": "running"})
    );
    broker.finish();
}

#[test]
fn a_refused_stop_is_not_sent_again_on_the_same_socket() {
    let (broker, _gateway, mut peer, _key) = attached(FakeProvider::default());

    broker.host(json!({"type": "stop", "scope": "all"}));
    let state = peer.expect("computer.control.state");
    assert_eq!(state["params"]["state"], "stopped");
    peer.fail(&state, "INTERNAL");
    broker.host(json!({"type": "resume"}));
    let state = peer.expect("computer.control.state");
    assert_eq!(state["params"]["state"], "running");
    peer.ok(
        &state,
        json!({"lease": {"generation": GENERATION, "state": "running"}}),
    );
    // Later events do not repeat the stop: each applied stop would fence the lease again.
    peer.event(
        "computer.policy.epoch",
        json!({"device_id": DEVICE, "policy_epoch": EPOCH}),
    );
    peer.quiet(Duration::from_millis(1_200));
    broker.finish();
}

#[test]
fn a_stop_the_gateway_never_applied_is_reported_after_reconnecting() {
    let (mut broker, gateway, mut peer, key) = attached(FakeProvider::default());

    // The stop is sent, but the socket ends before the Gateway answers it, and the person
    // resumes while the relay is offline.
    broker.host(json!({"type": "stop", "scope": "all"}));
    let state = peer.expect("computer.control.state");
    assert_eq!(state["params"]["state"], "stopped");
    drop(peer);
    broker.expect(&mut None, is_state("offline"));
    broker.host(json!({"type": "resume"}));

    // The Gateway still holds a running lease, so the stop is reported before the resume.
    let mut peer = gateway.accept();
    peer.attach(&key, GENERATION, "running", json!([]));
    let state = peer.expect("computer.control.state");
    assert_eq!(
        state["params"],
        json!({"device_id": DEVICE, "state": "stopped"})
    );
    peer.ok(
        &state,
        json!({"lease": {"generation": GENERATION + 1, "state": "stopped"}}),
    );
    let state = peer.expect("computer.control.state");
    assert_eq!(
        state["params"],
        json!({"device_id": DEVICE, "state": "running"})
    );
    peer.ok(
        &state,
        json!({"lease": {"generation": GENERATION + 1, "state": "running"}}),
    );

    // Once applied, the stop is not reported again on the next attach.
    drop(peer);
    broker.expect(&mut None, is_state("offline"));
    let mut peer = gateway.accept();
    peer.attach(&key, GENERATION + 1, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    peer.quiet(Duration::from_millis(1_200));
    broker.finish();
}

#[test]
fn a_refused_relay_key_asks_the_host_for_a_new_one() {
    let mut broker = Broker::start(FakeProvider::default());
    let gateway = Gateway::new();
    broker.connect(&gateway.url());
    let mut peer = gateway.accept();
    let connect = peer.expect("connect");
    peer.fail(&connect, "UNAUTHORIZED");
    broker.expect(&mut Some(&mut peer), |l| l["type"] == "need_ticket");
    // The relay does not try the refused key again.
    assert!(gateway.try_accept(Duration::from_millis(500)).is_none());

    // A Gateway that accepts the socket without naming the key's member did not recognise
    // the key either.
    broker.connect(&gateway.url());
    let mut peer = gateway.accept();
    let connect = peer.expect("connect");
    peer.ok(
        &connect,
        json!({"protocol": 3, "role": "operator", "user_id": ""}),
    );
    broker.expect(&mut Some(&mut peer), |l| l["type"] == "need_ticket");
    assert!(gateway.try_accept(Duration::from_millis(500)).is_none());

    // A new ticket attaches; when the key then expires, the heartbeat is refused and the
    // host is asked again.
    let key = broker.public_key();
    broker.connect(&gateway.url());
    let mut peer = gateway.accept();
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    peer.answer_heartbeats = false;
    let heartbeat = peer.expect("computer.device.heartbeat");
    peer.fail(&heartbeat, "UNAUTHORIZED");
    broker.expect(&mut Some(&mut peer), |l| l["type"] == "need_ticket");
    assert!(gateway.try_accept(Duration::from_millis(500)).is_none());
    broker.finish();
}

#[test]
fn refused_keys_are_spaced_by_the_backoff_until_an_attach() {
    // Backoff 300 ms doubling to 1200 ms, less up to 20% jitter.
    let mut broker = Broker::with_backoff(
        FakeProvider::default(),
        Duration::from_millis(300),
        Duration::from_millis(1_200),
    );
    let key = broker.public_key();
    let gateway = Gateway::new();
    // The Gateway refuses the key, or (`memberless`) accepts the socket without naming the
    // key's member, as a development Gateway without auth does. Returns when the refusal
    // was sent: the next attempt can only come later than the backoff measured from it.
    let refuse = |broker: &mut Broker, peer: &mut Peer, memberless: bool| -> Instant {
        let connect = peer.expect("connect");
        let refused_at = Instant::now();
        if memberless {
            peer.ok(
                &connect,
                json!({"protocol": 3, "role": "operator", "user_id": ""}),
            );
        } else {
            peer.fail(&connect, "UNAUTHORIZED");
        }
        broker.expect(&mut Some(peer), |l| l["type"] == "need_ticket");
        refused_at
    };
    // The host answers every `need_ticket` with a new key at once; the relay still waits.
    let next_attempt = |broker: &mut Broker, since: Instant| -> (Peer, Duration) {
        broker.connect(&gateway.url());
        let peer = gateway.accept();
        (peer, since.elapsed())
    };

    broker.connect(&gateway.url());
    let mut peer = gateway.accept();
    let refused = refuse(&mut broker, &mut peer, false);
    let (mut peer, waited) = next_attempt(&mut broker, refused);
    assert!(waited >= Duration::from_millis(240), "{waited:?}");
    let refused = refuse(&mut broker, &mut peer, true);
    let (mut peer, waited) = next_attempt(&mut broker, refused);
    assert!(waited >= Duration::from_millis(480), "{waited:?}");
    // A socket that only drops waits on the same backoff, not a fresh one.
    let connect = peer.expect("connect");
    assert_eq!(connect["method"], "connect");
    let dropped = Instant::now();
    drop(peer);
    let mut peer = gateway.accept();
    let waited = dropped.elapsed();
    assert!(waited >= Duration::from_millis(960), "{waited:?}");
    let refused = refuse(&mut broker, &mut peer, false);
    let (mut peer, waited) = next_attempt(&mut broker, refused);
    assert!(waited >= Duration::from_millis(960), "{waited:?}");

    // An attach resets it: the next refusal waits only the shortest backoff again.
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    peer.answer_heartbeats = false;
    let heartbeat = peer.expect("computer.device.heartbeat");
    let refused = Instant::now();
    peer.fail(&heartbeat, "UNAUTHORIZED");
    broker.expect(&mut Some(&mut peer), |l| l["type"] == "need_ticket");
    let (mut peer, waited) = next_attempt(&mut broker, refused);
    assert!(
        waited >= Duration::from_millis(240) && waited < Duration::from_millis(900),
        "{waited:?}"
    );
    refuse(&mut broker, &mut peer, true);
    broker.finish();
}

#[test]
fn input_is_refused_while_a_consent_prompt_is_open() {
    let (mut broker, _gateway, mut peer, _key) = attached(FakeProvider::default());
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["keyboard.type", "displays.list"]),
        GENERATION,
    );
    let send = |peer: &mut Peer, id: &str, action: &str, args: Value| {
        run_command(
            peer,
            command(id, &grant_id, "control", action, args, EPOCH, GENERATION),
        )
    };

    // Another agent asks for access: until the person answers, no input reaches the
    // desktop, so the prompt cannot be answered by the agent's own clicks or keys.
    peer.event(
        "computer.grant.request",
        json!({"device_id": DEVICE, "request_id": "req-2", "agent_id": "agent-2",
               "agent_name": "Another agent", "session_id": "sess-2",
               "mode": {"access": "control", "presence": "foreground"},
               "resource": "desktop:dev-1", "actions": ["pointer.click"]}),
    );
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "consent_request" && l["request_id"] == "req-2"
    });
    let outcome = send(&mut peer, "cmd-1", "keyboard.type", json!({"text": "hi"}));
    refused(&outcome, "busy");
    let outcome = send(&mut peer, "cmd-2", "displays.list", json!({}));
    assert_eq!(outcome["status"], "succeeded", "{outcome}");

    // Denied: the Gateway is told at once, and input runs again under the grant the person
    // gave. A Gateway without the method refuses it, which changes nothing.
    broker.host(json!({"type": "consent", "request_id": "req-2", "answer": "deny"}));
    let deny = peer.expect("computer.grant.deny");
    assert_eq!(
        deny["params"],
        json!({"device_id": DEVICE, "request_id": "req-2"})
    );
    peer.fail(&deny, "INVALID_REQUEST");
    let outcome = send(&mut peer, "cmd-3", "keyboard.type", json!({"text": "hi"}));
    assert_eq!(outcome["status"], "succeeded", "{outcome}");
    broker.finish();
}

/// An attached broker holding a consented grant for `keyboard.type` and `displays.list`,
/// whose socket then dropped: the next socket is accepted but not yet attached.
fn reconnecting() -> (Broker, Gateway, Peer, VerifyingKey, String) {
    let (mut broker, gateway, mut peer, key) = attached(FakeProvider::default());
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["keyboard.type", "displays.list"]),
        GENERATION,
    );
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "state" && l.get("active_grant").is_some()
    });
    drop(peer);
    broker.expect(&mut None, is_state("offline"));
    let peer = gateway.accept();
    (broker, gateway, peer, key, grant_id)
}

/// The attach answer listing `grant_id` as still authorizing.
fn attach_answer(grant_id: &str) -> Value {
    json!({"device_id": DEVICE, "policy_epoch": EPOCH,
           "lease": {"generation": GENERATION, "state": "running"},
           "grants": [{"grant_id": grant_id, "device_id": DEVICE, "agent_id": "agent-1",
                "session_id": "sess-1", "mode": {"access": "control", "presence": "foreground"},
                "resource": "desktop:dev-1", "actions": ["keyboard.type", "displays.list"],
                "consent_id": "cns-x", "policy_epoch": EPOCH, "lease_generation": GENERATION,
                "issued_at_ms": now(), "expires_at_ms": now() + 600_000}],
           "server_time_ms": now()})
}

#[test]
fn events_before_the_attach_answer_are_handled_after_it_in_order() {
    let (mut broker, _gateway, mut peer, key, grant_id) = reconnecting();
    let attach = peer.attach_request(&key);
    // The Gateway registers the installation just before it answers: a command and then a
    // grant request reach the socket first.
    peer.event(
        "computer.command",
        command(
            "cmd-early",
            &grant_id,
            "control",
            "keyboard.type",
            json!({"text": "hi"}),
            EPOCH,
            GENERATION,
        ),
    );
    peer.event(
        "computer.grant.request",
        json!({"device_id": DEVICE, "request_id": "req-early", "agent_id": "agent-2",
               "agent_name": "Another agent", "session_id": "sess-2",
               "mode": {"access": "observe", "presence": "foreground"},
               "resource": "desktop:dev-1", "actions": ["displays.list"]}),
    );
    peer.ok(&attach, attach_answer(&grant_id));

    // The command runs under the attached session, checked like any other, and before the
    // grant request that came after it (which would hold input while it waits).
    let ack = peer.expect("computer.command.ack");
    assert_eq!(ack["params"]["command_id"], "cmd-early");
    let result = peer.expect("computer.command.result");
    assert_eq!(result["params"]["command_id"], "cmd-early");
    assert_eq!(
        result["params"]["outcome"]["status"], "succeeded",
        "{result}"
    );
    peer.ok(&ack, json!({}));
    peer.ok(&result, json!({}));
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "consent_request" && l["request_id"] == "req-early"
    });
    broker.finish();
}

#[test]
fn events_before_a_failed_attach_are_discarded() {
    let (mut broker, gateway, mut peer, key, grant_id) = reconnecting();
    let attach = peer.attach_request(&key);
    peer.event(
        "computer.command",
        command(
            "cmd-lost",
            &grant_id,
            "control",
            "keyboard.type",
            json!({"text": "hi"}),
            EPOCH,
            GENERATION,
        ),
    );
    peer.fail(&attach, "INTERNAL");
    // Never acknowledged, so the Gateway ends it `device_offline`; it never runs, on this
    // socket or the next.
    peer.quiet(Duration::from_millis(300));
    let mut peer = gateway.accept();
    peer.attach(
        &key,
        GENERATION,
        "running",
        attach_answer(&grant_id)["grants"].clone(),
    );
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    peer.quiet(Duration::from_millis(800));
    broker.finish();
}

#[test]
fn events_before_the_attach_answer_are_bounded() {
    let (broker, _gateway, mut peer, key, grant_id) = reconnecting();
    let attach = peer.attach_request(&key);
    let sent = MAX_EARLY_EVENTS + 3;
    for i in 0..sent {
        peer.event(
            "computer.command",
            command(
                &format!("cmd-{i}"),
                &grant_id,
                "control",
                "displays.list",
                json!({}),
                EPOCH,
                GENERATION,
            ),
        );
    }
    peer.ok(&attach, attach_answer(&grant_id));
    // The first ones run in order; the rest were dropped and are never acknowledged.
    for i in 0..MAX_EARLY_EVENTS {
        let ack = peer.expect("computer.command.ack");
        assert_eq!(ack["params"]["command_id"], format!("cmd-{i}"));
        let result = peer.expect("computer.command.result");
        assert_eq!(result["params"]["command_id"], format!("cmd-{i}"));
        assert_eq!(
            result["params"]["outcome"]["status"], "succeeded",
            "{result}"
        );
        peer.ok(&ack, json!({}));
        peer.ok(&result, json!({}));
    }
    peer.quiet(Duration::from_millis(800));
    broker.finish();
}

/// Relays a grant request, allows it in the host and returns the unanswered
/// `computer.grant.create`.
fn allowed(broker: &mut Broker, peer: &mut Peer, request_id: &str) -> Value {
    peer.event(
        "computer.grant.request",
        json!({"device_id": DEVICE, "request_id": request_id, "agent_id": "agent-1",
               "agent_name": "Research assistant", "session_id": "sess-1",
               "mode": {"access": "control", "presence": "foreground"},
               "resource": "desktop:dev-1", "actions": ["displays.list"]}),
    );
    broker.expect(&mut Some(&mut *peer), |l| {
        l["type"] == "consent_request" && l["request_id"] == request_id
    });
    broker.host(
        json!({"type": "consent", "request_id": request_id, "answer": "allow",
                       "lifetime_s": 600}),
    );
    peer.expect("computer.grant.create")
}

fn grant_not_created(request_id: &'static str) -> impl Fn(&Value) -> bool {
    move |l| {
        l["type"] == "grant_failed"
            && l["code"] == "grant_not_created"
            && l["request_id"] == request_id
    }
}

#[test]
fn an_approval_that_does_not_take_effect_is_reported_to_the_host() {
    let (mut broker, gateway, mut peer, key) = attached(FakeProvider::default());
    let created = |create: &Value, consent_id: &str, generation: u64| {
        let issued = now();
        json!({"grant": {
            "grant_id": "g-1", "device_id": DEVICE, "agent_id": "agent-1",
            "session_id": "sess-1", "mode": create["params"]["mode"],
            "resource": "desktop:dev-1", "actions": ["displays.list"],
            "consent_id": consent_id, "policy_epoch": EPOCH, "lease_generation": generation,
            "issued_at_ms": issued, "expires_at_ms": issued + 600_000,
        }})
    };

    // The Gateway refuses to create the grant.
    let create = allowed(&mut broker, &mut peer, "req-1");
    peer.fail(&create, "FAILED_PRECONDITION");
    broker.expect(&mut Some(&mut peer), grant_not_created("req-1"));

    // It answers with a grant for another consent.
    let create = allowed(&mut broker, &mut peer, "req-2");
    peer.ok(&create, created(&create, "cns-another", GENERATION));
    broker.expect(&mut Some(&mut peer), grant_not_created("req-2"));

    // The grant store refuses the grant it created, at a generation already passed.
    let create = allowed(&mut broker, &mut peer, "req-3");
    let consent_id = create["params"]["consent_id"].as_str().unwrap().to_owned();
    peer.ok(&create, created(&create, &consent_id, GENERATION - 1));
    broker.expect(&mut Some(&mut peer), grant_not_created("req-3"));

    // A new socket attaches at a generation lower than the device's own.
    drop(peer);
    broker.expect(&mut None, is_state("offline"));
    let mut peer = gateway.accept();
    peer.attach(&key, GENERATION - 1, "running", json!([]));
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "grant_failed" && l["code"] == "lease_behind" && l.get("request_id").is_none()
    });
    broker.finish();
}

#[test]
fn a_grant_that_expires_is_reported_without_waiting_for_anything_else() {
    // The broker's clock runs ahead of the system's by `ahead` ms.
    let ahead = Arc::new(AtomicU64::new(0));
    let offset = Arc::clone(&ahead);
    let mut broker = Broker::with_clock(
        FakeProvider::default(),
        Duration::from_millis(50),
        Duration::from_millis(200),
        Clock::new(move || now() + offset.load(Ordering::SeqCst)),
    );
    let key = broker.public_key();
    let gateway = Gateway::new();
    broker.connect(&gateway.url());
    let mut peer = gateway.accept();
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));

    let control = grant_lasting(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["keyboard.type"]),
        GENERATION,
        120_000,
    );
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "state" && l["active_grant"]["grant_id"] == json!(control)
    });
    // A weaker grant, made later, outlives it.
    let observe = grant(
        &mut broker,
        &mut peer,
        2,
        "observe",
        json!(["displays.list"]),
        GENERATION,
    );
    let both = broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "state" && l["active_grant"]["live_grants"] == 2
    });
    assert_eq!(both["active_grant"]["grant_id"], json!(control));
    assert_eq!(both["active_grant"]["agent_name"], "Research assistant");

    // Only time passes: the bar must not go on showing control that has ended.
    ahead.store(121_000, Ordering::SeqCst);
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "state"
            && l["active_grant"]["grant_id"] == json!(observe)
            && l["active_grant"]["live_grants"] == 1
    });
    ahead.store(1_000_000, Ordering::SeqCst);
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "state" && l.get("active_grant").is_none()
    });
    broker.finish();
}

/// How soon a message must come to have come from its own timer, not the grant poll's.
const PROMPTLY: Duration = Duration::from_secs(3);

#[test]
fn while_offline_time_alone_still_changes_the_shown_grant() {
    // The broker's clock runs ahead of the system's by `ahead` ms.
    let ahead = Arc::new(AtomicU64::new(0));
    let offset = Arc::clone(&ahead);
    // The relay is not retried during the test, so nothing but the grants wakes the broker.
    let backoff = Duration::from_secs(600);
    let mut broker = Broker::with_clock(
        FakeProvider::default(),
        backoff,
        backoff,
        Clock::new(move || now() + offset.load(Ordering::SeqCst)),
    );
    let key = broker.public_key();
    let gateway = Gateway::new();
    broker.connect(&gateway.url());
    let mut peer = gateway.accept();
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    let control = grant_lasting(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["keyboard.type"]),
        GENERATION,
        120_000,
    );
    let control_ends = now() + 120_000;
    let observe = grant(
        &mut broker,
        &mut peer,
        2,
        "observe",
        json!(["displays.list"]),
        GENERATION,
    );
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "state" && l["active_grant"]["live_grants"] == 2
    });
    drop(peer);
    let offline = broker.expect(&mut None, is_state("offline"));
    assert_eq!(offline["active_grant"]["grant_id"], json!(control));

    // Half a second before it ends, the broker looks at the time once and waits.
    ahead.store(control_ends - 500 - now(), Ordering::SeqCst);
    broker.public_key();
    let asked = Instant::now();
    broker.expect(&mut None, |l| {
        l["type"] == "state" && l["active_grant"]["grant_id"] == json!(observe)
    });
    assert!(asked.elapsed() < PROMPTLY, "{:?}", asked.elapsed());

    // The clock jumps, as over a sleep, during a wait of minutes.
    ahead.store(1_000_000, Ordering::SeqCst);
    broker.expect(&mut None, |l| {
        l["type"] == "state" && l.get("active_grant").is_none()
    });
    // It is corrected: what may run again shows again, though nothing was live before.
    ahead.store(0, Ordering::SeqCst);
    let back = broker.expect(&mut None, |l| {
        l["type"] == "state" && l.get("active_grant").is_some()
    });
    assert_eq!(back["active_grant"]["grant_id"], json!(control));
    assert_eq!(back["relay"], "offline");
    broker.finish();
}

#[test]
fn a_refused_approval_names_its_request_however_many_are_waiting() {
    // The broker's clock runs ahead of the system's by `ahead` ms.
    let ahead = Arc::new(AtomicU64::new(0));
    let offset = Arc::clone(&ahead);
    let clock = Clock::new(move || now() + offset.load(Ordering::SeqCst));
    let mut broker = Broker::with_clock(
        FakeProvider::default(),
        Duration::from_millis(50),
        Duration::from_millis(200),
        clock,
    );
    let key = broker.public_key();
    let gateway = Gateway::new();
    broker.connect(&gateway.url());
    let mut peer = gateway.accept();
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));

    // As many approvals as the grant store holds consents, none answered yet.
    let mut creates: Vec<Value> = (1..=MAX_CONSENTS)
        .map(|i| allowed(&mut broker, &mut peer, &format!("req-{i}")))
        .collect();
    // Once those consents expire, the person allows one more: more approvals are now
    // waiting for the Gateway than the store holds consents.
    ahead.store(CONSENT_TTL_MS + 1_000, Ordering::SeqCst);
    let last = format!("req-{}", MAX_CONSENTS + 1);
    creates.push(allowed(&mut broker, &mut peer, &last));

    // The Gateway refuses the oldest create and the newest: each names its request.
    peer.fail(&creates[0], "FAILED_PRECONDITION");
    broker.expect(&mut Some(&mut peer), grant_not_created("req-1"));
    peer.fail(&creates[MAX_CONSENTS], "FAILED_PRECONDITION");
    broker.expect(&mut Some(&mut peer), move |l| {
        l["type"] == "grant_failed" && l["code"] == "grant_not_created" && l["request_id"] == *last
    });
    broker.finish();
}

#[test]
fn a_lost_socket_reconnects_and_attaches_again() {
    let (mut broker, gateway, mut peer, key) = attached(FakeProvider::default());
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["displays.list"]),
        GENERATION,
    );
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "state" && l.get("active_grant").is_some()
    });

    // The Gateway goes away.
    drop(peer);
    broker.expect(&mut None, is_state("offline"));
    let mut peer = gateway.accept();
    // The grant still authorizes under the same epoch and generation: a re-attach does
    // not fence.
    peer.attach(
        &key,
        GENERATION,
        "running",
        json!([{"grant_id": grant_id, "device_id": DEVICE, "agent_id": "agent-1",
                "session_id": "sess-1", "mode": {"access": "control", "presence": "foreground"},
                "resource": "desktop:dev-1", "actions": ["displays.list"],
                "consent_id": "cns-x", "policy_epoch": EPOCH, "lease_generation": GENERATION,
                "issued_at_ms": now(), "expires_at_ms": now() + 600_000}]),
    );
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    let outcome = run_command(
        &mut peer,
        command(
            "cmd-1",
            &grant_id,
            "control",
            "displays.list",
            json!({}),
            EPOCH,
            GENERATION,
        ),
    );
    assert_eq!(outcome["status"], "succeeded", "{outcome}");

    // Dropped again; this time the Gateway no longer lists the grant, so it ended.
    drop(peer);
    let mut peer = gateway.accept();
    peer.attach(&key, GENERATION, "running", json!([]));
    let state = broker.expect(&mut Some(&mut peer), is_state("attached"));
    assert!(state.get("active_grant").is_none(), "{state}");
    let outcome = run_command(
        &mut peer,
        command(
            "cmd-2",
            &grant_id,
            "control",
            "displays.list",
            json!({}),
            EPOCH,
            GENERATION,
        ),
    );
    refused(&outcome, "grant_revoked");
    peer.quiet(Duration::from_millis(100));
    broker.finish();
}

#[test]
fn attach_reports_the_providers_displays_on_every_socket() {
    let display = |id: &str, width: u32, primary: bool| DisplayInfo {
        id: DisplayId::new(id).unwrap(),
        bounds: Bounds {
            x: 0,
            y: 0,
            width,
            height: 900,
        },
        scale_factor: 2.0,
        primary,
    };
    let usable = display("main", 1440, true);
    let provider = FakeProvider {
        // A second display with the same id, and one with no size: the Gateway would
        // refuse the attach over either, so neither is reported.
        displays: vec![
            usable.clone(),
            display("main", 800, false),
            display("empty", 0, false),
        ],
        ..FakeProvider::default()
    };
    let mut broker = Broker::start(provider);
    let key = broker.public_key();
    let gateway = Gateway::new();
    broker.connect(&gateway.url());
    let mut peer = gateway.accept();
    peer.displays = reported(std::slice::from_ref(&usable));
    assert_eq!(peer.displays[0]["bounds"]["width"], 1440);
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));

    drop(peer);
    broker.expect(&mut None, is_state("offline"));
    let mut peer = gateway.accept();
    peer.displays = reported(&[usable]);
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    broker.finish();
}

/// A display `width` points wide at scale 1.
fn screen(id: &str, width: u32) -> DisplayInfo {
    DisplayInfo {
        id: DisplayId::new(id).unwrap(),
        bounds: Bounds {
            x: 0,
            y: 0,
            width,
            height: 900,
        },
        scale_factor: 1.0,
        primary: id == "1",
    }
}

/// A broker attached with displays the test changes while it runs.
fn attached_live(first: Vec<DisplayInfo>) -> (Broker, Gateway, Peer, VerifyingKey, LiveDisplays) {
    let live = LiveDisplays::new(first.clone());
    let provider = FakeProvider {
        live_displays: Some(live.clone()),
        ..FakeProvider::default()
    };
    let mut broker = Broker::start(provider);
    let key = broker.public_key();
    let gateway = Gateway::new();
    broker.connect(&gateway.url());
    let mut peer = gateway.accept();
    peer.displays = reported(&first);
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    (broker, gateway, peer, key, live)
}

/// The body of a display update reporting `list`.
fn update(list: &[DisplayInfo]) -> Value {
    json!({"device_id": DEVICE, "displays": reported(list)})
}

#[test]
fn display_changes_are_reported_once_they_settle_with_the_latest_list() {
    let (broker, _gateway, mut peer, _key, live) = attached_live(vec![screen("1", 1440)]);

    // Several changes before the broker reads the displays again: one update, with the last
    // list. Reads are held while they are made, so however slow the machine is, the broker
    // cannot see one of them on its own and report it. How long a list waits to settle,
    // and that changes seen apart are sent once, is checked on `DisplayUpdates` with given
    // instants.
    let last = vec![screen("1", 1920)];
    live.hold();
    live.set(vec![screen("1", 1440), screen("2", 800)]);
    live.set(vec![screen("1", 1440), screen("2", 1024)]);
    live.set(last.clone());
    live.release();
    let sent = peer.expect("computer.device.displays");
    assert_eq!(sent["params"], update(&last));
    peer.ok(&sent, json!({}));
    peer.quiet(DEBOUNCE * 3);

    // A change back to the list the Gateway holds sends nothing.
    live.hold();
    live.set(vec![screen("1", 800)]);
    live.set(last);
    live.release();
    peer.quiet(DEBOUNCE * 3);

    // No list at all is reported as an empty one.
    live.set(Vec::new());
    let sent = peer.expect("computer.device.displays");
    assert_eq!(sent["params"], json!({"device_id": DEVICE, "displays": []}));
    peer.ok(&sent, json!({}));
    broker.finish();
}

#[test]
fn displays_that_keep_changing_are_still_reported() {
    let (broker, _gateway, mut peer, _key, live) = attached_live(vec![screen("1", 1440)]);
    // A change every half debounce never settles; an update still goes out within four
    // debounces of the first change, with the list as it is then.
    let started = Instant::now();
    let mut width = 1000;
    let sent = loop {
        live.set(vec![screen("1", width)]);
        width += 1;
        peer.pump(DEBOUNCE / 2);
        if let Some(req) = peer.requests.pop_front() {
            break req;
        }
        assert!(started.elapsed() < DEBOUNCE * 12, "no update");
    };
    assert_eq!(sent["method"], "computer.device.displays");
    // Four debounces after the change was seen, with room for a slow machine.
    assert!(started.elapsed() <= DEBOUNCE * 8, "{:?}", started.elapsed());
    let reported_width = sent["params"]["displays"][0]["bounds"]["width"]
        .as_u64()
        .unwrap();
    assert!(reported_width >= 1000 && reported_width < u64::from(width));
    peer.ok(&sent, json!({}));
    broker.finish();
}

#[test]
fn an_update_over_the_limit_is_sent_again_later_with_the_latest_list() {
    let (broker, _gateway, mut peer, _key, live) = attached_live(vec![screen("1", 1440)]);
    live.set(vec![screen("1", 1920)]);
    let sent = peer.expect("computer.device.displays");
    peer.fail(&sent, "RESOURCE_EXHAUSTED");
    let refused = Instant::now();

    // The displays change again while the relay waits: only the latest list is sent, and
    // not before the backoff (shortened by at most a fifth) has passed.
    let latest = vec![screen("1", 1920), screen("2", 1280)];
    live.set(latest.clone());
    let sent = peer.expect("computer.device.displays");
    assert!(
        refused.elapsed() >= RETRY_MIN * 4 / 5,
        "{:?}",
        refused.elapsed()
    );
    assert_eq!(sent["params"], update(&latest));

    // Refused again: the wait doubles, and the same latest list is sent once more.
    peer.fail(&sent, "RESOURCE_EXHAUSTED");
    let refused = Instant::now();
    let sent = peer.expect("computer.device.displays");
    assert!(
        refused.elapsed() >= RETRY_MIN * 2 * 4 / 5,
        "{:?}",
        refused.elapsed()
    );
    assert_eq!(sent["params"], update(&latest));
    peer.ok(&sent, json!({}));
    peer.quiet(DEBOUNCE * 3);
    broker.finish();
}

#[test]
fn displays_are_reported_only_on_an_attached_socket() {
    let (mut broker, gateway, peer, key, live) = attached_live(vec![screen("1", 1440)]);

    // The socket ends; changes while no socket is attached are sent with nothing.
    drop(peer);
    broker.expect(&mut None, is_state("offline"));
    live.set(vec![screen("1", 1920)]);
    let latest = vec![screen("1", 2560)];
    live.set(latest.clone());

    // The next socket attaches with the list read when the last one ended. No update
    // goes before the attach answer; after it, the one change since is reported.
    let mut peer = gateway.accept();
    peer.displays = reported(&[screen("1", 1440)]);
    let attach = peer.attach_request(&key);
    peer.quiet(DEBOUNCE * 2);
    peer.ok(
        &attach,
        json!({"device_id": DEVICE, "policy_epoch": EPOCH,
               "lease": {"generation": GENERATION, "state": "running"},
               "grants": [], "server_time_ms": now()}),
    );
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    let sent = peer.expect("computer.device.displays");
    assert_eq!(sent["params"], update(&latest));
    peer.ok(&sent, json!({}));
    peer.quiet(DEBOUNCE * 3);
    broker.finish();
}

#[test]
fn a_grant_still_being_created_when_the_socket_ends_is_reported_and_not_sent_again() {
    let (mut broker, gateway, mut peer, key) = attached(FakeProvider::default());
    allowed(&mut broker, &mut peer, "req-1");

    // The socket ends before the Gateway answers the create.
    drop(peer);
    broker.expect(&mut None, grant_not_created("req-1"));

    // The next socket attaches; the create is not sent again.
    let mut peer = gateway.accept();
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    peer.quiet(Duration::from_millis(600));
    broker.finish();
}

#[test]
fn an_approval_waiting_longer_than_any_answer_can_take_is_forgotten() {
    // The broker's clock runs ahead of the system's by `ahead` ms.
    let ahead = Arc::new(AtomicU64::new(0));
    let offset = Arc::clone(&ahead);
    let clock = Clock::new(move || now() + offset.load(Ordering::SeqCst));
    let mut broker = Broker::with_clock(
        FakeProvider::default(),
        Duration::from_millis(50),
        Duration::from_millis(200),
        clock,
    );
    let key = broker.public_key();
    let gateway = Gateway::new();
    broker.connect(&gateway.url());
    let mut peer = gateway.accept();
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));

    let first = allowed(&mut broker, &mut peer, "req-1");
    // Ten minutes and a second later, twice the consent's lifetime, another approval
    // clears the first, which no Gateway answer can still name.
    ahead.store(2 * CONSENT_TTL_MS + 1_000, Ordering::SeqCst);
    let second = allowed(&mut broker, &mut peer, "req-2");

    peer.fail(&first, "FAILED_PRECONDITION");
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "grant_failed"
            && l["code"] == "grant_not_created"
            && l.get("request_id").is_none()
    });
    peer.fail(&second, "FAILED_PRECONDITION");
    broker.expect(&mut Some(&mut peer), grant_not_created("req-2"));
    broker.finish();
}

#[test]
fn displays_that_change_while_the_broker_is_busy_are_reported_after_the_next_attach() {
    let first = vec![screen("1", 1440)];
    let (broker, gateway, peer, key, live) = attached_live(first.clone());

    // The broker's thread is held in a slow provider call when the socket ends, so it
    // reads the displays again only after the relay has attached anew.
    live.hold();
    std::thread::sleep(DISPLAY_POLL * 5);
    drop(peer);
    let latest = vec![screen("1", 1440), screen("2", 1920)];
    live.set(latest.clone());
    let mut peer = gateway.accept();
    peer.displays = reported(&first);
    peer.attach(&key, GENERATION, "running", json!([]));
    // Nothing goes while the broker is busy, however long past the debounce.
    peer.quiet(DEBOUNCE * 5);

    // Once the broker goes on, the latest list is sent once.
    live.release();
    let sent = peer.expect("computer.device.displays");
    assert_eq!(sent["params"], update(&latest));
    peer.ok(&sent, json!({}));
    peer.quiet(DEBOUNCE * 3);
    broker.finish();
}

#[test]
fn a_reconnect_with_unchanged_displays_sends_no_update() {
    let (mut broker, gateway, peer, key, _live) = attached_live(vec![screen("1", 1440)]);
    drop(peer);
    broker.expect(&mut None, is_state("offline"));
    let mut peer = gateway.accept();
    peer.displays = reported(&[screen("1", 1440)]);
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    peer.quiet(DEBOUNCE * 3);
    broker.finish();
}

/// A folder the person picked for `agent-1` in `sess-1`; returns its resource. The grant
/// itself is not needed for the Gateway to ask about writing to it.
fn picked_folder(broker: &mut Broker, peer: &mut Peer, folder: &std::path::Path) -> String {
    peer.event(
        "computer.grant.request",
        json!({"device_id": DEVICE, "request_id": "req-pick", "agent_id": "agent-1",
               "agent_name": "Research assistant", "session_id": "sess-1",
               "mode": {"access": "control", "presence": "foreground"},
               "resource": "folder:pick",
               "actions": ["files.list", "files.read", "files.write"]}),
    );
    broker.expect(&mut Some(&mut *peer), |l| {
        l["type"] == "consent_request" && l["request_id"] == "req-pick"
    });
    broker.host(
        json!({"type": "consent", "request_id": "req-pick", "answer": "allow",
                       "lifetime_s": 600, "folder_path": folder.to_str().unwrap()}),
    );
    let create = peer.expect("computer.grant.create");
    create["params"]["resource"].as_str().unwrap().to_owned()
}

fn approval_request(id: &str, resource: &str) -> Value {
    json!({"device_id": DEVICE, "approval_id": id, "agent_id": "agent-1",
           "agent_name": "Research assistant", "session_id": "sess-1", "grant_id": "g-folder",
           "resource": resource, "action": "files.write", "params_digest": "a".repeat(64),
           "preview": {"path": "notes/draft.md", "mode": "create", "bytes": 5,
                       "content_head": "hello", "truncated": false},
           "expires_at_ms": now() + 300_000})
}

#[test]
fn a_takeover_pause_closes_approval_prompts_and_opens_none() {
    let (provider, person) = watched_person();
    let (mut broker, _gateway, mut peer, _key) = attached(provider);
    let dir = tempfile::tempdir().unwrap();
    let resource = picked_folder(&mut broker, &mut peer, dir.path());
    // Another agent session's prompt, so it does not hold this session's input.
    let mut theirs = approval_request("apr-1", &resource);
    theirs["agent_id"] = json!("agent-2");
    theirs["session_id"] = json!("sess-2");
    peer.event("computer.approval.request", theirs);
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "approval_request" && l["approval_id"] == "apr-1"
    });
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["keyboard.type"]),
        GENERATION,
    );
    let typed = |id| {
        command(
            id,
            &grant_id,
            "control",
            "keyboard.type",
            json!({"text": "hi"}),
            EPOCH,
            GENERATION,
        )
    };
    let outcome = run_command(&mut peer, typed("cmd-1"));
    assert_eq!(outcome["status"], "succeeded", "{outcome}");
    acts(&person);
    let outcome = run_command(&mut peer, typed("cmd-2"));
    refused(&outcome, "taken_over");
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "approval_closed" && l["approval_id"] == "apr-1"
    });
    let state = peer.expect("computer.control.state");
    peer.ok(
        &state,
        json!({"lease": {"generation": GENERATION + 1, "state": "paused"}}),
    );
    // While paused, a request opens no prompt; after the resume, one does.
    peer.event(
        "computer.approval.request",
        approval_request("apr-2", &resource),
    );
    // The relay handles its events in order: once this command is answered, the request
    // before it was handled while paused.
    let outcome = run_command(&mut peer, typed("cmd-3"));
    assert_eq!(outcome["status"], "failed", "{outcome}");
    broker.host(json!({"type": "resume"}));
    let state = peer.expect("computer.control.state");
    peer.ok(
        &state,
        json!({"lease": {"generation": GENERATION + 1, "state": "running"}}),
    );
    peer.event(
        "computer.approval.request",
        approval_request("apr-3", &resource),
    );
    let prompt = broker.expect(&mut Some(&mut peer), |l| l["type"] == "approval_request");
    assert_eq!(prompt["approval_id"], "apr-3");
    broker.finish();
}

#[test]
fn approval_prompts_open_and_close_with_the_gateway_and_the_socket() {
    let (mut broker, gateway, mut peer, key) = attached(FakeProvider::default());
    let dir = tempfile::tempdir().unwrap();
    let resource = picked_folder(&mut broker, &mut peer, dir.path());

    // Asked, the prompt opens with its preview; withdrawn, it closes.
    peer.event(
        "computer.approval.request",
        approval_request("apr-1", &resource),
    );
    let prompt = broker.expect(&mut Some(&mut peer), |l| l["type"] == "approval_request");
    assert_eq!(prompt["approval_id"], "apr-1");
    assert_eq!(prompt["preview"]["content_head"], "hello");
    peer.event(
        "computer.approval.cancelled",
        json!({"device_id": DEVICE, "approval_id": "apr-1", "reason": "superseded"}),
    );
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "approval_closed" && l["approval_id"] == "apr-1"
    });

    // A prompt open when the socket drops closes with it, and opens again when the
    // Gateway sends the request on the next socket.
    peer.event(
        "computer.approval.request",
        approval_request("apr-2", &resource),
    );
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "approval_request" && l["approval_id"] == "apr-2"
    });
    drop(peer);
    broker.expect(&mut None, |l| {
        l["type"] == "approval_closed" && l["approval_id"] == "apr-2"
    });
    let mut peer = gateway.accept();
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    peer.event(
        "computer.approval.request",
        approval_request("apr-2", &resource),
    );
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "approval_request" && l["approval_id"] == "apr-2"
    });
    // The person answers on the attached socket.
    broker.host(json!({"type": "approval", "approval_id": "apr-2", "answer": "allow"}));
    let resolve = peer.expect("computer.approval.resolve");
    assert_eq!(
        resolve["params"],
        json!({"device_id": DEVICE, "approval_id": "apr-2", "decision": "approved"})
    );
    broker.finish();
}

/// The person's own pause is reported, but fences nothing: it carries no reason.
#[test]
fn a_persons_pause_is_reported_without_fencing_the_lease() {
    let (mut broker, _gateway, mut peer, _key) = attached(FakeProvider::default());

    broker.host(json!({"type": "pause"}));
    let state = peer.expect("computer.control.state");
    assert_eq!(
        state["params"],
        json!({"device_id": DEVICE, "state": "paused"})
    );
    peer.ok(
        &state,
        json!({"lease": {"generation": GENERATION, "state": "paused"}}),
    );
    let told = broker.expect(&mut Some(&mut peer), |l| l["type"] == "state");
    assert_eq!(told["paused_by"], "person");

    broker.host(json!({"type": "resume"}));
    let state = peer.expect("computer.control.state");
    assert_eq!(
        state["params"],
        json!({"device_id": DEVICE, "state": "running"})
    );
    broker.finish();
}

/// The fake Gateway behind TLS: its own root, an issuing CA under it, and a certificate for
/// `localhost` under that.
struct TlsGateway {
    gateway: Gateway,
    server: Arc<ServerConfig>,
    root: support::pki::Ca,
    ca: support::pki::Ca,
}

const PUMP: Duration = Duration::from_millis(20);

type TlsPeer = Peer<StreamOwned<ServerConnection, TcpStream>>;

impl TlsGateway {
    fn new() -> Self {
        let root = support::pki::Ca::root("Test Root");
        let ca = root.intermediate("Test Issuing CA");
        let (leaf, key) = ca.leaf("localhost");
        let server = ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![leaf, ca.cert.clone()], key)
        .unwrap();
        Self {
            gateway: Gateway::new(),
            server: Arc::new(server),
            root,
            ca,
        }
    }

    fn url(&self) -> String {
        let port = self.gateway.listener.local_addr().unwrap().port();
        format!("wss://localhost:{port}/ws")
    }

    /// A broker that trusts this gateway's root, as an operating system would.
    fn broker(&self) -> Broker {
        let mut roots = RootCertStore::empty();
        roots.add(self.root.cert.clone()).unwrap();
        let base = WebPkiServerVerifier::builder_with_provider(
            Arc::new(roots),
            Arc::new(rustls::crypto::aws_lc_rs::default_provider()),
        )
        .build()
        .unwrap();
        Broker::with_trust(
            FakeProvider::default(),
            Duration::from_millis(50),
            Duration::from_millis(200),
            Clock::system(),
            Some(base),
        )
    }

    /// The next connection: the peer once its WebSocket is open, or `None` when the broker
    /// ended it before sending a request.
    fn accept(&self) -> Option<TlsPeer> {
        let until = Instant::now() + WAIT;
        loop {
            match self.gateway.listener.accept() {
                Ok((stream, _)) => {
                    stream.set_nonblocking(false).unwrap();
                    stream
                        .set_read_timeout(Some(Duration::from_secs(5)))
                        .unwrap();
                    let tls = ServerConnection::new(Arc::clone(&self.server)).unwrap();
                    let ws = tungstenite::accept(StreamOwned::new(tls, stream)).ok()?;
                    ws.get_ref().sock.set_read_timeout(None).unwrap();
                    ws.get_ref().sock.set_nonblocking(true).unwrap();
                    return Some(Peer {
                        ws,
                        requests: VecDeque::new(),
                        heartbeats: 0,
                        pongs: 0,
                        answer_heartbeats: true,
                        answer_policy: true,
                        closed: false,
                        declared: None,
                        refuses_pictures: false,
                        policy: None,
                        rules: None,
                        displays: reported(&FakeProvider::default().displays),
                        platform: "linux",
                    });
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(Instant::now() < until, "the broker never connected");
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(e) => panic!("accept: {e}"),
            }
        }
    }

    /// The first connection whose handshake the broker completes, after a change of pins.
    /// The relay the change replaces may still have connections waiting or on the way,
    /// which its own pins end at the certificate; those are passed over.
    fn accept_trusted(&self) -> TlsPeer {
        let until = Instant::now() + WAIT;
        loop {
            if let Some(peer) = self.accept() {
                return peer;
            }
            assert!(Instant::now() < until, "the pinned CA was never accepted");
        }
    }
}

/// The pin of a CA, as the host writes it.
fn pin(ca: &support::pki::Ca) -> String {
    format!("sha256/{}", STANDARD.encode(pin_of(&ca.cert).unwrap().0))
}

fn connect_pinned(broker: &Broker, url: &str, pins: &[String]) {
    broker.host(json!({
        "type": "connect", "ws_url": url, "relay_key": RELAY_KEY, "device_id": DEVICE,
        "pins": pins,
    }));
}

fn is_pin_refusal(line: &Value) -> bool {
    line["type"] == "state" && line["relay_refusal"] == "certificate_pin"
}

#[test]
fn a_pinned_server_is_attached_only_through_its_pinned_ca() {
    let gateway = TlsGateway::new();
    let mut broker = gateway.broker();
    let key = broker.public_key();
    let other = support::pki::Ca::root("Other Root");

    connect_pinned(&broker, &gateway.url(), &[pin(&other)]);
    // The handshake ends at the certificate: no request, so no relay key, reaches it.
    for _ in 0..2 {
        assert!(gateway.accept().is_none(), "a refused server was spoken to");
    }
    let told = broker.expect(&mut None, is_pin_refusal);
    assert_eq!(told["relay"], "offline");

    connect_pinned(&broker, &gateway.url(), &[pin(&other), pin(&gateway.ca)]);
    let mut peer = gateway.accept_trusted();
    peer.attach(&key, GENERATION, "running", json!([]));
    let told = broker.expect_pumping(|| peer.pump(PUMP), is_state("attached"));
    assert!(told.get("relay_refusal").is_none(), "{told}");
    broker.finish();
}

/// A pin that reaches the broker after it connected applies to the socket already open.
#[test]
fn a_new_pin_ends_a_socket_opened_without_it() {
    let gateway = TlsGateway::new();
    let mut broker = gateway.broker();
    let key = broker.public_key();
    connect_pinned(&broker, &gateway.url(), &[]);
    let mut peer = gateway.accept().expect("unpinned, the system decides");
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect_pumping(|| peer.pump(PUMP), is_state("attached"));

    let other = support::pki::Ca::root("Other Root");
    broker.host(json!({"type": "pins", "pins": [pin(&other)]}));
    let until = Instant::now() + WAIT;
    while !peer.closed {
        assert!(Instant::now() < until, "the unpinned socket stayed open");
        peer.pump(Duration::from_millis(20));
    }
    assert!(peer.requests.is_empty(), "{:?}", peer.requests);
    // The socket opened under the new pin ends at the certificate.
    assert!(gateway.accept().is_none(), "a refused server was spoken to");
    broker.expect(&mut None, is_pin_refusal);

    // The pin of its own CA lets it back, with the same relay key.
    broker.host(json!({"type": "pins", "pins": [pin(&gateway.ca)]}));
    let mut peer = gateway.accept_trusted();
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect_pumping(|| peer.pump(PUMP), is_state("attached"));
    broker.finish();
}

/// A plain socket has no certificate to match, so a pinned one is never opened.
#[test]
fn a_pin_refuses_a_plain_socket() {
    let mut broker = Broker::start(FakeProvider::default());
    let gateway = Gateway::new();
    let ca = support::pki::Ca::root("Some Root");
    connect_pinned(&broker, &gateway.url(), &[pin(&ca)]);
    broker.expect(&mut None, is_pin_refusal);
    assert!(gateway.try_accept(Duration::from_millis(300)).is_none());
    broker.finish();
}

/// A command the old socket delivered does not run once the pins changed, even though the
/// broker's thread gets to it before the `pins` line.
#[test]
fn a_command_queued_before_a_pin_change_is_handled_does_not_run() {
    let (started, running) = mpsc::channel::<()>();
    let (go, wait) = mpsc::channel::<()>();
    let provider = FakeProvider {
        during_input: Some(Hook(Box::new(move || {
            started.send(()).unwrap();
            wait.recv_timeout(WAIT).unwrap();
        }))),
        ..FakeProvider::default()
    };
    let (mut broker, _gateway, mut peer, _key) = attached(provider);
    let id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["displays.list", "keyboard.type"]),
        GENERATION,
    );
    let typing = |n: &str, action: &str, args: Value| {
        command(n, &id, "control", action, args, EPOCH, GENERATION)
    };
    peer.event(
        "computer.command",
        typing("cmd-1", "keyboard.type", json!({"text": "hi"})),
    );
    running.recv_timeout(WAIT).unwrap();
    peer.event(
        "computer.command",
        typing("cmd-2", "displays.list", json!({})),
    );
    // The relay's thread posts it behind the command still running.
    peer.pump(Duration::from_millis(500));

    let other = support::pki::Ca::root("Other Root");
    let lines = broker.read_by_reader();
    lines
        .send(json!({"type": "pins", "pins": [pin(&other)]}))
        .unwrap();
    std::thread::sleep(Duration::from_millis(300));
    go.send(()).unwrap();
    broker.expect(&mut None, is_pin_refusal);
    let out = broker.finish();
    let ran: Vec<Value> = out
        .lines()
        .into_iter()
        .filter(|l| l["type"] == "activity")
        .collect();
    assert_eq!(ran.len(), 1, "{ran:#?}");
    assert_eq!(ran[0]["command_id"], "cmd-1");
}

/// The effects of a policy under which input and writing files ask, and the clipboard is
/// not to be read.
fn effects(input: &str) -> Value {
    json!({"screen": "allow", "input": input, "clipboard_read": "deny",
           "clipboard_write": "allow", "files_read": "allow", "files_write": "ask"})
}

/// A broker attached to a Gateway that states `policy` for [`EPOCH`].
fn attached_under(policy: Value) -> (Broker, Gateway, Peer, VerifyingKey) {
    attached_with_rules(policy, None)
}

fn attached_with_rules(
    policy: Value,
    rules: Option<(u64, Value)>,
) -> (Broker, Gateway, Peer, VerifyingKey) {
    attached_providing(FakeProvider::default(), policy, rules)
}

fn attached_providing(
    provider: FakeProvider,
    policy: Value,
    rules: Option<(u64, Value)>,
) -> (Broker, Gateway, Peer, VerifyingKey) {
    let mut broker = Broker::start(provider);
    let key = broker.public_key();
    let gateway = Gateway::new();
    broker.connect(&gateway.url());
    let mut peer = gateway.accept();
    peer.policy = Some((EPOCH, policy));
    peer.rules = rules;
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    (broker, gateway, peer, key)
}

/// A control command for `keyboard.type` carrying the approval `approval_id`.
fn approved_typing(id: &str, grant_id: &str, approval_id: &str, text: &str) -> Value {
    let args = json!({"text": text});
    let digest = params_digest(args.as_object().unwrap());
    let mut cmd = command(
        id,
        grant_id,
        "control",
        "keyboard.type",
        args,
        EPOCH,
        GENERATION,
    );
    cmd["approval"] = json!({"approval_id": approval_id, "params_digest": digest});
    cmd
}

#[test]
fn an_action_the_policy_asks_about_runs_only_with_this_devices_approval() {
    let (mut broker, _gateway, mut peer, _key) = attached_under(effects("ask"));
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["keyboard.type", "displays.list"]),
        GENERATION,
    );
    let send = |peer: &mut Peer, id: &str, action: &str, args: Value| {
        run_command(
            peer,
            command(id, &grant_id, "control", action, args, EPOCH, GENERATION),
        )
    };
    // Allowed by the policy: it runs under the grant.
    let outcome = send(&mut peer, "cmd-1", "displays.list", json!({}));
    assert_eq!(outcome["status"], "succeeded", "{outcome}");
    // Asked: the grant alone is not enough, and neither is an approval this device never
    // gave.
    let outcome = send(&mut peer, "cmd-2", "keyboard.type", json!({"text": "hi"}));
    refused(&outcome, "approval_required");
    let outcome = run_command(
        &mut peer,
        approved_typing("cmd-3", &grant_id, "apr-never", "hi"),
    );
    refused(&outcome, "approval_required");

    let args = json!({"text": "hi"});
    peer.event(
        "computer.approval.request",
        json!({"device_id": DEVICE, "approval_id": "apr-1", "agent_id": "agent-1",
               "agent_name": "Research assistant", "session_id": "sess-1",
               "grant_id": grant_id, "resource": "desktop:dev-1", "action": "keyboard.type",
               "params_digest": params_digest(args.as_object().unwrap()),
               "preview": {"text_head": "hi", "truncated": false},
               "expires_at_ms": now() + 60_000, "required_by": "policy"}),
    );
    let prompt = broker.expect(&mut Some(&mut peer), |l| l["type"] == "approval_request");
    assert_eq!(
        prompt["preview"],
        json!({"text_head": "hi", "truncated": false})
    );
    broker.host(json!({"type": "approval", "approval_id": "apr-1", "answer": "allow"}));
    let resolve = peer.expect("computer.approval.resolve");
    assert_eq!(resolve["params"]["decision"], "approved");
    peer.ok(&resolve, json!({}));
    let outcome = run_command(
        &mut peer,
        approved_typing("cmd-4", &grant_id, "apr-1", "hi"),
    );
    assert_eq!(outcome["status"], "succeeded", "{outcome}");
    // Once.
    let outcome = run_command(
        &mut peer,
        approved_typing("cmd-5", &grant_id, "apr-1", "hi"),
    );
    refused(&outcome, "approval_required");
    broker.finish();
}

#[test]
fn a_request_for_an_action_the_policy_denies_is_never_shown() {
    let (mut broker, _gateway, mut peer, _key) = attached_under(effects("allow"));
    let ask = |peer: &mut Peer, id: &str, actions: Value| {
        peer.event(
            "computer.grant.request",
            json!({"device_id": DEVICE, "request_id": id, "agent_id": "agent-1",
                   "agent_name": "Research assistant", "session_id": "sess-1",
                   "mode": {"access": "control", "presence": "foreground"},
                   "resource": "desktop:dev-1", "actions": actions}),
        );
    };
    ask(&mut peer, "req-denied", json!(["clipboard.read"]));
    ask(&mut peer, "req-allowed", json!(["clipboard.write"]));
    let prompt = broker.expect(&mut Some(&mut peer), |l| l["type"] == "consent_request");
    assert_eq!(prompt["request_id"], "req-allowed");
    broker.finish();
}

#[test]
fn a_new_policy_epoch_withdraws_the_open_consent_prompt() {
    let (mut broker, _gateway, mut peer, _key) = attached_under(effects("allow"));
    peer.event(
        "computer.grant.request",
        json!({"device_id": DEVICE, "request_id": "req-old", "agent_id": "agent-1",
               "agent_name": "Research assistant", "session_id": "sess-1",
               "mode": {"access": "control", "presence": "foreground"},
               "resource": "desktop:dev-1", "actions": ["keyboard.type"]}),
    );
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "consent_request" && l["request_id"] == "req-old"
    });
    peer.event(
        "computer.policy.epoch",
        json!({"device_id": DEVICE, "policy_epoch": EPOCH + 1}),
    );
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "consent_closed" && l["request_id"] == "req-old"
    });
    broker.finish();
}

#[test]
fn a_new_policy_epoch_holds_commands_until_its_policy_is_read() {
    let (mut broker, _gateway, mut peer, _key) = attached_under(effects("allow"));
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["keyboard.type"]),
        GENERATION,
    );
    let typed = |peer: &mut Peer, id: &str, epoch: u64| {
        run_command(
            peer,
            command(
                id,
                &grant_id,
                "control",
                "keyboard.type",
                json!({"text": "hi"}),
                epoch,
                GENERATION,
            ),
        )
    };
    peer.answer_policy = false;
    peer.event(
        "computer.policy.epoch",
        json!({"device_id": DEVICE, "policy_epoch": EPOCH + 1}),
    );
    let read = peer.expect("computer.device.policy");
    // Nothing is known about the new epoch yet: try again later.
    refused(&typed(&mut peer, "cmd-1", EPOCH + 1), "busy");
    // A read that fails is tried again with the heartbeat.
    peer.fail(&read, "INTERNAL_ERROR");
    let read = peer.expect("computer.device.policy");
    peer.ok(
        &read,
        json!({"device_id": DEVICE, "policy_epoch": EPOCH + 1, "preset": "strict",
               "capabilities": effects("deny")}),
    );
    let rules = peer.expect("computer.device.rules");
    peer.fail(&rules, "INVALID_REQUEST");
    let until = Instant::now() + WAIT;
    let mut n = 1;
    loop {
        n += 1;
        let outcome = typed(&mut peer, &format!("cmd-{n}"), EPOCH + 1);
        assert_eq!(outcome["status"], "failed", "{outcome}");
        if outcome["code"] == "policy_denied" {
            break;
        }
        assert_eq!(outcome["code"], "busy", "{outcome}");
        assert!(Instant::now() < until, "the policy was never applied");
    }
    broker.finish();
}

/// Types under a grant of `keyboard.type` and returns the outcome.
fn typed_under(broker: &mut Broker, peer: &mut Peer) -> Value {
    let grant_id = grant(
        broker,
        peer,
        1,
        "control",
        json!(["keyboard.type"]),
        GENERATION,
    );
    run_command(
        peer,
        command(
            "cmd-1",
            &grant_id,
            "control",
            "keyboard.type",
            json!({"text": "hi"}),
            EPOCH,
            GENERATION,
        ),
    )
}

#[test]
fn a_workspace_rule_narrows_the_agent_it_names_and_no_other() {
    for (agent, code) in [("agent-1", Some("approval_required")), ("agent-2", None)] {
        let rules = json!([{"effect": "ask", "agent_id": agent, "capability": "input"}]);
        let (mut broker, _gateway, mut peer, _key) =
            attached_with_rules(effects("allow"), Some((EPOCH, rules)));
        let outcome = typed_under(&mut broker, &mut peer);
        match code {
            Some(code) => refused(&outcome, code),
            None => assert_eq!(outcome["status"], "succeeded", "{outcome}"),
        }
        broker.finish();
    }
}

#[test]
fn a_rule_the_broker_cannot_read_stops_everything() {
    for rules in [
        // Read for another epoch than the policy.
        (EPOCH + 1, json!([])),
        (
            EPOCH,
            json!([{"effect": "allow", "action": "keyboard.type"}]),
        ),
    ] {
        let (mut broker, _gateway, mut peer, _key) =
            attached_with_rules(effects("allow"), Some(rules));
        // The policy counts as unread, so the command waits.
        refused(&typed_under(&mut broker, &mut peer), "busy");
        broker.finish();
    }
}

#[test]
fn a_rule_that_denies_one_agent_refuses_only_that_agents_requests() {
    let rules = json!([{"effect": "deny", "agent_id": "agent-2", "action": "keyboard.type"}]);
    let (mut broker, _gateway, mut peer, _key) =
        attached_with_rules(effects("allow"), Some((EPOCH, rules)));
    for (request, agent) in [("req-2", "agent-2"), ("req-1", "agent-1")] {
        peer.event(
            "computer.grant.request",
            json!({"device_id": DEVICE, "request_id": request, "agent_id": agent,
                   "agent_name": "Research assistant", "session_id": "sess-1",
                   "mode": {"access": "control", "presence": "foreground"},
                   "resource": "desktop:dev-1", "actions": ["keyboard.type"]}),
        );
    }
    let prompt = broker.expect(&mut Some(&mut peer), |l| l["type"] == "consent_request");
    assert_eq!(prompt["request_id"], "req-1");
    broker.finish();
}

#[test]
fn input_is_held_while_the_host_shows_another_brokers_prompt() {
    let (mut broker, _gateway, mut peer, _key) = attached(FakeProvider::default());
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["keyboard.type", "displays.list"]),
        GENERATION,
    );
    let send = |peer: &mut Peer, id: &str, action: &str, args: Value| {
        run_command(
            peer,
            command(id, &grant_id, "control", action, args, EPOCH, GENERATION),
        )
    };

    broker.host(json!({"type": "hold", "on": true}));
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "held" && l["on"] == true
    });
    refused(
        &send(&mut peer, "cmd-1", "keyboard.type", json!({"text": "y"})),
        "busy",
    );
    // What only looks goes on.
    let outcome = send(&mut peer, "cmd-2", "displays.list", json!({}));
    assert_eq!(outcome["status"], "succeeded", "{outcome}");

    broker.host(json!({"type": "hold", "on": false}));
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "held" && l["on"] == false
    });
    let outcome = send(&mut peer, "cmd-3", "keyboard.type", json!({"text": "y"}));
    assert_eq!(outcome["status"], "succeeded", "{outcome}");
    broker.finish();
}

#[test]
fn a_revoke_from_the_gateway_ends_the_command_that_is_running() {
    let lane: Arc<OnceLock<Arc<StopLane>>> = Arc::default();
    let interrupted = Arc::new(AtomicBool::new(false));
    let (running, started) = mpsc::channel::<()>();
    let mut provider = FakeProvider::default();
    let (watched, seen) = (Arc::clone(&lane), Arc::clone(&interrupted));
    // A long action, which a provider ends between two events once the lane is paused.
    provider.during_input = Some(Hook(Box::new(move || {
        let _ = running.send(());
        let until = Instant::now() + Duration::from_secs(5);
        while Instant::now() < until {
            if watched
                .get()
                .is_some_and(|l| l.state() != LaneState::Running)
            {
                seen.store(true, Ordering::SeqCst);
                return;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    })));
    let (mut broker, _gateway, mut peer, _key) = attached(provider);
    let _ = lane.set(broker.switch.interrupt_lane());
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["keyboard.type"]),
        GENERATION,
    );
    peer.event(
        "computer.command",
        command(
            "cmd-1",
            &grant_id,
            "control",
            "keyboard.type",
            json!({"text": "a long text"}),
            EPOCH,
            GENERATION,
        ),
    );
    started.recv_timeout(WAIT).expect("the command runs");
    peer.event(
        "computer.grant.revoked",
        json!({"grant_id": grant_id, "device_id": DEVICE, "reason": "grant_revoked"}),
    );
    broker.expect(&mut Some(&mut peer), |l| {
        l["type"] == "state" && l.get("active_grant").is_none()
    });
    assert!(
        interrupted.load(Ordering::SeqCst),
        "the running command was not interrupted"
    );
    broker.finish();
}

/// A provider whose next input waits, up to `WAIT`, for the lane that ends it, and then
/// fails as a provider interrupted before its first event does; what it saw.
fn waits_for_the_interrupt(
    lane: &Arc<OnceLock<Arc<StopLane>>>,
    before: impl FnOnce() + Send + 'static,
) -> (FakeProvider, Arc<AtomicBool>) {
    let interrupted = Arc::new(AtomicBool::new(false));
    let (watched, seen) = (Arc::clone(lane), Arc::clone(&interrupted));
    let provider = FakeProvider {
        input_error: Some(ProviderError::TargetGone),
        during_input: Some(Hook(Box::new(move || {
            before();
            let until = Instant::now() + WAIT;
            while watched.get().unwrap().state() == LaneState::Running && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(5));
            }
            seen.store(
                watched.get().unwrap().state() != LaneState::Running,
                Ordering::SeqCst,
            );
        }))),
        ..FakeProvider::default()
    };
    (provider, interrupted)
}

fn type_hi_command(grant_id: &str) -> Value {
    command(
        "cmd-1",
        grant_id,
        "control",
        "keyboard.type",
        json!({"text": "hi"}),
        EPOCH,
        GENERATION,
    )
}

#[test]
fn a_grant_that_expires_while_its_command_runs_ends_it() {
    let lane: Arc<OnceLock<Arc<StopLane>>> = Arc::default();
    // The broker's clock, moved past the grant's end while the command runs.
    let ahead = Arc::new(AtomicU64::new(0));
    let read = Arc::clone(&ahead);
    let clock = Clock::new(move || now() + read.load(Ordering::SeqCst));
    let jump = Arc::clone(&ahead);
    let (provider, interrupted) =
        waits_for_the_interrupt(&lane, move || jump.store(3_600_000, Ordering::SeqCst));
    let mut broker = Broker::with_clock(
        provider,
        Duration::from_millis(50),
        Duration::from_millis(200),
        clock,
    );
    let _ = lane.set(broker.switch.interrupt_lane());
    let key = broker.public_key();
    let gateway = Gateway::new();
    broker.connect(&gateway.url());
    let mut peer = gateway.accept();
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["keyboard.type"]),
        GENERATION,
    );

    let outcome = run_command(&mut peer, type_hi_command(&grant_id));
    refused(&outcome, "grant_expired");
    assert!(
        interrupted.load(Ordering::SeqCst),
        "the running command was not interrupted"
    );
    // The lane runs again for whatever comes next.
    assert_eq!(broker.switch.interrupt_lane().state(), LaneState::Running);
    broker.finish();
}

/// An attached broker running `keyboard.type`, held until the lane that ends it is paused.
fn typing_until_interrupted() -> (Broker, Gateway, Peer, VerifyingKey, Arc<AtomicBool>) {
    let lane: Arc<OnceLock<Arc<StopLane>>> = Arc::default();
    let (started, running) = mpsc::channel::<()>();
    let (provider, interrupted) = waits_for_the_interrupt(&lane, move || {
        let _ = started.send(());
    });
    let (mut broker, gateway, mut peer, key) = attached(provider);
    let _ = lane.set(broker.switch.interrupt_lane());
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["keyboard.type"]),
        GENERATION,
    );
    peer.event("computer.command", type_hi_command(&grant_id));
    running.recv_timeout(WAIT).expect("the command runs");
    (broker, gateway, peer, key, interrupted)
}

#[test]
fn switching_computer_use_off_ends_the_running_command() {
    // As the Gateway refuses the next attach: the methods are not mounted at all, or the
    // hub answers `capability_off`.
    for (method, code) in [
        ("computer.device.challenge", "INVALID_REQUEST"),
        ("computer.device.attach", "FAILED_PRECONDITION"),
    ] {
        let (broker, gateway, peer, key, interrupted) = typing_until_interrupted();
        // The Gateway closes the socket; the broker opens another and hears why.
        drop(peer);
        let mut peer = gateway.accept();
        let refused_step = if method == "computer.device.attach" {
            peer.attach_request(&key)
        } else {
            let connect = peer.expect("connect");
            peer.ok(
                &connect,
                json!({"protocol": 3, "role": "viewer", "user_id": MEMBER,
                       "tenant_id": TENANT, "is_owner": false,
                       "server": {"name": "dewee", "version": "test"}}),
            );
            peer.expect(method)
        };
        assert!(!interrupted.load(Ordering::SeqCst), "{method}");
        peer.fail(&refused_step, code);
        let until = Instant::now() + WAIT;
        while !interrupted.load(Ordering::SeqCst) {
            assert!(Instant::now() < until, "{method}: not interrupted");
            peer.pump(Duration::from_millis(5));
        }
        broker.finish();
    }
}

#[test]
fn a_socket_that_drops_and_attaches_again_leaves_the_running_command_alone() {
    let (started, running) = mpsc::channel::<()>();
    let (go, wait) = mpsc::channel::<()>();
    let provider = FakeProvider {
        during_input: Some(Hook(Box::new(move || {
            started.send(()).unwrap();
            wait.recv_timeout(WAIT).unwrap();
        }))),
        ..FakeProvider::default()
    };
    let (mut broker, gateway, mut peer, key) = attached(provider);
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["keyboard.type"]),
        GENERATION,
    );
    peer.event("computer.command", type_hi_command(&grant_id));
    running.recv_timeout(WAIT).expect("the command runs");
    drop(peer);
    let mut peer = gateway.accept();
    peer.attach(
        &key,
        GENERATION,
        "running",
        attach_answer(&grant_id)["grants"].clone(),
    );
    peer.read_by_device();
    assert!(
        !interrupted_within(&broker, &mut peer, Duration::from_millis(300)),
        "a lost socket alone ended the command"
    );
    go.send(()).unwrap();
    broker.finish();
}

#[test]
fn an_interrupted_press_or_new_value_says_why_it_was_not_done() {
    // What the providers answer when the interrupt lands before they act.
    let errors: [fn() -> ProviderError; 3] = [
        || ProviderError::TargetGone,
        || ProviderError::UnsupportedEnvironment,
        || ProviderError::OwnWindow,
    ];
    for error in errors {
        for (action, extra) in [
            ("elements.press", None),
            ("elements.set_value", Some("new")),
        ] {
            let (started, running) = mpsc::channel::<()>();
            let (go, wait) = mpsc::channel::<()>();
            let mut provider = FakeProvider::with_background();
            provider.element_error = Some(error());
            provider.during_element_effect = Some(Hook(Box::new(move || {
                let _ = started.send(());
                let _ = wait.recv_timeout(WAIT);
            })));
            let (mut broker, _gateway, mut peer, _key) =
                attached_providing(provider, effects("allow"), None);
            background_grant(&mut broker, &mut peer);
            let found = run_command(
                &mut peer,
                element_command("c-find", FIXTURE_APP, "elements.find", json!({})),
            );
            let elements = found["output"]["elements"].as_array().unwrap();
            let wanted = if extra.is_some() {
                "set_value"
            } else {
                "press"
            };
            let element = elements
                .iter()
                .find(|e| e["actions"] == json!([wanted]))
                .unwrap_or_else(|| panic!("an element that takes {wanted}: {found}"));
            let window = element["window_id"].as_str().unwrap().to_owned();
            let mut args = json!({"window_id": window, "element_id": element["element_id"]});
            if let Some(value) = extra {
                args["value"] = json!(value);
            }
            peer.event(
                "computer.command",
                element_command("c-act", &format!("window:{window}"), action, args),
            );
            running.recv_timeout(WAIT).expect("the effect runs");
            peer.event(
                "computer.grant.revoked",
                json!({"grant_id": "g-bg", "device_id": DEVICE, "reason": "grant_revoked"}),
            );
            assert!(interrupted_within(
                &broker,
                &mut peer,
                Duration::from_secs(5)
            ));
            go.send(()).unwrap();
            let outcome = held_result(&mut peer);
            refused(&outcome, "grant_revoked");
            broker.finish();
        }
    }
}

#[test]
fn a_commands_answer_does_not_wait_for_the_idle_poll() {
    let idle = Duration::from_secs(2);
    let mut broker = Broker::polled(
        (idle, Duration::from_millis(5)),
        "linux",
        Duration::from_secs(20),
        (Duration::from_millis(50), Duration::from_millis(200)),
        Clock::system(),
        None,
        |_| Ok(FakeProvider::default()),
    );
    let key = broker.public_key();
    let gateway = Gateway::new();
    broker.connect(&gateway.url());
    let mut peer = gateway.accept();
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["keyboard.type"]),
        GENERATION,
    );
    let sent = Instant::now();
    let outcome = run_command(&mut peer, type_hi_command(&grant_id));
    assert_eq!(outcome["status"], "succeeded", "{outcome}");
    // The ACK and the result each would wait out the idle poll.
    assert!(sent.elapsed() < idle / 2, "{:?}", sent.elapsed());
    broker.finish();
}

/// Each answer is queued while the relay waits for the Gateway: it must end that wait, not
/// sit until it runs out.
#[test]
fn a_queued_answer_ends_the_relays_wait() {
    let long = Duration::from_secs(4);
    let mut broker = Broker::polled(
        (long, long),
        "linux",
        Duration::from_secs(20),
        (Duration::from_millis(50), Duration::from_millis(200)),
        Clock::system(),
        None,
        |_| Ok(FakeProvider::default()),
    );
    let key = broker.public_key();
    let gateway = Gateway::new();
    broker.connect(&gateway.url());
    let mut peer = gateway.accept();
    peer.attach(&key, GENERATION, "running", json!([]));
    broker.expect(&mut Some(&mut peer), is_state("attached"));
    let grant_id = grant(
        &mut broker,
        &mut peer,
        1,
        "control",
        json!(["keyboard.type"]),
        GENERATION,
    );
    let sent = Instant::now();
    let outcome = run_command(&mut peer, type_hi_command(&grant_id));
    assert_eq!(outcome["status"], "succeeded", "{outcome}");
    assert!(sent.elapsed() < long / 2, "{:?}", sent.elapsed());
    broker.finish();
}
