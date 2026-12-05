//! Tests of the control session over the fake provider.

use crate::{
    ActionOutput, ControlSession, DesktopAction, Enablement, FakeProvider, Held, Lanes, Permission,
    ProviderError, Request, RunError, TakeoverSupport,
};
use dewee_device_broker::{
    AuthorityContext, GovernanceMode, Grant, GrantStore, Policy, PolicyLayer, Risk, StopLane,
};
use dewee_device_protocol::{
    Access, ActionName, AgentId, CommandEnvelope, CommandId, DeviceId, FailureCode, GrantId, Mode,
    Presence, PrincipalId, ResourceRef, SessionId, TargetId, TenantId, TraceId, PROTOCOL_VERSION,
};
use serde_json::{json, Value};
use std::collections::BTreeSet;

const NOW: u64 = 5_000_000;

const ON: Enablement = Enablement {
    staging_build: true,
    server_switch_on: true,
    device_consent: true,
};

fn control() -> Mode {
    Mode {
        access: Access::Control,
        presence: Presence::Foreground,
    }
}

fn observe() -> Mode {
    Mode {
        access: Access::Observe,
        presence: Presence::Foreground,
    }
}

fn grant(id: &str, mode: Mode, actions: &[&str]) -> Grant {
    Grant {
        grant_id: GrantId::new(id).unwrap(),
        tenant_id: TenantId::new("ws-1").unwrap(),
        principal_id: PrincipalId::new("user-1").unwrap(),
        device_id: DeviceId::new("dev-1").unwrap(),
        agent_id: AgentId::new("agent-1").unwrap(),
        session_id: SessionId::new("sess-1").unwrap(),
        mode,
        resource: ResourceRef::new("desktop:this-device").unwrap(),
        actions: actions
            .iter()
            .map(|a| ActionName::new(*a).unwrap())
            .collect::<BTreeSet<_>>(),
        issued_at_ms: NOW - 1_000,
        expires_at_ms: NOW + 600_000,
        policy_epoch: 3,
        lease_generation: 0,
    }
}

fn command(grant_id: &str, mode: Mode, action: &str, args: Value) -> CommandEnvelope {
    let Value::Object(args) = args else {
        panic!("args must be an object")
    };
    CommandEnvelope {
        v: PROTOCOL_VERSION,
        command_id: CommandId::new("cmd-1").unwrap(),
        trace_id: TraceId::new("trace-1").unwrap(),
        tenant_id: TenantId::new("ws-1").unwrap(),
        principal_id: PrincipalId::new("user-1").unwrap(),
        device_id: DeviceId::new("dev-1").unwrap(),
        target_id: TargetId::new("screen").unwrap(),
        grant_id: GrantId::new(grant_id).unwrap(),
        agent_id: AgentId::new("agent-1").unwrap(),
        session_id: SessionId::new("sess-1").unwrap(),
        mode,
        resource: ResourceRef::new("desktop:this-device").unwrap(),
        action: ActionName::new(action).unwrap(),
        args,
        policy_epoch: 3,
        lease_generation: 0,
        issued_at_ms: NOW - 10,
        deadline_ms: NOW + 30_000,
    }
}

fn context(now: u64, enabled: bool) -> AuthorityContext {
    AuthorityContext {
        tenant_id: TenantId::new("ws-1").unwrap(),
        principal_id: PrincipalId::new("user-1").unwrap(),
        device_id: DeviceId::new("dev-1").unwrap(),
        policy_epoch: 3,
        now_ms: now,
        capability_enabled: enabled,
    }
}

fn session_policy() -> Policy {
    Policy {
        epoch: 3,
        layers: vec![PolicyLayer {
            mode: Some(GovernanceMode::Session),
            ..Default::default()
        }],
    }
}

const ALL_CONTROL: &[&str] = &[
    "pointer.move",
    "pointer.click",
    "pointer.drag",
    "pointer.scroll",
    "keyboard.type",
    "keyboard.keys",
    "windows.focus",
    "apps.open",
];

struct Env {
    store: GrantStore,
    policy: Policy,
    device: StopLane,
    session: StopLane,
}

