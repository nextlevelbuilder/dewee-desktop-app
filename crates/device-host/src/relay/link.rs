//! One relay link: the thread that owns the Gateway socket for one `connect`. It opens the
//! socket, connects with the relay key, attaches with the install key's proof, heartbeats,
//! turns the Gateway's events into [`RelayEvent`]s for the broker's loop and sends what the
//! broker queues. When the socket ends it reports `offline` and opens a new one after a
//! bounded backoff; when the Gateway refuses the relay key it asks for a new one and ends.

use super::pin::{self, CertificatePin};
use super::wait::{Waiter, Watched};
use super::wire::{self, codes, names, InFrame};
use super::{
    Attached, CancelledCommands, CapabilitiesSnapshot, DisplaySnapshot, Outbound, Queued,
    RelayEvent, RelayNote, RelayOptions, WorkspacePolicy, MAX_EARLY_EVENTS,
};
use crate::broker::StopSwitch;
use crate::host::Event;
use crate::install_key::InstallKey;
use crate::ipc::RelayKey;
use dewee_desktop_control::Clock;
use dewee_device_protocol::{
    parse_device_message, DeviceId, DeviceMessage, PrincipalId, TenantId, ELEMENT_CAPTURE_ACTION,
    MAX_DEADLINE_WINDOW_MS, MAX_FILE_MESSAGE_BYTES,
};
use dewee_relay_url::RelayUrl;
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, ClientConnection, StreamOwned};
use serde_json::value::RawValue;
use std::cell::Cell;
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tungstenite::protocol::WebSocketConfig;
use tungstenite::{Message, WebSocket};
use zeroize::Zeroizing;

/// The largest frame the Gateway sends the broker: a `files.write` command is at most
/// [`MAX_FILE_MESSAGE_BYTES`] (any other command at most 64 KiB), plus the frame around it.
/// The command parser refuses an oversized envelope on its own.
const MAX_INBOUND_BYTES: usize = MAX_FILE_MESSAGE_BYTES + 64 * 1024;

/// The socket under the WebSocket: plain TCP to the loopback, or TLS.
enum Stream {
    Plain(TcpStream),
    Tls(Box<StreamOwned<ClientConnection, TcpStream>>),
}

impl Stream {
    fn tcp(&self) -> &TcpStream {
        match self {
            Self::Plain(s) => s,
            Self::Tls(s) => &s.sock,
        }
    }
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Plain(s) => s.read(buf),
            Self::Tls(s) => s.read(buf),
        }
    }
}

impl Write for Stream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            Self::Plain(s) => s.write(buf),
            Self::Tls(s) => s.write(buf),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            Self::Plain(s) => s.flush(),
            Self::Tls(s) => s.flush(),
        }
    }
}

type Socket = WebSocket<Stream>;

/// Why a socket ended.
enum End {
    /// The link was replaced or the broker ended.
    Stopped,
    /// The Gateway refused the relay key: the host must fetch a new one.
    NeedTicket,
    /// Anything else: try again after a backoff. `attached` resets the backoff.
    Retry { attached: bool },
}

/// What a request the link sent is waiting for.
enum Pending {
    Heartbeat,
    GrantCreate {
        consent_id: String,
    },
    DeviceMessage,
    ControlState,
    Displays(Vec<wire::Display>),
    GrantDeny,
    /// Whether the declaration offered window pictures.
    Capabilities {
        pictures: bool,
    },
    Policy,
    /// The rules of this policy, which counts as read once they are.
    Rules(Box<wire::DevicePolicy>),
}

/// The capability declarations of one attached socket.
#[derive(Debug, Default)]
struct Declarations {
    /// The Gateway refused one that offered window pictures: it is from before them.
    without_pictures: bool,
    /// Declare again now.
    again: bool,
}

/// The workspace policy reads of one attached socket. The Gateway states the policy only
/// when asked, so it is asked at the attach and again after a new policy epoch.
#[derive(Debug, Default)]
struct PolicyReads {
    /// The Gateway has `computer.device.policy`.
    offered: bool,
    /// The newest epoch heard of.
    wanted: u64,
    /// The epoch of the newest policy read.
    read: u64,
    in_flight: bool,
    /// A read is to be sent.
    due: bool,
    /// A policy was read and its rules are to be asked for.
    awaiting_rules: Option<Box<wire::DevicePolicy>>,
}

impl PolicyReads {
    fn after_attach(epoch: u64, policy: &WorkspacePolicy) -> Self {
        Self {
            offered: *policy != WorkspacePolicy::NotOffered,
            wanted: epoch,
            read: match policy {
                WorkspacePolicy::Read(p) => p.policy_epoch,
                _ => 0,
            },
            in_flight: false,
            due: false,
            awaiting_rules: None,
        }
    }

    /// The policy of the newest epoch is not read yet.
    fn behind(&self) -> bool {
        self.offered && self.read < self.wanted
    }

    /// The Gateway announced `epoch`.
    fn announced(&mut self, epoch: u64) {
        self.wanted = self.wanted.max(epoch);
        self.due = self.behind();
    }

    /// True when a read is to be sent now; it then counts as in flight.
    fn take(&mut self) -> bool {
        if !self.due || self.in_flight || !self.behind() {
            return false;
        }
        self.due = false;
        self.in_flight = true;
        true
    }
}

/// The display updates of one attached socket. A change waits until the displays settle,
/// then the latest list is sent, one update at a time; an update the Gateway refuses as
/// over its limit is sent again, with the list as it is then, after a backoff.
struct DisplayUpdates {
    /// The list the Gateway holds: the attach's, then each accepted update's.
    held: Vec<wire::Display>,
    /// When a waiting change is sent.
    due: Option<Instant>,
    /// The latest a waiting change is sent, however often the displays keep changing.
    deadline: Option<Instant>,
    /// Nothing is sent before this, after an update over the Gateway's limit.
    blocked_until: Option<Instant>,
    in_flight: bool,
    retry: Backoff,
    debounce: Duration,
}

impl DisplayUpdates {
    fn new(held: Vec<wire::Display>, options: &RelayOptions) -> Self {
        Self {
            held,
            due: None,
            deadline: None,
            blocked_until: None,
            in_flight: false,
            retry: Backoff::at_least(options.displays_retry_min, options.displays_retry_max),
            debounce: options.displays_debounce,
        }
    }

    /// The displays changed at `now`.
    fn changed(&mut self, now: Instant) {
        let deadline = *self.deadline.get_or_insert(now + self.debounce * 4);
        self.due = Some((now + self.debounce).min(deadline));
    }

    /// The list to send at `now`, given the latest and when it became different: `None`
    /// while the displays settle, an update is in flight or the Gateway's limit is waited
    /// out, or when the Gateway already holds the latest list.
    ///
    /// The host stores a list before it tells the link about it, so the latest list can be
    /// newer than the last change seen here. It waits its own debounce too, within the
    /// same deadline.
    fn take(
        &mut self,
        now: Instant,
        latest: impl FnOnce() -> (Vec<wire::Display>, Option<Instant>),
    ) -> Option<Vec<wire::Display>> {
        let ready = self.due.is_some_and(|d| now >= d)
            && self.blocked_until.map_or(true, |b| now >= b)
            && !self.in_flight;
        if !ready {
            return None;
        }
        let (list, changed_at) = latest();
        if let (Some(changed_at), Some(deadline)) = (changed_at, self.deadline) {
            let settled = (changed_at + self.debounce).min(deadline);
            if now < settled {
                self.due = Some(settled);
                return None;
            }
        }
        self.due = None;
        self.deadline = None;
        if list == self.held {
            return None;
        }
        self.in_flight = true;
        Some(list)
    }

