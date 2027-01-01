//! A self-test of the Linux provider on a real X11 display, through the control session
//! with a real grant store, consent, grant and policy. It opens its own fixture window and
//! drives only that window: every command is granted on this process's own app and targets
//! the fixture window, so input goes to this process alone.
//!
//! Run it in an X11 session, or under Xvfb, where it needs no window manager:
//!
//! ```text
//! DEWEE_SELFTEST=1 cargo run -p dewee-provider-linux --features selftest --example selftest-linux
//! DEWEE_SELFTEST=1 xvfb-run -a cargo run -p dewee-provider-linux --features selftest --example selftest-linux
//! ```
//!
//! It presses the stop hotkey itself through XTest, so it needs no one at the keyboard.
//! Without `DEWEE_SELFTEST=1`, on another OS or in a Wayland session, it records why it
//! skipped and exits 0. It exits 1 when a step fails.
//!
//! With `DEWEE_SELFTEST_PARITY=1` as well, on X11, it runs the parity steps instead
//! (`parity/linux.rs`): every desktop action against windows it opens itself (one of them
//! GTK 3, through `python3-gi`), and the stop latency while typing and dragging, idle and
//! under CPU load. It replaces the clipboard. `DEWEE_SELFTEST_REPORT` names a file for the
//! markdown report, `DEWEE_SELFTEST_TRIALS` the stop trials per scenario (40).
//! `DEWEE_SELFTEST_MONITORS=1` also splits the display into two monitors for a few steps;
//! leave it unset where the display's set-up is someone's own.
//!
//! With `DEWEE_SELFTEST_REVOKE=1`, on X11, it measures how long after a grant's authority
//! ends the running action stops (`parity/revoke.rs`), through the whole broker.
//!
//! With `DEWEE_SELFTEST_LANES=1`, on X11, it acts on two applications at once through the
//! broker's own loop: a hung one must not hold the other back.
//!
//! With `DEWEE_SELFTEST_ELEMENTS=1`, on X11, it runs the element actions' steps instead
//! (`parity/elements.rs`): find, read, press and set_value on GTK 3 windows over the
//! session's accessibility bus, while another window is typed into. It needs a session bus
//! and `at-spi2-core`.
//!
//! With `DEWEE_SELFTEST_PASSWORD=1`, on X11, it runs the checks before typing
//! (`parity/password.rs`): text, keys and paste against the password fields of GTK 3 windows
//! and, with `DEWEE_SELFTEST_BROWSER`, of a web page, over the session's accessibility bus.
//!
//! With `DEWEE_SELFTEST_PICTURE=1`, on X11, it runs the privacy gate for the picture of one
//! window instead (`parity/window-picture.rs`), with and without a compositing manager.

#[cfg(not(target_os = "linux"))]
fn main() {
    println!(
        "selftest: skipped: it drives a Linux desktop, and this is {}",
        std::env::consts::OS
    );
}

#[cfg(target_os = "linux")]
fn main() -> std::process::ExitCode {
    linux::main()
}

#[cfg(target_os = "linux")]
#[path = "parity/common.rs"]
mod common;
#[cfg(target_os = "linux")]
#[path = "parity/elements.rs"]
mod elements;
#[cfg(target_os = "linux")]
#[path = "parity/lanes_linux.rs"]
mod lanes_linux;
#[cfg(target_os = "linux")]
#[path = "parity/linux.rs"]
mod parity;
#[cfg(target_os = "linux")]
#[path = "parity/password.rs"]
mod password;
#[cfg(target_os = "linux")]
#[path = "parity/picture.rs"]
mod picture;
#[cfg(target_os = "linux")]
#[path = "parity/revoke.rs"]
mod revoke;
#[cfg(target_os = "linux")]
#[path = "parity/window-picture.rs"]
mod window_picture;