impl Env {
    fn new() -> Self {
        let mut store = GrantStore::new();
        let ctx = context(NOW, true);
        store
            .insert(grant("g-control", control(), ALL_CONTROL), &ctx)
            .unwrap();
        store
            .insert(
                grant(
                    "g-observe",
                    observe(),
                    &[
                        "screen.capture",
                        "screen.list_displays",
                        "windows.list",
                        "apps.list",
                        "wait",
                    ],
                ),
                &ctx,
            )
            .unwrap();
        store
            .insert(
                grant("g-clip", control(), &["clipboard.read", "clipboard.write"]),
                &ctx,
            )
            .unwrap();
        store
            .insert(
                grant("g-mixed", control(), &["clipboard.read", "pointer.click"]),
                &ctx,
            )
            .unwrap();
        Self {
            store,
            policy: session_policy(),
            device: StopLane::new(),
            session: StopLane::new(),
        }
    }

    fn run_at(
        &self,
        s: &mut ControlSession<FakeProvider>,
        cmd: &CommandEnvelope,
        now: u64,
    ) -> Result<ActionOutput, RunError> {
        let td = self.device.admit()?;
        let ts = self.session.admit()?;
        let scoped = [(&self.session, ts)];
        let ctx = context(now, true);
        s.run(
            Lanes {
                device: (&self.device, td),
                scoped: &scoped,
            },
            Request {
                cmd,
                ctx: &ctx,
                store: &self.store,
                policy: &self.policy,
                approval: None,
                gateway_risk: Risk::Low,
                params_digest: "digest".into(),
                within_session_grant: true,
            },
        )
    }

    fn run(
        &self,
        s: &mut ControlSession<FakeProvider>,
        cmd: &CommandEnvelope,
    ) -> Result<ActionOutput, RunError> {
        self.run_at(s, cmd, NOW)
    }
}

fn session() -> ControlSession<FakeProvider> {
    ControlSession::new(FakeProvider::default(), ON)
}

fn click() -> CommandEnvelope {
    command(
        "g-control",
        control(),
        "pointer.click",
        json!({"display": "main", "x": 200, "y": 100}),
    )
}

#[test]
fn model_loop_capture_act_capture() {
    let env = Env::new();
    let mut s = session();
    let shot = env
        .run(
            &mut s,
            &command(
                "g-observe",
                observe(),
                "screen.capture",
                json!({"scope": {"kind": "screen"}}),
            ),
        )
        .unwrap();
    let ActionOutput::Frames(frames) = shot else {
        panic!("expected frames")
    };
    assert_eq!(frames.len(), 2);
    assert_eq!((frames[0].width, frames[0].height), (2880, 1800));
    env.run(&mut s, &click()).unwrap();
    // HiDPI: pixel (200, 100) on a 2x display is point (100, 50).
    assert_eq!(s.provider().cursor, (100.0, 50.0));
    env.run(
        &mut s,
        &command(
            "g-observe",
            observe(),
            "screen.capture",
            json!({"scope": {"kind": "display", "id": "side"}}),
        ),
    )
    .unwrap();
    assert_eq!(
        s.provider().performed,
        ["screen.capture", "pointer.click", "screen.capture"]
    );
}

#[test]
fn every_parity_action_runs_on_the_fake() {
    let env = Env::new();
    let mut s = session();
    let cases = [
        ("g-observe", observe(), "screen.list_displays", json!({})),
        ("g-observe", observe(), "windows.list", json!({})),
        ("g-observe", observe(), "apps.list", json!({})),
        ("g-observe", observe(), "wait", json!({"ms": 10})),
        (
            "g-observe",
            observe(),
            "screen.capture",
            json!({"scope": {"kind": "window", "id": "fixture-2"}, "region": {"x": 0, "y": 0, "w": 50, "h": 40}}),
        ),
        (
            "g-control",
            control(),
            "pointer.move",
            json!({"display": "side", "x": 10, "y": 10}),
        ),
        (
            "g-control",
            control(),
            "pointer.drag",
            json!({"from": {"display": "main", "x": 0, "y": 0}, "to": {"display": "main", "x": 20, "y": 20}}),
        ),
        (
            "g-control",
            control(),
            "pointer.scroll",
            json!({"display": "main", "x": 1, "y": 1, "dy": -3}),
        ),
        (
            "g-control",
            control(),
            "windows.focus",
            json!({"window": "fixture-2"}),
        ),
        (
            "g-control",
            control(),
            "keyboard.type",
            json!({"text": "Tiếng Việt 😀"}),
        ),
        (
            "g-control",
            control(),
            "keyboard.keys",
            json!({"keys": ["ctrl", "a"]}),
        ),
        (
            "g-control",
            control(),
            "apps.open",
            json!({"app": "dev.dewee.fixture"}),
        ),
        (
            "g-clip",
            control(),
            "clipboard.write",
            json!({"text": "copied"}),
        ),
        ("g-clip", control(), "clipboard.read", json!({})),
    ];
    for (g, mode, name, args) in cases {
        env.run(&mut s, &command(g, mode, name, args))
            .unwrap_or_else(|e| panic!("{name}: {e:?}"));
    }
    let p = s.provider();
    assert_eq!(p.cursor, (0.5, 0.5));
    assert_eq!(p.clipboard, "copied");
    assert!(p
        .typed
        .iter()
        .any(|(w, t)| w.as_str() == "fixture-2" && t == "Tiếng Việt 😀"));
    assert!(p.held.is_empty(), "nothing is left held");
}

