//! The broker's side of the host IPC: a reader thread turns stdin into [`Event`]s, and
//! [`run`] handles them one at a time on the thread that owns the broker, writing replies
//! to stdout. The OS stop hotkey sends [`Event::Stop`] into the same queue after tripping
//! the [`StopSwitch`], so the stop takes effect at once and is reported in order.

use crate::broker::{Broker, ConsentAnswerError, StopSwitch};
use crate::install_key::{InstallKey, SecretStore};
use crate::ipc::{
    parse_host_message, read_line, write_message, BrokerMessage, Connect, ErrorCode, Hello,
    HostMessage, IpcError, RelayState, StateReport,
};
use dewee_desktop_control::{Clock, DesktopProvider, Enablement, GrantCreate};
use dewee_device_broker::{FileJournal, LoadOutcome};
use std::io::{self, BufRead, Write};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::Arc;
use std::thread::JoinHandle;

/// The grant journal's file name in the host's data directory.
pub const JOURNAL_FILE: &str = "computer-use-grants.journal";

/// This broker's version, reported in `ready`.
pub const BROKER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Something the broker's loop handles.
#[derive(Debug)]
pub enum Event {
    /// A host line, parsed or refused.
    Line(Result<HostMessage, IpcError>),
    /// The host closed stdin.
    End,
    /// The stop switch was tripped from another thread.
    Stop,
}

/// Reads host lines from `input` until it ends or a line is refused, sending each as an
/// [`Event`]. A refused line is the last one read.
pub fn spawn_reader<R: BufRead + Send + 'static>(
    mut input: R,
    events: Sender<Event>,
) -> io::Result<JoinHandle<()>> {
    std::thread::Builder::new()
        .name("host-ipc-reader".into())
        .spawn(move || loop {
            let event = match read_line(&mut input) {
                Ok(Some(line)) => Event::Line(parse_host_message(&line)),
                Ok(None) => Event::End,
                Err(e) => Event::Line(Err(e)),
            };
            let last = !matches!(event, Event::Line(Ok(_)));
            if events.send(event).is_err() || last {
                return;
            }
        })
}

/// How the broker ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Exit {
    /// `shutdown` or the end of input.
    Clean,
    /// An error was reported, or stdout failed.
    Failed,
}

/// What the provider factory gets when `hello` arrives.
pub struct ProviderSetup<'a> {
    /// The host's `hello`.
    pub hello: &'a Hello,
    /// This build's secure store, for state the provider keeps across runs (the Wayland
    /// portal's restore token).
    pub secrets: &'a dyn SecretStore,
    /// The stop switch, for the provider's interrupt lane and the OS stop hotkey.
    pub switch: &'a StopSwitch,
}

/// Opens this build's secure store, given the build name.
pub type SecretStoreFactory = Box<dyn Fn(&str) -> Box<dyn SecretStore>>;

/// What the loop needs besides the host's messages.
pub struct HostOptions {
    /// This broker's OS as `hello` names it.
    pub platform: &'static str,
    /// Whether this is a beta build compiled against a non-production issuer.
    pub staging_build: bool,
    /// The broker's clock.
    pub clock: Clock,
    /// The secure store for a build name.
    pub secrets: SecretStoreFactory,
}

/// Whether the loop goes on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Flow {
    /// Handle the next event.
    Continue,
    /// End the broker.
    Exit(Exit),
}

/// A running broker and its connection to the host.
pub struct Host<P: DesktopProvider, W: Write> {
    broker: Broker<P>,
    out: W,
    secrets: Box<dyn SecretStore>,
    connect: Option<Connect>,
    relay: RelayState,
    grant_creates: Vec<GrantCreate>,
}

fn fail<W: Write>(out: &mut W, code: ErrorCode, message: &'static str) -> Exit {
    let _ = write_message(out, &BrokerMessage::error(code, message));
    Exit::Failed
}

