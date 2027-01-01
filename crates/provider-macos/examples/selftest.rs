//! A physical self-test of the macOS provider, through the control session with a real grant
//! store, consent, grant and policy. It opens its own fixture window and drives only that
//! window: every command is granted on this process's own app and targets the fixture
//! window, so input goes to this process alone.
//!
//! Run it from Terminal on a Mac, after granting Terminal Screen Recording and
//! Accessibility (it never prompts for them):
//!
//! ```text
//! DEWEE_SELFTEST=1 cargo run -p dewee-provider-macos --features selftest --example selftest
//! ```
//!
//! Without `DEWEE_SELFTEST=1`, or on another OS, it records why it skipped and exits 0.
//! It exits 1 when a step fails and 2 when a permission is missing.
//!
//! `DEWEE_SELFTEST_REVOKE=1` as well measures how long after a grant's authority ends the
//! running action stops, through the whole broker with a fake Gateway
//! (`../provider-linux/examples/parity/revoke.rs`). It needs both permissions.
//!
//! `DEWEE_SELFTEST_LANES=1` as well runs background element actions on two applications at
//! once through the whole broker (`parity/lanes.rs`). It needs Accessibility, presses the
//! stop hotkey and replaces the clipboard's contents. The provider offers no lanes as it
//! ships; this run asks for two, to measure them.
//!
//! `DEWEE_SELFTEST_PARITY=1` as well runs the full parity steps of `parity/macos.rs`
//! instead: every action of the desktop table and the stop hotkey's latency, idle and under
//! load, on windows of child processes it starts. It presses the stop hotkey itself and
//! replaces the clipboard's contents, so run it only on a Mac set aside for testing.
//! A missing permission skips the steps that need it. `DEWEE_SELFTEST_REPORT` names a file
//! for the markdown report, `DEWEE_SELFTEST_TRIALS` sets the stop trials per scenario
//! (default 40), and `DEWEE_SELFTEST_OPEN_APP` names a bundle id for `apps.open`.

#[cfg(target_os = "macos")]
#[path = "../../provider-linux/examples/parity/common.rs"]
mod common;
#[cfg(target_os = "macos")]
#[path = "parity/macos.rs"]
mod parity;
#[cfg(target_os = "macos")]
#[path = "../../provider-linux/examples/parity/picture.rs"]
mod picture;
#[cfg(target_os = "macos")]
#[path = "../../provider-linux/examples/parity/revoke.rs"]
mod revoke;

#[cfg(not(target_os = "macos"))]
fn main() {
    println!(
        "selftest: skipped: it drives a macOS desktop, and this is {}",
        std::env::consts::OS
    );
}

#[cfg(target_os = "macos")]
fn main() -> std::process::ExitCode {
    macos::main()
}