#[test]
fn enablement_needs_all_three_conditions() {
    let env = Env::new();
    for off in [
        Enablement {
            staging_build: false,
            ..ON
        },
        Enablement {
            server_switch_on: false,
            ..ON
        },
        Enablement {
            device_consent: false,
            ..ON
        },
        Enablement::default(),
    ] {
        let mut s = ControlSession::new(FakeProvider::default(), off);
        assert_eq!(
            env.run(&mut s, &click()),
            Err(RunError::Refused(FailureCode::CapabilityOff))
        );
        assert!(s.provider().performed.is_empty());
    }
    // The host's context must agree too.
    let mut s = session();
    let td = env.device.admit().unwrap();
    let ctx = context(NOW, false);
    let r = s.run(
        Lanes {
            device: (&env.device, td),
            scoped: &[],
        },
        Request {
            cmd: &click(),
            ctx: &ctx,
            store: &env.store,
            policy: &env.policy,
            approval: None,
            gateway_risk: Risk::Low,
            params_digest: String::new(),
            within_session_grant: true,
        },
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::CapabilityOff)));
    assert!(s.provider().performed.is_empty());
}

#[test]
fn turning_enablement_off_releases_held_input() {
    let mut s = session();
    s.set_enablement(Enablement {
        device_consent: false,
        ..ON
    });
    assert_eq!(s.provider().releases, 1);
}

#[test]
fn mode_must_match_and_control_needs_foreground() {
    let env = Env::new();
    let mut s = session();
    // Observe action under a control mode, and control under observe.
    let r = env.run(
        &mut s,
        &command(
            "g-control",
            control(),
            "screen.capture",
            json!({"scope": {"kind": "screen"}}),
        ),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::WrongMode)));
    let r = env.run(
        &mut s,
        &command(
            "g-observe",
            observe(),
            "pointer.click",
            json!({"display": "main", "x": 1, "y": 1}),
        ),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::WrongMode)));
    // Background control is never escalated to the foreground.
    let background = Mode {
        access: Access::Control,
        presence: Presence::Background,
    };
    let r = env.run(
        &mut s,
        &command(
            "g-control",
            background,
            "pointer.click",
            json!({"display": "main", "x": 1, "y": 1}),
        ),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::WrongMode)));
    assert!(s.provider().performed.is_empty());
}

#[test]
fn unknown_actions_and_bad_args_are_invalid() {
    let env = Env::new();
    let mut s = session();
    let r = env.run(
        &mut s,
        &command("g-control", control(), "shell.exec", json!({"cmd": "rm"})),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::InvalidCommand)));
    let r = env.run(
        &mut s,
        &command(
            "g-control",
            control(),
            "pointer.click",
            json!({"display": "main"}),
        ),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::InvalidCommand)));
}

#[test]
fn an_action_outside_the_grant_is_refused() {
    let env = Env::new();
    let mut s = session();
    let r = env.run(
        &mut s,
        &command(
            "g-observe",
            control(),
            "pointer.click",
            json!({"display": "main", "x": 1, "y": 1}),
        ),
    );
    // The observe grant's mode differs, so the grant check refuses before the effect.
    assert!(matches!(r, Err(RunError::Refused(_))));
    assert!(s.provider().performed.is_empty());
}

#[test]
fn clipboard_needs_a_grant_of_its_own() {
    let env = Env::new();
    let mut s = session();
    let r = env.run(
        &mut s,
        &command("g-mixed", control(), "clipboard.read", json!({})),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::ActionNotGranted)));
    let r = env.run(
        &mut s,
        &command(
            "g-mixed",
            control(),
            "pointer.click",
            json!({"display": "main", "x": 1, "y": 1}),
        ),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::ActionNotGranted)));
    let r = env.run(
        &mut s,
        &command("g-control", control(), "clipboard.read", json!({})),
    );
    assert!(matches!(
        r,
        Err(RunError::Refused(FailureCode::ActionNotGranted))
    ));
    assert!(s.provider().performed.is_empty());
}

