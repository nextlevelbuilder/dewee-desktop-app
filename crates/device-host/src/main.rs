//! `dewee-device-broker`: the Device Broker process the desktop host supervises. It reads
//! the host's messages from stdin and answers on stdout, one JSON object per line, and
//! ends on `shutdown`, at the end of stdin or on a refused line, releasing held input.
//!
//! macOS runs the macOS provider, Linux the Linux provider (X11, or Wayland through the
//! desktop portal) and Windows the Windows provider; any other OS answers with an
//! `unsupported_platform` error and ends.

use std::process::ExitCode;

fn main() -> ExitCode {
    platform::main()
}

#[cfg(any(target_os = "macos", target_os = "linux", windows))]
mod common {
    use dewee_desktop_control::Clock;
    use dewee_device_host::broker::StopSwitch;
    use dewee_device_host::host::{spawn_reader, Event, Exit, HostOptions};
    use dewee_device_host::install_key::KeyringStore;
    use dewee_device_host::relay::{RelayOptions, RelaySetup};
    use dewee_device_host::STAGING_BUILD;
    use std::io;
    use std::process::ExitCode;
    use std::sync::mpsc::{self, Receiver, Sender};

    /// The event queue, fed by a stdin reader; the stop switch that wakes it; and a sender
    /// for the Gateway relay.
    #[cfg(not(windows))]
    pub fn events() -> io::Result<(Receiver<Event>, StopSwitch, Sender<Event>)> {
        events_from(io::stdin())
    }

    /// [`events`] with the host's lines read from `input`.
    pub fn events_from(
        input: impl io::Read + Send + 'static,
    ) -> io::Result<(Receiver<Event>, StopSwitch, Sender<Event>)> {
        let (tx, rx) = mpsc::channel();
        let stop = tx.clone();
        let switch = StopSwitch::new(move || {
            let _ = stop.send(Event::Stop);
        });
        let relay = tx.clone();
        spawn_reader(io::BufReader::new(input), tx, switch.clone())?;
        Ok((rx, switch, relay))
    }

    pub fn options(platform: &'static str, relay: Sender<Event>) -> HostOptions {
        HostOptions {
            platform,
            staging_build: STAGING_BUILD,
            folders: true,
            clock: Clock::system(),
            secrets: Box::new(|build| Box::new(KeyringStore::new(build))),
            relay: Some(RelaySetup {
                events: relay,
                options: RelayOptions::default(),
            }),
        }
    }