    /// The Gateway accepted `list`.
    fn accepted(&mut self, list: Vec<wire::Display>) {
        self.held = list;
        self.in_flight = false;
        self.blocked_until = None;
        self.retry.reset();
    }

    /// The Gateway refused the update as over its limit at `now`: the latest list is sent
    /// once the backoff has passed.
    fn limited(&mut self, now: Instant) {
        self.in_flight = false;
        self.blocked_until = Some(now + self.retry.next());
        self.due = Some(now);
        self.deadline = None;
    }

    /// The Gateway refused the update for another reason; the next change tries again.
    fn refused(&mut self) {
        self.in_flight = false;
    }
}

/// Doubling delays between `min` and `max`, each moved by up to a fifth at random so that
/// many installations do not retry in step: shortened for reconnects, lengthened where each
/// delay is a floor the Gateway needs (its limit refills no sooner).
#[derive(Debug)]
pub(crate) struct Backoff {
    min: Duration,
    max: Duration,
    next: Duration,
    /// The jitter is added, so no delay is below its base.
    floor: bool,
}

impl Backoff {
    pub(crate) fn new(options: &RelayOptions) -> Self {
        Self::between(options.backoff_min, options.backoff_max)
    }

    pub(crate) fn between(min: Duration, max: Duration) -> Self {
        Self {
            min,
            max: max.max(min),
            next: min,
            floor: false,
        }
    }

    /// Like [`Backoff::between`], but no delay is shorter than its base: the first is at
    /// least `min`.
    pub(crate) fn at_least(min: Duration, max: Duration) -> Self {
        Self {
            floor: true,
            ..Self::between(min, max)
        }
    }

    pub(crate) fn next(&mut self) -> Duration {
        let delay = self.next;
        self.next = (self.next * 2).min(self.max);
        let mut byte = [0u8];
        let percent = match getrandom::getrandom(&mut byte) {
            Ok(()) => u32::from(byte[0] % 21),
            Err(_) => 0,
        };
        let jitter = delay * percent / 100;
        if self.floor {
            delay + jitter
        } else {
            delay - jitter
        }
    }

    pub(crate) fn reset(&mut self) {
        self.next = self.min;
    }
}

/// One [`Backoff`] for every attempt to reach the Gateway: the relays of successive
/// `connect`s and their reconnects share it, and only a successful attach resets it.
#[derive(Debug, Clone)]
pub(crate) struct SharedBackoff(Arc<Mutex<Backoff>>);

impl SharedBackoff {
    pub(crate) fn new(options: &RelayOptions) -> Self {
        Self(Arc::new(Mutex::new(Backoff::new(options))))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Backoff> {
        // A panic while holding it leaves a valid backoff; keep using it.
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// The next delay; the one after it doubles.
    pub(crate) fn next(&self) -> Duration {
        self.lock().next()
    }

    /// Back to the shortest delay.
    pub(crate) fn reset(&self) {
        self.lock().reset();
    }
}

/// Gateway events received before the attach answer, oldest first, at most
/// [`MAX_EARLY_EVENTS`]; later ones are counted and dropped.
#[derive(Debug, Default)]
struct EarlyEvents {
    frames: Vec<Vec<u8>>,
    dropped: usize,
}

impl EarlyEvents {
    fn keep(&mut self, bytes: &[u8]) {
        if self.frames.len() < MAX_EARLY_EVENTS {
            self.frames.push(bytes.to_vec());
        } else {
            self.dropped += 1;
        }
    }

    fn received(&self) -> usize {
        self.frames.len() + self.dropped
    }
}

/// Everything one link needs.
pub(super) struct Link {
    pub url: RelayUrl,
    pub key: RelayKey,
    pub device_id: DeviceId,
    pub install_key: InstallKey,
    pub platform: String,
    pub broker_version: String,
    pub actions: Vec<String>,
    pub displays: DisplaySnapshot,
    pub capabilities: CapabilitiesSnapshot,
    pub options: RelayOptions,
    pub first_delay: Duration,
    pub backoff: SharedBackoff,
    pub clock: Clock,
    pub events: Sender<Event>,
    pub link: u64,
    pub outbound: Receiver<Queued>,
    pub stop: Arc<AtomicBool>,
    pub cancelled: Arc<CancelledCommands>,
    /// Ends the running action as soon as the Gateway says its authority ended.
    pub switch: StopSwitch,
    /// The server's pins; empty when it has none.
    pub pins: Vec<CertificatePin>,
    /// Set when the last handshake was refused for the pins.
    pub pin_refused: Arc<AtomicBool>,
    /// The commands handed to the broker's loop on this socket that have no answer yet.
    pub unanswered: Cell<Unanswered>,
    /// What the thread waits on while a socket is served.
    pub waiter: Waiter,
}

/// How many commands wait for their answer, and when the last of them came.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct Unanswered {
    commands: usize,
    last: Option<Instant>,
}

fn log(what: &str) {
    eprintln!("dewee-device-broker: relay: {what}");
}

/// The code of a failed response, if it is one of the Gateway's codes the relay knows; any
/// other text is not repeated.
fn refusal(frame: &InFrame) -> &str {
    let code = frame.error.as_ref().map_or("", |e| e.code.as_str());
    if !code.is_empty() && code.bytes().all(|b| b.is_ascii_uppercase() || b == b'_') {
        code
    } else {
        "unknown"
    }
}

/// What ended a socket read, as its kind only: a peer's text is never repeated.
fn read_error(e: &tungstenite::Error) -> String {
    match e {
        tungstenite::Error::Io(io) => match io.raw_os_error() {
            Some(code) => format!("io {:?} (os error {code})", io.kind()),
            None => format!("io {:?}", io.kind()),
        },
        tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed => {
            "closed".to_owned()
        }
        tungstenite::Error::Tls(_) => "tls".to_owned(),
        tungstenite::Error::Capacity(_) => "message too large".to_owned(),
        tungstenite::Error::Protocol(_) => "websocket protocol".to_owned(),
        _ => "other".to_owned(),
    }
}

fn key_refused(code: &str) -> bool {
    code == codes::UNAUTHORIZED || code == codes::TENANT_ACCESS_REVOKED
}

impl Link {
    /// Runs the link until it is stopped or the relay key is refused.
    pub fn run(mut self) {
        let mut session = 0u64;
        let mut tls = None;
        if !self.wait(self.first_delay) {
            return;
        }
        loop {
            if self.stopped() || !self.post(0, RelayEvent::Connecting) {
                return;
            }
            match self.session(&mut session, &mut tls) {
                End::Stopped => return,
                End::NeedTicket => {
                    log("the Gateway refused the relay key");
                    self.post(0, RelayEvent::NeedTicket);
                    return;
                }
                End::Retry { attached } => {
                    let pin_refused = self.pin_refused.swap(false, Ordering::SeqCst);
                    if pin_refused {
                        log("the Gateway's certificate does not match its pins");
                    }
                    if !self.post(0, RelayEvent::Offline { pin_refused }) {
                        return;
                    }
                    if attached {
                        self.backoff.reset();
                    }
                    let delay = self.backoff.next();
                    if !self.wait(delay) {
                        return;
                    }
                }
            }
        }
    }