#[test]
fn clipboard_read_is_high_risk_and_asks_in_a_session_grant() {
    let env = Env::new();
    let mut s = session();
    // Adaptive (default): high risk asks even inside a session grant.
    let adaptive = Policy {
        epoch: 3,
        layers: vec![PolicyLayer::default()],
    };
    let td = env.device.admit().unwrap();
    let ctx = context(NOW, true);
    let r = s.run(
        Lanes {
            device: (&env.device, td),
            scoped: &[],
        },
        Request {
            cmd: &command("g-clip", control(), "clipboard.read", json!({})),
            ctx: &ctx,
            store: &env.store,
            policy: &adaptive,
            approval: None,
            gateway_risk: Risk::Low,
            params_digest: String::new(),
            within_session_grant: true,
        },
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::ApprovalRequired)));
    assert!(s.provider().performed.is_empty());
}

#[test]
fn security_layer_key_combinations_are_denied() {
    let env = Env::new();
    let mut s = session();
    let r = env.run(
        &mut s,
        &command(
            "g-control",
            control(),
            "keyboard.keys",
            json!({"keys": ["ctrl", "alt", "delete"]}),
        ),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::PolicyDenied)));
    assert!(s.provider().performed.is_empty());
}

#[test]
fn unsupported_actions_are_explained() {
    let env = Env::new();
    let mut s = ControlSession::new(
        FakeProvider {
            supported: vec!["screen.capture"],
            ..Default::default()
        },
        ON,
    );
    assert_eq!(
        env.run(&mut s, &click()),
        Err(RunError::Refused(FailureCode::UnsupportedAction))
    );
}

#[test]
fn preflight_failures_are_explained_and_nothing_runs() {
    let env = Env::new();
    for (err, code) in [
        (
            ProviderError::PermissionMissing(Permission::Accessibility),
            FailureCode::PermissionMissing,
        ),
        (ProviderError::ScreenLocked, FailureCode::ScreenLocked),
        (ProviderError::SecureInput, FailureCode::SecureInput),
        (
            ProviderError::UnsupportedCompositor,
            FailureCode::UnsupportedCompositor,
        ),
    ] {
        let mut s = ControlSession::new(
            FakeProvider {
                preflight_error: Some(err),
                ..Default::default()
            },
            ON,
        );
        assert_eq!(env.run(&mut s, &click()), Err(RunError::Refused(code)));
        assert!(s.provider().performed.is_empty());
    }
}

#[test]
fn a_stop_prevents_the_effect_and_releases_held_input() {
    let env = Env::new();
    let mut s = session();
    let td = env.device.admit().unwrap();
    env.device.stop();
    let ctx = context(NOW, true);
    let r = s.run(
        Lanes {
            device: (&env.device, td),
            scoped: &[],
        },
        Request {
            cmd: &click(),
            ctx: &ctx,
            store: &env.store,
            policy: &env.policy,
            approval: None,
            gateway_risk: Risk::Low,
            params_digest: String::new(),
            within_session_grant: true,
        },
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::Stopped)));
    assert!(s.provider().performed.is_empty());
    assert_eq!(s.provider().releases, 1);
}

#[test]
fn a_session_stop_also_prevents_the_effect() {
    let env = Env::new();
    let mut s = session();
    let td = env.device.admit().unwrap();
    let ts = env.session.admit().unwrap();
    env.session.stop();
    let ctx = context(NOW, true);
    let scoped = [(&env.session, ts)];
    let r = s.run(
        Lanes {
            device: (&env.device, td),
            scoped: &scoped,
        },
        Request {
            cmd: &click(),
            ctx: &ctx,
            store: &env.store,
            policy: &env.policy,
            approval: None,
            gateway_risk: Risk::Low,
            params_digest: String::new(),
            within_session_grant: true,
        },
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::Stopped)));
    assert!(s.provider().performed.is_empty());
}

#[test]
fn a_failure_after_start_is_an_unknown_outcome_and_releases_held_buttons() {
    let env = Env::new();
    let mut s = ControlSession::new(
        FakeProvider {
            fail_after_press: true,
            ..Default::default()
        },
        ON,
    );
    let r = env.run(
        &mut s,
        &command("g-control", control(), "pointer.drag", json!({"from": {"display": "main", "x": 0, "y": 0}, "to": {"display": "main", "x": 9, "y": 9}})),
    );
    assert_eq!(r, Err(RunError::OutcomeUnknown));
    assert!(s.provider().held.is_empty(), "the held button was released");
    assert_eq!(s.provider().releases, 1);
}