#[cfg(target_os = "macos")]
mod macos {
    use dewee_desktop_control::{
        ActionOutput, AppId, Clock, ControlSession, Enablement, OsPoint, Request, RunError,
        WindowId,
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
    use dewee_provider_macos::mac::{
        own_app_id, run_until, FixtureWindow, StopHotkey, System, STOP_HOTKEY,
    };
    use dewee_provider_macos::{Backend, MacProvider, OwnProcesses};
    use objc2::MainThreadMarker;
    use serde_json::{json, Value};
    use std::process::ExitCode;
    use std::sync::mpsc;
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    /// What the self-test types into the fixture window.
    const TYPED: &str = "Dewee selftest: typed through the control session.\n\u{2713} done";
    const EPOCH: u64 = 3;
    const GRANT: &str = "selftest-grant";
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

    /// One step's outcome: passed, skipped with a reason, or failed.
    enum Outcome {
        Pass(String),
        Skip(String),
        Fail(String),
    }

    struct Ids {
        app: AppId,
        window: WindowId,
    }

    fn control(presence: Presence) -> Mode {
        Mode {
            access: Access::Control,
            presence,
        }
    }

    fn context(now: u64, target: &str) -> AuthorityContext {
        AuthorityContext {
            tenant_id: TenantId::new("selftest").expect("tenant id"),
            principal_id: PrincipalId::new("selftest-user").expect("principal id"),
            device_id: DeviceId::new("this-mac").expect("device id"),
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
        grant_in(
            Presence::Foreground,
            store,
            consents,
            id,
            actions,
            resource,
            now,
        )
    }

    /// [`grant`] with the grant's presence: background for element actions.
    pub(crate) fn grant_in(
        presence: Presence,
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
            device_id: DeviceId::new("this-mac").expect("device id"),
            agent_id: AgentId::new("selftest-agent").expect("agent id"),
            session_id: SessionId::new("selftest-session").expect("session id"),
            mode: control(presence),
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

    pub(crate) struct Runner<B: Backend = System> {
        pub(crate) session: ControlSession<MacProvider<B>>,
        pub(crate) store: GrantStore,
        pub(crate) policy: Policy,
        pub(crate) clock: Clock,
        pub(crate) resource: ResourceRef,
        pub(crate) target: String,
        /// The grant commands run under.
        pub(crate) grant: &'static str,
        /// The presence of the commands, as of their grant.
        pub(crate) presence: Presence,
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
                device_id: DeviceId::new("this-mac").expect("device id"),
                target_id: TargetId::new(self.target.as_str()).expect("target id"),
                grant_id: GrantId::new(self.grant).expect("grant id"),
                agent_id: AgentId::new("selftest-agent").expect("agent id"),
                session_id: SessionId::new("selftest-session").expect("session id"),
                mode: control(self.presence),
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

    /// What the provider sees when a step fails: whether the fixture window is listed and
    /// has keyboard focus, which window has it, and every window, any layer, under the
    /// point a pointer step aimed at. These tell an overlay, an app that did not come to
    /// the front and a window that is not listed apart.
    fn diagnose(r: &Runner, ids: &Ids, at: Option<OsPoint>) -> String {
        let provider = r.session.provider();
        let backend = provider.backend();
        let windows = backend.windows();
        let fixture = windows.iter().find(|w| w.id == ids.window);
        let focused = windows
            .iter()
            .find(|w| w.focused)
            .map(|w| format!("{} of {}", w.id, w.app));
        let mut text = format!(
            "fixture listed: {}, fixture focused: {}, focused window: {}",
            fixture.is_some(),
            fixture.is_some_and(|w| w.focused),
            focused.as_deref().unwrap_or("none")
        );
        if let Some(reason) = backend.last_refusal() {
            text.push_str(&format!(", last refusal: {reason}"));
        }
        if let Some(at) = at {
            let under: Vec<String> = backend
                .window_stack()
                .unwrap_or_default()
                .iter()
                .filter(|w| {
                    let b = w.bounds;
                    at.x >= b.x as f64
                        && at.y >= b.y as f64
                        && at.x < (b.x + i64::from(b.width)) as f64
                        && at.y < (b.y + i64::from(b.height)) as f64
                })
                .map(|w| {
                    let app = w.app.as_ref().map_or("unknown owner", |a| a.as_str());
                    format!("{} of {app} {:?}", w.id, w.bounds)
                })
                .collect();
            text.push_str(&format!(
                ", windows under ({:.0}, {:.0}), frontmost first: [{}]",
                at.x,
                at.y,
                under.join("; ")
            ));
        }
        text
    }

    pub(crate) fn describe(e: RunError) -> String {
        match e {
            RunError::Refused(code) => format!("refused: {}", code.as_str()),
            other => format!("{other:?}"),
        }
    }

    /// The steps, on a worker thread while the main thread runs the app.
    fn steps(
        ids: &Ids,
        mut store: GrantStore,
        lane: Arc<StopLane>,
    ) -> Vec<(&'static str, Outcome)> {
        let mut out = Vec::new();
        let clock = Clock::system();
        let resource = ResourceRef::new(format!("app:{}", ids.app)).expect("app resource");
        // The store hands out its consent window once.
        let granted = store
            .consent_window()
            .ok_or_else(|| "no consent window".to_owned())
            .and_then(|consents| {
                grant(
                    &mut store,
                    &consents,
                    GRANT,
                    ACTIONS,
                    &resource,
                    clock.now_ms(),
                )
            });
        if let Err(e) = granted {
            out.push(("grant", Outcome::Fail(e)));
            return out;
        }
        out.push((
            "grant",
            Outcome::Pass(format!("granted on {}", resource.as_str())),
        ));
        let system = match System::new() {
            Ok(s) => s,
            Err(e) => {
                out.push(("backend", Outcome::Fail(format!("{e}"))));
                return out;
            }
        };
        // The self-test drives a fixture window of its own process, and it is not the
        // broker: no Dewee window is on screen to protect.
        let provider = MacProvider::new(system)
            .own_processes(OwnProcesses::new(&[]))
            .interrupt_on(Arc::clone(&lane));
        let mut r = Runner {
            session: ControlSession::new(provider, ON),
            store,
            policy: policy(),
            clock,
            resource,
            target: format!("window:{}", ids.window),
            grant: GRANT,
            presence: Presence::Foreground,
            sent: 0,
        };
        // The start of the input watch counts as the person's input, and the first input
        // is refused `busy` until they have been still for a second.
        std::thread::sleep(Duration::from_millis(1_100));
        let window = ids.window.as_str();

        let focus = r.run("windows.focus", json!({ "window_id": window }));
        out.push((
            "windows.focus",
            match focus {
                Ok(_) => Outcome::Pass("fixture window raised".into()),
                Err(e) => Outcome::Fail(format!("{}; {}", describe(e), diagnose(&r, ids, None))),
            },
        ));

        let capture = r.run(
            "screen.capture",
            json!({ "target": "window", "window_id": window }),
        );
        let capture = match capture {
            Ok(ActionOutput::Capture { capture_id, frame }) => {
                let t = &frame.transform;
                let (w, h) = (t.width, t.height);
                // The middle of the image, in global points.
                let at = OsPoint {
                    x: t.origin_x + f64::from(w / 2) / t.scale,
                    y: t.origin_y + f64::from(h / 2) / t.scale,
                };
                out.push((
                    "screen.capture",
                    Outcome::Pass(format!(
                        "{w}x{h} {:?}, {} bytes",
                        frame.format,
                        frame.data.len()
                    )),
                ));
                Some((capture_id, w, h, at))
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

        if let Some((capture_id, w, h, at)) = capture {
            let click = r.run(
                "pointer.click",
                json!({
                    "capture_id": capture_id.as_str(),
                    "x": w / 2,
                    "y": h / 2,
                    "button": "left",
                    "count": 1
                }),
            );
            out.push((
                "pointer.click",
                match click {
                    Ok(_) => Outcome::Pass("clicked the middle of the fixture window".into()),
                    Err(e) => {
                        Outcome::Fail(format!("{}; {}", describe(e), diagnose(&r, ids, Some(at))))
                    }
                },
            ));
        } else {
            out.push((
                "pointer.click",
                Outcome::Skip("no capture to click in".into()),
            ));
        }

        let typed = r.run("keyboard.type", json!({ "text": TYPED }));
        out.push((
            "keyboard.type",
            match typed {
                Ok(_) => Outcome::Pass("typed; the main thread checks the text".into()),
                Err(e) => Outcome::Fail(format!("{}; {}", describe(e), diagnose(&r, ids, None))),
            },
        ));

        println!("selftest: press {STOP_HOTKEY} within 10 seconds to test the stop hotkey");
        let started = Instant::now();
        let waited = r.run("observe.wait", json!({ "ms": 10_000 }));
        let stopped = lane.state() != LaneState::Running;
        let outcome = if !stopped {
            Outcome::Skip(format!("{STOP_HOTKEY} was not pressed within 10 seconds"))
        } else {
            let early = started.elapsed() < Duration::from_millis(9_500);
            let after = r.run("keyboard.type", json!({ "text": "after stop" }));
            match (waited.is_ok() || early, after) {
                (true, Err(RunError::Refused(FailureCode::Stopped))) => Outcome::Pass(format!(
                    "the wait ended after {} ms and the next command was refused as stopped",
                    started.elapsed().as_millis()
                )),
                (_, after) => Outcome::Fail(format!(
                    "after the hotkey: wait {waited:?}, next command {:?}",
                    after.map_err(describe)
                )),
            }
        };
        out.push(("stop hotkey", outcome));
        out
    }

    pub fn main() -> ExitCode {
        if std::env::var_os(crate::common::BURN_ROLE).is_some() {
            crate::common::burn();
        }
        if let Ok(kind) = std::env::var(crate::parity::FIXTURE_ROLE) {
            return crate::parity::fixture(&kind);
        }
        if std::env::var("DEWEE_SELFTEST").as_deref() != Ok("1") {
            println!(
                "selftest: skipped: set DEWEE_SELFTEST=1 to drive this Mac's desktop (only a \
                 window the test opens itself)"
            );
            return ExitCode::SUCCESS;
        }
        let Some(main) = MainThreadMarker::new() else {
            eprintln!("selftest: must start on the main thread");
            return ExitCode::FAILURE;
        };
        if std::env::var("DEWEE_SELFTEST_PARITY").as_deref() == Ok("1") {
            return crate::parity::run(main);
        }
        if std::env::var("DEWEE_SELFTEST_REVOKE").as_deref() == Ok("1") {
            return crate::parity::run_revoke(main);
        }
        if std::env::var("DEWEE_SELFTEST_LANES").as_deref() == Ok("1") {
            return crate::parity::lanes::run(main);
        }
        let fixture = FixtureWindow::open(main, "Dewee selftest fixture");
        // Let the window server show the window before it is listed.
        let shown = Instant::now();
        run_until(main, || shown.elapsed() > Duration::from_millis(500));
        let (Some(window), Some(app)) = (fixture.id(), own_app_id()) else {
            eprintln!("selftest: the fixture window or this app has no id");
            return ExitCode::FAILURE;
        };
        println!("selftest: fixture window {window} of app {app}");

        let store = GrantStore::new();
        let lane = Arc::clone(store.device_lane());
        let hotkey_lane = Arc::clone(&lane);
        let hotkey = match StopHotkey::register(main, move || hotkey_lane.stop()) {
            Ok(h) => h,
            Err(e) => {
                eprintln!("selftest: {e}");
                return ExitCode::FAILURE;
            }
        };

        let (tx, rx) = mpsc::channel();
        let ids = Ids { app, window };
        let worker = std::thread::spawn(move || {
            let _ = tx.send(steps(&ids, store, lane));
        });
        let mut results = None;
        run_until(main, || match rx.try_recv() {
            Ok(r) => {
                results = Some(r);
                true
            }
            Err(mpsc::TryRecvError::Empty) => false,
            Err(mpsc::TryRecvError::Disconnected) => true,
        });
        let _ = worker.join();
        drop(hotkey);
        let Some(mut results) = results else {
            eprintln!("selftest: the worker ended without a result");
            return ExitCode::FAILURE;
        };

        let text = fixture.text();
        let typed_ok = results
            .iter()
            .any(|(name, o)| *name == "keyboard.type" && matches!(o, Outcome::Pass(_)));
        if typed_ok {
            let check = if text == TYPED {
                Outcome::Pass("the fixture holds exactly the typed text".into())
            } else {
                Outcome::Fail(format!("the fixture holds {text:?}, expected {TYPED:?}"))
            };
            results.push(("typed text", check));
        }
        drop(fixture);

        let mut failed = false;
        let mut missing_permission = false;
        for (name, outcome) in &results {
            let (label, detail) = match outcome {
                Outcome::Pass(d) => ("PASS", d),
                Outcome::Skip(d) => ("SKIP", d),
                Outcome::Fail(d) => {
                    failed = true;
                    missing_permission |= d.contains("os_permission_missing");
                    ("FAIL", d)
                }
            };
            println!("selftest: {label} {name}: {detail} [physical]");
        }
        if missing_permission {
            eprintln!(
                "selftest: grant Terminal Screen Recording and Accessibility in System Settings > \
                 Privacy & Security, then run again"
            );
            return ExitCode::from(2);
        }
        if failed {
            ExitCode::FAILURE
        } else {
            ExitCode::SUCCESS
        }
    }
}