    fn stopped(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }

    /// Sends `event` to the broker's loop; false once the loop is gone.
    fn post(&self, session: u64, event: RelayEvent) -> bool {
        self.events
            .send(Event::Relay(RelayNote {
                link: self.link,
                session,
                event,
            }))
            .is_ok()
    }

    /// Waits `delay`, dropping anything queued for a socket that ended. False when stopped.
    fn wait(&self, delay: Duration) -> bool {
        let until = Instant::now() + delay;
        loop {
            while self.outbound.try_recv().is_ok() {}
            if self.stopped() {
                return false;
            }
            let now = Instant::now();
            if now >= until {
                return true;
            }
            std::thread::sleep((until - now).min(self.options.poll));
        }
    }

    fn tls_config(&self, slot: &mut Option<Arc<ClientConfig>>) -> Option<Arc<ClientConfig>> {
        if slot.is_none() {
            let config = pin::client_config(
                self.options.base_verifier.clone(),
                &self.pins,
                Arc::clone(&self.pin_refused),
            );
            match config {
                Ok(c) => *slot = Some(Arc::new(c)),
                Err(e) => {
                    log(&format!("TLS unavailable: {e}"));
                    return None;
                }
            }
        }
        slot.clone()
    }

    /// Opens the socket: TCP, TLS for `wss://`, and the WebSocket handshake. Nothing of
    /// the handshake's request, or of the relay key, is sent to a server whose chain the
    /// verifier or the pins refuse.
    fn open(&self, tls: &mut Option<Arc<ClientConfig>>) -> Option<Socket> {
        // A plain socket has no certificate to match a pin with.
        if !self.url.tls() && !self.pins.is_empty() {
            self.pin_refused.store(true, Ordering::SeqCst);
            return None;
        }
        let timeout = self.options.io_timeout;
        let addrs = (self.url.host(), self.url.port()).to_socket_addrs().ok()?;
        let tcp = addrs
            .into_iter()
            .find_map(|addr| TcpStream::connect_timeout(&addr, timeout).ok())?;
        tcp.set_read_timeout(Some(timeout)).ok()?;
        tcp.set_write_timeout(Some(timeout)).ok()?;
        let _ = tcp.set_nodelay(true);
        let stream = if self.url.tls() {
            let config = self.tls_config(tls)?;
            let name = ServerName::try_from(self.url.host().to_owned()).ok()?;
            let conn = ClientConnection::new(config, name).ok()?;
            Stream::Tls(Box::new(StreamOwned::new(conn, tcp)))
        } else {
            Stream::Plain(tcp)
        };
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_INBOUND_BYTES))
            .max_frame_size(Some(MAX_INBOUND_BYTES));
        match tungstenite::client::client_with_config(self.url.as_str(), stream, Some(config)) {
            Ok((socket, _)) => Some(socket),
            Err(_) => None,
        }
    }

    /// Sends one request frame.
    fn send(socket: &mut Socket, frame: &str) -> bool {
        socket.send(Message::text(frame)).is_ok()
    }

    /// [`Link::ask`] for a step the attach cannot go on without: any refusal ends the
    /// socket.
    fn call(
        &self,
        socket: &mut Socket,
        id: u64,
        frame: &str,
        early: &mut EarlyEvents,
    ) -> Result<Vec<u8>, End> {
        self.ask(socket, id, frame, early)?.map_err(|code| {
            log(&format!("attach step refused: {code}"));
            End::Retry { attached: false }
        })
    }

    /// [`Link::call`] for the challenge and the attach, which the Gateway refuses, the
    /// first as an unknown method, once Computer Use is off for this installation: the
    /// socket it closed for that cannot say why, so this is where the broker hears it.
    fn call_served(
        &self,
        socket: &mut Socket,
        id: u64,
        frame: &str,
        early: &mut EarlyEvents,
    ) -> Result<Vec<u8>, End> {
        self.ask(socket, id, frame, early)?.map_err(|code| {
            log(&format!("attach step refused: {code}"));
            if code == codes::INVALID_REQUEST || code == codes::FAILED_PRECONDITION {
                self.switch.server_off(self.link);
            }
            End::Retry { attached: false }
        })
    }

    /// Sends a request and waits for its answer, within the I/O timeout: the payload, or
    /// the code it was refused with. Events that arrive first are kept in `early`, to
    /// handle once the attach succeeds; anything else is ignored, since nothing is
    /// attached yet.
    fn ask(
        &self,
        socket: &mut Socket,
        id: u64,
        frame: &str,
        early: &mut EarlyEvents,
    ) -> Result<Result<Vec<u8>, String>, End> {
        // A stopped link, such as one whose pins changed, sends nothing more.
        if self.stopped() {
            return Err(End::Stopped);
        }
        if !Self::send(socket, frame) {
            return Err(End::Retry { attached: false });
        }
        let until = Instant::now() + self.options.io_timeout;
        loop {
            if self.stopped() {
                return Err(End::Stopped);
            }
            if Instant::now() >= until {
                return Err(End::Retry { attached: false });
            }
            match socket.read() {
                Ok(Message::Text(text)) => {
                    let Some(frame) = InFrame::parse(text.as_bytes()) else {
                        continue;
                    };
                    if frame.kind == "event" {
                        early.keep(text.as_bytes());
                        continue;
                    }
                    if frame.kind != "res" || frame.id.as_deref() != Some(&id.to_string()) {
                        continue;
                    }
                    if frame.ok == Some(true) {
                        return Ok(Ok(frame.payload_bytes().to_vec()));
                    }
                    let code = refusal(&frame);
                    if key_refused(code) {
                        return Err(End::NeedTicket);
                    }
                    return Ok(Err(code.to_owned()));
                }
                Ok(Message::Close(_)) => return Err(End::Retry { attached: false }),
                Ok(_) => {}
                Err(tungstenite::Error::Io(e))
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                    ) => {}
                Err(e) => {
                    log(&format!(
                        "the socket ended during the attach: {}",
                        read_error(&e)
                    ));
                    return Err(End::Retry { attached: false });
                }
            }
        }
    }

    /// Connects, challenges and attaches on a new socket, then serves it until it ends.
    fn session(&mut self, session: &mut u64, tls: &mut Option<Arc<ClientConfig>>) -> End {
        let Some(mut socket) = self.open(tls) else {
            return End::Retry { attached: false };
        };
        let mut ids = 0u64;
        let mut early = EarlyEvents::default();
        self.unanswered.set(Unanswered::default());
        let displays = self.displays.get();
        let attached = match self.attach(&mut socket, &mut ids, &mut early, &displays) {
            Ok(a) => a,
            Err(end) => {
                if early.received() > 0 {
                    // Not attached, so nothing may act on them; a command never
                    // acknowledged ends `device_offline` at the Gateway, not run.
                    log(&format!(
                        "{} Gateway event(s) received before a failed attach were discarded",
                        early.received()
                    ));
                }
                return end;
            }
        };
        let mut reads = PolicyReads::after_attach(attached.policy_epoch, &attached.policy);
        // A revoke or fence sent while the socket was down is only in this answer.
        self.switch.server_on(self.link);
        self.switch.only_live(self.link, &attached.grants);
        self.switch
            .lease_fenced(self.link, attached.lease.generation);
        self.switch
            .policy_advanced(self.link, attached.policy_epoch);
        *session += 1;
        let _ = socket
            .get_ref()
            .tcp()
            .set_read_timeout(Some(self.options.poll));
        if !self.post(*session, RelayEvent::Attached(Box::new(attached))) {
            return End::Stopped;
        }
        // Handled in arrival order after the attach, so each command meets the attached
        // session and passes every check when it runs, like any later one.
        if early.dropped > 0 {
            log(&format!(
                "{} Gateway event(s) before the attach answer were over the bound and dropped",
                early.dropped
            ));
        }
        for bytes in early.frames.drain(..) {
            let Some(frame) = InFrame::parse(&bytes) else {
                continue;
            };
            if !self.event(&frame, *session, &mut reads) {
                return End::Stopped;
            }
        }
        let watched = self.waiter.watch(socket.get_ref().tcp());
        self.serve(
            &mut socket,
            watched.as_ref(),
            *session,
            &mut ids,
            displays,
            reads,
        )
    }

    fn attach(
        &self,
        socket: &mut Socket,
        ids: &mut u64,
        early: &mut EarlyEvents,
        displays: &[wire::Display],
    ) -> Result<Attached, End> {
        // The relay key is never logged; the frame that carries it is cleared once sent.
        *ids += 1;
        let token =
            Zeroizing::new(serde_json::to_string(self.key.secret()).map_err(|_| End::NeedTicket)?);
        let frame = Zeroizing::new(format!(
            r#"{{"type":"req","id":"{}","method":"{}","params":{{"token":{}}}}}"#,
            ids,
            names::CONNECT,
            token.as_str()
        ));
        let ok = self.call(socket, *ids, &frame, early)?;
        drop(frame);
        // The tenant and member come from the Gateway's answer to the verified key.
        let identity = serde_json::from_slice::<wire::ConnectOk>(&ok)
            .ok()
            .and_then(|ok| {
                Some((
                    TenantId::new(&ok.tenant_id).ok()?,
                    PrincipalId::new(&ok.user_id).ok()?,
                ))
            });
        let Some((tenant_id, principal_id)) = identity else {
            // A Gateway that accepts the socket without naming the key's member did not
            // recognise the key (a development Gateway without auth answers this way), so
            // retrying with the same key cannot attach: ask the host for a new one.
            log("the connect answer names no tenant and member");
            return Err(End::NeedTicket);
        };

        *ids += 1;
        let params = wire::raw(&wire::DeviceRequest {
            device_id: &self.device_id,
        })
        .ok_or(End::Stopped)?;
        let answer = self.call_served(
            socket,
            *ids,
            &wire::request(*ids, names::CHALLENGE, &params),
            early,
        )?;
        let challenge: wire::ChallengeResponse =
            wire::body(&answer).ok_or(End::Retry { attached: false })?;
        // A nonce without the Gateway's shape is never signed.
        let Some(signature) = self
            .install_key
            .sign_attach(&self.device_id, &challenge.nonce)
        else {
            log("the challenge nonce has the wrong shape");
            return Err(End::Retry { attached: false });
        };

        *ids += 1;
        let params = wire::raw(&wire::AttachRequest {
            device_id: &self.device_id,
            nonce: &challenge.nonce,
            signature: &signature,
            platform: &self.platform,
            broker_version: &self.broker_version,
            actions: &self.actions,
            displays,
        })
        .ok_or(End::Stopped)?;
        let answer = self.call_served(
            socket,
            *ids,
            &wire::request(*ids, names::ATTACH, &params),
            early,
        )?;
        let at_ms = self.clock.now_ms();
        let response: wire::AttachResponse =
            wire::body(&answer).ok_or(End::Retry { attached: false })?;
        if response.device_id != self.device_id {
            log("the Gateway attached another installation");
            return Err(End::Retry { attached: false });
        }
        let policy = self.read_policy(socket, ids, early)?;
        Ok(Attached {
            tenant_id,
            principal_id,
            policy,
            policy_epoch: response.policy_epoch,
            lease: response.lease,
            grants: response.grants.into_iter().map(|g| g.grant_id).collect(),
            clock_offset_ms: i128::from(response.server_time_ms) - i128::from(at_ms),
        })
    }

    /// The workspace policy, asked for right after the attach. A Gateway without the
    /// method answers `INVALID_REQUEST` and keeps its own checks.
    fn read_policy(
        &self,
        socket: &mut Socket,
        ids: &mut u64,
        early: &mut EarlyEvents,
    ) -> Result<WorkspacePolicy, End> {
        *ids += 1;
        let Some(frame) = self.policy_request(*ids) else {
            return Err(End::Stopped);
        };
        Ok(match self.ask(socket, *ids, &frame, early)? {
            Ok(answer) => match wire::DevicePolicy::read(&answer, &self.device_id) {
                Some(policy) => self.read_rules(socket, ids, early, policy)?,
                None => {
                    log("the device policy does not parse");
                    WorkspacePolicy::Unread
                }
            },
            Err(code) if code == codes::INVALID_REQUEST => WorkspacePolicy::NotOffered,
            Err(code) => {
                log(&format!("device policy refused: {code}"));
                WorkspacePolicy::Unread
            }
        })
    }

    /// The rules of `policy`, asked for right after it. A Gateway without the method
    /// answers `INVALID_REQUEST` and holds no rules. Otherwise the policy counts as read
    /// only with the rules of its own epoch.
    fn read_rules(
        &self,
        socket: &mut Socket,
        ids: &mut u64,
        early: &mut EarlyEvents,
        mut policy: wire::DevicePolicy,
    ) -> Result<WorkspacePolicy, End> {
        *ids += 1;
        let Some(frame) = self.rules_request(*ids) else {
            return Err(End::Stopped);
        };
        Ok(match self.ask(socket, *ids, &frame, early)? {
            Ok(answer) => match wire::DeviceRules::read(&answer, &self.device_id) {
                Some(r) if r.policy_epoch == policy.policy_epoch => {
                    policy.rules = r.rules;
                    WorkspacePolicy::Read(policy)
                }
                _ => {
                    log("the device rules do not answer the policy");
                    WorkspacePolicy::Unread
                }
            },
            Err(code) if code == codes::INVALID_REQUEST => WorkspacePolicy::Read(policy),
            Err(code) => {
                log(&format!("device rules refused: {code}"));
                WorkspacePolicy::Unread
            }
        })
    }

    fn rules_request(&self, id: u64) -> Option<String> {
        let params = wire::raw(&wire::DeviceRequest {
            device_id: &self.device_id,
        })?;
        Some(wire::request(id, names::DEVICE_RULES, &params))
    }

    fn policy_request(&self, id: u64) -> Option<String> {
        let params = wire::raw(&wire::DeviceRequest {
            device_id: &self.device_id,
        })?;
        Some(wire::request(id, names::DEVICE_POLICY, &params))
    }

    /// The frame and the answer awaited for one queued message.
    fn encode(&self, id: u64, body: Outbound) -> Option<(String, Pending)> {
        match body {
            Outbound::Device(message) => {
                let method = match parse_device_message(message.as_bytes()).ok()? {
                    DeviceMessage::Ack(_) => names::ACK,
                    DeviceMessage::Result(_) => names::RESULT,
                    DeviceMessage::OutcomeUnknown(_) => names::OUTCOME_UNKNOWN,
                };
                if method != names::ACK {
                    let mut unanswered = self.unanswered.get();
                    unanswered.commands = unanswered.commands.saturating_sub(1);
                    self.unanswered.set(unanswered);
                }
                let text = String::from_utf8(message.into_bytes()).ok()?;
                let params = RawValue::from_string(text).ok()?;
                Some((wire::request(id, method, &params), Pending::DeviceMessage))
            }
            Outbound::GrantCreate(create) => {
                let params = wire::raw(&create)?;
                Some((
                    wire::request(id, names::GRANT_CREATE, &params),
                    Pending::GrantCreate {
                        consent_id: create.consent_id,
                    },
                ))
            }
            Outbound::ApprovalResolve(resolve) => {
                let params = wire::raw(&resolve)?;
                Some((
                    wire::request(id, names::APPROVAL_RESOLVE, &params),
                    Pending::DeviceMessage,
                ))
            }
            Outbound::GrantDeny(request_id) => {
                let params = wire::raw(&wire::GrantDeny {
                    device_id: &self.device_id,
                    request_id: &request_id,
                })?;
                Some((
                    wire::request(id, names::GRANT_DENY, &params),
                    Pending::GrantDeny,
                ))
            }
            // Taken by `serve`, which sends the latest list once the displays settle.
            Outbound::DisplaysChanged => None,
            Outbound::CapabilitiesChanged => self.declaration(id, false),
            Outbound::ControlState { state, reason } => {
                let params = wire::raw(&wire::ControlState {
                    device_id: &self.device_id,
                    state,
                    reason,
                })?;
                Some((
                    wire::request(id, names::CONTROL_STATE, &params),
                    Pending::ControlState,
                ))
            }
        }
    }

    /// The frame declaring the latest capabilities, leaving window pictures out for a
    /// Gateway that does not know them.
    fn declaration(&self, id: u64, without_pictures: bool) -> Option<(String, Pending)> {
        let mut capabilities = self.capabilities.get();
        if without_pictures {
            capabilities
                .background
                .actions
                .retain(|a| *a != ELEMENT_CAPTURE_ACTION);
        }
        let pictures = capabilities
            .background
            .actions
            .contains(&ELEMENT_CAPTURE_ACTION);
        let params = wire::raw(&wire::CapabilitiesRequest {
            device_id: &self.device_id,
            capabilities: &capabilities,
        })?;
        Some((
            wire::request(id, names::DEVICE_CAPABILITIES, &params),
            Pending::Capabilities { pictures },
        ))
    }

    /// Serves an attached socket until it ends.
    fn serve(
        &mut self,
        socket: &mut Socket,
        watched: Option<&Watched>,
        session: u64,
        ids: &mut u64,
        attached_with: Vec<wire::Display>,
        mut reads: PolicyReads,
    ) -> End {
        let lost = End::Retry { attached: true };
        let mut pending: HashMap<u64, Pending> = HashMap::new();
        // The host asks for a comparison after every attach (`DisplaysChanged`), once it
        // has read the displays again for the end of the last socket.
        let mut updates = DisplayUpdates::new(attached_with, &self.options);
        let mut declarations = Declarations::default();
        let heartbeat = self.options.heartbeat;
        let mut next_heartbeat = Instant::now() + heartbeat;
        let mut last_inbound = Instant::now();
        // The longest the socket went unread since then, which tells a thread held up
        // here from a Gateway that sent nothing.
        let (mut looked, mut unread) = (Instant::now(), Duration::ZERO);
        // Declared after each attach, and again when it changes, without waiting: a Gateway
        // without the method refuses it and simply never issues a background command.
        *ids += 1;
        let Some((frame, awaited)) = self.encode(*ids, Outbound::CapabilitiesChanged) else {
            return End::Stopped;
        };
        if !self.stopped() {
            if !Self::send(socket, &frame) {
                return lost;
            }
            pending.insert(*ids, awaited);
        }
        let mut read_wait = self.options.poll;
        loop {
            if self.stopped() {
                let _ = socket.close(None);
                let _ = socket.flush();
                return End::Stopped;
            }
            while let Ok(queued) = self.outbound.try_recv() {
                // Nothing queued for an earlier socket is sent on this one.
                if queued.session != session {
                    continue;
                }
                // A stopped link sends nothing more; the loop closes its socket.
                if self.stopped() {
                    break;
                }
                if matches!(queued.body, Outbound::DisplaysChanged) {
                    updates.changed(Instant::now());
                    continue;
                }
                if matches!(queued.body, Outbound::CapabilitiesChanged) {
                    declarations.again = true;
                    continue;
                }
                *ids += 1;
                let Some((frame, awaited)) = self.encode(*ids, queued.body) else {
                    log("a queued message could not be encoded");
                    continue;
                };
                if !Self::send(socket, &frame) {
                    return lost;
                }
                pending.insert(*ids, awaited);
            }
            if self.stopped() {
                continue;
            }
            if std::mem::take(&mut declarations.again) {
                *ids += 1;
                let Some((frame, awaited)) = self.declaration(*ids, declarations.without_pictures)
                else {
                    return End::Stopped;
                };
                if !Self::send(socket, &frame) {
                    return lost;
                }
                pending.insert(*ids, awaited);
            }
            let now = Instant::now();
            if let Some(list) = updates.take(now, || self.displays.latest()) {
                *ids += 1;
                let Some(params) = wire::raw(&wire::DisplaysRequest {
                    device_id: &self.device_id,
                    displays: &list,
                }) else {
                    return End::Stopped;
                };
                if !Self::send(socket, &wire::request(*ids, names::DISPLAYS, &params)) {
                    return lost;
                }
                pending.insert(*ids, Pending::Displays(list));
            }
            if now >= next_heartbeat {
                next_heartbeat = now + heartbeat;
                *ids += 1;
                let Some(params) = wire::raw(&wire::DeviceRequest {
                    device_id: &self.device_id,
                }) else {
                    return End::Stopped;
                };
                if !Self::send(socket, &wire::request(*ids, names::HEARTBEAT, &params)) {
                    return lost;
                }
                pending.insert(*ids, Pending::Heartbeat);
                // A read that failed is tried again with the heartbeat.
                reads.due = reads.behind();
            }
            if reads.take() {
                *ids += 1;
                let Some(frame) = self.policy_request(*ids) else {
                    return End::Stopped;
                };
                if !Self::send(socket, &frame) {
                    return lost;
                }
                pending.insert(*ids, Pending::Policy);
            }
            if let Some(policy) = reads.awaiting_rules.take() {
                *ids += 1;
                let Some(frame) = self.rules_request(*ids) else {
                    return End::Stopped;
                };
                if !Self::send(socket, &frame) {
                    return lost;
                }
                pending.insert(*ids, Pending::Rules(policy));
            }
            let wait = self.read_wait();
            if watched.is_none() && wait != read_wait {
                read_wait = wait;
                let _ = socket.get_ref().tcp().set_read_timeout(Some(wait));
            }
            unread = unread.max(looked.elapsed());
            looked = Instant::now();
            let read = match watched {
                Some(watched) => Self::read_ready(socket, watched),
                None => socket.read(),
            };
            match read {
                Ok(Message::Text(text)) => {
                    (last_inbound, unread) = (Instant::now(), Duration::ZERO);
                    if let Err(end) = self.frame(
                        text.as_bytes(),
                        session,
                        &mut pending,
                        &mut updates,
                        &mut reads,
                        &mut declarations,
                    ) {
                        return end;
                    }
                }
                Ok(Message::Close(_)) => return lost,
                Ok(_) => (last_inbound, unread) = (Instant::now(), Duration::ZERO),
                Err(tungstenite::Error::Io(e))
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                    ) =>
                {
                    if socket.flush().is_err() {
                        return lost;
                    }
                    // Three missed heartbeat answers and no ping: the socket is gone.
                    // Judged only when a read has just found nothing, so that whatever
                    // arrived while this thread was held up is read first.
                    if std::env::var_os("DEWEE_TMP_OLD_ORDER").is_none()
                        && last_inbound.elapsed() > heartbeat * 3
                    {
                        log("TMP gave up with the new order");
                        log(&format!(
                            "the Gateway stopped answering: nothing for {} ms, and the longest \
                             the socket went unread meanwhile was {} ms",
                            last_inbound.elapsed().as_millis(),
                            unread.as_millis()
                        ));
                        return lost;
                    }
                    // Nothing more has arrived: wait for it, or for something to send.
                    if watched.is_some() {
                        self.waiter.wait(wait);
                    }
                }
                Err(e) => {
                    log(&format!("the socket ended: {}", read_error(&e)));
                    return lost;
                }
            }
            if std::env::var_os("DEWEE_TMP_OLD_ORDER").is_some()
                && last_inbound.elapsed() > heartbeat * 3
            {
                let _ = socket.get_ref().tcp().set_nonblocking(true);
                let waiting = socket.get_ref().tcp().peek(&mut [0u8; 4096]);
                let _ = socket.get_ref().tcp().set_nonblocking(false);
                log(&format!(
                    "TMP gave up with the old order: nothing for {} ms, since the last read \
                     began {} ms, longest unread before it {} ms, waiting in the socket {:?}",
                    last_inbound.elapsed().as_millis(),
                    looked.elapsed().as_millis(),
                    unread.as_millis(),
                    waiting.map_err(|e| e.kind())
                ));
                log("the Gateway stopped answering");
                return lost;
            }
        }
    }

    /// The next message that has already arrived, without waiting for one: `WouldBlock`
    /// when there is none. The socket blocks again afterwards, so that sending does.
    fn read_ready(socket: &mut Socket, watched: &Watched) -> Result<Message, tungstenite::Error> {
        socket.get_ref().tcp().set_nonblocking(true)?;
        let mut read = None;
        let armed = watched.read(|| match socket.read() {
            Err(tungstenite::Error::Io(e)) if e.kind() == io::ErrorKind::WouldBlock => Err(e),
            other => {
                read = Some(other);
                Ok(())
            }
        });
        socket.get_ref().tcp().set_nonblocking(false)?;
        match read {
            Some(read) => read,
            None => Err(tungstenite::Error::Io(
                armed
                    .err()
                    .unwrap_or_else(|| io::ErrorKind::WouldBlock.into()),
            )),
        }
    }

    /// How long the thread may wait with nothing arriving or queued before it looks at what
    /// is due. Where the socket is read with a timeout instead, queued messages wait for it
    /// too, so it is short while a command waits for its answer: the answer, such as the
    /// one a revoke cut short, then leaves soon. A command older than any deadline no
    /// longer counts: one the broker refused to read gets no answer.
    fn read_wait(&self) -> Duration {
        let unanswered = self.unanswered.get();
        let recent = unanswered
            .last
            .is_some_and(|at| at.elapsed() < Duration::from_millis(MAX_DEADLINE_WINDOW_MS));
        if unanswered.commands > 0 && recent {
            self.options.poll_running.min(self.options.poll)
        } else {
            self.options.poll
        }
    }

    /// Handles one frame from an attached socket.
    fn frame(
        &self,
        bytes: &[u8],
        session: u64,
        pending: &mut HashMap<u64, Pending>,
        updates: &mut DisplayUpdates,
        reads: &mut PolicyReads,
        declarations: &mut Declarations,
    ) -> Result<(), End> {
        let Some(frame) = InFrame::parse(bytes) else {
            log("a frame that does not parse was ignored");
            return Ok(());
        };
        let posted = match frame.kind.as_str() {
            "event" => self.event(&frame, session, reads),
            "res" => {
                let Some(awaited) = frame
                    .id
                    .as_deref()
                    .and_then(|id| id.parse::<u64>().ok())
                    .and_then(|id| pending.remove(&id))
                else {
                    return Ok(());
                };
                if let Pending::Displays(list) = awaited {
                    Self::displays_answer(&frame, list, updates);
                    return Ok(());
                }
                // A Gateway from before window pictures refuses the whole declaration.
                if matches!(awaited, Pending::Capabilities { pictures: true })
                    && frame.ok != Some(true)
                    && refusal(&frame) == codes::INVALID_REQUEST
                {
                    log("declaring again without window pictures");
                    declarations.without_pictures = true;
                    declarations.again = true;
                    return Ok(());
                }
                self.answer(&frame, awaited, session, reads)?
            }
            _ => true,
        };
        if posted {
            Ok(())
        } else {
            Err(End::Stopped)
        }
    }

    /// Handles the answer to a display update.
    fn displays_answer(frame: &InFrame, list: Vec<wire::Display>, updates: &mut DisplayUpdates) {
        if frame.ok == Some(true) {
            updates.accepted(list);
            return;
        }
        match refusal(frame) {
            codes::RESOURCE_EXHAUSTED => {
                log("display update over the Gateway's limit; sending the latest list later");
                updates.limited(Instant::now());
            }
            code => {
                log(&format!("display update refused: {code}"));
                updates.refused();
            }
        }
    }

    /// Handles the answer to a request sent on the attached socket.
    fn answer(
        &self,
        frame: &InFrame,
        awaited: Pending,
        session: u64,
        reads: &mut PolicyReads,
    ) -> Result<bool, End> {
        if matches!(awaited, Pending::Policy | Pending::Rules(_)) {
            reads.in_flight = false;
        }
        if frame.ok != Some(true) {
            let code = refusal(frame);
            return match awaited {
                // A Gateway without the method holds no rules.
                Pending::Rules(policy) if code == codes::INVALID_REQUEST => {
                    Ok(self.apply_policy(session, reads, policy))
                }
                Pending::Rules(_) => {
                    log(&format!("device rules refused: {code}"));
                    Ok(true)
                }
                Pending::Heartbeat if key_refused(code) => Err(End::NeedTicket),
                Pending::Heartbeat => {
                    log(&format!("heartbeat refused: {code}"));
                    Err(End::Retry { attached: true })
                }
                Pending::GrantCreate { consent_id } => {
                    log(&format!("grant creation refused: {code}"));
                    Ok(self.post(session, RelayEvent::GrantNotCreated(consent_id)))
                }
                Pending::DeviceMessage => {
                    log(&format!("device message refused: {code}"));
                    Ok(true)
                }
                Pending::ControlState => {
                    log(&format!("control state refused: {code}"));
                    Ok(true)
                }
                // Answered in `frame`.
                Pending::Displays(_) => Ok(true),
                Pending::GrantDeny => {
                    log(&format!("grant denial not taken: {code}"));
                    Ok(true)
                }
                Pending::Capabilities { .. } => {
                    log(&format!("capability declaration not taken: {code}"));
                    Ok(true)
                }
                Pending::Policy => {
                    log(&format!("device policy refused: {code}"));
                    Ok(true)
                }
            };
        }
        let payload = frame.payload_bytes();
        Ok(match awaited {
            Pending::Heartbeat
            | Pending::DeviceMessage
            | Pending::Displays(_)
            | Pending::GrantDeny
            | Pending::Capabilities { .. } => true,
            Pending::Policy => match wire::DevicePolicy::read(payload, &self.device_id) {
                Some(policy) => {
                    reads.wanted = reads.wanted.max(policy.policy_epoch);
                    reads.in_flight = true;
                    reads.awaiting_rules = Some(Box::new(policy));
                    true
                }
                None => {
                    log("the device policy does not parse");
                    true
                }
            },
            Pending::Rules(mut policy) => {
                match wire::DeviceRules::read(payload, &self.device_id) {
                    Some(r) if r.policy_epoch == policy.policy_epoch => {
                        policy.rules = r.rules;
                        self.apply_policy(session, reads, policy)
                    }
                    Some(r) => {
                        // Changed in between: the next read asks for both again.
                        reads.wanted = reads.wanted.max(r.policy_epoch);
                        true
                    }
                    None => {
                        log("the device rules do not parse");
                        true
                    }
                }
            }
            Pending::GrantCreate { consent_id } => {
                match wire::body::<wire::GrantCreateResponse>(payload) {
                    Some(r)
                        if r.grant.consent_id == consent_id
                            && r.grant.device_id == self.device_id =>
                    {
                        self.post(session, RelayEvent::GrantCreated(Box::new(r.grant)))
                    }
                    _ => {
                        log("the created grant does not answer the consent");
                        self.post(session, RelayEvent::GrantNotCreated(consent_id))
                    }
                }
            }
            Pending::ControlState => match wire::body::<wire::ControlStateResponse>(payload) {
                Some(r) => self.post(
                    session,
                    RelayEvent::Generation {
                        generation: r.lease.generation,
                        lane: Some(r.lease.state),
                    },
                ),
                None => {
                    log("the control state answer does not parse");
                    true
                }
            },
        })
    }

    /// Hands a policy that has its rules to the broker. False once its loop is gone.
    fn apply_policy(
        &self,
        session: u64,
        reads: &mut PolicyReads,
        policy: Box<wire::DevicePolicy>,
    ) -> bool {
        reads.read = reads.read.max(policy.policy_epoch);
        self.post(session, RelayEvent::Policy(policy))
    }

    /// Handles one Gateway event. False once the broker's loop is gone.
    fn event(&self, frame: &InFrame, session: u64, reads: &mut PolicyReads) -> bool {
        let payload = frame.payload_bytes();
        let ours = |device: &DeviceId| device == &self.device_id;
        match frame.event.as_deref() {
            Some(names::COMMAND) => {
                let commands = self.unanswered.get().commands.saturating_add(1);
                self.unanswered.set(Unanswered {
                    commands,
                    last: Some(Instant::now()),
                });
                self.post(session, RelayEvent::Command(payload.to_vec()))
            }
            Some(names::GRANT_REQUEST) => {
                self.post(session, RelayEvent::GrantRequest(payload.to_vec()))
            }
            Some(names::APPROVAL_REQUEST) => {
                self.post(session, RelayEvent::ApprovalRequest(payload.to_vec()))
            }
            Some(names::APPROVAL_CANCELLED) => {
                self.post(session, RelayEvent::ApprovalCancelled(payload.to_vec()))
            }
            Some(names::CANCEL) => {
                // Recorded here, at once, so a command still queued behind the one running
                // never starts.
                if let Some(e) = wire::body::<wire::CancelEvent>(payload) {
                    self.cancelled.insert(e.command_id);
                }
                true
            }
            // What ends a grant takes effect here, at once: the broker's loop, which the
            // event is also posted to, is busy while a command runs.
            Some(names::GRANT_REVOKED) => match wire::body::<wire::GrantRevokedEvent>(payload) {
                Some(e) if ours(&e.device_id) => {
                    self.switch.stop_grant(&e.grant_id);
                    self.post(session, RelayEvent::GrantRevoked(e.grant_id))
                }
                _ => true,
            },
            Some(names::POLICY_EPOCH) => match wire::body::<wire::PolicyEpochEvent>(payload) {
                Some(e) if ours(&e.device_id) => {
                    self.switch.policy_advanced(self.link, e.policy_epoch);
                    reads.announced(e.policy_epoch);
                    self.post(session, RelayEvent::PolicyEpoch(e.policy_epoch))
                }
                _ => true,
            },
            Some(names::LEASE_FENCED) => match wire::body::<wire::LeaseFencedEvent>(payload) {
                Some(e) if ours(&e.device_id) => {
                    self.switch.lease_fenced(self.link, e.lease_generation);
                    self.post(
                        session,
                        RelayEvent::Generation {
                            generation: e.lease_generation,
                            lane: None,
                        },
                    )
                }
                _ => true,
            },
            _ => true,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::install_key::MemorySecretStore;
    use dewee_desktop_control::{BackgroundReason, BackgroundSupport};
    use std::net::TcpListener;

    /// The relay's thread can be held up for longer than the Gateway may stay silent, by a
    /// busy or suspended computer, while what the Gateway sent meanwhile lies unread in the
    /// socket. It reads that before it judges the Gateway silent.
    #[test]
    fn what_arrived_while_the_thread_was_held_up_is_read_before_the_socket_is_judged() {
        const HEARTBEAT: Duration = Duration::from_millis(500);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        let tcp = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let accepting =
            std::thread::spawn(move || tungstenite::accept(listener.accept().unwrap().0).unwrap());
        let (mut socket, _) =
            tungstenite::client::client_with_config(url.as_str(), Stream::Plain(tcp), None)
                .unwrap();
        let mut gateway = accepting.join().unwrap();
        gateway
            .get_ref()
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();

        let (mut waiter, waker) = Waiter::new().unwrap();
        let (held, is_held) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        waiter.hold = Some(Box::new(move || {
            held.send(()).unwrap();
            released.recv().unwrap();
        }));
        let (events, _events) = std::sync::mpsc::channel();
        let (_outbound, queue) = std::sync::mpsc::channel();
        let stop = Arc::new(AtomicBool::new(false));
        let options = RelayOptions {
            heartbeat: HEARTBEAT,
            ..RelayOptions::default()
        };
        let backoff = SharedBackoff::new(&options);
        let mut link = Link {
            url: RelayUrl::parse(&url).unwrap(),
            key: match crate::ipc::parse_host_message(
                br#"{"type":"connect","ws_url":"ws://127.0.0.1:1/ws","relay_key":"k","device_id":"dev-1"}"#,
            ) {
                Ok(crate::ipc::HostMessage::Connect(c)) => c.relay_key,
                other => panic!("{other:?}"),
            },
            device_id: DeviceId::new("dev-1").unwrap(),
            install_key: InstallKey::load_or_create(&MemorySecretStore::new()).unwrap(),
            platform: "linux".into(),
            broker_version: "test".into(),
            actions: Vec::new(),
            displays: DisplaySnapshot::default(),
            capabilities: CapabilitiesSnapshot::new(wire::capabilities(
                "linux",
                "linux",
                "test",
                &BackgroundSupport::unsupported(BackgroundReason::NotImplemented),
                1,
            )),
            options,
            first_delay: Duration::ZERO,
            backoff,
            clock: Clock::system(),
            events,
            link: 1,
            outbound: queue,
            stop: Arc::clone(&stop),
            cancelled: Arc::new(CancelledCommands::default()),
            switch: StopSwitch::new(|| {}),
            pins: Vec::new(),
            pin_refused: Arc::new(AtomicBool::new(false)),
            unanswered: Default::default(),
            waiter,
        };
        let serving = std::thread::spawn(move || {
            let watched = link.waiter.watch(socket.get_ref().tcp());
            assert!(watched.is_some());
            let reads = PolicyReads::after_attach(0, &WorkspacePolicy::NotOffered);
            let end = link.serve(&mut socket, watched.as_ref(), 1, &mut 0, Vec::new(), reads);
            matches!(end, End::Stopped)
        });

        is_held.recv_timeout(Duration::from_secs(5)).unwrap();
        gateway.send(Message::Ping(Default::default())).unwrap();
        std::thread::sleep(HEARTBEAT * 4);
        release.send(()).unwrap();
        // The socket is still served: the ping is answered and heartbeats go on.
        let (mut ponged, mut heartbeats) = (false, 0);
        while !ponged || heartbeats < 2 {
            match gateway.read().expect("the relay kept the socket") {
                Message::Pong(_) => ponged = true,
                Message::Text(text) if text.as_str().contains(names::HEARTBEAT) => {
                    heartbeats += 1;
                    gateway.send(Message::Ping(Default::default())).unwrap();
                }
                _ => {}
            }
        }
        stop.store(true, Ordering::SeqCst);
        waker.wake().unwrap();
        assert!(serving.join().unwrap(), "the relay ended the socket itself");
    }

    #[test]
    fn the_policy_is_read_again_only_when_behind_and_one_at_a_time() {
        let mut reads = PolicyReads::after_attach(7, &WorkspacePolicy::NotOffered);
        reads.announced(8);
        assert!(!reads.take(), "an older Gateway is never asked");

        let mut reads = PolicyReads::after_attach(7, &WorkspacePolicy::Unread);
        assert!(!reads.take(), "not before the heartbeat");
        reads.announced(7);
        assert!(reads.take() && !reads.take());
        reads.announced(8);
        assert!(!reads.take(), "one at a time");
        reads.in_flight = false;
        assert!(reads.take());
        reads.in_flight = false;
        reads.read = 8;
        reads.announced(8);
        assert!(!reads.take(), "already read");
    }

    #[test]
    fn backoff_doubles_to_its_bound_and_resets() {
        let options = RelayOptions {
            backoff_min: Duration::from_millis(1000),
            backoff_max: Duration::from_millis(8000),
            ..RelayOptions::default()
        };
        let mut b = Backoff::new(&options);
        let mut delays = Vec::new();
        for _ in 0..6 {
            delays.push(b.next());
        }
        for (delay, nominal) in delays.iter().zip([1000u64, 2000, 4000, 8000, 8000, 8000]) {
            let ms = delay.as_millis() as u64;
            assert!(
                ms <= nominal && ms >= nominal * 80 / 100,
                "{ms} for {nominal}"
            );
        }
        b.reset();
        assert!(b.next() <= Duration::from_millis(1000));
    }

    const DEBOUNCE: Duration = Duration::from_millis(300);

    fn updates() -> DisplayUpdates {
        let options = RelayOptions {
            displays_debounce: DEBOUNCE,
            ..RelayOptions::default()
        };
        DisplayUpdates::new(Vec::new(), &options)
    }

    fn list(id: &str) -> Vec<wire::Display> {
        vec![wire::Display {
            id: id.to_owned(),
            bounds: crate::relay::wire::Rect {
                x: 0,
                y: 0,
                width: 800,
                height: 600,
            },
            scale_factor: 1.0,
            primary: true,
        }]
    }

    #[test]
    fn each_display_change_restarts_the_wait() {
        let mut updates = updates();
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        updates.changed(at(0));
        updates.changed(at(200));
        assert_eq!(updates.take(at(499), || (list("a"), Some(at(200)))), None);
        assert_eq!(
            updates.take(at(500), || (list("a"), Some(at(200)))),
            Some(list("a"))
        );
    }

    #[test]
    fn a_list_stored_before_its_change_is_seen_still_settles() {
        let mut updates = updates();
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        updates.changed(at(0));
        // The host stored a newer list at 150 and has not told the link yet.
        assert_eq!(updates.take(at(300), || (list("b"), Some(at(150)))), None);
        assert_eq!(updates.take(at(449), || (list("b"), Some(at(150)))), None);
        assert_eq!(
            updates.take(at(450), || (list("b"), Some(at(150)))),
            Some(list("b"))
        );
    }

    #[test]
    fn displays_that_keep_changing_are_sent_by_four_debounces() {
        let mut updates = updates();
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        for ms in (0..1200).step_by(150) {
            updates.changed(at(ms));
            assert_eq!(updates.take(at(ms), || (list("c"), Some(at(ms)))), None);
        }
        assert_eq!(updates.take(at(1199), || (list("c"), Some(at(1190)))), None);
        assert_eq!(
            updates.take(at(1200), || (list("c"), Some(at(1190)))),
            Some(list("c"))
        );
    }

    #[test]
    fn a_display_retry_never_waits_less_than_its_base() {
        let min = Duration::from_secs(2);
        let max = Duration::from_secs(60);
        for _ in 0..500 {
            let mut b = Backoff::at_least(min, max);
            for nominal in [2u64, 4, 8, 16, 32, 60, 60] {
                let delay = b.next();
                let base = Duration::from_secs(nominal);
                assert!(
                    delay >= base && delay <= base * 6 / 5,
                    "{delay:?} for {base:?}"
                );
            }
            b.reset();
            assert!(b.next() >= min);
        }
    }

    #[test]
    fn only_known_codes_are_repeated() {
        let frame = InFrame::parse(
            br#"{"type":"res","id":"1","ok":false,"error":{"code":"UNAUTHORIZED","message":"x"}}"#,
        )
        .unwrap();
        assert_eq!(refusal(&frame), "UNAUTHORIZED");
        let frame =
            InFrame::parse(br#"{"type":"res","id":"1","ok":false,"error":{"code":"rk-secret"}}"#)
                .unwrap();
        assert_eq!(refusal(&frame), "unknown");
    }
}