#[test]
fn a_missing_target_is_a_refusal_not_an_unknown_outcome() {
    let env = Env::new();
    let mut s = session();
    let r = env.run(
        &mut s,
        &command(
            "g-control",
            control(),
            "windows.focus",
            json!({"window": "gone"}),
        ),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::TargetUnavailable)));
}

#[test]
fn human_input_after_the_last_effect_takes_over() {
    let env = Env::new();
    let mut s = session();
    env.run_at(&mut s, &click(), NOW).unwrap();
    // 200 ms later the person moved the mouse 50 ms ago, after the agent's click.
    s_provider_idle(&mut s, Some(50));
    let r = env.run_at(&mut s, &click(), NOW + 200);
    assert_eq!(r, Err(RunError::Refused(FailureCode::TakenOver)));
    assert_eq!(env.device.state(), dewee_device_broker::LaneState::Paused);
    assert_eq!(s.provider().performed, ["pointer.click"]);
    assert!(s.provider().releases >= 1);
    // Paused: nothing runs until a trusted resume and a fresh admission.
    assert_eq!(
        env.run_at(&mut s, &click(), NOW + 300),
        Err(RunError::Refused(FailureCode::Paused))
    );
}

#[test]
fn human_input_before_the_last_effect_does_not_take_over() {
    let env = Env::new();
    let mut s = session();
    env.run_at(&mut s, &click(), NOW).unwrap();
    s_provider_idle(&mut s, Some(500));
    env.run_at(&mut s, &click(), NOW + 200).unwrap();
    // Observation never triggers takeover.
    s_provider_idle(&mut s, Some(0));
    env.run_at(
        &mut s,
        &command(
            "g-observe",
            observe(),
            "screen.capture",
            json!({"scope": {"kind": "screen"}}),
        ),
        NOW + 300,
    )
    .unwrap();
}

#[test]
fn without_a_takeover_signal_control_continues_and_says_so() {
    let env = Env::new();
    let mut s = ControlSession::new(
        FakeProvider {
            takeover: TakeoverSupport::BestEffort,
            human_idle_ms: None,
            ..Default::default()
        },
        ON,
    );
    assert_eq!(s.provider_info_takeover(), TakeoverSupport::BestEffort);
    env.run_at(&mut s, &click(), NOW).unwrap();
    env.run_at(&mut s, &click(), NOW + 100).unwrap();
}

#[test]
fn dropping_the_session_releases_held_input() {
    let mut s = session();
    s.halt();
    assert_eq!(s.provider().releases, 1);
    let released = std::rc::Rc::new(std::cell::Cell::new(false));
    struct Probe(std::rc::Rc<std::cell::Cell<bool>>, FakeProvider);
    impl crate::DesktopProvider for Probe {
        fn info(&self) -> crate::ProviderInfo {
            self.1.info()
        }
        fn preflight(&mut self, a: &DesktopAction) -> Result<(), ProviderError> {
            self.1.preflight(a)
        }
        fn perform(&mut self, a: &DesktopAction) -> Result<ActionOutput, ProviderError> {
            self.1.perform(a)
        }
        fn release_all(&mut self) {
            self.0.set(true);
        }
        fn ms_since_human_input(&mut self) -> Option<u64> {
            None
        }
    }
    drop(ControlSession::new(
        Probe(released.clone(), FakeProvider::default()),
        ON,
    ));
    assert!(released.get());
}

#[test]
fn nothing_is_left_held_after_key_combinations() {
    let env = Env::new();
    let mut s = session();
    env.run(
        &mut s,
        &command(
            "g-control",
            control(),
            "keyboard.keys",
            json!({"keys": ["cmd", "shift", "z"]}),
        ),
    )
    .unwrap();
    assert!(s.provider().held.iter().all(|h| !matches!(h, Held::Key(_))));
}

#[test]
fn parse_table_matches_the_fake_support_list() {
    let names: Vec<&str> = FakeProvider::default().supported;
    assert_eq!(names, DesktopAction::NAMES);
}

fn s_provider_idle(s: &mut ControlSession<FakeProvider>, idle: Option<u64>) {
    s.provider_mut_for_tests().human_idle_ms = idle;
}

impl ControlSession<FakeProvider> {
    fn provider_mut_for_tests(&mut self) -> &mut FakeProvider {
        &mut self.provider
    }

    fn provider_info_takeover(&self) -> TakeoverSupport {
        use crate::DesktopProvider;
        self.provider().info().takeover
    }
}