impl<P: DesktopProvider, W: Write> Host<P, W> {
    /// Starts the broker for `hello`: opens the grant journal in its data directory,
    /// starts the provider and opens the store. On failure the error is written to `out`.
    pub fn start(
        hello: Hello,
        mut out: W,
        switch: StopSwitch,
        options: HostOptions,
        make_provider: impl FnOnce(ProviderSetup<'_>) -> Result<P, String>,
    ) -> Result<Self, Exit> {
        if hello.platform != options.platform {
            return Err(fail(
                &mut out,
                ErrorCode::UnsupportedPlatform,
                "hello names another platform",
            ));
        }
        // Off unless this is a beta build against a non-production issuer and both
        // switches are on: nothing is opened, started or shown, and no `ready` is sent.
        if !options.staging_build || !hello.server_switch_on || !hello.device_opt_in {
            return Err(fail(
                &mut out,
                ErrorCode::CapabilityOff,
                "computer use is off",
            ));
        }
        let secrets = (options.secrets)(&hello.build);
        if std::fs::create_dir_all(&hello.data_dir).is_err() {
            return Err(fail(
                &mut out,
                ErrorCode::StateUnavailable,
                "data directory unavailable",
            ));
        }
        let journal = match FileJournal::open(hello.data_dir.join(JOURNAL_FILE)) {
            Ok(j) => Arc::new(j),
            Err(e) => {
                eprintln!("dewee-device-broker: journal: {e}");
                return Err(fail(
                    &mut out,
                    ErrorCode::StateUnavailable,
                    "grant journal unavailable",
                ));
            }
        };
        let provider = match make_provider(ProviderSetup {
            hello: &hello,
            secrets: secrets.as_ref(),
            switch: &switch,
        }) {
            Ok(p) => p,
            Err(e) => {
                eprintln!("dewee-device-broker: provider: {e}");
                return Err(fail(
                    &mut out,
                    ErrorCode::ProviderUnavailable,
                    "desktop provider unavailable",
                ));
            }
        };
        let enablement = Enablement {
            staging_build: options.staging_build,
            server_switch_on: hello.server_switch_on,
            device_consent: hello.device_opt_in,
        };
        let broker = match Broker::open(provider, journal, enablement, options.clock, switch) {
            Ok((broker, outcome)) => {
                if outcome != LoadOutcome::Clean {
                    eprintln!("dewee-device-broker: grant journal loaded: {outcome:?}");
                }
                broker
            }
            Err(e) => {
                eprintln!("dewee-device-broker: journal: {e}");
                return Err(fail(
                    &mut out,
                    ErrorCode::StateUnavailable,
                    "grant journal unavailable",
                ));
            }
        };
        let mut host = Self {
            broker,
            out,
            secrets,
            connect: None,
            relay: RelayState::Offline,
            grant_creates: Vec::new(),
        };
        let ready = BrokerMessage::Ready {
            broker_version: BROKER_VERSION.into(),
            actions: host
                .broker
                .actions()
                .into_iter()
                .map(str::to_owned)
                .collect(),
        };
        host.send(&ready).map_err(|_| Exit::Failed)?;
        Ok(host)
    }

    /// The broker.
    pub fn broker_mut(&mut self) -> &mut Broker<P> {
        &mut self.broker
    }

    /// What `connect` handed the relay, if it came.
    pub fn connect_params(&self) -> Option<&Connect> {
        self.connect.as_ref()
    }

    /// Sets the relay's state as the host sees it.
    pub fn set_relay(&mut self, relay: RelayState) {
        self.relay = relay;
    }

    /// The grant requests made from the person's consent, for the relay to send.
    pub fn take_grant_creates(&mut self) -> Vec<GrantCreate> {
        std::mem::take(&mut self.grant_creates)
    }

    /// Writes one message to the host.
    pub fn send(&mut self, message: &BrokerMessage) -> io::Result<()> {
        write_message(&mut self.out, message)
    }

    /// Writes the broker's state.
    pub fn send_state(&mut self) -> io::Result<()> {
        let state = BrokerMessage::State(StateReport {
            relay: self.relay,
            stopped: self.broker.is_stopped(),
            paused: self.broker.is_paused(),
            active_grant: self.broker.active_grant(),
        });
        self.send(&state)
    }

    fn reply(&mut self, result: io::Result<()>) -> Flow {
        match result {
            Ok(()) => Flow::Continue,
            Err(_) => Flow::Exit(Exit::Failed),
        }
    }

    fn error(&mut self, code: ErrorCode, message: &'static str) -> Flow {
        let sent = self.send(&BrokerMessage::error(code, message));
        self.reply(sent)
    }

    /// Handles one event.
    pub fn handle(&mut self, event: Event) -> Flow {
        let message = match event {
            Event::End => return Flow::Exit(Exit::Clean),
            Event::Stop => {
                self.broker.sync_stop();
                let sent = self.send_state();
                return self.reply(sent);
            }
            Event::Line(Err(e)) => {
                let _ = self.send(&e.reply());
                return Flow::Exit(Exit::Failed);
            }
            Event::Line(Ok(message)) => message,
        };
        // A stop from another thread lands before anything else.
        if self.broker.sync_stop() && self.send_state().is_err() {
            return Flow::Exit(Exit::Failed);
        }
        match message {
            HostMessage::Hello(_) => {
                let _ = self.send(&BrokerMessage::error(
                    ErrorCode::Unexpected,
                    "hello was already received",
                ));
                Flow::Exit(Exit::Failed)
            }
            HostMessage::PublicKey => match InstallKey::load_or_create(self.secrets.as_ref()) {
                Ok(key) => {
                    let sent = self.send(&BrokerMessage::PublicKey {
                        key: key.public_key(),
                    });
                    self.reply(sent)
                }
                Err(e) => {
                    eprintln!("dewee-device-broker: {e}");
                    self.error(ErrorCode::SecureStore, "install key unavailable")
                }
            },
            HostMessage::Connect(connect) => {
                self.broker.set_device_id(connect.device_id.clone());
                self.connect = Some(connect);
                let sent = self.send_state();
                self.reply(sent)
            }
            HostMessage::Consent(answer) => match self.broker.answer_consent(&answer) {
                Ok(Some(create)) => {
                    self.grant_creates.push(create);
                    Flow::Continue
                }
                Ok(None) => Flow::Continue,
                Err(ConsentAnswerError::UnknownRequest) => {
                    self.error(ErrorCode::UnknownRequest, "no pending consent request")
                }
                Err(ConsentAnswerError::Stopped) => {
                    self.error(ErrorCode::Stopped, "the device is stopped")
                }
                Err(e) => {
                    eprintln!("dewee-device-broker: {e}");
                    self.error(ErrorCode::ConsentFailed, "consent not recorded")
                }
            },
            HostMessage::Stop => {
                self.broker.stop();
                let sent = self.send_state();
                self.reply(sent)
            }
            HostMessage::Resume => {
                if let Err(e) = self.broker.resume() {
                    eprintln!("dewee-device-broker: resume: {e}");
                    let error = BrokerMessage::error(
                        ErrorCode::StateUnavailable,
                        "grant journal unavailable",
                    );
                    if self.send(&error).is_err() {
                        return Flow::Exit(Exit::Failed);
                    }
                }
                let sent = self.send_state();
                self.reply(sent)
            }
            HostMessage::Shutdown => Flow::Exit(Exit::Clean),
        }
    }

    /// Ends the broker: releases held input and records a clean shutdown.
    pub fn finish(mut self) {
        if let Err(e) = self.broker.shutdown() {
            eprintln!("dewee-device-broker: shutdown: {e}");
        }
    }
}

/// Runs the broker on `events`, writing to `out`: waits for `hello`, starts the broker
/// with the provider `make_provider` builds, then handles every event until `shutdown`,
/// the end of input or an error.
pub fn run<P: DesktopProvider, W: Write>(
    events: &Receiver<Event>,
    mut out: W,
    switch: StopSwitch,
    options: HostOptions,
    make_provider: impl FnOnce(ProviderSetup<'_>) -> Result<P, String>,
) -> Exit {
    let hello = loop {
        match events.recv().unwrap_or(Event::End) {
            Event::Line(Ok(HostMessage::Hello(hello))) => break hello,
            Event::Line(Ok(_)) => {
                return fail(&mut out, ErrorCode::Unexpected, "hello must come first")
            }
            Event::Line(Err(e)) => {
                let _ = write_message(&mut out, &e.reply());
                return Exit::Failed;
            }
            Event::End => return Exit::Clean,
            // Nothing runs yet; the stop is kept by the switch's lanes.
            Event::Stop => {}
        }
    };
    let mut host = match Host::start(hello, out, switch, options, make_provider) {
        Ok(host) => host,
        Err(exit) => return exit,
    };
    let exit = loop {
        if let Flow::Exit(exit) = host.handle(events.recv().unwrap_or(Event::End)) {
            break exit;
        }
    };
    host.finish();
    exit
}