    pub fn code(exit: Exit) -> ExitCode {
        match exit {
            Exit::Clean => ExitCode::SUCCESS,
            Exit::Failed => ExitCode::FAILURE,
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::common::{code, events, options};
    use dewee_device_host::host::{run, Exit, ProviderSetup};
    use dewee_provider_macos::{mac, MacProvider, SystemProvider};
    use objc2::MainThreadMarker;
    use std::io;
    use std::process::ExitCode;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    /// `--permissions [status|request-accessibility|request-screen-recording]`: reads (or
    /// asks for) the macOS permissions from this binary, prints one JSON line and ends. The
    /// desktop host starts it the same way it starts the broker, so the answer is the one the
    /// broker gets. Only `request-*` shows a system prompt.
    const PERMISSIONS_FLAG: &str = "--permissions";

    fn permissions(args: &[String]) -> ExitCode {
        use dewee_provider_macos::mac::permissions;
        let requested = match args.first().map(String::as_str) {
            None | Some("status") => None,
            Some("request-accessibility") => {
                Some(permissions::request_accessibility as fn() -> bool)
            }
            Some("request-screen-recording") => {
                Some(permissions::request_screen_recording as fn() -> bool)
            }
            Some(_) => {
                eprintln!("dewee-device-broker: unknown permissions command");
                return ExitCode::FAILURE;
            }
        };
        if let Some(request) = requested {
            let _ = request();
        }
        let now = permissions::status();
        println!(
            "{{\"accessibility\":{},\"screenRecording\":{}}}",
            now.accessibility, now.screen_recording
        );
        ExitCode::SUCCESS
    }

    /// Set once the provider is built, which happens only after `hello` passed every
    /// check; the main thread then registers the stop hotkey.
    static HOTKEY_WANTED: AtomicBool = AtomicBool::new(false);

    fn provider(setup: ProviderSetup<'_>) -> Result<SystemProvider, String> {
        let system = mac::System::new().map_err(|e| e.to_string())?;
        HOTKEY_WANTED.store(true, Ordering::SeqCst);
        Ok(MacProvider::new(system).interrupt_on(setup.switch.interrupt_lane()))
    }

    /// The broker runs on a thread of its own: the provider refuses input from the main
    /// thread, which runs the event loop that delivers the stop hotkey. The hotkey is
    /// registered only once the provider is built, never for a `hello` that is refused.
    pub fn main() -> ExitCode {
        let args: Vec<String> = std::env::args().skip(1).collect();
        if args.first().map(String::as_str) == Some(PERMISSIONS_FLAG) {
            return permissions(&args[1..]);
        }
        let Some(main) = MainThreadMarker::new() else {
            eprintln!("dewee-device-broker: must start on the main thread");
            return ExitCode::FAILURE;
        };
        let (events, switch, relay) = match events() {
            Ok(started) => started,
            Err(e) => {
                eprintln!("dewee-device-broker: stdin reader: {e}");
                return ExitCode::FAILURE;
            }
        };
        let hotkey_switch = switch.clone();
        let done = Arc::new(AtomicBool::new(false));
        let finished = Arc::clone(&done);
        let worker = std::thread::Builder::new()
            .name("broker".into())
            .spawn(move || {
                let exit = run(
                    &events,
                    io::stdout(),
                    switch,
                    options("macos", relay),
                    provider,
                );
                finished.store(true, Ordering::SeqCst);
                exit
            });
        let worker = match worker {
            Ok(w) => w,
            Err(e) => {
                eprintln!("dewee-device-broker: broker thread: {e}");
                return ExitCode::FAILURE;
            }
        };
        let mut hotkey = None;
        mac::run_until(main, || {
            if hotkey.is_none() && HOTKEY_WANTED.load(Ordering::SeqCst) {
                let on_press = hotkey_switch.clone();
                match mac::StopHotkey::register(main, move || on_press.trip()) {
                    Ok(h) => hotkey = Some(Ok(h)),
                    Err(e) => {
                        // The host's own stop button and shortcut still stop the broker.
                        eprintln!("dewee-device-broker: stop hotkey: {e}");
                        hotkey = Some(Err(e));
                    }
                }
            }
            done.load(Ordering::SeqCst)
        });
        drop(hotkey);
        code(worker.join().unwrap_or(Exit::Failed))
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::common::{code, events, options};
    use dewee_desktop_control::{
        ActionOutput, AppId, BackgroundSupport, DesktopAction, DesktopProvider, DisplayInfo,
        ElementHandle, ElementLanes, ElementNode, ElementQuery, FocusConstraint, FoundElements,
        Frame, ImageFormat, OsPoint, Picture, ProviderError, ProviderInfo, WindowBinding, WindowId,
    };
    use dewee_device_broker::TargetState;
    use dewee_device_host::host::{run, HostOptions, ProviderSetup};
    use dewee_device_host::install_key::{KeyringStore, SecretStore, SecretStoreError};
    use dewee_device_host::virtual_session::{self, KeeperOptions, SeededStore};
    use dewee_device_host::STAGING_BUILD;
    use dewee_device_protocol::TargetId;
    use dewee_provider_linux::wayland::{self, RestoreToken, WaylandProvider};
    use dewee_provider_linux::x11::X11System;
    use dewee_provider_linux::{LinuxProvider, SessionKind, X11Provider};
    use std::io;
    use std::process::ExitCode;
    use std::rc::Rc;
    use zeroize::Zeroizing;

    /// The secure-store entry that keeps the portal's restore token, so the person is not
    /// asked to share their screens on every start.
    const RESTORE_TOKEN_ENTRY: &str = "computer-use-portal-restore-token";

    /// The provider for this session: X11 or Wayland.
    enum LinuxDesktop {
        X11(Box<X11Provider>),
        Wayland(Box<WaylandProvider>),
    }

    macro_rules! each {
        ($self:expr, $p:ident => $body:expr) => {
            match $self {
                LinuxDesktop::X11($p) => $body,
                LinuxDesktop::Wayland($p) => $body,
            }
        };
    }

    impl DesktopProvider for LinuxDesktop {
        fn info(&self) -> ProviderInfo {
            each!(self, p => p.info())
        }

        fn background_support(&self) -> BackgroundSupport {
            each!(self, p => p.background_support())
        }

        fn preflight_elements(&mut self, app: &AppId) -> Result<(), ProviderError> {
            each!(self, p => p.preflight_elements(app))
        }

        fn find_elements(
            &mut self,
            app: &AppId,
            query: &ElementQuery,
        ) -> Result<FoundElements, ProviderError> {
            each!(self, p => p.find_elements(app, query))
        }

        fn read_element(
            &mut self,
            app: &AppId,
            handle: &ElementHandle,
        ) -> Result<ElementNode, ProviderError> {
            each!(self, p => p.read_element(app, handle))
        }

        fn press_element(
            &mut self,
            app: &AppId,
            handle: &ElementHandle,
        ) -> Result<(), ProviderError> {
            each!(self, p => p.press_element(app, handle))
        }

        fn set_element_value(
            &mut self,
            app: &AppId,
            handle: &ElementHandle,
            value: &str,
        ) -> Result<(), ProviderError> {
            each!(self, p => p.set_element_value(app, handle, value))
        }

        fn bind_window(
            &mut self,
            app: &AppId,
            window: &WindowId,
        ) -> Result<WindowBinding, ProviderError> {
            each!(self, p => p.bind_window(app, window))
        }

        fn picture_window(
            &mut self,
            app: &AppId,
            binding: &WindowBinding,
            max_width: Option<u32>,
            format: ImageFormat,
            quality: u8,
        ) -> Result<Picture, ProviderError> {
            each!(self, p => p.picture_window(app, binding, max_width, format, quality))
        }

        fn person_using(&mut self, app: &AppId) -> bool {
            each!(self, p => p.person_using(app))
        }

        fn preflight(&mut self, action: &DesktopAction) -> Result<(), ProviderError> {
            each!(self, p => p.preflight(action))
        }

        fn perform(
            &mut self,
            action: &DesktopAction,
            points: &[OsPoint],
            focus: &FocusConstraint,
        ) -> Result<ActionOutput, ProviderError> {
            each!(self, p => p.perform(action, points, focus))
        }

        fn recapture(
            &mut self,
            action: &DesktopAction,
            max_width: u32,
            quality: u8,
        ) -> Result<Frame, ProviderError> {
            each!(self, p => p.recapture(action, max_width, quality))
        }

        fn release_all(&mut self) {
            each!(self, p => p.release_all())
        }

        fn ms_since_human_input(&mut self) -> Option<u64> {
            each!(self, p => p.ms_since_human_input())
        }

        fn resolve(&self, target: &TargetId) -> TargetState {
            each!(self, p => p.resolve(target))
        }

        fn display_generation(&self) -> u64 {
            each!(self, p => p.display_generation())
        }

        fn displays(&self) -> Vec<DisplayInfo> {
            each!(self, p => p.displays())
        }

        fn drawn_apps(&self) -> Option<Vec<AppId>> {
            each!(self, p => p.drawn_apps())
        }

        fn app_aliases(&self, apps: &[AppId]) -> Vec<Vec<AppId>> {
            each!(self, p => p.app_aliases(apps))
        }

        fn app_identity(&self, app: &AppId) -> Option<Vec<String>> {
            each!(self, p => p.app_identity(app))
        }

        fn window_document(&self, app: &AppId, window: &WindowId) -> Option<String> {
            each!(self, p => p.window_document(app, window))
        }

        fn element_lanes(&self) -> Option<ElementLanes> {
            each!(self, p => p.element_lanes())
        }
    }

    fn provider(setup: ProviderSetup<'_>) -> Result<LinuxDesktop, String> {
        let interrupt = setup.switch.interrupt_lane();
        let switch = setup.switch.clone();
        match SessionKind::from_env() {
            Some(SessionKind::X11) => {
                let system =
                    X11System::connect(move || switch.trip()).map_err(|e| e.to_string())?;
                Ok(LinuxDesktop::X11(Box::new(
                    LinuxProvider::new(system).interrupt_on(interrupt),
                )))
            }
            Some(SessionKind::Wayland) => {
                // Without a stored token the person is asked again; nothing else is lost.
                let restore = match setup.secrets.get(RESTORE_TOKEN_ENTRY) {
                    Ok(token) => token.map(|t| RestoreToken::new(t.as_str())),
                    Err(e) => {
                        eprintln!("dewee-device-broker: portal restore token: {e}");
                        None
                    }
                };
                let (system, token) =
                    wayland::connect(restore, move || switch.trip()).map_err(|e| e.to_string())?;
                if let Some(token) = token {
                    if let Err(e) = setup.secrets.set(RESTORE_TOKEN_ENTRY, token.secret()) {
                        eprintln!("dewee-device-broker: portal restore token: {e}");
                    }
                }
                // Only now: the portal reads this process's `/proc` files to tell which
                // app is asking, when the session is first opened.
                close_to_other_programs();
                Ok(LinuxDesktop::Wayland(Box::new(
                    LinuxProvider::new(system).interrupt_on(interrupt),
                )))
            }
            None => Err("no X11 or Wayland session".into()),
        }
    }

    /// Keeps the person's other programs out of this process's memory and `/proc` files: it
    /// holds keys, and the virtual screen runs an agent's programs as the same user. The
    /// kernel resets it when a program is started, so the programs started from here are
    /// not affected.
    fn close_to_other_programs() {
        use rustix::process::{set_dumpable_behavior, DumpableBehavior};
        if let Err(e) = set_dumpable_behavior(DumpableBehavior::NotDumpable) {
            eprintln!("dewee-device-broker: cannot keep other programs out of this process: {e}");
        }
    }

    /// The broker of a virtual session: the X server the keeper started is the only
    /// desktop it has, and the key it was handed is the only secret.
    fn virtual_provider(setup: ProviderSetup<'_>) -> Result<LinuxDesktop, String> {
        let interrupt = setup.switch.interrupt_lane();
        let switch = setup.switch.clone();
        let system = X11System::connect(move || switch.trip()).map_err(|e| e.to_string())?;
        Ok(LinuxDesktop::X11(Box::new(
            LinuxProvider::new(system).interrupt_on(interrupt),
        )))
    }

    fn virtual_broker() -> ExitCode {
        close_to_other_programs();
        // Before the reader thread takes stdin: the key comes ahead of the host's lines.
        let Some(store) = virtual_session::seeded_store() else {
            eprintln!("dewee-device-broker: not in a virtual session");
            return ExitCode::FAILURE;
        };
        let (events, switch, relay) = match events() {
            Ok(started) => started,
            Err(e) => {
                eprintln!("dewee-device-broker: stdin reader: {e}");
                return ExitCode::FAILURE;
            }
        };
        let store = Rc::new(store);
        let exit = run(
            &events,
            io::stdout(),
            switch,
            HostOptions {
                folders: false,
                secrets: Box::new(move |_| Box::new(Handed(Rc::clone(&store)))),
                ..options("linux", relay)
            },
            virtual_provider,
        );
        virtual_session::sweep_own();
        code(exit)
    }

    fn keeper() -> ExitCode {
        close_to_other_programs();
        let Ok(broker) = std::env::current_exe() else {
            eprintln!("dewee-device-broker: cannot find its own program");
            return ExitCode::FAILURE;
        };
        code(virtual_session::keep(
            io::BufReader::new(io::stdin()),
            io::stdout(),
            KeeperOptions {
                staging_build: STAGING_BUILD,
                secrets: Box::new(|build| Box::new(KeyringStore::new(build))),
                broker,
            },
        ))
    }

    pub fn main() -> ExitCode {
        match std::env::args().nth(1).as_deref() {
            Some(virtual_session::KEEPER_FLAG) => return keeper(),
            Some(virtual_session::BROKER_FLAG) => return virtual_broker(),
            _ => {}
        }
        // On Wayland this waits for the portal session, see `provider`.
        if SessionKind::from_env() != Some(SessionKind::Wayland) {
            close_to_other_programs();
        }
        let (events, switch, relay) = match events() {
            Ok(started) => started,
            Err(e) => {
                eprintln!("dewee-device-broker: stdin reader: {e}");
                return ExitCode::FAILURE;
            }
        };
        code(run(
            &events,
            io::stdout(),
            switch,
            options("linux", relay),
            provider,
        ))
    }

    /// The handed key, shared with the factory the broker loop calls.
    struct Handed(Rc<SeededStore>);

    impl SecretStore for Handed {
        fn get(&self, entry: &str) -> Result<Option<Zeroizing<String>>, SecretStoreError> {
            self.0.get(entry)
        }

        fn set(&self, entry: &str, secret: &str) -> Result<(), SecretStoreError> {
            self.0.set(entry, secret)
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::common::{code, events_from, options};
    use dewee_desktop_control::{
        ActionOutput, AppId, BackgroundSupport, DesktopAction, DesktopProvider, DisplayInfo,
        ElementHandle, ElementLanes, ElementNode, ElementQuery, FocusConstraint, FoundElements,
        Frame, ImageFormat, OsPoint, Picture, ProviderError, ProviderInfo, WindowBinding, WindowId,
    };
    use dewee_device_broker::TargetState;
    use dewee_device_host::host::{run, HostOptions, ProviderSetup};
    use dewee_device_host::install_key::{KeyringStore, SecretStore, SecretStoreError};
    use dewee_device_protocol::TargetId;
    use dewee_provider_windows::{win, SystemProvider, WinProvider};
    use std::io;
    use std::process::ExitCode;
    use std::time::Duration;
    use zeroize::Zeroizing;

    /// The Credential Manager, with every entry kept on this computer: the library writes
    /// entries that follow a roaming profile to the person's other computers.
    struct LocalCredentials {
        store: KeyringStore,
        service: String,
    }

    impl LocalCredentials {
        fn keep_here(&self, entry: &str) -> Result<(), SecretStoreError> {
            // The library's name for the entry: the user, then the service.
            win::keep_credential_on_this_computer(&format!("{entry}.{}", self.service))
                .then_some(())
                .ok_or(SecretStoreError("secure store write failed"))
        }
    }

    impl SecretStore for LocalCredentials {
        fn get(&self, entry: &str) -> Result<Option<Zeroizing<String>>, SecretStoreError> {
            let found = self.store.get(entry)?;
            if found.is_some() {
                self.keep_here(entry)?;
            }
            Ok(found)
        }

        fn set(&self, entry: &str, secret: &str) -> Result<(), SecretStoreError> {
            self.store.set(entry, secret)?;
            self.keep_here(entry)
        }
    }

    /// The provider with its stop hotkey, which stays registered as long as the provider
    /// does: the provider sends input only while it is.
    struct WindowsDesktop {
        // Dropped first, releasing what it holds.
        provider: SystemProvider,
        _hotkey: Option<win::StopHotkey>,
    }

    impl DesktopProvider for WindowsDesktop {
        fn info(&self) -> ProviderInfo {
            self.provider.info()
        }

        fn background_support(&self) -> BackgroundSupport {
            self.provider.background_support()
        }

        fn preflight_elements(&mut self, app: &AppId) -> Result<(), ProviderError> {
            self.provider.preflight_elements(app)
        }

        fn find_elements(
            &mut self,
            app: &AppId,
            query: &ElementQuery,
        ) -> Result<FoundElements, ProviderError> {
            self.provider.find_elements(app, query)
        }

        fn read_element(
            &mut self,
            app: &AppId,
            handle: &ElementHandle,
        ) -> Result<ElementNode, ProviderError> {
            self.provider.read_element(app, handle)
        }

        fn press_element(
            &mut self,
            app: &AppId,
            handle: &ElementHandle,
        ) -> Result<(), ProviderError> {
            self.provider.press_element(app, handle)
        }

        fn set_element_value(
            &mut self,
            app: &AppId,
            handle: &ElementHandle,
            value: &str,
        ) -> Result<(), ProviderError> {
            self.provider.set_element_value(app, handle, value)
        }

        fn bind_window(
            &mut self,
            app: &AppId,
            window: &WindowId,
        ) -> Result<WindowBinding, ProviderError> {
            self.provider.bind_window(app, window)
        }

        fn picture_window(
            &mut self,
            app: &AppId,
            binding: &WindowBinding,
            max_width: Option<u32>,
            format: ImageFormat,
            quality: u8,
        ) -> Result<Picture, ProviderError> {
            self.provider
                .picture_window(app, binding, max_width, format, quality)
        }

        fn person_using(&mut self, app: &AppId) -> bool {
            self.provider.person_using(app)
        }

        fn preflight(&mut self, action: &DesktopAction) -> Result<(), ProviderError> {
            self.provider.preflight(action)
        }

        fn perform(
            &mut self,
            action: &DesktopAction,
            points: &[OsPoint],
            focus: &FocusConstraint,
        ) -> Result<ActionOutput, ProviderError> {
            self.provider.perform(action, points, focus)
        }

        fn recapture(
            &mut self,
            action: &DesktopAction,
            max_width: u32,
            quality: u8,
        ) -> Result<Frame, ProviderError> {
            self.provider.recapture(action, max_width, quality)
        }

        fn release_all(&mut self) {
            self.provider.release_all()
        }

        fn ms_since_human_input(&mut self) -> Option<u64> {
            self.provider.ms_since_human_input()
        }

        fn resolve(&self, target: &TargetId) -> TargetState {
            self.provider.resolve(target)
        }

        fn display_generation(&self) -> u64 {
            self.provider.display_generation()
        }

        fn displays(&self) -> Vec<DisplayInfo> {
            self.provider.displays()
        }

        fn drawn_apps(&self) -> Option<Vec<AppId>> {
            self.provider.drawn_apps()
        }

        fn app_aliases(&self, apps: &[AppId]) -> Vec<Vec<AppId>> {
            self.provider.app_aliases(apps)
        }

        fn app_identity(&self, app: &AppId) -> Option<Vec<String>> {
            self.provider.app_identity(app)
        }

        fn window_document(&self, app: &AppId, window: &WindowId) -> Option<String> {
            self.provider.window_document(app, window)
        }

        fn element_lanes(&self) -> Option<ElementLanes> {
            self.provider.element_lanes()
        }
    }

    /// Built only once `hello` passed every check, so the input hooks and the hotkey exist
    /// only while Computer Use is on.
    fn provider(setup: ProviderSetup<'_>) -> Result<WindowsDesktop, String> {
        let system = win::System::new();
        // Releases what is held if this process is killed. Without it the broker still
        // works; a key or button down at that moment then stays down.
        let guard = std::env::current_exe().and_then(|broker| {
            system.guard_held_input(move || {
                let mut command = std::process::Command::new(&broker);
                command.arg(RELEASE_HELD_FLAG);
                command
            })
        });
        if let Err(e) = guard {
            eprintln!("dewee-device-broker: held input guard: {e}");
        }
        let switch = setup.switch.clone();
        let hotkey = match system.register_stop_hotkey(move || switch.trip()) {
            Ok(hotkey) => Some(hotkey),
            Err(e) => {
                // Another program holds it: the provider then refuses all input, and the
                // host's own stop button and shortcut still stop the broker.
                eprintln!("dewee-device-broker: {e}");
                None
            }
        };
        Ok(WindowsDesktop {
            provider: WinProvider::new(system).interrupt_on(setup.switch.interrupt_lane()),
            _hotkey: hotkey,
        })
    }

    /// The broker's own guard: see `win::release_held_on_eof`.
    const RELEASE_HELD_FLAG: &str = "--release-held";

    /// How long the broker may take to end once the host's input has.
    const END_WITHIN: Duration = Duration::from_secs(5);

    /// The host's lines. The host keeps the broker in a job that ends every process in it
    /// once nothing holds the job, and gives the broker a handle to it so that it can end
    /// cleanly when the host is gone. A broker that does not end would keep that job alive,
    /// so it is ended when its input has been over for [`END_WITHIN`].
    struct HostInput(io::Stdin);

    impl io::Read for HostInput {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let read = self.0.read(buf);
            let over = match &read {
                Ok(n) => *n == 0 && !buf.is_empty(),
                Err(e) => e.kind() != io::ErrorKind::Interrupted,
            };
            if over {
                std::thread::spawn(|| {
                    std::thread::sleep(END_WITHIN);
                    eprintln!("dewee-device-broker: did not end after its input ended");
                    std::process::exit(1);
                });
            }
            read
        }
    }

    pub fn main() -> ExitCode {
        if std::env::args().nth(1).as_deref() == Some(RELEASE_HELD_FLAG) {
            win::release_held_on_eof();
            return ExitCode::SUCCESS;
        }
        let (events, switch, relay) = match events_from(HostInput(io::stdin())) {
            Ok(started) => started,
            Err(e) => {
                eprintln!("dewee-device-broker: stdin reader: {e}");
                return ExitCode::FAILURE;
            }
        };
        code(run(
            &events,
            io::stdout(),
            switch,
            HostOptions {
                secrets: Box::new(|build| {
                    Box::new(LocalCredentials {
                        store: KeyringStore::new(build),
                        service: build.to_owned(),
                    })
                }),
                ..options("windows", relay)
            },
            provider,
        ))
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
mod platform {
    use dewee_device_host::ipc::{write_message, BrokerMessage, ErrorCode};
    use std::io;
    use std::process::ExitCode;

    pub fn main() -> ExitCode {
        let _ = write_message(
            &mut io::stdout(),
            &BrokerMessage::error(
                ErrorCode::UnsupportedPlatform,
                "this platform has no desktop provider",
            ),
        );
        ExitCode::FAILURE
    }
}