#[cfg(target_os = "linux")]
mod linux {
    use dewee_desktop_control::{
        ActionOutput, AppId, Clock, ControlSession, DesktopAction, DesktopProvider, Enablement,
        OsPoint, ProviderError, Request, RunError, WindowId,
    };
    use dewee_device_broker::{
        AuthorityContext, ConsentScope, ConsentWindow, GovernanceMode, Grant, GrantStore,
        LaneState, Policy, PolicyLayer, Resolved, Risk, StopLane, TargetState,
    };
    use dewee_device_protocol::{
        Access, ActionName, AgentId, CommandEnvelope, CommandId, DeviceId, FailureCode, GrantId,
        Mode, Presence, PrincipalId, ResourceRef, SessionId, TargetId, TenantId, TraceId,
        PROTOCOL_VERSION,
    };
    use dewee_provider_linux::x11::{X11System, STOP_HOTKEY};
    use dewee_provider_linux::{
        boot_tag, window_id, Backend, LinuxProvider, OwnProcesses, SessionKind,
    };
    use serde_json::{json, Value};
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Child, ChildStdout, Command, ExitCode, Stdio};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{
        AtomEnum, ConfigureWindowAux, ConnectionExt as _, CreateWindowAux, EventMask, MapState,
        PropMode, StackMode, Window, WindowClass, KEY_PRESS_EVENT, KEY_RELEASE_EVENT,
    };
    use x11rb::protocol::xtest::ConnectionExt as _;
    use x11rb::protocol::Event;
    use x11rb::rust_connection::RustConnection;
    use x11rb::wrapper::ConnectionExt as _;
    use x11rb::{COPY_DEPTH_FROM_PARENT, CURRENT_TIME};

    /// What the self-test types into the fixture window: what every US-like layout has.
    const TYPED: &str = "Dewee selftest: typed through the control session.\n";
    const EPOCH: u64 = 3;
    pub(crate) const ON: Enablement = Enablement {
        staging_build: true,
        server_switch_on: true,
        device_consent: true,
    };
    const ACTIONS: &[&str] = &[
        "windows.focus",
        "screen.capture",
        "pointer.click",
        "keyboard.type",
        "keyboard.key",
        "observe.wait",
    ];

    const INPUT_GRANT: &str = "selftest-grant";
    const CLIPBOARD_GRANT: &str = "selftest-clipboard";
    const CLIPBOARD_ACTIONS: &[&str] = &["clipboard.read", "clipboard.write"];
    /// Set in the child run that opens another process's window.
    const CHILD_ROLE: &str = "DEWEE_SELFTEST_CHILD";
    /// Where the child opens its popup: `x,y` on the root window.
    const CHILD_AT: &str = "DEWEE_SELFTEST_CHILD_AT";

    enum Outcome {
        Pass(String),
        Skip(String),
        Fail(String),
    }

    /// The kind of window a [`Fixture`] is.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Kind {
        /// A managed application window.
        App,
        /// An override-redirect popup menu.
        Menu,
        /// An override-redirect tooltip.
        Tooltip,
    }

    /// A key or button the fixture received.
    #[derive(Debug, Clone, Copy)]
    enum Got {
        Key { code: u8, state: u16 },
        Button,
    }

    /// A window of this process, on a connection of its own, recording the keys and
    /// buttons it receives.
    struct Fixture {
        conn: Arc<RustConnection>,
        window: Window,
        got: Arc<Mutex<Vec<Got>>>,
    }

    pub(crate) fn hostname() -> String {
        std::fs::read_to_string("/proc/sys/kernel/hostname")
            .map(|h| h.trim().to_owned())
            .unwrap_or_default()
    }

    impl Fixture {
        /// Opens a window of `kind` at `(x, y)`, naming this process as its owner. A menu
        /// or tooltip is override-redirect and says its type in `_NET_WM_WINDOW_TYPE`.
        fn open(x: i16, y: i16, kind: Kind) -> Result<Self, String> {
            let popup = kind != Kind::App;
            let (conn, screen) = x11rb::connect(None).map_err(|e| e.to_string())?;
            let s = &conn.setup().roots[screen];
            let window = conn.generate_id().map_err(|e| e.to_string())?;
            let aux = CreateWindowAux::new()
                .background_pixel(s.white_pixel)
                .override_redirect(u32::from(popup))
                .event_mask(
                    EventMask::KEY_PRESS | EventMask::BUTTON_PRESS | EventMask::STRUCTURE_NOTIFY,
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
            .map_err(|e| e.to_string())?;
            let set = |prop: AtomEnum, ty: AtomEnum, v: &[u8]| {
                conn.change_property8(PropMode::REPLACE, window, prop, ty, v)
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            };
            set(
                AtomEnum::WM_NAME,
                AtomEnum::STRING,
                b"Dewee selftest fixture",
            )?;
            set(
                AtomEnum::WM_CLASS,
                AtomEnum::STRING,
                b"dewee-selftest\0Dewee-selftest\0",
            )?;
            set(
                AtomEnum::WM_CLIENT_MACHINE,
                AtomEnum::STRING,
                hostname().as_bytes(),
            )?;
            let atom = |name: &[u8]| -> Result<u32, String> {
                Ok(conn
                    .intern_atom(false, name)
                    .map_err(|e| e.to_string())?
                    .reply()
                    .map_err(|e| e.to_string())?
                    .atom)
            };
            let set32 = |prop: u32, ty: AtomEnum, v: &[u32]| {
                conn.change_property32(PropMode::REPLACE, window, prop, ty, v)
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            };
            set32(
                atom(b"_NET_WM_PID")?,
                AtomEnum::CARDINAL,
                &[std::process::id()],
            )?;
            let ty: &[u8] = match kind {
                Kind::App => b"_NET_WM_WINDOW_TYPE_NORMAL",
                Kind::Menu => b"_NET_WM_WINDOW_TYPE_POPUP_MENU",
                Kind::Tooltip => b"_NET_WM_WINDOW_TYPE_TOOLTIP",
            };
            set32(atom(b"_NET_WM_WINDOW_TYPE")?, AtomEnum::ATOM, &[atom(ty)?])?;
            conn.map_window(window).map_err(|e| e.to_string())?;
            if popup {
                // On top of every window, as a toolkit puts its menus: a window manager may
                // have stacked its own frames above the place a new window maps at.
                let above = ConfigureWindowAux::new().stack_mode(StackMode::ABOVE);
                conn.configure_window(window, &above)
                    .map_err(|e| e.to_string())?;
            }
            conn.flush().map_err(|e| e.to_string())?;
            let conn = Arc::new(conn);
            let got = Arc::new(Mutex::new(Vec::new()));
            let (c, g) = (Arc::clone(&conn), Arc::clone(&got));
            std::thread::spawn(move || {
                while let Ok(e) = c.wait_for_event() {
                    let event = match e {
                        Event::KeyPress(k) => Got::Key {
                            code: k.detail,
                            state: u16::from(k.state),
                        },
                        Event::ButtonPress(_) => Got::Button,
                        _ => continue,
                    };
                    if let Ok(mut g) = g.lock() {
                        g.push(event);
                    }
                }
            });
            // Let the server map it.
            std::thread::sleep(Duration::from_millis(300));
            Ok(Self { conn, window, got })
        }

        /// Takes the pointer and keyboard, as an open menu does, reporting events on this
        /// client's own windows as usual.
        fn grab(&self) -> Result<(), String> {
            use x11rb::protocol::xproto::{GrabMode, GrabStatus};
            let p = self
                .conn
                .grab_pointer(
                    true,
                    self.window,
                    EventMask::BUTTON_PRESS,
                    GrabMode::ASYNC,
                    GrabMode::ASYNC,
                    x11rb::NONE,
                    x11rb::NONE,
                    CURRENT_TIME,
                )
                .map_err(|e| e.to_string())?
                .reply()
                .map_err(|e| e.to_string())?;
            let k = self
                .conn
                .grab_keyboard(
                    true,
                    self.window,
                    CURRENT_TIME,
                    GrabMode::ASYNC,
                    GrabMode::ASYNC,
                )
                .map_err(|e| e.to_string())?
                .reply()
                .map_err(|e| e.to_string())?;
            if p.status == GrabStatus::SUCCESS && k.status == GrabStatus::SUCCESS {
                Ok(())
            } else {
                Err(format!("grab refused: {:?} {:?}", p.status, k.status))
            }
        }

        /// Where the window's top-left corner is on the root window now; a window manager
        /// places a window where it wants, not where it asked.
        fn origin(&self) -> Result<(i16, i16), String> {
            let root = self
                .conn
                .query_tree(self.window)
                .map_err(|e| e.to_string())?
                .reply()
                .map_err(|e| e.to_string())?
                .root;
            let t = self
                .conn
                .translate_coordinates(self.window, root, 0, 0)
                .map_err(|e| e.to_string())?
                .reply()
                .map_err(|e| e.to_string())?;
            Ok((t.dst_x, t.dst_y))
        }

        fn take(&self) -> Vec<Got> {
            self.got
                .lock()
                .map(|mut g| std::mem::take(&mut *g))
                .unwrap_or_default()
        }

        /// The text the keys received type, read with the current key map.
        fn typed(&self, got: &[Got]) -> String {
            let setup = self.conn.setup();
            let (min, max) = (setup.min_keycode, setup.max_keycode);
            let Some(map) = self
                .conn
                .get_keyboard_mapping(min, max - min + 1)
                .ok()
                .and_then(|c| c.reply().ok())
            else {
                return String::new();
            };
            let per = usize::from(map.keysyms_per_keycode);
            got.iter()
                .filter_map(|g| match g {
                    Got::Key { code, state } => {
                        let shift = usize::from(state & 1 != 0);
                        let i = usize::from(code.checked_sub(min)?) * per + shift;
                        match *map.keysyms.get(i)? {
                            0xff0d => Some('\n'),
                            ks @ 0x20..=0x7e => char::from_u32(ks),
                            _ => None,
                        }
                    }
                    Got::Button => None,
                })
                .collect()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = self.conn.destroy_window(self.window);
            let _ = self.conn.flush();
        }
    }

    /// What the other process opens.
    #[derive(Debug, Clone, Copy)]
    enum Role {
        /// A menu that does not grab.
        Popup,
        /// A menu holding the pointer and keyboard.
        GrabbingMenu,
        /// A tooltip.
        Tooltip,
    }

    impl Role {
        fn name(self) -> &'static str {
            match self {
                Self::Popup => "popup",
                Self::GrabbingMenu => "menu",
                Self::Tooltip => "tooltip",
            }
        }
    }

    /// A popup of another process: this example run again as a child, which opens it and,
    /// for a grabbing menu, takes the pointer and keyboard.
    struct OtherProcess {
        child: Child,
        out: BufReader<ChildStdout>,
    }

    impl OtherProcess {
        /// Opens a popup of `role` with its top-left corner at `at` on the root window.
        fn open(role: Role, at: (i16, i16)) -> Result<Self, String> {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let mut child = Command::new(exe)
                .env(CHILD_ROLE, role.name())
                .env(CHILD_AT, format!("{},{}", at.0, at.1))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .map_err(|e| e.to_string())?;
            let mut out = BufReader::new(child.stdout.take().ok_or("no child output")?);
            let mut line = String::new();
            out.read_line(&mut line).map_err(|e| e.to_string())?;
            if line.trim() != "ready" {
                let _ = child.kill();
                return Err(format!("the other process said {line:?}"));
            }
            Ok(Self { child, out })
        }

        /// Closes the other window; how many keys and buttons it received.
        fn finish(mut self) -> Result<usize, String> {
            drop(self.child.stdin.take());
            let mut line = String::new();
            self.out.read_line(&mut line).map_err(|e| e.to_string())?;
            let _ = self.child.wait();
            line.trim()
                .parse()
                .map_err(|_| format!("the other process said {line:?}"))
        }
    }

    /// The child run: opens the popup, says `ready`, waits for its input to close, then
    /// prints how many keys and buttons the popup received.
    fn child(role: &str) -> ExitCode {
        let kind = if role == Role::Tooltip.name() {
            Kind::Tooltip
        } else {
            Kind::Menu
        };
        let at = std::env::var(CHILD_AT).ok().and_then(|v| {
            let (x, y) = v.split_once(',')?;
            Some((x.parse().ok()?, y.parse().ok()?))
        });
        let Some((x, y)) = at else {
            println!("error: no {CHILD_AT}");
            return ExitCode::FAILURE;
        };
        let popup = match Fixture::open(x, y, kind) {
            Ok(p) => p,
            Err(e) => {
                println!("error: {e}");
                return ExitCode::FAILURE;
            }
        };
        if role == Role::GrabbingMenu.name() {
            if let Err(e) = popup.grab() {
                println!("error: {e}");
                return ExitCode::FAILURE;
            }
        }
        println!("ready");
        let _ = std::io::stdout().flush();
        let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
        println!("{}", popup.take().len());
        ExitCode::SUCCESS
    }

    /// The share of a PNG's samples that are near white.
    fn white_share(data: &[u8]) -> Result<f64, String> {
        let mut reader = png::Decoder::new(data)
            .read_info()
            .map_err(|e| e.to_string())?;
        let mut buf = vec![0; reader.output_buffer_size()];
        let info = reader.next_frame(&mut buf).map_err(|e| e.to_string())?;
        let samples = &buf[..info.buffer_size()];
        if samples.is_empty() {
            return Err("no pixels".into());
        }
        let white = samples.iter().filter(|b| **b >= 0xf0).count();
        Ok(white as f64 / samples.len() as f64)
    }

    /// Presses and releases the stop hotkey through XTest, as a person would.
    fn press_hotkey() -> Result<(), String> {
        let (conn, screen) = x11rb::connect(None).map_err(|e| e.to_string())?;
        let root = conn.setup().roots[screen].root;
        let setup = conn.setup();
        let (min, max) = (setup.min_keycode, setup.max_keycode);
        let map = conn
            .get_keyboard_mapping(min, max - min + 1)
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| e.to_string())?;
        let per = usize::from(map.keysyms_per_keycode).max(1);
        let code = |ks: u32| {
            map.keysyms
                .chunks(per)
                .position(|s| s.contains(&ks))
                .and_then(|i| u8::try_from(usize::from(min) + i).ok())
                .ok_or(format!("no key for keysym {ks:#x}"))
        };
        let keys = [code(0xffe3)?, code(0xffe9)?, code(0xffeb)?, code(0x2e)?];
        let fake = |kind: u8, k: u8| {
            conn.xtest_fake_input(kind, k, CURRENT_TIME, root, 0, 0, 0)
                .map(|_| ())
                .map_err(|e| e.to_string())
        };
        for k in keys {
            fake(KEY_PRESS_EVENT, k)?;
        }
        for k in keys.iter().rev() {
            fake(KEY_RELEASE_EVENT, *k)?;
        }
        // Wait until the server has handled the presses: a connection closed right after
        // sending them can lose them.
        conn.get_input_focus()
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn control() -> Mode {
        Mode {
            access: Access::Control,
            presence: Presence::Foreground,
        }
    }

    fn context(now: u64, target: &str) -> AuthorityContext {
        AuthorityContext {
            tenant_id: TenantId::new("selftest").expect("tenant id"),
            principal_id: PrincipalId::new("selftest-user").expect("principal id"),
            device_id: DeviceId::new("this-machine").expect("device id"),
            policy_epoch: EPOCH,
            now_ms: now,
            received_at_ms: now,
            target: TargetState {
                target_id: TargetId::new(target).expect("target id"),
                resolved: Resolved::Missing,
            },
            capability_enabled: ON.allows(),
        }
    }

    pub(crate) fn policy() -> Policy {
        Policy {
            epoch: EPOCH,
            layers: vec![PolicyLayer {
                mode: Some(GovernanceMode::Session),
                ..Default::default()
            }],
        }
    }

    /// Mints a consent through the store's consent window and accepts the grant with it,
    /// as the host does after the person approves in the native UI.
    pub(crate) fn grant(
        store: &mut GrantStore,
        consents: &ConsentWindow,
        id: &str,
        actions: &[&str],
        resource: &ResourceRef,
        now: u64,
    ) -> Result<(), String> {
        let grant = Grant {
            grant_id: GrantId::new(id).expect("grant id"),
            tenant_id: TenantId::new("selftest").expect("tenant id"),
            principal_id: PrincipalId::new("selftest-user").expect("principal id"),
            device_id: DeviceId::new("this-machine").expect("device id"),
            agent_id: AgentId::new("selftest-agent").expect("agent id"),
            session_id: SessionId::new("selftest-session").expect("session id"),
            mode: control(),
            resource: resource.clone(),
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
            .mint_consent(consents, scope, now)
            .map_err(|e| format!("consent refused: {e:?}"))?;
        store
            .insert(grant, consent.as_str(), &context(now, "screen"))
            .map_err(|e| format!("grant refused: {e:?}"))
    }

    pub(crate) struct Runner<B: Backend = X11System> {
        pub(crate) session: ControlSession<LinuxProvider<B>>,
        pub(crate) store: GrantStore,
        pub(crate) policy: Policy,
        pub(crate) clock: Clock,
        pub(crate) resource: ResourceRef,
        pub(crate) target: String,
        /// The grant commands run under.
        pub(crate) grant: &'static str,
        pub(crate) sent: u32,
    }

    impl<B: Backend> Runner<B> {
        pub(crate) fn run(&mut self, action: &str, args: Value) -> Result<ActionOutput, RunError> {
            self.sent += 1;
            let now = self.clock.now_ms();
            let Value::Object(args) = args else {
                unreachable!("args are objects")
            };
            let cmd = CommandEnvelope {
                v: PROTOCOL_VERSION,
                command_id: CommandId::new(format!("selftest-{}", self.sent)).expect("command id"),
                trace_id: TraceId::new("selftest").expect("trace id"),
                tenant_id: TenantId::new("selftest").expect("tenant id"),
                principal_id: PrincipalId::new("selftest-user").expect("principal id"),
                device_id: DeviceId::new("this-machine").expect("device id"),
                target_id: TargetId::new(self.target.as_str()).expect("target id"),
                grant_id: GrantId::new(self.grant).expect("grant id"),
                agent_id: AgentId::new("selftest-agent").expect("agent id"),
                session_id: SessionId::new("selftest-session").expect("session id"),
                mode: control(),
                resource: self.resource.clone(),
                action: ActionName::new(action).expect("action name"),
                args,
                policy_epoch: EPOCH,
                lease_generation: 0,
                issued_at_ms: now,
                deadline_ms: now + 30_000,
                approval: None,
            };
            let received = self.clock.receive();
            let ctx = context(received.at_ms(), &self.target);
            self.session.run(Request {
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

    pub(crate) fn describe(e: RunError) -> String {
        match e {
            RunError::Refused(code) => format!("refused: {}", code.as_str()),
            other => format!("{other:?}"),
        }
    }

    /// What the provider sees, for a failed step: the fixture listed and focused, and the
    /// window under `at`.
    fn diagnose(r: &Runner, window: &WindowId, at: Option<OsPoint>) -> String {
        let provider = r.session.provider();
        let backend = provider.backend();
        let windows = backend.windows();
        let fixture = windows.iter().find(|w| w.id == *window);
        let mut text = format!(
            "fixture listed: {}, focused: {}, keyboard focus: {:?}",
            fixture.is_some(),
            fixture.is_some_and(|w| w.focused),
            backend.keyboard_focus()
        );
        if let Some(at) = at {
            text.push_str(&format!(", under the point: {:?}", backend.window_at(at)));
        }
        text
    }

    /// How long the desktop's managers may take to start.
    const DESKTOP_START: Duration = Duration::from_secs(30);

    /// With `DEWEE_SELFTEST_DESKTOP=wm`, a window manager must run; with
    /// `wm+compositor`, a compositing manager too, so that a run meant to cover them
    /// cannot pass without them. Both may still be starting: waits, bounded, until the
    /// window manager really takes on windows.
    fn desktop() -> Option<Outcome> {
        let wanted = std::env::var("DEWEE_SELFTEST_DESKTOP").ok()?;
        let compositor = match wanted.as_str() {
            "wm" => false,
            "wm+compositor" => true,
            other => return Some(Outcome::Fail(format!("unknown desktop {other:?}"))),
        };
        Some(match wait_for_desktop(compositor) {
            Ok(detail) => Outcome::Pass(detail),
            Err(e) => Outcome::Fail(format!("wanted {wanted}: {e}")),
        })
    }

    fn wait_for_desktop(compositor: bool) -> Result<String, String> {
        let (conn, screen) = x11rb::connect(None).map_err(|e| e.to_string())?;
        let root = conn.setup().roots[screen].root;
        let atom = |name: &[u8]| -> Result<u32, String> {
            Ok(conn
                .intern_atom(false, name)
                .map_err(|e| e.to_string())?
                .reply()
                .map_err(|e| e.to_string())?
                .atom)
        };
        let wm_check = atom(b"_NET_SUPPORTING_WM_CHECK")?;
        let client_list = atom(b"_NET_CLIENT_LIST")?;
        let cm_selection = atom(format!("_NET_WM_CM_S{screen}").as_bytes())?;
        let windows = |prop: u32| -> Result<Vec<Window>, String> {
            Ok(conn
                .get_property(false, root, prop, AtomEnum::WINDOW, 0, 4096)
                .map_err(|e| e.to_string())?
                .reply()
                .map_err(|e| e.to_string())?
                .value32()
                .map(Iterator::collect)
                .unwrap_or_default())
        };
        let started = Instant::now();
        let mut probe = "no window was tried".to_owned();
        loop {
            let wm = !windows(wm_check)?.is_empty();
            let cm = conn
                .get_selection_owner(cm_selection)
                .map_err(|e| e.to_string())?
                .reply()
                .map_err(|e| e.to_string())?
                .owner
                != x11rb::NONE;
            if wm && (cm || !compositor) {
                let (viewable, listed) = probe_window(&conn, root, || windows(client_list))?;
                if viewable && listed {
                    return Ok(format!(
                        "window manager managing windows, compositing manager: {cm}, after {} ms",
                        started.elapsed().as_millis()
                    ));
                }
                probe = format!("last test window viewable {viewable}, listed {listed}");
            }
            if started.elapsed() >= DESKTOP_START {
                return Err(format!(
                    "not ready within {} s: window manager {wm}, compositing manager {cm}, {probe}",
                    DESKTOP_START.as_secs()
                ));
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// Maps a throwaway window and says whether it became viewable and whether the window
    /// manager listed it as a client, within a second. A manager announces itself before it
    /// has finished starting, and openbox can leave a window mapped in that gap waiting
    /// until another X event reaches it. So the caller tries again with a new window, which
    /// is such an event, rather than waiting longer for the same one.
    fn probe_window(
        conn: &RustConnection,
        root: Window,
        clients: impl Fn() -> Result<Vec<Window>, String>,
    ) -> Result<(bool, bool), String> {
        let window = conn.generate_id().map_err(|e| e.to_string())?;
        conn.create_window(
            COPY_DEPTH_FROM_PARENT,
            window,
            root,
            0,
            0,
            100,
            100,
            0,
            WindowClass::INPUT_OUTPUT,
            0,
            &CreateWindowAux::new(),
        )
        .map_err(|e| e.to_string())?;
        conn.map_window(window).map_err(|e| e.to_string())?;
        let deadline = Instant::now() + Duration::from_secs(1);
        let seen = loop {
            let viewable = conn
                .get_window_attributes(window)
                .map_err(|e| e.to_string())?
                .reply()
                .map_err(|e| e.to_string())?
                .map_state
                == MapState::VIEWABLE;
            let seen = (viewable, clients()?.contains(&window));
            if seen == (true, true) || Instant::now() >= deadline {
                break seen;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        conn.destroy_window(window).map_err(|e| e.to_string())?;
        conn.flush().map_err(|e| e.to_string())?;
        // Gone from the client list too, so that it does not disturb the steps that follow.
        let deadline = Instant::now() + Duration::from_secs(1);
        while clients()?.contains(&window) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        Ok(seen)
    }

    fn steps(lane: Arc<StopLane>, mut store: GrantStore) -> Vec<(&'static str, Outcome)> {
        let mut out = Vec::new();
        if let Some(desktop) = desktop() {
            out.push(("desktop", desktop));
        }
        let hotkey_lane = Arc::clone(&lane);
        let system = match X11System::connect(move || hotkey_lane.stop()) {
            Ok(s) => s,
            Err(e) => {
                out.push(("backend", Outcome::Fail(e.to_string())));
                return out;
            }
        };
        out.push((
            "stop hotkey registered",
            match system.hotkey_problem() {
                None => Outcome::Pass(format!("{STOP_HOTKEY} grabbed")),
                Some(p) => Outcome::Fail(p),
            },
        ));
        out.push((
            "takeover",
            Outcome::Pass(format!("{:?}", system.takeover_support())),
        ));

        let fixture = match Fixture::open(100, 100, Kind::App) {
            Ok(f) => f,
            Err(e) => {
                out.push(("fixture", Outcome::Fail(e)));
                return out;
            }
        };
        let Some(owner) = system.owner_of(fixture.window) else {
            out.push((
                "fixture owner",
                Outcome::Fail("the fixture window's owner is not identified".into()),
            ));
            return out;
        };
        let app: AppId = owner.app.clone();
        let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
            .ok()
            .and_then(|b| boot_tag(&b))
            .expect("boot id");
        let window = window_id(fixture.window, owner.pid, owner.start, &boot).expect("window id");
        out.push((
            "fixture owner",
            Outcome::Pass(format!("window {window} of app {app}")),
        ));

        let clock = Clock::system();
        let resource = ResourceRef::new(format!("app:{app}")).expect("app resource");
        // The store issues its consent window once, as the host takes it at startup.
        let Some(consents) = store.consent_window() else {
            out.push(("grant", Outcome::Fail("no consent window".into())));
            return out;
        };
        // Clipboard actions are never granted with others: they get a grant of their own.
        for (id, actions) in [(INPUT_GRANT, ACTIONS), (CLIPBOARD_GRANT, CLIPBOARD_ACTIONS)] {
            if let Err(e) = grant(
                &mut store,
                &consents,
                id,
                actions,
                &resource,
                clock.now_ms(),
            ) {
                out.push(("grant", Outcome::Fail(e)));
                return out;
            }
        }
        // The self-test drives fixture windows of its own process, and it is not the
        // broker: no Dewee window is on screen to protect.
        let provider = LinuxProvider::new(system)
            .own_processes(OwnProcesses::new(&[]))
            .interrupt_on(Arc::clone(&lane));
        let mut r = Runner {
            session: ControlSession::new(provider, ON),
            store,
            policy: policy(),
            clock,
            resource,
            target: format!("window:{window}"),
            grant: INPUT_GRANT,
            sent: 0,
        };
        // The start of the input watch counts as the person's input, and the first input
        // is refused `busy` until they have been still for a second.
        std::thread::sleep(Duration::from_millis(1_100));

        let focus = r.run("windows.focus", json!({ "window_id": window.as_str() }));
        std::thread::sleep(Duration::from_millis(300));
        out.push((
            "windows.focus",
            match focus {
                Ok(_) => Outcome::Pass("fixture window raised".into()),
                Err(e) => {
                    Outcome::Fail(format!("{}; {}", describe(e), diagnose(&r, &window, None)))
                }
            },
        ));

        let capture = r.run(
            "screen.capture",
            json!({ "target": "window", "window_id": window.as_str() }),
        );
        let capture = match capture {
            Ok(ActionOutput::Capture { capture_id, frame }) => {
                let t = &frame.transform;
                // The fixture is white: a capture painted black as covered, by a
                // compositor overlay counted as covering, shows almost none of it.
                let white = white_share(&frame.data);
                out.push((
                    "screen.capture",
                    match white {
                        Ok(share) if share >= 0.9 => Outcome::Pass(format!(
                            "{}x{} PNG, {} bytes, {:.0}% of it the white fixture",
                            t.width,
                            t.height,
                            frame.data.len(),
                            share * 100.0
                        )),
                        Ok(share) => Outcome::Fail(format!(
                            "only {:.0}% of the window capture is the white fixture",
                            share * 100.0
                        )),
                        Err(e) => Outcome::Fail(format!("not a readable PNG: {e}")),
                    },
                ));
                Some((capture_id, t.width, t.height))
            }
            Ok(other) => {
                out.push((
                    "screen.capture",
                    Outcome::Fail(format!("unexpected {other:?}")),
                ));
                None
            }
            Err(e) => {
                out.push(("screen.capture", Outcome::Fail(describe(e))));
                None
            }
        };

        // A click in the middle lands on the fixture.
        let at = OsPoint { x: 300.0, y: 250.0 };
        if let Some((capture_id, w, h)) = &capture {
            fixture.take();
            let click = r.run(
                "pointer.click",
                json!({ "capture_id": capture_id.as_str(), "x": w / 2, "y": h / 2,
                        "button": "left", "count": 1 }),
            );
            std::thread::sleep(Duration::from_millis(200));
            let got = fixture.take();
            let hit = got.iter().any(|g| matches!(g, Got::Button));
            out.push((
                "pointer.click",
                match click {
                    Ok(_) if hit => Outcome::Pass("the fixture received the click".into()),
                    Ok(_) => Outcome::Fail("sent, but the fixture received no click".into()),
                    Err(e) => Outcome::Fail(format!(
                        "{}; {}",
                        describe(e),
                        diagnose(&r, &window, Some(at))
                    )),
                },
            ));

            // A window of another process over the fixture: the click is refused, and
            // nothing reaches either window.
            let step = "click under another process's window";
            // Popups open over the fixture's middle, wherever the window manager put it.
            let over = fixture
                .origin()
                .map(|(x, y)| (x.saturating_add(50), y.saturating_add(50)))
                .unwrap_or((150, 150));
            match OtherProcess::open(Role::Popup, over) {
                Ok(other) => {
                    let click = r.run(
                        "pointer.click",
                        json!({ "capture_id": capture_id.as_str(), "x": w / 2, "y": h / 2,
                                "button": "left", "count": 1 }),
                    );
                    std::thread::sleep(Duration::from_millis(200));
                    let theirs = other.finish();
                    let reached = !fixture.take().is_empty() || theirs != Ok(0);
                    out.push((
                        step,
                        match click {
                            Err(RunError::Refused(FailureCode::TargetUnavailable)) if !reached => {
                                Outcome::Pass("refused as target_unavailable, nothing sent".into())
                            }
                            other => Outcome::Fail(format!(
                                "{:?}, the other window got {theirs:?}",
                                other.map_err(describe)
                            )),
                        },
                    ));
                }
                Err(e) => out.push((step, Outcome::Fail(e))),
            }

            // The fixture's own menu holds the pointer and keyboard: input under the
            // window's constraint goes to it.
            let step = "menu of the granted window holding a grab";
            match Fixture::open(over.0, over.1, Kind::Menu).and_then(|m| m.grab().map(|()| m)) {
                Ok(menu) => {
                    std::thread::sleep(Duration::from_millis(100));
                    let click = r.run(
                        "pointer.click",
                        json!({ "capture_id": capture_id.as_str(), "x": w / 2, "y": h / 2,
                                "button": "left", "count": 1 }),
                    );
                    let typed = r.run("keyboard.type", json!({ "text": "ok" }));
                    std::thread::sleep(Duration::from_millis(200));
                    let got = menu.take();
                    let clicked = got.iter().any(|g| matches!(g, Got::Button));
                    let keys = got.iter().filter(|g| matches!(g, Got::Key { .. })).count();
                    out.push((
                        step,
                        match (click, typed) {
                            (Ok(_), Ok(_)) if clicked && keys == 2 => {
                                Outcome::Pass("the menu received the click and both keys".into())
                            }
                            (c, t) => Outcome::Fail(format!(
                                "click {:?}, type {:?}, menu got {got:?}",
                                c.map_err(describe),
                                t.map_err(describe)
                            )),
                        },
                    ));
                }
                Err(e) => out.push((step, Outcome::Fail(e))),
            }
            fixture.take();

            // The fixture's own menu holds the grab, but a tooltip of another process is
            // the topmost popup: whose grab it is cannot be told, so input is refused.
            let step = "own menu's grab under another process's tooltip";
            let menu = Fixture::open(over.0, over.1, Kind::Menu).and_then(|m| m.grab().map(|()| m));
            match menu.and_then(|m| OtherProcess::open(Role::Tooltip, over).map(|t| (m, t))) {
                Ok((menu, tooltip)) => {
                    std::thread::sleep(Duration::from_millis(100));
                    let click = r.run(
                        "pointer.click",
                        json!({ "capture_id": capture_id.as_str(), "x": w / 2, "y": h / 2,
                                "button": "left", "count": 1 }),
                    );
                    let typed = r.run("keyboard.type", json!({ "text": "no" }));
                    std::thread::sleep(Duration::from_millis(200));
                    let theirs = tooltip.finish();
                    let reached =
                        !menu.take().is_empty() || !fixture.take().is_empty() || theirs != Ok(0);
                    out.push((
                        step,
                        match (click, typed) {
                            (
                                Err(RunError::Refused(FailureCode::TargetUnavailable)),
                                Err(RunError::Refused(FailureCode::SecureInput)),
                            ) if !reached => Outcome::Pass(
                                "click refused as target_unavailable, typing as secure_input, \
                                 nothing sent"
                                    .into(),
                            ),
                            (c, t) => Outcome::Fail(format!(
                                "click {:?}, type {:?}, the tooltip got {theirs:?}",
                                c.map_err(describe),
                                t.map_err(describe)
                            )),
                        },
                    ));
                }
                Err(e) => out.push((step, Outcome::Fail(e))),
            }
            fixture.take();

            // Another process's menu holds the grab: refused under the window's
            // constraint, nothing sent.
            let step = "grab by another process's menu";
            match OtherProcess::open(Role::GrabbingMenu, over) {
                Ok(other) => {
                    let click = r.run(
                        "pointer.click",
                        json!({ "capture_id": capture_id.as_str(), "x": w / 2, "y": h / 2,
                                "button": "left", "count": 1 }),
                    );
                    let typed = r.run("keyboard.type", json!({ "text": "no" }));
                    std::thread::sleep(Duration::from_millis(200));
                    let theirs = other.finish();
                    let reached = !fixture.take().is_empty() || theirs != Ok(0);
                    out.push((
                        step,
                        match (click, typed) {
                            (
                                Err(RunError::Refused(FailureCode::TargetUnavailable)),
                                Err(RunError::Refused(FailureCode::SecureInput)),
                            ) if !reached => Outcome::Pass(
                                "click refused as target_unavailable, typing as secure_input, \
                                 nothing sent"
                                    .into(),
                            ),
                            (c, t) => Outcome::Fail(format!(
                                "click {:?}, type {:?}, the other window got {theirs:?}",
                                c.map_err(describe),
                                t.map_err(describe)
                            )),
                        },
                    ));
                }
                Err(e) => out.push((step, Outcome::Fail(e))),
            }
        } else {
            out.push((
                "pointer.click",
                Outcome::Skip("no capture to click in".into()),
            ));
        }

        let before = r.session.provider().backend().seconds_since_human_input();
        fixture.take();
        let typed = r.run("keyboard.type", json!({ "text": TYPED }));
        std::thread::sleep(Duration::from_millis(300));
        let text = fixture.typed(&fixture.take());
        out.push((
            "keyboard.type",
            match typed {
                Ok(_) if text == TYPED => {
                    Outcome::Pass("the fixture received exactly the text".into())
                }
                Ok(_) => Outcome::Fail(format!("the fixture received {text:?}")),
                Err(e) => {
                    Outcome::Fail(format!("{}; {}", describe(e), diagnose(&r, &window, None)))
                }
            },
        ));
        let after = r.session.provider().backend().seconds_since_human_input();
        out.push((
            "own input is not human input",
            match (before, after) {
                (Some(b), Some(a)) if a >= b => {
                    Outcome::Pass(format!("idle {b:.1}s, then {a:.1}s"))
                }
                (Some(b), Some(a)) => Outcome::Fail(format!("idle went from {b:.1}s to {a:.1}s")),
                _ => Outcome::Skip("no XInput 2 on this server".into()),
            },
        ));

        // The clipboard, under its own grant.
        let text = "dewee selftest clipboard";
        r.grant = CLIPBOARD_GRANT;
        let wrote = r.run("clipboard.write", json!({ "text": text }));
        std::thread::sleep(Duration::from_millis(100));
        let read = r.run("clipboard.read", json!({}));
        r.grant = INPUT_GRANT;
        out.push((
            "clipboard",
            match (wrote, read) {
                (Ok(_), Ok(ActionOutput::Text(t))) if t == text => {
                    Outcome::Pass("written and read back under its own grant".into())
                }
                (w, rd) => Outcome::Fail(format!(
                    "write {:?}, read {:?}",
                    w.map_err(describe),
                    rd.map_err(describe)
                )),
            },
        ));

        // A second backend cannot take the hotkey, so it refuses input.
        match X11System::connect(|| {}) {
            Ok(second) => {
                let mut p = LinuxProvider::new(second).own_processes(OwnProcesses::new(&[]));
                let typing = DesktopAction::TypeText { text: "x".into() };
                out.push((
                    "input without the stop hotkey",
                    match (p.backend().stop_hotkey_active(), p.preflight(&typing)) {
                        (false, Err(ProviderError::UnsupportedEnvironment)) => {
                            Outcome::Pass("refused as unsupported_environment".into())
                        }
                        other => Outcome::Fail(format!("{other:?}")),
                    },
                ));
            }
            Err(e) => out.push((
                "input without the stop hotkey",
                Outcome::Fail(e.to_string()),
            )),
        }

        // The hotkey, pressed through XTest, stops the lane during a wait.
        let started = Instant::now();
        let presser = std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(500));
            press_hotkey()
        });
        let waited = r.run("observe.wait", json!({ "ms": 5_000 }));
        let pressed = presser
            .join()
            .unwrap_or_else(|_| Err("the presser panicked".into()));
        let stopped = lane.state() != LaneState::Running;
        let outcome = match (pressed, stopped) {
            (Err(e), _) => Outcome::Fail(format!("could not press the hotkey: {e}")),
            (Ok(()), false) => Outcome::Fail(format!("{STOP_HOTKEY} did not stop the lane")),
            (Ok(()), true) => {
                let early = started.elapsed() < Duration::from_millis(4_500);
                let after = r.run("keyboard.type", json!({ "text": "after stop" }));
                match (waited.is_ok() && early, after) {
                    (true, Err(RunError::Refused(FailureCode::Stopped))) => Outcome::Pass(format!(
                        "the wait ended after {} ms and the next command was refused as stopped",
                        started.elapsed().as_millis()
                    )),
                    (_, after) => Outcome::Fail(format!(
                        "after the hotkey: wait {waited:?}, next command {:?}",
                        after.map_err(describe)
                    )),
                }
            }
        };
        out.push(("stop hotkey", outcome));
        out
    }

    /// The Wayland run, on a physical desktop: it asks the person, through the portal's
    /// own dialog, to share their screens and allow keyboard and pointer, then checks what
    /// the backend does with that session. It moves the pointer but types nothing.
    /// Saves `data` as `name` in a new temporary directory only this user may open (0700),
    /// the file only this user may read (0600): a capture shows the person's screens.
    fn save_private(name: &str, data: &[u8]) -> std::io::Result<std::path::PathBuf> {
        use std::io::Write as _;
        use std::os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _};
        let dir = tempfile::Builder::new()
            .prefix("dewee-selftest-")
            .permissions(std::fs::Permissions::from_mode(0o700))
            .tempdir()?
            .keep();
        let path = dir.join(name);
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)?;
        file.write_all(data)?;
        Ok(path)
    }

    fn wayland_steps() -> Vec<(&'static str, Outcome)> {
        use dewee_desktop_control::{CaptureTarget, FocusConstraint, ImageFormat, PixelPoint};
        use dewee_provider_linux::wayland::{self, STOP_SHORTCUT_TRIGGER};
        let mut out = Vec::new();
        let pressed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = Arc::clone(&pressed);
        println!("selftest: the desktop now asks to share your screens and allow remote input");
        let (system, token) = match wayland::connect(None, move || {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        }) {
            Ok(started) => started,
            Err(e) => {
                out.push(("portal session", Outcome::Fail(e.to_string())));
                return out;
            }
        };
        out.push((
            "portal session",
            Outcome::Pass(format!(
                "{} screen(s) shared; restore token returned: {}",
                system.streams().len(),
                token.is_some()
            )),
        ));
        out.push((
            "stop hotkey bound",
            match (system.stop_hotkey_trigger(), system.hotkey_problem()) {
                (Some(t), None) => Outcome::Pass(format!(
                    "the compositor reports {t} (asked for {STOP_SHORTCUT_TRIGGER})"
                )),
                (_, p) => Outcome::Fail(p.unwrap_or_default()),
            },
        ));
        let first = system.streams()[0];
        let mut p = LinuxProvider::new(system).own_processes(OwnProcesses::new(&[]));
        out.push((
            "takeover",
            Outcome::Pass(format!(
                "{:?}: the person's own input does not stop the agent",
                p.info().takeover
            )),
        ));
        let middle = OsPoint {
            x: f64::from(first.position.0) + f64::from(first.size.0) / 2.0,
            y: f64::from(first.position.1) + f64::from(first.size.1) / 2.0,
        };
        let capture_id = dewee_desktop_control::CaptureId::new("selftest").expect("capture id");
        let move_to = DesktopAction::PointerMove {
            capture: capture_id,
            at: PixelPoint { x: 0, y: 0 },
        };
        println!("selftest: watch the pointer: it moves to the middle of the first shared screen");
        let moved = p
            .preflight(&move_to)
            .and_then(|()| p.perform(&move_to, &[middle], &FocusConstraint::Device));
        out.push((
            "pointer.move on the whole computer",
            match moved {
                Ok(_) if p.backend().cursor() == Some(middle) => Outcome::Pass(format!(
                    "the portal took the move to {middle:?}; check the pointer is there"
                )),
                other => Outcome::Fail(format!("{other:?}")),
            },
        ));
        // The compositor turns each keysym into key presses; whether every character comes
        // out as sent, on every compositor and layout, is only seen on screen.
        let sample = "Dewee aZ09 !@#$%^&*()_+ é ß € 日本";
        println!(
            "selftest: click into an empty text field now (within 10 s); the test then types:              {sample}"
        );
        std::thread::sleep(Duration::from_secs(10));
        let typing = DesktopAction::TypeText {
            text: sample.into(),
        };
        let typed = p
            .preflight(&typing)
            .and_then(|()| p.perform(&typing, &[], &FocusConstraint::Device));
        out.push((
            "type.text compared on screen",
            match typed {
                Ok(_) => {
                    println!("selftest: does the field show exactly the text above? [y/N]");
                    let mut line = String::new();
                    match std::io::stdin().read_line(&mut line) {
                        Ok(n) if n > 0 && line.trim().eq_ignore_ascii_case("y") => {
                            Outcome::Pass("the person saw the text as sent".into())
                        }
                        Ok(n) if n > 0 => {
                            Outcome::Fail("the person saw other text than was sent".into())
                        }
                        _ => Outcome::Skip(format!("no answer on stdin; compare by eye: {sample}")),
                    }
                }
                Err(e) => Outcome::Fail(format!("{e:?}")),
            },
        ));
        let app = FocusConstraint::App(AppId::new("org.example.App").expect("app id"));
        let typed = p.perform(&DesktopAction::TypeText { text: "x".into() }, &[], &app);
        out.push((
            "input under app:",
            match typed {
                Err(ProviderError::UnsupportedEnvironment) => {
                    Outcome::Pass("refused as unsupported_environment".into())
                }
                other => Outcome::Fail(format!("{other:?}")),
            },
        ));
        let capture = DesktopAction::Capture {
            target: CaptureTarget::Screen,
            region: None,
            max_width: None,
            format: ImageFormat::Png,
        };
        println!("selftest: capturing every shared screen through PipeWire");
        out.push((
            "screen.capture",
            match p.perform(&capture, &[], &FocusConstraint::Device) {
                Ok(dewee_desktop_control::ActionOutput::Frame(f)) => Outcome::Pass(format!(
                    "{}x{} PNG, {} bytes; scale per screen {:?}; {}",
                    f.transform.width,
                    f.transform.height,
                    f.data.len(),
                    p.backend()
                        .displays()
                        .iter()
                        .map(|d| d.scale_factor)
                        .collect::<Vec<_>>(),
                    {
                        match save_private("dewee-selftest-wayland.png", &f.data) {
                            Ok(path) => format!(
                                "open {} to check it shows the shared screens",
                                path.display()
                            ),
                            Err(e) => format!("the image could not be saved: {e}"),
                        }
                    }
                )),
                Err(e) => Outcome::Fail(format!(
                    "{e:?}: {}",
                    p.backend()
                        .portal()
                        .capture_problem()
                        .unwrap_or("no reason given")
                )),
                Ok(other) => Outcome::Fail(format!("{other:?}")),
            },
        ));
        // The clipboard both ways through the portal: this session's text pasted in another
        // app (the portal asks this session for it), and text copied in another app read
        // here. Reading back this session's own text does not go through the portal.
        let marker = "Dewee clipboard é €";
        let write = DesktopAction::ClipboardWrite {
            text: marker.into(),
        };
        match p.perform(&write, &[], &FocusConstraint::Device) {
            Err(e) => out.push((
                "clipboard.write",
                Outcome::Fail(format!(
                    "{e:?}: unsupported_environment means the clipboard was not allowed with the session"
                )),
            )),
            Ok(_) => {
                println!(
                    "selftest: paste into a text field in another app, then answer: does it show exactly `{marker}`? [y/N]"
                );
                let mut line = String::new();
                out.push((
                    "clipboard.write pasted elsewhere",
                    match std::io::stdin().read_line(&mut line) {
                        Ok(n) if n > 0 && line.trim().eq_ignore_ascii_case("y") => {
                            Outcome::Pass("the other app pasted the text as sent".into())
                        }
                        Ok(n) if n > 0 => {
                            Outcome::Fail("the other app pasted other text than was sent".into())
                        }
                        _ => Outcome::Skip(format!("no answer on stdin; paste and compare: {marker}")),
                    },
                ));
                println!("selftest: now copy some other text in another app (within 15 s)");
                let deadline = Instant::now() + Duration::from_secs(15);
                let mut read = None;
                while Instant::now() < deadline && read.is_none() {
                    match p.perform(&DesktopAction::ClipboardRead, &[], &FocusConstraint::Device) {
                        Ok(dewee_desktop_control::ActionOutput::Text(t))
                            if !t.is_empty() && t != marker =>
                        {
                            read = Some(Ok(t.chars().count()));
                        }
                        Ok(_) => std::thread::sleep(Duration::from_millis(200)),
                        Err(e) => read = Some(Err(e)),
                    }
                }
                out.push((
                    "clipboard.read from another app",
                    match read {
                        // The text itself is the person's: only its length is shown.
                        Some(Ok(chars)) => {
                            Outcome::Pass(format!("read {chars} characters copied elsewhere"))
                        }
                        Some(Err(e)) => Outcome::Fail(format!("{e:?}")),
                        None => Outcome::Fail("no other text was read within 15 s".into()),
                    },
                ));
            }
        }
        if p.backend().hotkey_problem().is_none() {
            let trigger = p.backend().stop_hotkey_trigger().unwrap_or_default();
            println!("selftest: press the stop hotkey ({trigger}) now (within 15 s)");
            let deadline = Instant::now() + Duration::from_secs(15);
            while Instant::now() < deadline && !pressed.load(std::sync::atomic::Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(50));
            }
            out.push((
                "stop hotkey",
                if pressed.load(std::sync::atomic::Ordering::SeqCst) {
                    Outcome::Pass("the press reached Dewee".into())
                } else {
                    Outcome::Fail("no press arrived within 15 s".into())
                },
            ));
        }
        // The lock state is read anew each time: locking now must refuse input.
        println!("selftest: lock the screen now (within 30 s), then unlock it");
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut locked = false;
        while Instant::now() < deadline && !locked {
            locked = p.preflight(&move_to) == Err(ProviderError::ScreenLocked);
            std::thread::sleep(Duration::from_millis(200));
        }
        out.push((
            "screen lock",
            if locked {
                Outcome::Pass("input refused as screen_locked while locked".into())
            } else {
                Outcome::Fail("input was never refused as screen_locked within 30 s".into())
            },
        ));
        out
    }

    pub fn main() -> ExitCode {
        if std::env::var_os(crate::common::BURN_ROLE).is_some() {
            crate::common::burn();
        }
        if let Ok(role) = std::env::var(CHILD_ROLE) {
            return child(&role);
        }
        if std::env::var("DEWEE_SELFTEST").as_deref() != Ok("1") {
            println!(
                "selftest: skipped: set DEWEE_SELFTEST=1 to drive this display (only windows \
                 the test opens itself)"
            );
            return ExitCode::SUCCESS;
        }
        let parity = std::env::var("DEWEE_SELFTEST_PARITY").as_deref() == Ok("1");
        let revoke = std::env::var("DEWEE_SELFTEST_REVOKE").as_deref() == Ok("1");
        let elements = std::env::var("DEWEE_SELFTEST_ELEMENTS").as_deref() == Ok("1");
        let picture = std::env::var("DEWEE_SELFTEST_PICTURE").as_deref() == Ok("1");
        let lanes = std::env::var("DEWEE_SELFTEST_LANES").as_deref() == Ok("1");
        let password = std::env::var("DEWEE_SELFTEST_PASSWORD").as_deref() == Ok("1");
        match SessionKind::from_env() {
            Some(SessionKind::X11) if password => return crate::password::run(),
            Some(SessionKind::X11) if lanes => return crate::lanes_linux::run(),
            Some(SessionKind::X11) if elements => return crate::elements::run(),
            Some(SessionKind::X11) if picture => return crate::window_picture::run(),
            Some(SessionKind::X11) if parity => return crate::parity::run(),
            Some(SessionKind::X11) if revoke => return crate::parity::run_revoke(),
            Some(SessionKind::X11) => {}
            Some(SessionKind::Wayland) => return report(&wayland_steps()),
            None => {
                println!("selftest: skipped: no graphical session (DISPLAY is not set)");
                return ExitCode::SUCCESS;
            }
        }
        let store = GrantStore::new();
        let lane = Arc::clone(store.device_lane());
        report(&steps(lane, store))
    }

    /// Prints one line per step; fails when any step failed.
    fn report(results: &[(&'static str, Outcome)]) -> ExitCode {
        let mut failed = false;
        for (name, outcome) in results {
            let (label, detail) = match outcome {
                Outcome::Pass(d) => ("PASS", d),
                Outcome::Skip(d) => ("SKIP", d),
                Outcome::Fail(d) => {
                    failed = true;
                    ("FAIL", d)
                }
            };
            println!("selftest: {label} {name}: {detail}");
        }
        if failed {
            ExitCode::FAILURE
        } else {
            ExitCode::SUCCESS
        }
    }
}
