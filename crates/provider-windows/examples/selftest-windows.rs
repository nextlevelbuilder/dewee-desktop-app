//! A self-test of the Windows provider on a real Windows desktop, through the control session
//! with a real grant store, consent, grant and policy. It opens its own window, with a text
//! field and a password field, and drives that window; it also captures the screen, opens
//! Notepad, and opens a page of its own in Edge with a throwaway profile, closing both again.
//!
//! Its background steps work on a second application, a copy of itself with its own window,
//! and on Character Map, behind the first window.
//!
//! Its kill-path steps run a copy of itself that holds a key and a mouse button down, kill
//! it outright and through a job, and see its guard release them.
//!
//! With `DEWEE_SELFTEST_STOP_LATENCY=1` it instead measures the time from the stop to no
//! more input, idle and with the processors busy (`selftest/latency.rs`), and fails when the
//! 95th percentile is over 250 ms. `DEWEE_SELFTEST_TRIALS` sets the trials of each case and
//! `DEWEE_SELFTEST_REPORT` a file for the table.
//!
//! With `DEWEE_SELFTEST_LANES=1` it instead runs background element actions on two
//! applications at once through the broker (`selftest/lanes.rs`), with its own window standing
//! for the person, and writes the report to `DEWEE_SELFTEST_REPORT` when set.
//!
//! It takes over the mouse, keyboard and clipboard while it runs, so leave them alone:
//!
//! ```text
//! set DEWEE_SELFTEST=1
//! cargo run -p dewee-provider-windows --features selftest --example selftest-windows
//! ```
//!
//! The steps that need the person (their mouse or keyboard taking over, the stop hotkey)
//! send that input themselves, without the backend's mark. `DEWEE_SELFTEST_OUT=<folder>`
//! keeps the image of its own window, never that of the screen. Without `DEWEE_SELFTEST=1`, or on another OS, it records why
//! it skipped and exits 0. It exits 1 when a step fails.

#[cfg(not(windows))]
fn main() {
    println!(
        "selftest: skipped: it drives a Windows desktop, and this is {}",
        std::env::consts::OS
    );
}

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    selftest::main()
}

#[cfg(windows)]
mod selftest {
    use dewee_desktop_control::{
        ActionOutput, AppId, Clock, ControlSession, Enablement, Frame, OsPoint, Request, RunError,
        WindowId, WindowInfo,
    };
    use dewee_device_broker::{
        AuthorityContext, ConsentScope, ConsentWindow, GovernanceMode, Grant, GrantStore, Policy,
        PolicyLayer, Resolved, Risk, StopLane, TargetState,
    };
    use dewee_device_protocol::{
        Access, ActionName, AgentId, CommandEnvelope, CommandId, DeviceId, FailureCode, GrantId,
        Mode, Presence, PrincipalId, ResourceRef, SessionId, TargetId, TenantId, TraceId,
        PROTOCOL_VERSION,
    };
    use dewee_provider_windows::win::{
        act_as_person, close_window, desktop_sample, key_is_down, run_background_fixture,
        run_until, wait_idle, FixtureWindow, PadCounts, StopHotkey, System, STOP_HOTKEY,
    };
    use dewee_provider_windows::{Backend, InputEvent, OwnProcesses, WinProvider};
    use serde_json::{json, Value};
    use std::collections::HashSet;
    use std::path::PathBuf;
    use std::process::ExitCode;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc, Mutex, PoisonError};
    use std::time::{Duration, Instant};

    #[path = "background.rs"]
    mod background;
    #[path = "../../../provider-linux/examples/parity/common.rs"]
    mod common;
    #[path = "kill_path.rs"]
    mod kill_path;
    #[path = "lanes.rs"]
    mod lanes;
    #[path = "latency.rs"]
    mod latency;
    // Only its broker and fake Gateway are used here, by the lanes run.
    #[path = "picture.rs"]
    mod picture;
    #[allow(dead_code)]
    #[path = "../../../provider-linux/examples/parity/revoke.rs"]
    mod revoke;

    const EPOCH: u64 = 3;
    const DEVICE: &str = "this-pc";
    const ON: Enablement = Enablement {
        staging_build: true,
        server_switch_on: true,
        device_consent: true,
    };

    /// Precomposed and decomposed Vietnamese, a character outside the Basic Multilingual
    /// Plane, a tab and line breaks.
    const TYPED: &str = "Tiếng Việt: Đặng Thị Hồng, phở bò.\n\
                         NFD: Vie\u{302}\u{323}t Nam\tcột 🎉\n\
                         \u{2713} done";

    /// Japanese, Chinese in both scripts, Korean, an ideograph outside the Basic
    /// Multilingual Plane, and full- and half-width forms: more than one input event's worth.
    const CJK: &str = "日本語の入力テストです。中文输入测试与繁體中文測試。\
                       한국어 입력 시험 𠮷野家 ＡＢＣ１２３ ｶﾀｶﾅ";

    const F13: u16 = 0x7C;
    const SHIFT: u16 = 0xA0;
    const CONTROL: u16 = 0xA2;
    const ALT: u16 = 0xA4;
    const PERIOD: u16 = 0xBE;

    type Step = Result<String, String>;

    enum Outcome {
        Pass(String),
        Skip(String),
        Fail(String),
    }

    fn check(ok: bool, pass: impl Into<String>, fail: impl Into<String>) -> Step {
        if ok {
            Ok(pass.into())
        } else {
            Err(fail.into())
        }
    }

    fn describe(e: RunError) -> String {
        match e {
            RunError::Refused(code) => format!("refused: {}", code.as_str()),
            other => format!("{other:?}"),
        }
    }

    fn control() -> Mode {
        Mode {
            access: Access::Control,
            presence: Presence::Foreground,
        }
    }

    /// Waits, at most ten seconds, for what input should have brought about.
    fn eventually(mut done: impl FnMut() -> bool) -> bool {
        let started = Instant::now();
        loop {
            if done() {
                return true;
            }
            if started.elapsed() > Duration::from_secs(10) {
                return false;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    fn to_outcome(step: Step) -> Outcome {
        match step {
            Ok(d) => Outcome::Pass(d),
            Err(d) => Outcome::Fail(d),
        }
    }

    /// The scope of a grant for background actions on one application.
    fn scope_of(grant: &'static str, app: &str) -> Result<Scope, String> {
        let resource = format!("app:{app}");
        Ok(Scope {
            grant,
            target: resource.clone(),
            resource: ResourceRef::new(resource).map_err(|e| format!("{e:?}"))?,
            mode: Mode {
                access: Access::Control,
                presence: Presence::Background,
            },
        })
    }

    fn context(now: u64, target: &str) -> AuthorityContext {
        AuthorityContext {
            tenant_id: TenantId::new("selftest").expect("tenant id"),
            principal_id: PrincipalId::new("selftest-user").expect("principal id"),
            device_id: DeviceId::new(DEVICE).expect("device id"),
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

    fn policy() -> Policy {
        Policy {
            epoch: EPOCH,
            layers: vec![PolicyLayer {
                mode: Some(GovernanceMode::Session),
                ..Default::default()
            }],
        }
    }

    /// Where a command goes: the grant it uses and the target it names.
    #[derive(Clone)]
    struct Scope {
        grant: &'static str,
        resource: ResourceRef,
        target: String,
        mode: Mode,
    }

    struct Runner {
        session: ControlSession<WinProvider<System>>,
        store: GrantStore,
        policy: Policy,
        clock: Clock,
        fixture: FixtureWindow,
        window: WindowId,
        /// The fixture window, granted through this process's app.
        app: Scope,
        /// The clipboard, on a grant of its own.
        clipboard: Scope,
        /// The whole computer.
        desktop: Scope,
        sent: u32,
    }

    /// Mints a consent through the store's consent window and accepts the grant with it,
    /// as the host does after the person approves in the native UI.
    fn grant(
        store: &mut GrantStore,
        window: &ConsentWindow,
        scope: &Scope,
        actions: &[&str],
        now: u64,
    ) -> Result<(), String> {
        let grant = Grant {
            grant_id: GrantId::new(scope.grant).expect("grant id"),
            tenant_id: TenantId::new("selftest").expect("tenant id"),
            principal_id: PrincipalId::new("selftest-user").expect("principal id"),
            device_id: DeviceId::new(DEVICE).expect("device id"),
            agent_id: AgentId::new("selftest-agent").expect("agent id"),
            session_id: SessionId::new("selftest-session").expect("session id"),
            mode: scope.mode,
            resource: scope.resource.clone(),
            actions: actions
                .iter()
                .map(|a| ActionName::new(*a).expect("action name"))
                .collect(),
            issued_at_ms: now,
            expires_at_ms: now + 10 * 60_000,
            policy_epoch: EPOCH,
            lease_generation: 0,
        };
        let consent_scope = ConsentScope {
            agent: grant.agent_id.clone(),
            session: grant.session_id.clone(),
            resource: grant.resource.clone(),
            mode: grant.mode,
            actions: grant.actions.clone(),
            max_ttl_ms: grant.expires_at_ms - grant.issued_at_ms,
        };
        let consent = store
            .mint_consent(window, consent_scope, now)
            .map_err(|e| format!("consent refused: {e:?}"))?;
        store
            .insert(grant, consent.as_str(), &context(now, "screen"))
            .map_err(|e| format!("grant refused: {e:?}"))
    }

    impl Runner {
        /// A session over `system` with grants for the fixture window, its clipboard, the
        /// desktop and the background applications, and the stop hotkey, which calls
        /// `on_stop` with the device lane.
        fn open(
            fixture: FixtureWindow,
            system: System,
            on_stop: impl Fn(&StopLane) + Send + 'static,
        ) -> Result<(Self, StopHotkey), String> {
            let listed = system
                .windows()
                .into_iter()
                .find(|w| w.id.as_str().starts_with(&format!("{}-", fixture.handle())))
                .ok_or("windows.list does not show the fixture window")?;

            let scope = |grant: &'static str, resource: String, target: String| {
                Ok::<_, String>(Scope {
                    grant,
                    resource: ResourceRef::new(resource).map_err(|e| format!("{e:?}"))?,
                    target,
                    mode: control(),
                })
            };
            let window_target = format!("window:{}", listed.id);
            let app = scope(
                "selftest-app",
                format!("app:{}", listed.app),
                window_target.clone(),
            )?;
            let clipboard = Scope {
                grant: "selftest-clipboard",
                ..app.clone()
            };
            let desktop = scope(
                "selftest-desktop",
                format!("desktop:{DEVICE}"),
                "screen".into(),
            )?;

            let clock = Clock::system();
            let mut store = GrantStore::new();
            let now = clock.now_ms();
            // The store hands out its consent window once.
            let consents = store.consent_window().ok_or("no consent window")?;
            grant(
                &mut store,
                &consents,
                &app,
                &[
                    "windows.focus",
                    "screen.capture",
                    "pointer.click",
                    "pointer.move",
                    "pointer.drag",
                    "pointer.scroll",
                    "keyboard.type",
                    "keyboard.key",
                    "observe.wait",
                ],
                now,
            )?;
            grant(
                &mut store,
                &consents,
                &clipboard,
                &["clipboard.read", "clipboard.write"],
                now,
            )?;
            grant(
                &mut store,
                &consents,
                &desktop,
                &[
                    "screen.capture",
                    "apps.open",
                    "apps.focus",
                    "windows.focus",
                    "keyboard.type",
                ],
                now,
            )?;

            for (grant_id, app) in [
                ("selftest-background", background::APP),
                ("selftest-charmap", "charmap.exe"),
                ("selftest-edge", "msedge.exe"),
            ] {
                grant(
                    &mut store,
                    &consents,
                    &scope_of(grant_id, app)?,
                    &[
                        "elements.find",
                        "elements.read",
                        "elements.press",
                        "elements.set_value",
                    ],
                    now,
                )?;
            }
            grant(
                &mut store,
                &consents,
                &scope_of("selftest-picture", background::APP)?,
                &["elements.capture"],
                now,
            )?;

            let lane = Arc::clone(store.device_lane());
            let stop = Arc::clone(&lane);
            let hotkey = system
                .register_stop_hotkey(move || on_stop(&stop))
                .map_err(|e| e.to_string())?;
            // The self-test drives a window of its own process, and it is not the broker: no
            // Dewee window is on screen to protect.
            let provider = WinProvider::new(system)
                .own_processes(OwnProcesses::new(&[]))
                .interrupt_on(lane);
            let runner = Runner {
                session: ControlSession::new(provider, ON),
                store,
                policy: policy(),
                clock,
                fixture,
                window: listed.id,
                app,
                clipboard,
                desktop,
                sent: 0,
            };
            Ok((runner, hotkey))
        }

        fn send(
            &mut self,
            scope: &Scope,
            action: &str,
            args: Value,
        ) -> Result<ActionOutput, RunError> {
            self.sent += 1;
            let now = self.clock.now_ms();
            let Value::Object(args) = args else {
                unreachable!("args are objects")
            };
            // An element action names the window it works in as its target.
            let target = match args.get("window_id").and_then(Value::as_str) {
                Some(w) if scope.mode.presence == Presence::Background => format!("window:{w}"),
                _ => scope.target.clone(),
            };
            let cmd = CommandEnvelope {
                v: PROTOCOL_VERSION,
                command_id: CommandId::new(format!("selftest-{}", self.sent)).expect("command id"),
                trace_id: TraceId::new("selftest").expect("trace id"),
                tenant_id: TenantId::new("selftest").expect("tenant id"),
                principal_id: PrincipalId::new("selftest-user").expect("principal id"),
                device_id: DeviceId::new(DEVICE).expect("device id"),
                target_id: TargetId::new(target.as_str()).expect("target id"),
                grant_id: GrantId::new(scope.grant).expect("grant id"),
                agent_id: AgentId::new("selftest-agent").expect("agent id"),
                session_id: SessionId::new("selftest-session").expect("session id"),
                mode: scope.mode,
                resource: scope.resource.clone(),
                action: ActionName::new(action).expect("action name"),
                args,
                policy_epoch: EPOCH,
                lease_generation: 0,
                issued_at_ms: now,
                deadline_ms: now + 30_000,
                approval: None,
            };
            let received = self.clock.receive();
            let ctx = context(received.at_ms(), &target);
            self.session.run(Request {
                cmd: &cmd,
                received: &received,
                ctx: &ctx,
                store: &self.store,
                policy: &self.policy,
                approval: None,
                gateway_risk: Risk::Low,
                within_session_grant: true,
                takeover_promised: true,
            })
        }

        /// A command on the fixture window.
        fn run(&mut self, action: &str, args: Value) -> Result<ActionOutput, RunError> {
            let scope = self.app.clone();
            self.send(&scope, action, args)
        }

        fn capture(&mut self, scope: &Scope, args: Value) -> Result<(String, Frame), String> {
            match self.send(scope, "screen.capture", args) {
                Ok(ActionOutput::Capture { capture_id, frame }) => {
                    Ok((capture_id.as_str().to_owned(), frame))
                }
                Ok(other) => Err(format!("unexpected {other:?}")),
                Err(e) => Err(describe(e)),
            }
        }

        /// A fresh capture of the fixture window and the image pixel showing each of the OS
        /// points.
        fn aim(&mut self, points: &[OsPoint]) -> Result<(String, Vec<(i64, i64)>), String> {
            let scope = self.app.clone();
            let window = self.window.as_str().to_owned();
            let (id, frame) =
                self.capture(&scope, json!({ "target": "window", "window_id": window }))?;
            let t = &frame.transform;
            let pixels = points
                .iter()
                .map(|p| {
                    (
                        ((p.x - t.origin_x) * t.scale) as i64,
                        ((p.y - t.origin_y) * t.scale) as i64,
                    )
                })
                .collect();
            Ok((id, pixels))
        }

        fn click(&mut self, at: OsPoint) -> Result<(), String> {
            let (id, pixels) = self.aim(&[at])?;
            let (x, y) = pixels[0];
            self.run(
                "pointer.click",
                json!({ "capture_id": id, "x": x, "y": y, "button": "left", "count": 1 }),
            )
            .map(|_| ())
            .map_err(describe)
        }

        fn type_text(&mut self, text: &str) -> Result<(), RunError> {
            self.run("keyboard.type", json!({ "text": text }))
                .map(|_| ())
        }

        /// The fixture window's thread takes a moment to act on input. A read of its text is
        /// answered ahead of input still queued, so this waits until nothing is.
        fn settle() {
            std::thread::sleep(Duration::from_millis(250));
            wait_idle();
        }

        /// After a takeover: the person hands control back.
        fn resume(&mut self) {
            self.store.device_lane().resume();
            self.session.hand_over();
            std::thread::sleep(Duration::from_millis(1_100));
        }

        fn focus(&mut self) -> Step {
            let window = self.window.as_str().to_owned();
            self.run("windows.focus", json!({ "window_id": window }))
                .map_err(describe)?;
            Ok("the fixture window has focus".into())
        }

        fn capture_window(&mut self) -> Step {
            let scope = self.app.clone();
            let window = self.window.as_str().to_owned();
            let (_, frame) = self.capture(
                &scope,
                json!({ "target": "window", "window_id": window, "format": "png" }),
            )?;
            picture(Some("window"), &frame)
        }

        fn capture_screen(&mut self) -> Step {
            let scope = self.desktop.clone();
            let (_, frame) = self.capture(
                &scope,
                json!({ "target": "screen", "max_width": 1280, "format": "png" }),
            )?;
            // Not kept: it shows whatever else is on the screen.
            picture(None, &frame)
        }

        fn typing(&mut self) -> Step {
            let at = self.fixture.text_center().ok_or("no text field")?;
            self.click(at)?;
            self.fixture.set_text("");
            self.type_text(TYPED).map_err(describe)?;
            Self::settle();
            let expected = TYPED.replace('\n', "\r\n");
            let fixture = self.fixture;
            eventually(|| fixture.text() == expected);
            let text = fixture.text();
            check(
                text == expected,
                format!(
                    "the field holds exactly the {} typed characters",
                    TYPED.chars().count()
                ),
                format!("the field holds {text:?}, expected {expected:?}"),
            )
        }

        fn key_combo(&mut self) -> Step {
            self.run("keyboard.key", json!({ "keys": ["shift", "home"] }))
                .map_err(describe)?;
            Self::settle();
            let fixture = self.fixture;
            eventually(|| {
                let (start, end) = fixture.selection();
                end.saturating_sub(start) == 6 && !key_is_down(SHIFT)
            });
            let (start, end) = self.fixture.selection();
            check(
                end.saturating_sub(start) == 6 && !key_is_down(SHIFT),
                "Shift+Home selected the last line and left Shift up",
                format!(
                    "selection {start}..{end}, Shift down: {}",
                    key_is_down(SHIFT)
                ),
            )
        }

        fn cjk(&mut self) -> Step {
            let at = self.fixture.text_center().ok_or("no text field")?;
            self.click(at)?;
            self.fixture.set_text("");
            self.type_text(CJK).map_err(describe)?;
            Self::settle();
            let fixture = self.fixture;
            eventually(|| fixture.text() == CJK);
            let text = fixture.text();
            check(
                text == CJK,
                format!(
                    "the field holds exactly the {} typed characters",
                    CJK.chars().count()
                ),
                format!("the field holds {text:?}, expected {CJK:?}"),
            )
        }

        /// Clicks the middle of the pad and returns what it saw.
        fn click_pad(&mut self, button: &str, count: u8) -> Result<PadCounts, String> {
            let at = self.fixture.pad_center().ok_or("no pad")?;
            let (id, p) = self.aim(&[at])?;
            self.fixture.clear_pad();
            self.run(
                "pointer.click",
                json!({ "capture_id": id, "x": p[0].0, "y": p[0].1, "button": button,
                        "count": count }),
            )
            .map_err(describe)?;
            Self::settle();
            let fixture = self.fixture;
            eventually(|| {
                let pad = fixture.pad();
                pad.left_up + pad.right_up + pad.middle_up >= u32::from(count)
            });
            Ok(fixture.pad())
        }

        /// The pad saw exactly `want` of the buttons, wherever the pointer moved.
        fn pad_saw(saw: PadCounts, want: PadCounts, what: &str) -> Step {
            let want = PadCounts {
                last_move: saw.last_move,
                ..want
            };
            check(
                saw == want,
                format!("the target saw {what} and no other button"),
                format!("the target saw {saw:?}, expected {want:?}"),
            )
        }

        fn right_click(&mut self) -> Step {
            let want = PadCounts {
                right_down: 1,
                right_up: 1,
                ..PadCounts::default()
            };
            Self::pad_saw(self.click_pad("right", 1)?, want, "one right click")
        }

        fn middle_click(&mut self) -> Step {
            let want = PadCounts {
                middle_down: 1,
                middle_up: 1,
                ..PadCounts::default()
            };
            Self::pad_saw(self.click_pad("middle", 1)?, want, "one middle click")
        }

        fn double_click(&mut self) -> Step {
            // Windows tells the second press of a double-click apart from a first one.
            let want = PadCounts {
                left_down: 1,
                left_up: 2,
                left_double: 1,
                ..PadCounts::default()
            };
            Self::pad_saw(self.click_pad("left", 2)?, want, "one double-click")
        }

        fn pointer_move(&mut self) -> Step {
            let center = self.fixture.pad_center().ok_or("no pad")?;
            let at = OsPoint {
                x: center.x.round() + 120.0,
                y: center.y.round() + 20.0,
            };
            let (id, p) = self.aim(&[at])?;
            self.fixture.clear_pad();
            self.run(
                "pointer.move",
                json!({ "capture_id": id, "x": p[0].0, "y": p[0].1 }),
            )
            .map_err(describe)?;
            Self::settle();
            let fixture = self.fixture;
            let want = fixture.in_pad(at).ok_or("no pad")?;
            let near = |(x, y): (i32, i32), (to_x, to_y): (i32, i32)| {
                (x - to_x).abs() <= 1 && (y - to_y).abs() <= 1
            };
            eventually(|| near(fixture.pad().last_move, want));
            let pad = fixture.pad();
            let cursor = desktop_sample().cursor;
            let clicked = pad.left_down + pad.right_down + pad.middle_down;
            check(
                near(cursor, (at.x as i32, at.y as i32))
                    && near(pad.last_move, want)
                    && clicked == 0,
                format!("the pointer is at {cursor:?}, the target saw it move there, unclicked"),
                format!("the pointer is at {cursor:?}, expected {at:?}; the target saw {pad:?}"),
            )
        }

        fn drag(&mut self) -> Step {
            self.fixture.set_text("drag to select part of this line");
            Self::settle();
            let origin = self.fixture.text_origin().ok_or("no text field")?;
            let at = |dx: f64| OsPoint {
                x: origin.x + dx,
                y: origin.y + 9.0,
            };
            let (id, p) = self.aim(&[at(4.0), at(160.0)])?;
            self.run(
                "pointer.drag",
                json!({
                    "capture_id": id,
                    "from": { "x": p[0].0, "y": p[0].1 },
                    "to": { "x": p[1].0, "y": p[1].1 },
                    "button": "left"
                }),
            )
            .map_err(describe)?;
            Self::settle();
            let fixture = self.fixture;
            eventually(|| {
                let (start, end) = fixture.selection();
                end > start
            });
            let (start, end) = self.fixture.selection();
            check(
                end > start,
                format!("the drag selected characters {start}..{end}"),
                format!("nothing was selected ({start}..{end})"),
            )
        }

        fn scroll(&mut self) -> Step {
            let lines: Vec<String> = (1..=100).map(|n| format!("line {n}")).collect();
            self.fixture.set_text(&lines.join("\r\n"));
            Self::settle();
            let at = self.fixture.text_center().ok_or("no text field")?;
            let (id, p) = self.aim(&[at])?;
            let before = self.fixture.first_visible_line();
            self.run(
                "pointer.scroll",
                json!({ "capture_id": id, "x": p[0].0, "y": p[0].1, "dx": 0, "dy": 3 }),
            )
            .map_err(describe)?;
            Self::settle();
            let fixture = self.fixture;
            eventually(|| fixture.first_visible_line() > before);
            let after = fixture.first_visible_line();
            check(
                after > before,
                format!("scrolling down moved the first shown line from {before} to {after}"),
                format!("the first shown line stayed {before} -> {after}"),
            )
        }

        fn clipboard(&mut self) -> Step {
            let text = "clipboard: Nguyễn Huệ \u{1F34A}\r\nsecond line";
            let scope = self.clipboard.clone();
            self.send(&scope, "clipboard.write", json!({ "text": text }))
                .map_err(describe)?;
            match self.send(&scope, "clipboard.read", json!({})) {
                Ok(ActionOutput::Text(read)) => check(
                    read == text,
                    "read back exactly what was written",
                    format!("read {read:?}, wrote {text:?}"),
                ),
                other => Err(format!("{:?}", other.map_err(describe))),
            }
        }

        fn password(&mut self) -> Step {
            let at = self.fixture.password_center().ok_or("no password field")?;
            self.click(at)?;
            Self::settle();
            let result = self.type_text("secret");
            Self::settle();
            let held = self.fixture.password();
            let refused = matches!(result, Err(RunError::Refused(FailureCode::SecureInput)));
            let back = self.fixture.text_center().ok_or("no text field")?;
            self.click(back)?;
            check(
                refused && held.is_empty(),
                "typing was refused as secure_input and the field stayed empty",
                format!(
                    "result {:?}, the field holds {} characters",
                    result.map_err(describe),
                    held.len()
                ),
            )
        }

        fn takeover(&mut self) -> Step {
            self.fixture.set_text("");
            self.type_text("before ").map_err(describe)?;
            std::thread::sleep(Duration::from_millis(100));
            let at = self.fixture.text_center().ok_or("no text field")?;
            act_as_person(&InputEvent::MouseMove {
                at: OsPoint {
                    x: at.x + 5.0,
                    y: at.y + 5.0,
                },
            })
            .map_err(|e| format!("{e:?}"))?;
            std::thread::sleep(Duration::from_millis(100));
            let result = self.type_text("after");
            Self::settle();
            let text = self.fixture.text();
            let taken = matches!(result, Err(RunError::Refused(FailureCode::TakenOver)));
            self.resume();
            check(
                taken && text == "before ",
                "the next input was refused as taken_over and nothing was typed",
                format!(
                    "result {:?}, the field holds {text:?}",
                    result.map_err(describe)
                ),
            )
        }

        fn takeover_while_typing(&mut self) -> Step {
            self.fixture.set_text("");
            let long = "abcdefghi ".repeat(300);
            let fixture = self.fixture;
            let at = fixture.text_center().ok_or("no text field")?;
            let person = std::thread::spawn(move || {
                let started = Instant::now();
                while fixture.text().len() < 40 && started.elapsed() < Duration::from_secs(10) {
                    std::thread::sleep(Duration::from_millis(2));
                }
                act_as_person(&InputEvent::MouseMove {
                    at: OsPoint {
                        x: at.x - 5.0,
                        y: at.y - 5.0,
                    },
                })
            });
            let result = self.type_text(&long);
            person
                .join()
                .map_err(|_| "the person thread failed")?
                .map_err(|e| format!("{e:?}"))?;
            Self::settle();
            let typed = self.fixture.text().len();
            let unknown = matches!(result, Err(RunError::OutcomeUnknown));
            self.resume();
            check(
                unknown && typed < long.len(),
                format!(
                    "typing stopped after {typed} of {} characters, as an unknown outcome",
                    long.len()
                ),
                format!(
                    "result {:?}, {typed} characters typed",
                    result.map_err(describe)
                ),
            )
        }

        fn open_app(&mut self) -> Step {
            let app = AppId::new("notepad.exe").map_err(|e| format!("{e:?}"))?;
            let notepads = |r: &Runner| -> Vec<u32> {
                r.session
                    .provider()
                    .backend()
                    .windows()
                    .into_iter()
                    .filter(|w| w.app == app)
                    .filter_map(|w| w.id.as_str().split('-').next()?.parse().ok())
                    .collect()
            };
            let before: HashSet<u32> = notepads(self).into_iter().collect();
            let scope = self.desktop.clone();
            self.send(&scope, "apps.open", json!({ "app_id": app.as_str() }))
                .map_err(describe)?;
            let started = Instant::now();
            let mut open = notepads(self);
            while open.is_empty() && started.elapsed() < Duration::from_secs(15) {
                std::thread::sleep(Duration::from_millis(250));
                open = notepads(self);
            }
            std::thread::sleep(Duration::from_millis(500));
            let focus = self
                .send(&scope, "apps.focus", json!({ "app_id": app.as_str() }))
                .map_err(describe);
            // Only windows this step opened are closed.
            for handle in notepads(self).into_iter().filter(|h| !before.contains(h)) {
                close_window(handle);
            }
            std::thread::sleep(Duration::from_millis(1_000));
            check(
                !open.is_empty(),
                format!("opened notepad.exe; focusing it: {focus:?}"),
                "no notepad.exe window appeared within 15 seconds",
            )
        }

        /// Opens `html` in Edge, a real browser, whose accessibility tree is built only once
        /// something asks for it, focuses its window and runs `steps` on it.
        fn in_browser(&mut self, html: &str, steps: fn(&mut Self, &Scope) -> Step) -> Step {
            let edge = ["ProgramFiles(x86)", "ProgramFiles"]
                .into_iter()
                .filter_map(std::env::var_os)
                .map(|root| PathBuf::from(root).join("Microsoft/Edge/Application/msedge.exe"))
                .find(|path| path.is_file())
                .ok_or("Edge is not installed")?;
            let folder = std::env::temp_dir().join(format!(
                "dewee-selftest-{}-{}",
                std::process::id(),
                self.sent
            ));
            let page = folder.join("sign-in.html");
            std::fs::create_dir_all(&folder)
                .and_then(|()| std::fs::write(&page, html))
                .map_err(|e| format!("could not write the page: {e}"))?;
            let mut browser = std::process::Command::new(edge)
                .arg(format!(
                    "--user-data-dir={}",
                    folder.join("profile").display()
                ))
                .args([
                    "--no-first-run",
                    "--no-default-browser-check",
                    "--disable-sync",
                ])
                .arg(format!(
                    "--app=file:///{}",
                    page.display().to_string().replace('\\', "/")
                ))
                .spawn()
                .map_err(|e| format!("Edge did not start: {e}"))?;
            let step = self.on_page(steps);
            let _ = browser.kill();
            let _ = browser.wait();
            std::thread::sleep(Duration::from_millis(1_000));
            // Best effort: the browser may still hold files of its profile.
            let _ = std::fs::remove_dir_all(&folder);
            step
        }

        /// The page's window, whose title says how many characters each field holds.
        fn page(&self) -> Option<WindowInfo> {
            self.session
                .provider()
                .backend()
                .windows()
                .into_iter()
                .find(|w| w.title.starts_with("sign-in "))
        }

        fn on_page(&mut self, steps: fn(&mut Self, &Scope) -> Step) -> Step {
            let started = Instant::now();
            let mut window = self.page();
            while window.is_none() && started.elapsed() < Duration::from_secs(20) {
                std::thread::sleep(Duration::from_millis(250));
                window = self.page();
            }
            let window = window.ok_or("the page's window did not appear within 20 seconds")?;
            // Let the page load and focus its first field.
            std::thread::sleep(Duration::from_secs(2));
            let scope = Scope {
                target: format!("window:{}", window.id),
                ..self.desktop.clone()
            };
            self.send(
                &scope,
                "windows.focus",
                json!({ "window_id": window.id.as_str() }),
            )
            .map_err(describe)?;
            Self::settle();
            steps(self, &scope)
        }

        fn type_on(&mut self, scope: &Scope, text: &str) -> Result<(), RunError> {
            self.send(scope, "keyboard.type", json!({ "text": text }))
                .map(|_| ())
        }

        /// The password field has focus before anything was typed.
        fn password_has_focus(&mut self, scope: &Scope) -> Step {
            let result = self.type_on(scope, "secret");
            Self::settle();
            let title = self.page().ok_or("the page's window is gone")?.title;
            check(
                matches!(result, Err(RunError::Refused(FailureCode::SecureInput)))
                    && title.starts_with("sign-in password:0"),
                "typing was refused as secure_input and the field stayed empty",
                format!("title {title:?}, result {:?}", result.map_err(describe)),
            )
        }

        /// A user name, then Tab into the password field.
        fn tab_into_password(&mut self, scope: &Scope) -> Step {
            // Until a browser has described its page, typing is refused as if into a
            // password field, which is right and is what the first step on a page checks.
            // This step is about Tab, so it starts once the field with focus is known.
            let session = &self.session;
            if !eventually(|| session.provider().backend().password_focused() == Some(false)) {
                return Err("the browser never said that its first field takes no password".into());
            }
            let both = self.type_on(scope, "name\tsecret");
            Self::settle();
            let again = self.type_on(scope, "secret");
            Self::settle();
            let title = self.page().ok_or("the page's window is gone")?.title;
            let stopped = matches!(both, Err(RunError::OutcomeUnknown));
            let refused = matches!(again, Err(RunError::Refused(FailureCode::SecureInput)));
            check(
                stopped && refused && title.starts_with("sign-in name:4 password:0"),
                "the user name was typed, typing stopped at the password field after Tab, \
                 more typing was refused as secure_input and the field stayed empty",
                // What the provider is told of the field now tells a stale answer from
                // text that got there before the focus did.
                format!(
                    "title {title:?}, first {:?}, second {:?}, focus {:?}",
                    both.map_err(describe),
                    again.map_err(describe),
                    self.session.provider().backend().focus_report()
                ),
            )
        }

        /// Enter in a browser's text area is a new line and the focus stays, so the text
        /// after it is typed.
        fn lines_in_a_text_area(&mut self, scope: &Scope) -> Step {
            let session = &self.session;
            if !eventually(|| session.provider().backend().password_focused() == Some(false)) {
                return Err("the browser never said that its text area takes no password".into());
            }
            let typed = self.type_on(scope, "one\ntwo\nthree");
            Self::settle();
            let title = self.page().ok_or("the page's window is gone")?.title;
            check(
                typed.is_ok() && title.starts_with("sign-in note:13"),
                "three lines were typed into the text area",
                format!("title {title:?}, result {:?}", typed.map_err(describe)),
            )
        }

        /// Sends the stop hotkey as the person would, holding nothing else afterwards.
        fn press_stop_hotkey() -> Result<(), String> {
            let keys = [CONTROL, ALT, SHIFT, PERIOD];
            for vk in keys {
                act_as_person(&InputEvent::KeyDown {
                    vk,
                    extended: false,
                })
                .map_err(|e| format!("{e:?}"))?;
            }
            for vk in keys.into_iter().rev() {
                act_as_person(&InputEvent::KeyUp {
                    vk,
                    extended: false,
                })
                .map_err(|e| format!("{e:?}"))?;
            }
            Ok(())
        }

        fn stop_hotkey(&mut self) -> Step {
            let person = std::thread::spawn(|| {
                std::thread::sleep(Duration::from_millis(500));
                Self::press_stop_hotkey()
            });
            let started = Instant::now();
            let waited = self.run("observe.wait", json!({ "ms": 10_000 }));
            let elapsed = started.elapsed();
            person.join().map_err(|_| "the person thread failed")??;
            let after = self.type_text("after stop");
            check(
                elapsed < Duration::from_secs(5)
                    && matches!(after, Err(RunError::Refused(FailureCode::Stopped))),
                format!(
                    "{STOP_HOTKEY} ended the wait after {} ms and the next command was refused as \
                     stopped",
                    elapsed.as_millis()
                ),
                format!(
                    "after {} ms: wait {:?}, next command {:?}",
                    elapsed.as_millis(),
                    waited.map_err(describe),
                    after.map_err(describe)
                ),
            )
        }
    }

    /// A password field that takes focus as the page loads.
    const PASSWORD_PAGE: &str = "<!doctype html><meta charset=\"utf-8\">\
        <title>sign-in password:0</title>\
        <input id=\"p\" type=\"password\" autofocus>\
        <script>p.oninput = () => { document.title = `sign-in password:${p.value.length}`; };\
        </script>";

    /// A sign-in form whose title says how many characters each field holds.
    const SIGN_IN_PAGE: &str = "<!doctype html><meta charset=\"utf-8\">\
        <title>sign-in name:0 password:0</title>\
        <input id=\"n\" autofocus><input id=\"p\" type=\"password\">\
        <script>n.oninput = p.oninput = () => {\
        document.title = `sign-in name:${n.value.length} password:${p.value.length}`; };\
        </script>";

    /// A field of several lines whose title says how much it holds.
    const NOTE_PAGE: &str = "<!doctype html><meta charset=\"utf-8\">\
        <title>sign-in note:0</title>\
        <textarea id=\"t\" autofocus></textarea>\
        <script>t.oninput = () => { document.title = `sign-in note:${t.value.length}`; };\
        </script>";

    /// What is in a captured image: it must decode and show more than one colour. An image
    /// with a name is kept when a folder for it was given.
    fn picture(name: Option<&str>, frame: &Frame) -> Step {
        if let (Some(name), Some(folder)) = (name, std::env::var_os("DEWEE_SELFTEST_OUT")) {
            let folder = PathBuf::from(folder);
            std::fs::create_dir_all(&folder)
                .and_then(|()| std::fs::write(folder.join(format!("{name}.png")), &frame.data))
                .map_err(|e| format!("could not keep the image: {e}"))?;
        }
        let decoder = png::Decoder::new(frame.data.as_slice());
        let mut reader = decoder.read_info().map_err(|e| e.to_string())?;
        let mut pixels = vec![0; reader.output_buffer_size()];
        let info = reader.next_frame(&mut pixels).map_err(|e| e.to_string())?;
        let colours: HashSet<&[u8]> = pixels[..info.buffer_size()]
            .chunks(3)
            .take(2_000_000)
            .collect();
        let what = format!(
            "{}x{} PNG, {} bytes, {} colours",
            info.width,
            info.height,
            frame.data.len(),
            colours.len()
        );
        check(
            colours.len() > 2,
            what.clone(),
            format!("blank image: {what}"),
        )
    }

    /// With a held key, the stop hotkey's thread must release it on its own, while the
    /// thread that pressed it does nothing.
    fn release_paths() -> Step {
        let mut system = System::new();
        let hotkey = system
            .register_stop_hotkey(|| {})
            .map_err(|e| e.to_string())?;
        system
            .send(&InputEvent::KeyDown {
                vk: F13,
                extended: false,
            })
            .map_err(|e| format!("{e:?}"))?;
        std::thread::sleep(Duration::from_millis(100));
        let held = key_is_down(F13);
        Runner::press_stop_hotkey()?;
        std::thread::sleep(Duration::from_millis(500));
        let released = !key_is_down(F13);
        drop(hotkey);
        // Dropping the backend releases too.
        system
            .send(&InputEvent::KeyDown {
                vk: F13,
                extended: false,
            })
            .map_err(|e| format!("{e:?}"))?;
        std::thread::sleep(Duration::from_millis(100));
        let held_again = key_is_down(F13);
        drop(system);
        std::thread::sleep(Duration::from_millis(100));
        let dropped = !key_is_down(F13);
        check(
            held && released && held_again && dropped,
            "a held key was released by the stop hotkey, and by dropping the backend",
            format!(
                "held {held}, released by hotkey {released}, held again {held_again}, released \
                 by drop {dropped}"
            ),
        )
    }

    fn steps(fixture: FixtureWindow, out: &mut Vec<(&'static str, Outcome)>) -> Result<(), String> {
        let mut record = |name: &'static str, step: Step| {
            let outcome = match step {
                Ok(d) => Outcome::Pass(d),
                Err(d) => Outcome::Fail(d),
            };
            report(name, &outcome);
            out.push((name, outcome));
        };

        let system = System::new();
        println!("selftest: session: {}", system.session_report());
        println!(
            "selftest: elevated through UAC: {}, permission prompt on screen: {}",
            system.broker_elevated(),
            system.permission_prompt_on_screen()
        );
        for d in system.displays() {
            println!("selftest: display {}: {:?}", d.id, d.bounds);
        }
        let mark = system.human_input_mark();
        std::thread::sleep(Duration::from_secs(2));
        println!(
            "selftest: takeover watch: {:?}; input seen while idle for 2 s: {}",
            system.takeover_support(),
            system.human_input_mark() != mark
        );

        let lane_stop = |lane: &StopLane| {
            lane.stop();
        };
        let (mut r, hotkey) = Runner::open(fixture, system, lane_stop)?;
        println!("selftest: fixture window {} of {}", r.window, r.app.target);
        record(
            "stop hotkey registered",
            Ok(format!("{STOP_HOTKEY} is registered")),
        );
        // The person's input just before counts against the first input for a second.
        std::thread::sleep(Duration::from_millis(1_100));

        record("windows.focus", r.focus());
        record("window capture", r.capture_window());
        record("screen capture", r.capture_screen());
        // Before any typing, so this is the first time the process asks about focus.
        record(
            "browser password field on first look",
            r.in_browser(PASSWORD_PAGE, Runner::password_has_focus),
        );
        record("windows.focus after the browser", r.focus());
        record("click and type Unicode", r.typing());
        // Right after it: the selection it checks is the last line that was just typed.
        record("key combination", r.key_combo());
        record("type CJK", r.cjk());
        record("right click", r.right_click());
        record("middle click", r.middle_click());
        record("double click", r.double_click());
        record("pointer move", r.pointer_move());
        record("drag", r.drag());
        record("scroll", r.scroll());
        record("clipboard", r.clipboard());
        record("password field", r.password());
        record("takeover", r.takeover());
        record("takeover while typing", r.takeover_while_typing());
        record("apps.open and apps.focus", r.open_app());
        record(
            "browser password field after Tab",
            r.in_browser(SIGN_IN_PAGE, Runner::tab_into_password),
        );
        record(
            "browser text area keeps Enter",
            r.in_browser(NOTE_PAGE, Runner::lines_in_a_text_area),
        );
        record(
            "background actions on a browser",
            r.in_browser(PASSWORD_PAGE, Runner::browser_is_unsupported),
        );
        // Opening other apps moved the focus; the next steps start from the fixture.
        record("windows.focus again", r.focus());
        let mut background = Vec::new();
        r.background(&mut |name, outcome| {
            report(name, &outcome);
            background.push((name, outcome));
        });
        record("windows.focus before the stop", r.focus());
        record("stop hotkey", r.stop_hotkey());
        drop(hotkey);
        drop(r);
        record("release on stop and on drop", release_paths());
        kill_path::run(fixture, &mut |name, step| record(name, step));
        out.append(&mut background);
        Ok(())
    }

    fn report(name: &str, outcome: &Outcome) {
        let place = if std::env::var_os("CI").is_some() {
            "CI virtual machine"
        } else {
            "this machine"
        };
        let (label, detail) = match outcome {
            Outcome::Pass(d) => ("PASS", d),
            Outcome::Skip(d) => ("SKIP", d),
            Outcome::Fail(d) => ("FAIL", d),
        };
        println!("selftest: {label} {name}: {detail} [{place}]");
    }

    pub fn main() -> ExitCode {
        latency::burn_if_asked();
        match std::env::var("DEWEE_SELFTEST_FIXTURE").as_deref() {
            Ok("background") => {
                return if run_background_fixture() {
                    ExitCode::SUCCESS
                } else {
                    ExitCode::FAILURE
                };
            }
            Ok("cover") => return picture::cover_fixture(),
            Ok(role) => return kill_path::fixture(role),
            Err(_) => {}
        }
        if std::env::var("DEWEE_SELFTEST").as_deref() != Ok("1") {
            println!(
                "selftest: skipped: set DEWEE_SELFTEST=1 to let it drive this computer's mouse, \
                 keyboard and clipboard"
            );
            return ExitCode::SUCCESS;
        }
        let Some(fixture) = FixtureWindow::create() else {
            eprintln!("selftest: the test window could not be created");
            return ExitCode::FAILURE;
        };
        if std::env::var("DEWEE_SELFTEST_STOP_LATENCY").as_deref() == Ok("1") {
            return latency::measure(fixture);
        }
        if std::env::var("DEWEE_SELFTEST_LANES").as_deref() == Ok("1") {
            return lanes::run(fixture);
        }
        let done = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::channel();
        // The steps run on a worker thread while this one runs the window.
        let worker = std::thread::spawn(move || {
            // Let the window show before it is listed.
            std::thread::sleep(Duration::from_millis(1_000));
            let mut out = Vec::new();
            if let Err(e) = steps(fixture, &mut out) {
                let outcome = Outcome::Fail(e);
                report("setup", &outcome);
                out.push(("setup", outcome));
            }
            let _ = tx.send(out);
        });
        // Ends the pump when the worker does, also when it panics.
        let watcher = {
            let done = Arc::clone(&done);
            std::thread::spawn(move || {
                let panicked = worker.join().is_err();
                done.store(true, Ordering::SeqCst);
                panicked
            })
        };
        run_until(&done);
        let panicked = watcher.join().unwrap_or(true);
        let Ok(mut results) = rx.try_recv() else {
            eprintln!("selftest: the worker ended without a result (panicked: {panicked})");
            return ExitCode::FAILURE;
        };
        let skipped = Outcome::Skip(
            "lock screen, UAC secure desktop and elevated-window refusals need a person at the \
             computer; only their logic is tested, against the fake backend"
                .into(),
        );
        report("protected surfaces", &skipped);
        results.push(("protected surfaces", skipped));

        let failed = results
            .iter()
            .filter(|(_, o)| matches!(o, Outcome::Fail(_)))
            .count();
        println!("selftest: {} steps, {failed} failed", results.len());
        if failed > 0 {
            ExitCode::FAILURE
        } else {
            ExitCode::SUCCESS
        }
    }
}
