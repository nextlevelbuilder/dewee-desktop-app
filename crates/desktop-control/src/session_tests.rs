//! Tests of the control session over the fake provider.

use crate::{
    ActionOutput, AppId, CaptureId, Clock, ControlSession, DesktopAction, DesktopProvider,
    DisplayId, DisplayInfo, Enablement, FakeProvider, FocusConstraint, Held, ImageFormat, OsPoint,
    Permission, ProviderError, Received, Request, RunError, TakeoverSupport, WindowId,
    CAPTURE_TTL_MS, FAKE_TYPE_CHUNK,
};
use dewee_device_broker::{
    Approval, ApproverKind, AuthorityContext, ConsentScope, ConsentWindow, GovernanceMode, Grant,
    GrantError, GrantStore, LaneState, Matcher, Policy, PolicyLayer, Resolved, Restriction, Risk,
    Rule, TargetState,
};
use dewee_device_protocol::{
    params_digest, Access, ActionName, AgentId, CommandEnvelope, CommandId, DeviceId, FailureCode,
    GrantId, Mode, Presence, PrincipalId, ResourceRef, SessionId, TargetId, TenantId, TraceId,
    MAX_CAPTURE_IMAGE_BYTES, PROTOCOL_VERSION,
};
use serde_json::{json, Value};
use std::collections::BTreeSet;

const NOW: u64 = 5_000_000;
const DESKTOP: &str = "desktop:dev-1";
const APP: &str = "app:dev.dewee.fixture";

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

fn grant_on(id: &str, mode: Mode, resource: &str, actions: &[&str]) -> Grant {
    Grant {
        grant_id: GrantId::new(id).unwrap(),
        tenant_id: TenantId::new("ws-1").unwrap(),
        principal_id: PrincipalId::new("user-1").unwrap(),
        device_id: DeviceId::new("dev-1").unwrap(),
        agent_id: AgentId::new("agent-1").unwrap(),
        session_id: SessionId::new("sess-1").unwrap(),
        mode,
        resource: ResourceRef::new(resource).unwrap(),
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

fn grant(id: &str, mode: Mode, actions: &[&str]) -> Grant {
    grant_on(id, mode, DESKTOP, actions)
}

/// A command for `grant_id` on `resource` and `target`, with id `command_id`.
struct Cmd<'a> {
    grant_id: &'a str,
    mode: Mode,
    resource: &'a str,
    target: &'a str,
    command_id: &'a str,
}

impl Cmd<'_> {
    fn build(&self, action: &str, args: Value) -> CommandEnvelope {
        let Value::Object(args) = args else {
            panic!("args must be an object")
        };
        CommandEnvelope {
            v: PROTOCOL_VERSION,
            command_id: CommandId::new(self.command_id).unwrap(),
            trace_id: TraceId::new("trace-1").unwrap(),
            tenant_id: TenantId::new("ws-1").unwrap(),
            principal_id: PrincipalId::new("user-1").unwrap(),
            device_id: DeviceId::new("dev-1").unwrap(),
            target_id: TargetId::new(self.target).unwrap(),
            grant_id: GrantId::new(self.grant_id).unwrap(),
            agent_id: AgentId::new("agent-1").unwrap(),
            session_id: SessionId::new("sess-1").unwrap(),
            mode: self.mode,
            resource: ResourceRef::new(self.resource).unwrap(),
            action: ActionName::new(action).unwrap(),
            args,
            policy_epoch: 3,
            lease_generation: 0,
            issued_at_ms: NOW - 10,
            deadline_ms: NOW + 30_000,
            approval: None,
        }
    }
}

fn command(grant_id: &str, mode: Mode, action: &str, args: Value) -> CommandEnvelope {
    command_on(grant_id, mode, "screen", action, args)
}

fn command_on(
    grant_id: &str,
    mode: Mode,
    target: &str,
    action: &str,
    args: Value,
) -> CommandEnvelope {
    Cmd {
        grant_id,
        mode,
        resource: DESKTOP,
        target,
        command_id: "cmd-1",
    }
    .build(action, args)
}

fn context(now: u64, enabled: bool) -> AuthorityContext {
    AuthorityContext {
        tenant_id: TenantId::new("ws-1").unwrap(),
        principal_id: PrincipalId::new("user-1").unwrap(),
        device_id: DeviceId::new("dev-1").unwrap(),
        policy_epoch: 3,
        now_ms: now,
        received_at_ms: now,
        // The session replaces it with the provider's own resolution.
        target: TargetState {
            target_id: TargetId::new("screen").unwrap(),
            resolved: Resolved::Missing,
        },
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

fn adaptive_policy() -> Policy {
    Policy {
        epoch: 3,
        layers: vec![PolicyLayer::default()],
    }
}

const ALL_CONTROL: &[&str] = &[
    "pointer.move",
    "pointer.click",
    "pointer.drag",
    "pointer.scroll",
    "keyboard.type",
    "keyboard.key",
    "apps.open",
    "apps.focus",
    "windows.focus",
    // A control grant also covers the observe actions it lists.
    "displays.list",
];

const ALL_OBSERVE: &[&str] = &[
    "displays.list",
    "screen.capture",
    "apps.list",
    "windows.list",
    "observe.wait",
];

/// Inserts `grant` through a consent minted for exactly it with `window`.
fn insert_consented(
    store: &mut GrantStore,
    window: &ConsentWindow,
    grant: Grant,
    ctx: &AuthorityContext,
) -> Result<(), GrantError> {
    let scope = ConsentScope {
        agent: grant.agent_id.clone(),
        session: grant.session_id.clone(),
        resource: grant.resource.clone(),
        mode: grant.mode,
        actions: grant.actions.clone(),
        max_ttl_ms: grant.expires_at_ms - grant.issued_at_ms,
    };
    let consent = store.mint_consent(window, scope, ctx.now_ms).unwrap();
    store.insert(grant, consent.as_str(), ctx)
}

struct Env {
    store: GrantStore,
    policy: Policy,
}

impl Env {
    fn new() -> Self {
        let mut store = GrantStore::new();
        let window = store.consent_window().unwrap();
        let ctx = context(NOW, true);
        for g in [
            grant("g-control", control(), ALL_CONTROL),
            grant("g-observe", observe(), ALL_OBSERVE),
            grant("g-clip", control(), &["clipboard.read", "clipboard.write"]),
            grant_on(
                "g-app",
                control(),
                APP,
                &["screen.capture", "windows.focus", "pointer.click"],
            ),
            grant_on("g-keys", control(), APP, &["keyboard.type", "keyboard.key"]),
            grant_on(
                "g-app-nav",
                control(),
                APP,
                &[
                    "screen.capture",
                    "apps.open",
                    "apps.focus",
                    "windows.focus",
                    "pointer.click",
                    "pointer.drag",
                ],
            ),
        ] {
            insert_consented(&mut store, &window, g, &ctx).unwrap();
        }
        Self {
            store,
            policy: session_policy(),
        }
    }

    fn run_with(
        &self,
        s: &mut ControlSession<FakeProvider>,
        cmd: &CommandEnvelope,
        now: u64,
        policy: &Policy,
        approval: Option<&Approval>,
    ) -> Result<ActionOutput, RunError> {
        self.run_received(s, cmd, &received(now), policy, approval)
    }

    /// Runs `cmd` as received at `received`, reading its clock.
    fn run_received(
        &self,
        s: &mut ControlSession<FakeProvider>,
        cmd: &CommandEnvelope,
        received: &Received,
        policy: &Policy,
        approval: Option<&Approval>,
    ) -> Result<ActionOutput, RunError> {
        let ctx = context(received.at_ms(), true);
        s.run(Request {
            received,
            cmd,
            ctx: &ctx,
            store: &self.store,
            policy,
            approval,
            gateway_risk: Risk::Low,
            within_session_grant: true,
            takeover_promised: false,
        })
    }

    fn run_at(
        &self,
        s: &mut ControlSession<FakeProvider>,
        cmd: &CommandEnvelope,
        now: u64,
    ) -> Result<ActionOutput, RunError> {
        self.run_with(s, cmd, now, &self.policy, None)
    }

    fn run(
        &self,
        s: &mut ControlSession<FakeProvider>,
        cmd: &CommandEnvelope,
    ) -> Result<ActionOutput, RunError> {
        self.run_at(s, cmd, NOW)
    }

    /// Captures `display` at `now` and returns the capture's id.
    fn capture_at(
        &self,
        s: &mut ControlSession<FakeProvider>,
        display: &str,
        extra: Value,
        now: u64,
    ) -> CaptureId {
        let mut args = json!({"target": "display", "display_id": display});
        if let (Value::Object(a), Value::Object(e)) = (&mut args, extra) {
            a.extend(e);
        }
        let cmd = command_on(
            "g-observe",
            observe(),
            &format!("display:{display}"),
            "screen.capture",
            args,
        );
        match self.run_at(s, &cmd, now) {
            Ok(ActionOutput::Capture { capture_id, .. }) => capture_id,
            other => panic!("expected a capture, got {other:?}"),
        }
    }

    fn capture(&self, s: &mut ControlSession<FakeProvider>, display: &str) -> CaptureId {
        self.capture_at(s, display, json!({}), NOW)
    }
}

fn session() -> ControlSession<FakeProvider> {
    ControlSession::new(FakeProvider::default(), ON)
}

/// A command received at `now` on a clock that stays there.
fn received(now: u64) -> Received {
    Clock::new(move || now).receive()
}

/// A clock that answers `read(n)` on its `n`th read, counting from 0, and the number of
/// reads so far.
fn counting_clock(
    read: impl Fn(u64) -> u64 + Send + Sync + 'static,
) -> (Clock, std::sync::Arc<std::sync::atomic::AtomicU64>) {
    use std::sync::atomic::{AtomicU64, Ordering};
    let reads = std::sync::Arc::new(AtomicU64::new(0));
    let counted = reads.clone();
    let clock = Clock::new(move || read(counted.fetch_add(1, Ordering::SeqCst)));
    (clock, reads)
}

fn click_on(capture: &CaptureId, x: i64, y: i64) -> CommandEnvelope {
    command(
        "g-control",
        control(),
        "pointer.click",
        json!({"capture_id": capture.as_str(), "x": x, "y": y, "button": "left", "count": 1}),
    )
}

fn move_on(capture: &CaptureId, x: i64, y: i64) -> CommandEnvelope {
    command(
        "g-control",
        control(),
        "pointer.move",
        json!({"capture_id": capture.as_str(), "x": x, "y": y}),
    )
}

fn key(keys: &[&str]) -> CommandEnvelope {
    command(
        "g-control",
        control(),
        "keyboard.key",
        json!({ "keys": keys }),
    )
}

fn cursor(s: &ControlSession<FakeProvider>) -> (f64, f64) {
    s.provider().cursor
}

#[test]
fn model_loop_capture_act_capture() {
    let env = Env::new();
    let mut s = session();
    let shot = env
        .run(
            &mut s,
            &command_on(
                "g-observe",
                observe(),
                "display:main",
                "screen.capture",
                json!({"target": "display", "display_id": "main"}),
            ),
        )
        .unwrap();
    let ActionOutput::Capture { capture_id, frame } = shot else {
        panic!("expected a capture")
    };
    assert_eq!(
        (frame.transform.width, frame.transform.height),
        (2880, 1800)
    );
    env.run(&mut s, &click_on(&capture_id, 200, 100)).unwrap();
    // HiDPI: pixel (200, 100) of a 2x display is point (100, 50).
    assert_eq!(cursor(&s), (100.0, 50.0));
    env.capture(&mut s, "side");
    assert_eq!(
        s.provider().performed,
        ["screen.capture", "pointer.click", "screen.capture"]
    );
    assert_eq!(s.captures().len(), 2);
}

#[test]
fn every_action_runs_on_the_fake() {
    let env = Env::new();
    let mut s = session();
    let cap = env.capture(&mut s, "side");
    let c = cap.as_str();
    let cases = [
        ("g-observe", observe(), "screen", "displays.list", json!({})),
        ("g-observe", observe(), "screen", "apps.list", json!({})),
        (
            "g-observe",
            observe(),
            "screen",
            "windows.list",
            json!({"app_id": "dev.dewee.fixture"}),
        ),
        (
            "g-observe",
            observe(),
            "screen",
            "observe.wait",
            json!({"ms": 10}),
        ),
        (
            "g-observe",
            observe(),
            "window:fixture-2",
            "screen.capture",
            json!({"target": "window", "window_id": "fixture-2", "region": {"x": 0, "y": 0, "width": 50, "height": 40}}),
        ),
        (
            "g-observe",
            observe(),
            "screen",
            "screen.capture",
            json!({"target": "screen", "max_width": 1440, "format": "jpeg"}),
        ),
        (
            "g-control",
            control(),
            "screen",
            "pointer.drag",
            json!({"capture_id": c, "from": {"x": 0, "y": 0}, "to": {"x": 20, "y": 20}, "button": "left"}),
        ),
        (
            "g-control",
            control(),
            "screen",
            "pointer.scroll",
            json!({"capture_id": c, "x": 1, "y": 1, "dx": 0, "dy": -3}),
        ),
        (
            "g-control",
            control(),
            "screen",
            "pointer.click",
            json!({"capture_id": c, "x": 5, "y": 5, "button": "right", "count": 2, "modifiers": ["shift"]}),
        ),
        (
            "g-control",
            control(),
            "window:fixture-2",
            "windows.focus",
            json!({"window_id": "fixture-2"}),
        ),
        (
            "g-control",
            control(),
            "screen",
            "keyboard.type",
            json!({"text": "Tiếng Việt 😀"}),
        ),
        (
            "g-control",
            control(),
            "screen",
            "keyboard.key",
            json!({"keys": ["cmd", "shift", "4"]}),
        ),
        (
            "g-control",
            control(),
            "screen",
            "apps.open",
            json!({"app_id": "com.example.other"}),
        ),
        (
            "g-control",
            control(),
            "screen",
            "apps.focus",
            json!({"app_id": "com.example.other"}),
        ),
        (
            "g-clip",
            control(),
            "screen",
            "clipboard.write",
            json!({"text": "copied"}),
        ),
        ("g-clip", observe(), "screen", "clipboard.read", json!({})),
        (
            "g-control",
            control(),
            "screen",
            "pointer.move",
            json!({"capture_id": c, "x": 10, "y": 10}),
        ),
    ];
    let mut names: BTreeSet<&str> = BTreeSet::from(["screen.capture"]);
    for (g, mode, target, name, args) in cases {
        let out = env
            .run(&mut s, &command_on(g, mode, target, name, args))
            .unwrap_or_else(|e| panic!("{name}: {e:?}"));
        names.insert(name);
        if name == "clipboard.read" {
            assert_eq!(out, ActionOutput::Text("copied".into()));
        }
    }
    assert_eq!(names.len(), DesktopAction::NAMES.len());
    let p = s.provider();
    // The side display is 1x at x = 1440.
    assert_eq!(p.cursor, (1450.0, 10.0));
    assert_eq!(p.clipboard, "copied");
    assert!(p
        .apps
        .iter()
        .any(|a| a.id.as_str() == "com.example.other" && a.focused));
    assert!(p
        .typed
        .iter()
        .any(|(w, t)| w.as_str() == "fixture-2" && t == "Tiếng Việt 😀"));
    assert!(p.held.is_empty(), "nothing is left held");
}

#[test]
fn enablement_needs_all_three_conditions() {
    let env = Env::new();
    let list = command(
        "g-control",
        control(),
        "keyboard.type",
        json!({"text": "x"}),
    );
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
            env.run(&mut s, &list),
            Err(RunError::Refused(FailureCode::CapabilityOff))
        );
        assert!(s.provider().performed.is_empty());
    }
    // The host's context must agree too.
    let mut s = session();
    let ctx = context(NOW, false);
    let r = s.run(Request {
        received: &received(NOW),
        cmd: &list,
        ctx: &ctx,
        store: &env.store,
        policy: &env.policy,
        approval: None,
        gateway_risk: Risk::Low,
        within_session_grant: true,
        takeover_promised: false,
    });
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
fn control_needs_control_access_in_the_foreground() {
    let env = Env::new();
    let mut s = session();
    let cap = env.capture(&mut s, "main");
    let args = json!({"capture_id": cap.as_str(), "x": 1, "y": 1, "button": "left", "count": 1});
    // A control action under observe access.
    let r = env.run(
        &mut s,
        &command("g-control", observe(), "pointer.click", args.clone()),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::WrongMode)));
    // Version 1 issues foreground commands only: a background one is malformed, and is
    // never escalated to the foreground.
    let background = Mode {
        access: Access::Control,
        presence: Presence::Background,
    };
    let r = env.run(
        &mut s,
        &command("g-control", background, "pointer.click", args),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::InvalidCommand)));
    assert_eq!(s.provider().performed, ["screen.capture"]);
}

#[test]
fn a_control_grant_covers_the_observe_actions_it_lists() {
    let env = Env::new();
    let mut s = session();
    // Under control access, and under observe access.
    for mode in [control(), observe()] {
        env.run(
            &mut s,
            &command("g-control", mode, "displays.list", json!({})),
        )
        .unwrap();
    }
    // Not the observe actions it does not list.
    let r = env.run(
        &mut s,
        &command("g-control", control(), "apps.list", json!({})),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::ActionNotGranted)));
    // An observe grant never covers control access, even for an observe action.
    let r = env.run(
        &mut s,
        &command("g-observe", control(), "apps.list", json!({})),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::WrongMode)));
}

#[test]
fn unknown_actions_and_bad_args_are_invalid() {
    let env = Env::new();
    let mut s = session();
    let invalid = Err(RunError::Refused(FailureCode::InvalidCommand));
    let r = env.run(
        &mut s,
        &command("g-control", control(), "shell.exec", json!({"cmd": "rm"})),
    );
    assert_eq!(r, invalid);
    // A pointer action without a capture.
    let r = env.run(
        &mut s,
        &command(
            "g-control",
            control(),
            "pointer.click",
            json!({"x": 1, "y": 1, "button": "left", "count": 1}),
        ),
    );
    assert_eq!(r, invalid);
    // Arguments naming another window than the command's target.
    let r = env.run(
        &mut s,
        &command_on(
            "g-control",
            control(),
            "window:fixture-1",
            "windows.focus",
            json!({"window_id": "other-1"}),
        ),
    );
    assert_eq!(r, invalid);
    assert!(s.provider().performed.is_empty());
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
            "keyboard.type",
            json!({"text": "x"}),
        ),
    );
    // The observe grant's mode does not cover control.
    assert_eq!(r, Err(RunError::Refused(FailureCode::WrongMode)));
    let r = env.run(
        &mut s,
        &command("g-control", observe(), "clipboard.read", json!({})),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::ActionNotGranted)));
    assert!(s.provider().performed.is_empty());
}

#[test]
fn clipboard_needs_a_grant_of_its_own() {
    let env = Env::new();
    let mut store = GrantStore::new();
    let window = store.consent_window().unwrap();
    let r = insert_consented(
        &mut store,
        &window,
        grant("g-mixed", control(), &["clipboard.read", "pointer.click"]),
        &context(NOW, true),
    );
    assert!(matches!(r, Err(GrantError::Invalid(_))), "{r:?}");
    let mut s = session();
    let r = env.run(
        &mut s,
        &command(
            "g-control",
            control(),
            "clipboard.write",
            json!({"text": "x"}),
        ),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::ActionNotGranted)));
    let r = env.run(
        &mut s,
        &command("g-clip", control(), "keyboard.type", json!({"text": "x"})),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::ActionNotGranted)));
    assert!(s.provider().performed.is_empty());
}

fn approval_for(cmd: &CommandEnvelope) -> Approval {
    Approval {
        approver_id: PrincipalId::new("user-1").unwrap(),
        approver_kind: ApproverKind::Human,
        command_id: cmd.command_id.clone(),
        step_up: true,
        workspace: cmd.tenant_id.clone(),
        agent: cmd.agent_id.clone(),
        device: cmd.device_id.clone(),
        resource: cmd.resource.clone(),
        action: cmd.action.clone(),
        params_digest: params_digest(&cmd.args),
        policy_epoch: 3,
        expires_at_ms: NOW + 60_000,
    }
}

#[test]
fn clipboard_read_is_high_risk_and_asks_in_a_session_grant() {
    let env = Env::new();
    let mut s = session();
    let read = command("g-clip", observe(), "clipboard.read", json!({}));
    // Adaptive (default): high risk asks even inside a session grant.
    let r = env.run_with(&mut s, &read, NOW, &adaptive_policy(), None);
    assert_eq!(r, Err(RunError::Refused(FailureCode::ApprovalRequired)));
    assert!(s.provider().performed.is_empty());
}

#[test]
fn an_approval_answers_one_command_once() {
    let env = Env::new();
    let mut s = session();
    let policy = adaptive_policy();
    let read = command("g-clip", observe(), "clipboard.read", json!({}));
    let approval = approval_for(&read);
    env.run_with(&mut s, &read, NOW, &policy, Some(&approval))
        .unwrap();
    let again = env.run_with(&mut s, &read, NOW + 1, &policy, Some(&approval));
    assert_eq!(again, Err(RunError::Refused(FailureCode::ApprovalRequired)));
    // An approval for one command does not answer another.
    let other = Cmd {
        grant_id: "g-clip",
        mode: observe(),
        resource: DESKTOP,
        target: "screen",
        command_id: "cmd-2",
    }
    .build("clipboard.read", json!({}));
    let r = env.run_with(&mut s, &other, NOW + 2, &policy, Some(&approval));
    assert_eq!(r, Err(RunError::Refused(FailureCode::ApprovalRequired)));
    assert_eq!(s.provider().performed, ["clipboard.read"]);
}

#[test]
fn security_layer_key_combinations_are_denied() {
    let env = Env::new();
    let mut s = session();
    for combo in [
        &["ctrl", "alt", "delete"][..],
        &["cmd", "alt", "delete"],
        &["super", "l"],
        &["cmd", "ctrl", "q"],
        &["fn", "ctrl", "alt", "delete"],
        &["super", "cmd", "alt", "escape"],
    ] {
        assert_eq!(
            env.run(&mut s, &key(combo)),
            Err(RunError::Refused(FailureCode::PolicyDenied)),
            "{combo:?}"
        );
    }
    assert!(s.provider().performed.is_empty());
}

#[test]
fn an_action_the_provider_lacks_is_an_unsupported_environment() {
    let env = Env::new();
    let mut s = ControlSession::new(
        FakeProvider {
            supported: vec!["screen.capture"],
            ..Default::default()
        },
        ON,
    );
    assert_eq!(
        env.run(&mut s, &key(&["ctrl", "s"])),
        Err(RunError::Refused(FailureCode::UnsupportedEnvironment))
    );
    assert!(s.provider().performed.is_empty());
}

#[test]
fn preflight_failures_are_explained_and_nothing_runs() {
    let env = Env::new();
    for (err, code) in [
        (
            ProviderError::OsPermissionMissing(Permission::Accessibility),
            FailureCode::OsPermissionMissing,
        ),
        (ProviderError::ScreenLocked, FailureCode::ScreenLocked),
        (ProviderError::SecureInput, FailureCode::SecureInput),
        (
            ProviderError::PermissionPrompt,
            FailureCode::TargetUnavailable,
        ),
        (
            ProviderError::UnsupportedEnvironment,
            FailureCode::UnsupportedEnvironment,
        ),
    ] {
        let mut s = ControlSession::new(
            FakeProvider {
                preflight_error: Some(err),
                ..Default::default()
            },
            ON,
        );
        assert_eq!(
            env.run(&mut s, &key(&["ctrl", "s"])),
            Err(RunError::Refused(code))
        );
        assert!(s.provider().performed.is_empty());
    }
}

#[test]
fn a_stop_prevents_the_effect_and_releases_held_input() {
    let env = Env::new();
    let mut s = session();
    env.store.device_lane().stop();
    let ctx = context(NOW, true);
    let r = s.run(Request {
        received: &received(NOW),
        cmd: &key(&["ctrl", "s"]),
        ctx: &ctx,
        store: &env.store,
        policy: &env.policy,
        approval: None,
        gateway_risk: Risk::Low,
        within_session_grant: true,
        takeover_promised: false,
    });
    assert_eq!(r, Err(RunError::Refused(FailureCode::Stopped)));
    assert!(s.provider().performed.is_empty());
    assert_eq!(s.provider().releases, 1);
}

#[test]
fn a_session_agent_or_resource_stop_also_prevents_the_effect() {
    let cmd = key(&["ctrl", "s"]);
    let lanes: [fn(&GrantStore, &CommandEnvelope); 3] = [
        |st, c| st.session_lane(&c.session_id).unwrap().stop(),
        |st, c| st.agent_lane(&c.agent_id).unwrap().stop(),
        |st, c| st.resource_lane(&c.resource).unwrap().stop(),
    ];
    for stop in lanes {
        let env = Env::new();
        let mut s = session();
        stop(&env.store, &cmd);
        assert_eq!(
            env.run(&mut s, &cmd),
            Err(RunError::Refused(FailureCode::Stopped))
        );
        assert!(s.provider().performed.is_empty());
        assert_eq!(s.provider().releases, 1);
        // The device lane and the other lanes are untouched; this lane stays stopped.
        assert_eq!(env.store.device_lane().state(), LaneState::Running);
        assert_eq!(
            env.run(&mut s, &cmd),
            Err(RunError::Refused(FailureCode::Stopped))
        );
    }
}

#[test]
fn an_approval_binds_to_the_exact_args() {
    let env = Env::new();
    let mut s = session();
    let read = command("g-clip", observe(), "clipboard.read", json!({}));
    // An approval for other args is refused by policy before any effect.
    let mut other = approval_for(&read);
    other.params_digest = params_digest(&serde_json::Map::from_iter([("x".to_string(), json!(1))]));
    let r = env.run_with(&mut s, &read, NOW, &adaptive_policy(), Some(&other));
    assert_eq!(r, Err(RunError::Refused(FailureCode::ApprovalRequired)));
    assert!(s.provider().performed.is_empty());
    // A command carrying an approval digest for other args is refused at the effect.
    let mut carried = read.clone();
    carried.approval = Some(dewee_device_protocol::CommandApproval {
        approval_id: dewee_device_protocol::ApprovalId::new("appr-1").unwrap(),
        params_digest: other.params_digest.clone(),
    });
    let r = env.run(&mut s, &carried);
    assert_eq!(r, Err(RunError::Refused(FailureCode::ApprovalMismatch)));
    assert!(s.provider().performed.is_empty());
}

#[test]
fn a_failure_after_start_is_an_unknown_outcome_and_releases_held_buttons() {
    let env = Env::new();
    let mut s = session();
    let cap = env.capture(&mut s, "main");
    s.provider_mut_for_tests().fail_after_press = true;
    let r = env.run(
        &mut s,
        &command(
            "g-control",
            control(),
            "pointer.drag",
            json!({"capture_id": cap.as_str(), "from": {"x": 0, "y": 0}, "to": {"x": 9, "y": 9}, "button": "left"}),
        ),
    );
    assert_eq!(r, Err(RunError::OutcomeUnknown));
    assert!(s.provider().held.is_empty(), "the held button was released");
    assert!(s.provider().releases >= 1);
}

#[test]
fn input_is_released_after_every_action() {
    let env = Env::new();
    let mut s = session();
    let before = s.provider().releases;
    env.run(&mut s, &key(&["ctrl", "s"])).unwrap();
    assert_eq!(s.provider().releases, before + 1);
}

#[test]
fn a_target_that_is_gone_is_refused_before_any_effect() {
    let env = Env::new();
    let mut s = session();
    // The window no longer exists, so it does not resolve inside the granted resource.
    let r = env.run(
        &mut s,
        &command_on(
            "g-control",
            control(),
            "window:gone",
            "windows.focus",
            json!({"window_id": "gone"}),
        ),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::WrongResource)));
    // An app the provider cannot find is a refusal, not an unknown outcome.
    let r = env.run(
        &mut s,
        &command(
            "g-control",
            control(),
            "apps.focus",
            json!({"app_id": "com.example.missing"}),
        ),
    );
    assert_eq!(r, Err(RunError::Refused(FailureCode::TargetUnavailable)));
}

fn on_app(target: &str, action: &str, args: Value) -> CommandEnvelope {
    Cmd {
        grant_id: "g-app",
        mode: control(),
        resource: APP,
        target,
        command_id: "cmd-1",
    }
    .build(action, args)
}

#[test]
fn an_app_grant_reaches_only_that_app_s_windows() {
    let env = Env::new();
    let mut s = session();
    env.run(
        &mut s,
        &on_app(
            "window:fixture-2",
            "windows.focus",
            json!({"window_id": "fixture-2"}),
        ),
    )
    .unwrap();
    assert_eq!(s.provider().performed, ["windows.focus"]);
    let refused = Err(RunError::Refused(FailureCode::WrongResource));
    // Another app's window, the whole screen and a display are outside the resource.
    assert_eq!(
        env.run(
            &mut s,
            &on_app(
                "window:other-1",
                "windows.focus",
                json!({"window_id": "other-1"}),
            ),
        ),
        refused
    );
    assert_eq!(
        env.run(
            &mut s,
            &on_app("screen", "screen.capture", json!({"target": "screen"})),
        ),
        refused
    );
    assert_eq!(
        env.run(
            &mut s,
            &on_app(
                "display:main",
                "screen.capture",
                json!({"target": "display", "display_id": "main"}),
            ),
        ),
        refused
    );
    // A window capture of the app is inside.
    let out = env
        .run(
            &mut s,
            &on_app(
                "window:fixture-1",
                "screen.capture",
                json!({"target": "window", "window_id": "fixture-1"}),
            ),
        )
        .unwrap();
    assert!(matches!(out, ActionOutput::Capture { .. }));
    assert_eq!(s.provider().performed, ["windows.focus", "screen.capture"]);
}

#[test]
fn the_target_is_resolved_by_the_provider_not_taken_from_the_context() {
    // The context says the window is the app's; the provider says it is gone.
    let env = Env::new();
    let mut s = session();
    let cmd = on_app(
        "window:fixture-1",
        "windows.focus",
        json!({"window_id": "fixture-1"}),
    );
    s.provider_mut_for_tests()
        .windows
        .retain(|w| w.id.as_str() != "fixture-1");
    let mut ctx = context(NOW, true);
    ctx.target = TargetState {
        target_id: cmd.target_id.clone(),
        resolved: Resolved::Window {
            app_id: "dev.dewee.fixture".into(),
        },
    };
    let r = s.run(Request {
        received: &received(NOW),
        cmd: &cmd,
        ctx: &ctx,
        store: &env.store,
        policy: &env.policy,
        approval: None,
        gateway_risk: Risk::Low,
        within_session_grant: true,
        takeover_promised: false,
    });
    assert_eq!(r, Err(RunError::Refused(FailureCode::WrongResource)));
    assert!(s.provider().performed.is_empty());
}

#[test]
fn the_fake_resolves_screen_displays_and_windows_with_their_app() {
    let p = FakeProvider::default();
    let r = |t: &str| p.resolve(&TargetId::new(t).unwrap()).resolved;
    assert_eq!(r("screen"), Resolved::Screen);
    assert_eq!(r("display:side"), Resolved::Display);
    assert_eq!(r("display:nope"), Resolved::Missing);
    assert_eq!(
        r("window:other-1"),
        Resolved::Window {
            app_id: "com.example.other".into()
        }
    );
    assert_eq!(r("window:nope"), Resolved::Missing);
    assert_eq!(r("app:dev.dewee.fixture"), Resolved::Missing);
}

#[test]
fn pointer_coordinates_follow_the_capture_they_name() {
    let env = Env::new();
    let mut s = session();
    let main = env.capture(&mut s, "main");
    let side = env.capture(&mut s, "side");
    // Multi-display: each capture maps on its own display.
    env.run(&mut s, &move_on(&side, 10, 10)).unwrap();
    assert_eq!(cursor(&s), (1450.0, 10.0));
    env.run(&mut s, &move_on(&main, 10, 10)).unwrap();
    assert_eq!(cursor(&s), (5.0, 5.0));
    // A region of the 2x display: its first pixel is point (100, 60).
    let zoom = env.capture_at(
        &mut s,
        "main",
        json!({"region": {"x": 200, "y": 120, "width": 400, "height": 300}}),
        NOW,
    );
    env.run(&mut s, &move_on(&zoom, 0, 0)).unwrap();
    assert_eq!(cursor(&s), (100.0, 60.0));
    env.run(&mut s, &move_on(&zoom, 40, 20)).unwrap();
    assert_eq!(cursor(&s), (120.0, 70.0));
    // Scaled down to 1440 wide: one pixel per point.
    let small = env.capture_at(&mut s, "main", json!({"max_width": 1440}), NOW);
    env.run(&mut s, &move_on(&small, 700, 300)).unwrap();
    assert_eq!(cursor(&s), (700.0, 300.0));
    // A point outside the image is invalid, not stale.
    assert_eq!(
        env.run(&mut s, &move_on(&zoom, 400, 0)),
        Err(RunError::Refused(FailureCode::InvalidCommand))
    );
}

#[test]
fn a_capture_expires_after_120_seconds() {
    let env = Env::new();
    let mut s = session();
    let cap = env.capture(&mut s, "main");
    env.run_at(&mut s, &move_on(&cap, 2, 2), NOW + CAPTURE_TTL_MS)
        .unwrap();
    assert_eq!(
        env.run_at(&mut s, &move_on(&cap, 2, 2), NOW + CAPTURE_TTL_MS + 1),
        Err(RunError::Refused(FailureCode::CaptureStale))
    );
    assert_eq!(s.provider().performed, ["screen.capture", "pointer.move"]);
}

#[test]
fn a_display_change_makes_earlier_captures_stale() {
    let env = Env::new();
    let mut s = session();
    let cap = env.capture(&mut s, "main");
    s.provider_mut_for_tests().display_generation += 1;
    assert_eq!(
        env.run(&mut s, &click_on(&cap, 2, 2)),
        Err(RunError::Refused(FailureCode::CaptureStale))
    );
    // A capture taken after the change works.
    let fresh = env.capture(&mut s, "main");
    env.run(&mut s, &click_on(&fresh, 2, 2)).unwrap();
}

#[test]
fn an_unknown_capture_is_stale() {
    let env = Env::new();
    let mut s = session();
    let unknown = CaptureId::new("cap-0193a5b0-0001").unwrap();
    assert_eq!(
        env.run(&mut s, &click_on(&unknown, 1, 1)),
        Err(RunError::Refused(FailureCode::CaptureStale))
    );
    assert!(s.provider().performed.is_empty());
}

#[test]
fn human_input_after_the_last_effect_takes_over() {
    let env = Env::new();
    let mut s = session();
    env.run_at(&mut s, &key(&["ctrl", "s"]), NOW).unwrap();
    // 200 ms later the person moved the mouse 50 ms ago, after the agent's input.
    s.provider_mut_for_tests().human_idle_ms = Some(50);
    let r = env.run_at(&mut s, &key(&["ctrl", "s"]), NOW + 200);
    assert_eq!(r, Err(RunError::Refused(FailureCode::TakenOver)));
    assert_eq!(env.store.device_lane().state(), LaneState::Paused);
    assert_eq!(s.provider().performed, ["keyboard.key"]);
    assert!(s.provider().releases >= 2);
    // Paused: nothing runs until a trusted resume and a fresh admission.
    assert_eq!(
        env.run_at(&mut s, &key(&["ctrl", "s"]), NOW + 300),
        Err(RunError::Refused(FailureCode::Paused))
    );
}

#[test]
fn human_input_before_the_last_effect_does_not_take_over() {
    let env = Env::new();
    let mut s = session();
    env.run_at(&mut s, &key(&["ctrl", "s"]), NOW).unwrap();
    s.provider_mut_for_tests().human_idle_ms = Some(500);
    env.run_at(&mut s, &key(&["ctrl", "s"]), NOW + 200).unwrap();
    // Observation never triggers takeover.
    s.provider_mut_for_tests().human_idle_ms = Some(0);
    env.run_at(
        &mut s,
        &command("g-observe", observe(), "displays.list", json!({})),
        NOW + 300,
    )
    .unwrap();
}

#[test]
fn an_input_that_failed_after_it_began_can_be_taken_over_too() {
    let env = Env::new();
    let mut s = session();
    s.provider_mut_for_tests().fail_after_press = true;
    assert_eq!(
        env.run_at(&mut s, &key(&["ctrl", "s"]), NOW),
        Err(RunError::OutcomeUnknown)
    );
    s.provider_mut_for_tests().human_idle_ms = Some(50);
    let r = env.run_at(&mut s, &key(&["ctrl", "s"]), NOW + 200);
    assert_eq!(r, Err(RunError::Refused(FailureCode::TakenOver)));
}

#[test]
fn a_person_who_acts_while_an_input_runs_takes_over() {
    // What the person does during the input, how it fails if it does, and what it answers.
    let during: [(Option<u64>, Option<ProviderError>, Option<RunError>); 4] = [
        (Some(0), None, None),
        (None, None, None),
        (
            Some(0),
            Some(ProviderError::FailedAfterStart),
            Some(RunError::OutcomeUnknown),
        ),
        (
            Some(0),
            Some(ProviderError::TakenOver),
            Some(RunError::Refused(FailureCode::TakenOver)),
        ),
    ];
    for (idle, fails, answers) in during {
        let env = Env::new();
        let mut s = session();
        s.provider_mut_for_tests().idle_during_input = Some(idle);
        s.provider_mut_for_tests().input_error = fails;
        let (clock, _) = counting_clock(|n| NOW + n);
        let r = env.run_received(
            &mut s,
            &key(&["ctrl", "s"]),
            &clock.receive(),
            &env.policy,
            None,
        );
        assert_eq!(r.err(), answers);
        assert_eq!(env.store.device_lane().state(), LaneState::Paused);
        assert!(s.provider().held.is_empty());
    }
}

#[test]
fn an_input_the_person_left_alone_pauses_nothing() {
    let env = Env::new();
    let mut s = session();
    s.provider_mut_for_tests().idle_during_input = Some(Some(60_000));
    let (clock, _) = counting_clock(|n| NOW + n);
    env.run_received(
        &mut s,
        &key(&["ctrl", "s"]),
        &clock.receive(),
        &env.policy,
        None,
    )
    .unwrap();
    assert_eq!(env.store.device_lane().state(), LaneState::Running);
}

#[test]
fn what_the_person_does_while_handing_over_takes_nothing_over() {
    let env = Env::new();
    let mut s = session();
    env.run_at(&mut s, &key(&["ctrl", "s"]), NOW).unwrap();
    // They touched the mouse 100 ms after that input, and were still from then on.
    s.provider_mut_for_tests().human_idle_ms = Some(1_100);
    s.hand_over();
    env.run_at(&mut s, &key(&["ctrl", "s"]), NOW + 1_200)
        .unwrap();
    // That input is the agent's again, so the next touch counts.
    s.provider_mut_for_tests().human_idle_ms = Some(50);
    let r = env.run_at(&mut s, &key(&["ctrl", "s"]), NOW + 1_400);
    assert_eq!(r, Err(RunError::Refused(FailureCode::TakenOver)));
}

#[test]
fn the_first_input_waits_until_the_person_is_still_and_pauses_nothing() {
    let env = Env::new();
    let mut s = session();
    let first = |s: &mut ControlSession<FakeProvider>, at: u64| {
        // However often they touch it, the input is refused and nothing pauses.
        for (i, idle) in [0, 50, 400, 0, 999].into_iter().enumerate() {
            let ran = s.provider().performed.len();
            s.provider_mut_for_tests().human_idle_ms = Some(idle);
            let r = env.run_at(s, &key(&["ctrl", "s"]), at + i as u64);
            assert_eq!(r, Err(RunError::Refused(FailureCode::Busy)), "idle {idle}");
            assert_eq!(env.store.device_lane().state(), LaneState::Running);
            assert_eq!(s.provider().performed.len(), ran);
        }
        s.provider_mut_for_tests().human_idle_ms = Some(1_000);
        env.run_at(s, &key(&["ctrl", "s"]), at + 10).unwrap();
    };
    // The very first input, and the first one after a hand-over.
    first(&mut s, NOW);
    s.hand_over();
    first(&mut s, NOW + 5_000);
}

#[test]
fn looking_does_not_wait_until_the_person_is_still() {
    let env = Env::new();
    let mut s = session();
    s.provider_mut_for_tests().human_idle_ms = Some(0);
    env.run_at(
        &mut s,
        &command("g-observe", observe(), "displays.list", json!({})),
        NOW,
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
    assert_eq!(s.provider().info().takeover, TakeoverSupport::BestEffort);
    env.run_at(&mut s, &key(&["ctrl", "s"]), NOW).unwrap();
    env.run_at(&mut s, &key(&["ctrl", "s"]), NOW + 100).unwrap();
}

#[test]
fn dropping_the_session_releases_held_input() {
    let mut s = session();
    s.halt();
    assert_eq!(s.provider().releases, 1);
    let released = std::rc::Rc::new(std::cell::Cell::new(false));
    struct Probe(std::rc::Rc<std::cell::Cell<bool>>, FakeProvider);
    impl DesktopProvider for Probe {
        fn info(&self) -> crate::ProviderInfo {
            self.1.info()
        }
        fn background_support(&self) -> crate::BackgroundSupport {
            self.1.background_support()
        }
        fn preflight_elements(&mut self, app: &AppId) -> Result<(), ProviderError> {
            self.1.preflight_elements(app)
        }
        fn find_elements(
            &mut self,
            app: &AppId,
            query: &crate::ElementQuery,
        ) -> Result<crate::FoundElements, ProviderError> {
            self.1.find_elements(app, query)
        }
        fn read_element(
            &mut self,
            app: &AppId,
            handle: &crate::ElementHandle,
        ) -> Result<crate::ElementNode, ProviderError> {
            self.1.read_element(app, handle)
        }
        fn press_element(
            &mut self,
            app: &AppId,
            handle: &crate::ElementHandle,
        ) -> Result<(), ProviderError> {
            self.1.press_element(app, handle)
        }
        fn set_element_value(
            &mut self,
            app: &AppId,
            handle: &crate::ElementHandle,
            value: &str,
        ) -> Result<(), ProviderError> {
            self.1.set_element_value(app, handle, value)
        }
        fn person_using(&mut self, app: &AppId) -> bool {
            self.1.person_using(app)
        }
        fn app_aliases(&self, apps: &[AppId]) -> Vec<Vec<AppId>> {
            self.1.app_aliases(apps)
        }
        fn app_identity(&self, app: &AppId) -> Option<Vec<String>> {
            self.1.app_identity(app)
        }
        fn window_document(&self, app: &AppId, window: &crate::WindowId) -> Option<String> {
            self.1.window_document(app, window)
        }
        fn element_lanes(&self) -> Option<crate::ElementLanes> {
            self.1.element_lanes()
        }
        fn bind_window(
            &mut self,
            app: &AppId,
            window: &crate::WindowId,
        ) -> Result<crate::WindowBinding, ProviderError> {
            self.1.bind_window(app, window)
        }
        fn picture_window(
            &mut self,
            app: &AppId,
            binding: &crate::WindowBinding,
            max_width: Option<u32>,
            format: crate::ImageFormat,
            quality: u8,
        ) -> Result<crate::Picture, ProviderError> {
            self.1
                .picture_window(app, binding, max_width, format, quality)
        }
        fn preflight(&mut self, a: &DesktopAction) -> Result<(), ProviderError> {
            self.1.preflight(a)
        }
        fn perform(
            &mut self,
            a: &DesktopAction,
            p: &[OsPoint],
            f: &FocusConstraint,
        ) -> Result<ActionOutput, ProviderError> {
            self.1.perform(a, p, f)
        }
        fn release_all(&mut self) {
            self.0.set(true);
        }
        fn ms_since_human_input(&mut self) -> Option<u64> {
            None
        }
        fn resolve(&self, t: &TargetId) -> TargetState {
            self.1.resolve(t)
        }
        fn display_generation(&self) -> u64 {
            0
        }
        fn displays(&self) -> Vec<DisplayInfo> {
            Vec::new()
        }
        fn drawn_apps(&self) -> Option<Vec<AppId>> {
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
fn nothing_is_left_held_after_key_combinations_or_modified_clicks() {
    let env = Env::new();
    let mut s = session();
    env.run(&mut s, &key(&["cmd", "shift", "z"])).unwrap();
    let cap = env.capture(&mut s, "main");
    env.run(
        &mut s,
        &command(
            "g-control",
            control(),
            "pointer.click",
            json!({"capture_id": cap.as_str(), "x": 1, "y": 1, "button": "left", "count": 1, "modifiers": ["cmd", "alt"]}),
        ),
    )
    .unwrap();
    assert!(s.provider().held.iter().all(|h| !matches!(h, Held::Key(_))));
    assert!(s.provider().held.is_empty());
}

#[test]
fn parse_table_matches_the_fake_support_list() {
    let names: Vec<&str> = FakeProvider::default().supported;
    assert_eq!(names, DesktopAction::NAMES);
}

impl ControlSession<FakeProvider> {
    fn provider_mut_for_tests(&mut self) -> &mut FakeProvider {
        self.provider.get_mut()
    }
}

#[test]
fn a_capture_of_the_desktop_cannot_aim_a_click_granted_on_one_app() {
    let env = Env::new();
    let mut s = session();
    let desktop = env.capture(&mut s, "main");
    let click = on_app(
        "window:fixture-1",
        "pointer.click",
        json!({"capture_id": desktop.as_str(), "x": 2, "y": 2, "button": "left", "count": 1}),
    );
    assert_eq!(
        env.run(&mut s, &click),
        Err(RunError::Refused(FailureCode::WrongResource))
    );
    assert_eq!(s.provider().performed, ["screen.capture"]);
}

#[test]
fn a_second_control_command_in_flight_is_busy_and_uses_nothing_up() {
    let env = Env::new();
    let mut s = session();
    // Strict policy: this control command runs only with a human approval.
    let strict = Policy {
        epoch: 3,
        layers: vec![PolicyLayer {
            mode: Some(GovernanceMode::Strict),
            ..Default::default()
        }],
    };
    let cmd = key(&["ctrl", "s"]);
    let approval = approval_for(&cmd);
    let in_flight = CommandId::new("cmd-0").unwrap();
    let held = env.store.control_slot().begin(&in_flight).unwrap();
    let r = env.run_with(&mut s, &cmd, NOW, &strict, Some(&approval));
    assert_eq!(r, Err(RunError::Refused(FailureCode::Busy)));
    assert!(FailureCode::Busy.is_retryable());
    assert!(s.provider().performed.is_empty());
    // Observe commands overlap with it.
    let list = command("g-observe", observe(), "displays.list", json!({}));
    assert!(env.run(&mut s, &list).is_ok());
    drop(held);
    // The busy refusal used nothing up: the same approval still answers the command, and
    // the command runs and frees the slot after the effect.
    env.run_with(&mut s, &cmd, NOW, &strict, Some(&approval))
        .unwrap();
    assert_eq!(s.provider().performed, ["displays.list", "keyboard.key"]);
    assert_eq!(env.store.control_slot().holder(), None);
    // Now it is used.
    let again = env.run_with(&mut s, &cmd, NOW, &strict, Some(&approval));
    assert_eq!(again, Err(RunError::Refused(FailureCode::ApprovalRequired)));
}

/// A large display: PNG is 4 bytes a pixel, JPEG one byte a pixel at quality 100 and
/// proportionally less below it.
fn large_display(format: ImageFormat, width: u32, height: u32, quality: u8) -> usize {
    let pixels = width as usize * height as usize;
    match format {
        ImageFormat::Png => pixels * 4,
        ImageFormat::Jpeg => pixels * usize::from(quality) / 100,
    }
}

#[test]
fn a_capture_over_the_size_limit_is_sent_as_a_smaller_jpeg_that_fits() {
    let env = Env::new();
    let mut s = session();
    s.provider_mut_for_tests().encoded_size = large_display;
    let Ok(ActionOutput::Capture { capture_id, frame }) = env.run(
        &mut s,
        &command_on(
            "g-observe",
            observe(),
            "display:main",
            "screen.capture",
            json!({"target": "display", "display_id": "main"}),
        ),
    ) else {
        panic!("expected a capture")
    };
    assert!((1..=MAX_CAPTURE_IMAGE_BYTES).contains(&frame.data.len()));
    assert_eq!(frame.format, ImageFormat::Jpeg);
    // The recorded transform is the one of the image actually returned.
    let first = s.provider().recaptures[0];
    assert_eq!(first.1, 80);
    let recorded = s.provider().recaptures.last().copied().unwrap();
    assert_eq!(frame.transform.width, recorded.0.min(frame.transform.width));
    assert!(s.captures().len() == 1);
    // Pointer coordinates map through the smaller image's transform.
    env.run(&mut s, &click_on(&capture_id, 1, 1)).unwrap();
}

#[test]
fn a_capture_that_cannot_fit_fails_with_a_clear_code_and_records_nothing() {
    let env = Env::new();
    let mut s = session();
    s.provider_mut_for_tests().encoded_size = |_, _, _, _| MAX_CAPTURE_IMAGE_BYTES + 1;
    let cmd = command_on(
        "g-observe",
        observe(),
        "display:main",
        "screen.capture",
        json!({"target": "display", "display_id": "main"}),
    );
    assert_eq!(
        env.run(&mut s, &cmd),
        Err(RunError::Refused(FailureCode::ProviderFailed))
    );
    assert!(s.captures().is_empty());
    // Every quality at the capture's own width, half of it and a quarter: no more.
    let tries = s.provider().recaptures.clone();
    let w = tries[0].0;
    let mut ladder = Vec::new();
    for width in [w, w / 2, w / 4].into_iter().filter(|&x| x >= 160) {
        ladder.extend([80, 60, 40].map(|q| (width, q)));
    }
    assert_eq!(tries, ladder);
    assert!(tries.len() <= crate::session::MAX_RECAPTURES);
    assert_eq!(crate::session::MAX_RECAPTURES, 9);
    // An empty image is never sent either.
    s.provider_mut_for_tests().encoded_size = |_, _, _, _| 0;
    assert_eq!(
        env.run(&mut s, &cmd),
        Err(RunError::Refused(FailureCode::ProviderFailed))
    );
}

#[test]
fn capture_ids_are_random_and_follow_the_contract_id_rules() {
    let env = Env::new();
    let mut s = session();
    let mut seen = std::collections::BTreeSet::new();
    for _ in 0..32 {
        let id = env.capture(&mut s, "main");
        let text = id.as_str();
        let hex = text.strip_prefix("cap-").expect("cap- prefix");
        assert_eq!(hex.len(), 32, "{text}");
        assert!(hex
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
        assert!(CommandId::new(text).is_ok(), "a contract id: {text}");
        assert!(seen.insert(text.to_string()), "unique: {text}");
    }
}

#[test]
fn a_stop_after_admission_prevents_the_effect_and_releases_held_input() {
    let cmd = key(&["ctrl", "s"]);
    let lanes: [fn(&GrantStore, &CommandEnvelope) -> std::sync::Arc<dewee_device_broker::StopLane>;
        4] = [
        |st, _| st.device_lane().clone(),
        |st, c| st.session_lane(&c.session_id).unwrap().clone(),
        |st, c| st.agent_lane(&c.agent_id).unwrap().clone(),
        |st, c| st.resource_lane(&c.resource).unwrap().clone(),
    ];
    for lane in lanes {
        let env = Env::new();
        let mut s = session();
        s.provider_mut_for_tests().stop_during_preflight = Some(lane(&env.store, &cmd));
        assert_eq!(
            env.run(&mut s, &cmd),
            Err(RunError::Refused(FailureCode::Stopped))
        );
        assert!(s.provider().performed.is_empty());
        assert_eq!(s.provider().releases, 1);
        assert_eq!(env.store.control_slot().holder(), None);
    }
}

fn too_large_capture() -> CommandEnvelope {
    command_on(
        "g-observe",
        observe(),
        "display:main",
        "screen.capture",
        json!({"target": "display", "display_id": "main"}),
    )
}

#[test]
fn a_stop_while_a_capture_is_fitted_ends_it_at_once() {
    let cmd = too_large_capture();
    let lanes: [fn(&GrantStore, &CommandEnvelope) -> std::sync::Arc<dewee_device_broker::StopLane>;
        4] = [
        |st, _| st.device_lane().clone(),
        |st, c| st.session_lane(&c.session_id).unwrap().clone(),
        |st, c| st.agent_lane(&c.agent_id).unwrap().clone(),
        |st, c| st.resource_lane(&c.resource).unwrap().clone(),
    ];
    for lane in lanes {
        let env = Env::new();
        let mut s = session();
        s.provider_mut_for_tests().encoded_size = |_, _, _, _| MAX_CAPTURE_IMAGE_BYTES + 1;
        s.provider_mut_for_tests().stop_during_recapture = Some(lane(&env.store, &cmd));
        assert_eq!(
            env.run(&mut s, &cmd),
            Err(RunError::Refused(FailureCode::Stopped))
        );
        // The recapture during which the stop landed was the last one.
        assert_eq!(s.provider().recaptures.len(), 1);
        assert!(s.captures().is_empty());
    }
}

#[test]
fn a_pause_while_a_capture_is_fitted_ends_it_even_after_a_resume() {
    let env = Env::new();
    let paused = env.store.device_lane().clone();
    // Reads: the receipt, the start of the run, the effect's time, then the first
    // recapture's deadline check, after its lane check. A pause and resume land there.
    let (clock, _) = counting_clock(move |n| {
        if n == 3 {
            paused.pause();
            paused.resume();
        }
        NOW
    });
    let mut s = session();
    s.provider_mut_for_tests().encoded_size = |_, _, _, _| MAX_CAPTURE_IMAGE_BYTES + 1;
    assert_eq!(
        env.run_received(
            &mut s,
            &too_large_capture(),
            &clock.receive(),
            &env.policy,
            None
        ),
        Err(RunError::Refused(FailureCode::Paused))
    );
    assert_eq!(s.provider().recaptures.len(), 1);
    assert!(s.captures().is_empty());
}

#[test]
fn a_capture_fitted_past_its_deadline_ends_with_deadline_exceeded() {
    let env = Env::new();
    let cmd = too_large_capture();
    let deadline = cmd.local_deadline_ms(NOW);
    // Reads: the receipt, the start of the run, the effect's time and the first
    // recapture's check are in time; the clock then passes the deadline.
    let (clock, reads) = counting_clock(move |n| if n < 4 { NOW } else { deadline + 1 });
    let mut s = session();
    s.provider_mut_for_tests().encoded_size = |_, _, _, _| MAX_CAPTURE_IMAGE_BYTES + 1;
    assert_eq!(
        env.run_received(&mut s, &cmd, &clock.receive(), &env.policy, None),
        Err(RunError::Refused(FailureCode::DeadlineExceeded))
    );
    assert_eq!(s.provider().recaptures.len(), 1);
    assert_eq!(reads.load(std::sync::atomic::Ordering::SeqCst), 5);
    assert!(s.captures().is_empty());
}

#[test]
fn a_stop_during_a_recapture_that_fits_still_ends_the_command() {
    let env = Env::new();
    let cmd = too_large_capture();
    let mut s = session();
    // The first image is too large; the first recapture fits, but a stop lands during it.
    s.provider_mut_for_tests().encoded_size = |format, _, _, _| match format {
        ImageFormat::Png => MAX_CAPTURE_IMAGE_BYTES + 1,
        ImageFormat::Jpeg => 64,
    };
    s.provider_mut_for_tests().stop_during_recapture =
        Some(env.store.session_lane(&cmd.session_id).unwrap().clone());
    assert_eq!(
        env.run(&mut s, &cmd),
        Err(RunError::Refused(FailureCode::Stopped))
    );
    assert_eq!(s.provider().recaptures.len(), 1);
    assert!(s.captures().is_empty());
}

#[test]
fn the_session_takes_both_times_from_the_received_clock() {
    let env = Env::new();
    let list = command_on(
        "g-observe",
        observe(),
        "display:main",
        "displays.list",
        json!({}),
    );
    let run =
        |s: &mut ControlSession<FakeProvider>, received: &Received, ctx: &AuthorityContext| {
            s.run(Request {
                received,
                cmd: &list,
                ctx,
                store: &env.store,
                policy: &env.policy,
                approval: None,
                gateway_risk: Risk::Low,
                within_session_grant: true,
                takeover_promised: false,
            })
        };
    let mut s = session();
    // The host's context claims times past the deadline; the received clock is in time,
    // and it is the one the session uses.
    let mut ctx = context(NOW, true);
    ctx.now_ms = u64::MAX;
    ctx.received_at_ms = 0;
    assert!(run(&mut s, &received(NOW), &ctx).is_ok());
    // Received in time, but the clock has since passed the deadline.
    let (clock, _) = counting_clock(|n| if n == 0 { NOW } else { NOW + 40_000 });
    assert_eq!(
        run(&mut s, &clock.receive(), &context(NOW, true)),
        Err(RunError::Refused(FailureCode::DeadlineExceeded))
    );
}

/// A command under the app grant's keyboard grant, aimed at `window`.
fn keys_on(window: &str, action: &str, args: Value) -> CommandEnvelope {
    Cmd {
        grant_id: "g-keys",
        mode: control(),
        resource: APP,
        target: &format!("window:{window}"),
        command_id: "cmd-1",
    }
    .build(action, args)
}

/// Text that the fake types in three chunks.
fn three_chunks() -> String {
    "a".repeat(FAKE_TYPE_CHUNK * 2 + 5)
}

#[test]
fn typing_stops_when_focus_moves_to_another_app_and_the_outcome_is_unknown() {
    let env = Env::new();
    // After the first chunk, another app takes keyboard focus.
    let fake = FakeProvider {
        focus_moves: Some((1, WindowId::new("other-1").unwrap())),
        ..FakeProvider::default()
    };
    let mut s = ControlSession::new(fake, ON);
    let r = env.run(
        &mut s,
        &keys_on(
            "fixture-1",
            "keyboard.type",
            json!({ "text": three_chunks() }),
        ),
    );
    assert_eq!(r, Err(RunError::OutcomeUnknown));
    let p = s.provider();
    // Only the first chunk was typed, and into the target window.
    assert_eq!(p.typed.len(), 1);
    assert_eq!(p.typed[0].0.as_str(), "fixture-1");
    assert!(p.typed.iter().all(|(w, _)| w.as_str() != "other-1"));
    assert!(p.held.is_empty());
}

#[test]
fn a_modifier_held_when_focus_moves_is_released_and_the_key_is_not_sent() {
    let env = Env::new();
    // Focus moves right after `ctrl` goes down, before `s`.
    let fake = FakeProvider {
        focus_moves: Some((1, WindowId::new("other-1").unwrap())),
        ..FakeProvider::default()
    };
    let mut s = ControlSession::new(fake, ON);
    let r = env.run(
        &mut s,
        &keys_on(
            "fixture-1",
            "keyboard.key",
            json!({ "keys": ["ctrl", "s"] }),
        ),
    );
    assert_eq!(r, Err(RunError::OutcomeUnknown));
    let p = s.provider();
    assert!(p.typed.is_empty(), "{:?}", p.typed);
    assert!(p.held.is_empty());
    assert!(p.releases >= 1);
}

#[test]
fn keys_are_refused_with_nothing_sent_when_another_window_has_focus() {
    let env = Env::new();
    let mut s = session();
    // fixture-1 has focus; the command aims at fixture-2 of the same app.
    for (action, args) in [
        ("keyboard.type", json!({ "text": "hi" })),
        ("keyboard.key", json!({ "keys": ["ctrl", "s"] })),
    ] {
        let r = env.run(&mut s, &keys_on("fixture-2", action, args));
        assert_eq!(r, Err(RunError::Refused(FailureCode::TargetUnavailable)));
    }
    let p = s.provider();
    assert!(p.typed.is_empty());
    assert_eq!(p.input_events, 0);
    assert!(p.held.is_empty());
}

#[test]
fn a_click_landing_on_another_app_s_window_is_refused_under_an_app_grant() {
    let env = Env::new();
    let mut fake = FakeProvider::default();
    // Another app's window lies on top of part of the fixture window.
    let other = fake
        .windows
        .iter()
        .position(|w| w.id.as_str() == "other-1")
        .unwrap();
    let mut on_top = fake.windows.remove(other);
    on_top.bounds = crate::Bounds {
        x: 150,
        y: 150,
        width: 200,
        height: 200,
    };
    on_top.display = DisplayId::new("main").unwrap();
    fake.windows.insert(0, on_top);
    let mut s = ControlSession::new(fake, ON);
    let capture = match env.run(
        &mut s,
        &on_app(
            "window:fixture-1",
            "screen.capture",
            json!({"target": "window", "window_id": "fixture-1"}),
        ),
    ) {
        Ok(ActionOutput::Capture { capture_id, .. }) => capture_id,
        other => panic!("expected a capture, got {other:?}"),
    };
    let click = |x: i64, y: i64| {
        on_app(
            "window:fixture-1",
            "pointer.click",
            json!({"capture_id": capture.as_str(), "x": x, "y": y, "button": "left", "count": 1}),
        )
    };
    // At (100, 100) in the capture's pixels: OS (150, 150), on the other app's window.
    let r = env.run(&mut s, &click(100, 100));
    assert_eq!(r, Err(RunError::Refused(FailureCode::TargetUnavailable)));
    assert_eq!(s.provider().input_events, 0);
    assert_eq!(s.provider().cursor, (0.0, 0.0));
    // Beside it, on the fixture window itself, the click runs.
    env.run(&mut s, &click(10, 10)).unwrap();
    assert_eq!(s.provider().cursor, (105.0, 105.0));
}

#[test]
fn a_whole_computer_grant_types_wherever_focus_is() {
    let env = Env::new();
    let fake = FakeProvider {
        focus_moves: Some((1, WindowId::new("other-1").unwrap())),
        ..FakeProvider::default()
    };
    let mut s = ControlSession::new(fake, ON);
    let cmd = command(
        "g-control",
        control(),
        "keyboard.type",
        json!({ "text": three_chunks() }),
    );
    env.run(&mut s, &cmd).unwrap();
    let p = s.provider();
    let windows: Vec<&str> = p.typed.iter().map(|(w, _)| w.as_str()).collect();
    assert_eq!(windows, ["fixture-1", "other-1", "other-1"]);
}

/// A command under the app grant that also opens and focuses apps and drags.
fn nav_on(target: &str, action: &str, args: Value) -> CommandEnvelope {
    Cmd {
        grant_id: "g-app-nav",
        mode: control(),
        resource: APP,
        target,
        command_id: "cmd-1",
    }
    .build(action, args)
}

/// A fake whose other app has a window lying over part of the fixture window, at OS
/// (150, 150) to (350, 350).
fn other_window_on_top() -> FakeProvider {
    let mut fake = FakeProvider::default();
    let other = fake
        .windows
        .iter()
        .position(|w| w.id.as_str() == "other-1")
        .unwrap();
    let mut on_top = fake.windows.remove(other);
    on_top.bounds = crate::Bounds {
        x: 150,
        y: 150,
        width: 200,
        height: 200,
    };
    on_top.display = DisplayId::new("main").unwrap();
    fake.windows.insert(0, on_top);
    fake
}

/// Captures the fixture window under the navigation grant.
fn capture_fixture(env: &Env, s: &mut ControlSession<FakeProvider>) -> CaptureId {
    match env.run(
        s,
        &nav_on(
            "window:fixture-1",
            "screen.capture",
            json!({"target": "window", "window_id": "fixture-1"}),
        ),
    ) {
        Ok(ActionOutput::Capture { capture_id, .. }) => capture_id,
        other => panic!("expected a capture, got {other:?}"),
    }
}

#[test]
fn apps_and_windows_outside_an_app_grant_are_neither_opened_nor_focused() {
    let env = Env::new();
    let mut s = session();
    let before_apps = s.provider().apps.clone();
    let before_windows = s.provider().windows.clone();
    for (target, action, args) in [
        (
            "screen",
            "apps.open",
            json!({"app_id": "com.example.other"}),
        ),
        (
            "screen",
            "apps.focus",
            json!({"app_id": "com.example.other"}),
        ),
        (
            "window:fixture-1",
            "apps.open",
            json!({"app_id": "com.example.other"}),
        ),
        (
            "window:fixture-1",
            "apps.focus",
            json!({"app_id": "com.example.other"}),
        ),
        (
            "window:other-1",
            "windows.focus",
            json!({"window_id": "other-1"}),
        ),
        (
            "window:fixture-1",
            "windows.focus",
            json!({"window_id": "other-1"}),
        ),
    ] {
        let r = env.run(&mut s, &nav_on(target, action, args));
        assert!(
            matches!(r, Err(RunError::Refused(_))),
            "{action} on {target}: {r:?}"
        );
    }
    let p = s.provider();
    assert_eq!(p.apps, before_apps);
    assert_eq!(p.windows, before_windows);
    assert_eq!(p.input_events, 0);
}

#[test]
fn a_drag_dropped_on_another_app_s_window_is_refused_before_any_input() {
    let env = Env::new();
    let mut s = ControlSession::new(other_window_on_top(), ON);
    let capture = capture_fixture(&env, &mut s);
    let drag = |to: i64| {
        nav_on(
            "window:fixture-1",
            "pointer.drag",
            json!({"capture_id": capture.as_str(), "from": {"x": 10, "y": 10}, "to": {"x": to, "y": to}, "button": "left"}),
        )
    };
    // From the fixture window, at OS (105, 105), onto the other app's at (150, 150).
    let r = env.run(&mut s, &drag(100));
    assert_eq!(r, Err(RunError::Refused(FailureCode::TargetUnavailable)));
    {
        let p = s.provider();
        assert_eq!(p.input_events, 0);
        assert_eq!(p.cursor, (0.0, 0.0));
        assert!(p.held.is_empty());
    }
    // Within the fixture window, the drag runs.
    env.run(&mut s, &drag(20)).unwrap();
    assert_eq!(s.provider().cursor, (110.0, 110.0));
}

#[test]
fn a_click_with_modifiers_is_refused_when_another_app_has_keyboard_focus() {
    let env = Env::new();
    let mut s = session();
    let capture = capture_fixture(&env, &mut s);
    for w in &mut s.provider_mut_for_tests().windows {
        w.focused = w.id.as_str() == "other-1";
    }
    let click = |modifiers: Option<Value>| {
        let mut args =
            json!({"capture_id": capture.as_str(), "x": 10, "y": 10, "button": "left", "count": 1});
        if let Some(m) = modifiers {
            args["modifiers"] = m;
        }
        nav_on("window:fixture-1", "pointer.click", args)
    };
    // The modifier would go to the other app: refused, nothing sent.
    let r = env.run(&mut s, &click(Some(json!(["cmd"]))));
    assert_eq!(r, Err(RunError::Refused(FailureCode::TargetUnavailable)));
    assert_eq!(s.provider().input_events, 0);
    assert!(s.provider().held.is_empty());
    // A plain click on the fixture window sends no key, so it runs.
    env.run(&mut s, &click(None)).unwrap();
    assert_eq!(s.provider().cursor, (105.0, 105.0));
}

#[test]
fn a_modifier_click_stops_when_focus_moves_after_the_pointer_moved() {
    let env = Env::new();
    let fake = FakeProvider {
        focus_moves: Some((1, WindowId::new("other-1").unwrap())),
        ..FakeProvider::default()
    };
    let mut s = ControlSession::new(fake, ON);
    let capture = capture_fixture(&env, &mut s);
    let r = env.run(
        &mut s,
        &nav_on(
            "window:fixture-1",
            "pointer.click",
            json!({"capture_id": capture.as_str(), "x": 10, "y": 10, "button": "left", "count": 1, "modifiers": ["cmd", "shift"]}),
        ),
    );
    assert_eq!(r, Err(RunError::OutcomeUnknown));
    let p = s.provider();
    // Only the move was sent; no modifier or button stayed down.
    assert_eq!(p.input_events, 1);
    assert!(p.held.is_empty());
}

#[test]
fn a_click_on_another_window_of_the_same_app_is_refused_under_a_window_target() {
    let env = Env::new();
    let mut fake = FakeProvider::default();
    // The app's first window lies over part of its second one.
    let first = fake
        .windows
        .iter()
        .position(|w| w.id.as_str() == "fixture-1")
        .unwrap();
    let mut on_top = fake.windows.remove(first);
    on_top.bounds = crate::Bounds {
        x: 1600,
        y: 100,
        width: 200,
        height: 200,
    };
    on_top.display = DisplayId::new("side").unwrap();
    fake.windows.insert(0, on_top);
    let mut s = ControlSession::new(fake, ON);
    let capture = match env.run(
        &mut s,
        &nav_on(
            "window:fixture-2",
            "screen.capture",
            json!({"target": "window", "window_id": "fixture-2"}),
        ),
    ) {
        Ok(ActionOutput::Capture { capture_id, .. }) => capture_id,
        other => panic!("expected a capture, got {other:?}"),
    };
    let click = |x: i64, y: i64| {
        nav_on(
            "window:fixture-2",
            "pointer.click",
            json!({"capture_id": capture.as_str(), "x": x, "y": y, "button": "left", "count": 1}),
        )
    };
    // OS (1640, 150) is on fixture-1: the same app, but not the target window.
    let r = env.run(&mut s, &click(100, 100));
    assert_eq!(r, Err(RunError::Refused(FailureCode::TargetUnavailable)));
    assert_eq!(s.provider().input_events, 0);
    // OS (1550, 60) is on fixture-2 itself.
    env.run(&mut s, &click(10, 10)).unwrap();
    assert_eq!(s.provider().cursor, (1550.0, 60.0));
}

// ---- Folder commands: the same session, lanes, enablement, policy and grant checks ----

mod folders {
    use super::*;
    use crate::{FilesAction, FolderProvider, WriteMode};
    use dewee_device_broker::{FolderId, FolderIdentity, PickedFolder};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    /// A folder provider that records what reached it and touches no file system.
    #[derive(Clone)]
    struct FakeFolders {
        folder: ResourceRef,
        calls: Arc<Mutex<Vec<&'static str>>>,
        intact: Arc<AtomicBool>,
        fail: Arc<Mutex<Option<ProviderError>>>,
    }

    impl FakeFolders {
        fn calls(&self) -> Vec<&'static str> {
            self.calls.lock().unwrap().clone()
        }
    }

    impl FolderProvider for FakeFolders {
        fn inspect(&self, _path: &str) -> Result<PickedFolder, ProviderError> {
            Err(ProviderError::UnsupportedAction)
        }

        fn open(&mut self, _id: &FolderId, _f: &PickedFolder) -> Result<(), ProviderError> {
            Ok(())
        }

        fn close(&mut self, _id: &FolderId) {}

        fn resolve(&self, target: &TargetId) -> TargetState {
            let here =
                target.as_str() == self.folder.as_str() && self.intact.load(Ordering::SeqCst);
            TargetState {
                target_id: target.clone(),
                resolved: if here {
                    Resolved::Folder
                } else {
                    Resolved::Missing
                },
            }
        }

        fn perform(
            &self,
            _resource: &ResourceRef,
            action: &FilesAction,
        ) -> Result<ActionOutput, ProviderError> {
            self.calls.lock().unwrap().push(action.name());
            if let Some(e) = self.fail.lock().unwrap().clone() {
                return Err(e);
            }
            Ok(match action {
                FilesAction::List { .. } => ActionOutput::FolderEntries {
                    entries: Vec::new(),
                    truncated: false,
                },
                FilesAction::Read { .. } => ActionOutput::FileContent {
                    content: b"hi".to_vec(),
                    size_bytes: 2,
                    truncated: false,
                },
                FilesAction::Write { content, .. } => ActionOutput::Written {
                    bytes_written: content.len() as u64,
                },
            })
        }
    }

    struct FolderEnv {
        env: Env,
        folder: String,
        fake: FakeFolders,
    }

    const ALL_FILES: &[&str] = &["files.list", "files.read", "files.write"];

    fn folder_env() -> FolderEnv {
        let mut env = Env::new();
        let window = {
            // A fresh store: its consent window was not taken yet.
            let mut store = GrantStore::new();
            let window = store.consent_window().unwrap();
            env.store = store;
            window
        };
        let ctx = context(NOW, true);
        let id = env
            .store
            .register_folder(
                &window,
                &dewee_device_broker::FolderOwner {
                    tenant_id: ctx.tenant_id.clone(),
                    principal_id: ctx.principal_id.clone(),
                },
                PickedFolder {
                    path: "/home/someone/Reports".into(),
                    label: "Reports".into(),
                    identity: FolderIdentity {
                        dev: 1,
                        ino: 2,
                        created_ns: 0,
                    },
                },
                NOW,
            )
            .unwrap();
        let folder = id.resource().as_str().to_string();
        insert_consented(
            &mut env.store,
            &window,
            grant_on("g-folder", control(), &folder, ALL_FILES),
            &ctx,
        )
        .unwrap();
        insert_consented(
            &mut env.store,
            &window,
            grant_on(
                "g-folder-read",
                observe(),
                &folder,
                &["files.list", "files.read"],
            ),
            &ctx,
        )
        .unwrap();
        insert_consented(
            &mut env.store,
            &window,
            grant("g-desk", control(), ALL_CONTROL),
            &ctx,
        )
        .unwrap();
        let fake = FakeFolders {
            folder: ResourceRef::new(folder.clone()).unwrap(),
            calls: Arc::default(),
            intact: Arc::new(AtomicBool::new(true)),
            fail: Arc::default(),
        };
        FolderEnv { env, folder, fake }
    }

    impl FolderEnv {
        fn session(&self, enablement: Enablement) -> ControlSession<FakeProvider> {
            ControlSession::new(FakeProvider::default(), enablement)
                .with_folders(Box::new(self.fake.clone()))
        }

        fn cmd(&self, grant_id: &str, mode: Mode, action: &str, args: Value) -> CommandEnvelope {
            Cmd {
                grant_id,
                mode,
                resource: &self.folder,
                target: &self.folder,
                command_id: "cmd-f",
            }
            .build(action, args)
        }

        fn write(&self) -> CommandEnvelope {
            self.cmd(
                "g-folder",
                control(),
                "files.write",
                json!({"path": "out.txt", "content_base64": "aGk=", "mode": "create"}),
            )
        }
    }

    #[test]
    fn folder_actions_run_through_the_session() {
        let f = folder_env();
        let mut s = f.session(ON);
        let list = f.cmd(
            "g-folder-read",
            observe(),
            "files.list",
            json!({"path": ""}),
        );
        assert!(matches!(
            f.env.run(&mut s, &list),
            Ok(ActionOutput::FolderEntries { .. })
        ));
        let read = f.cmd(
            "g-folder",
            control(),
            "files.read",
            json!({"path": "a.txt"}),
        );
        assert!(matches!(
            f.env.run(&mut s, &read),
            Ok(ActionOutput::FileContent { .. })
        ));
        assert_eq!(
            f.env.run(&mut s, &f.write()),
            Ok(ActionOutput::Written { bytes_written: 2 })
        );
        assert_eq!(f.fake.calls(), ["files.list", "files.read", "files.write"]);
        // Nothing reached the desktop provider.
        assert!(s.provider().performed.is_empty());
    }

    #[test]
    fn folder_access_needs_every_enablement_condition() {
        let f = folder_env();
        for enablement in [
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
            let mut s = f.session(enablement);
            assert_eq!(
                f.env.run(&mut s, &f.write()),
                Err(RunError::Refused(FailureCode::CapabilityOff))
            );
        }
        // The capability as negotiated, too.
        let mut s = f.session(ON);
        let ctx = context(NOW, false);
        let r = s.run(Request {
            received: &received(NOW),
            cmd: &f.write(),
            ctx: &ctx,
            store: &f.env.store,
            policy: &f.env.policy,
            approval: None,
            gateway_risk: Risk::Low,
            within_session_grant: true,
            takeover_promised: false,
        });
        assert_eq!(r, Err(RunError::Refused(FailureCode::CapabilityOff)));
        assert!(f.fake.calls().is_empty());
    }

    #[test]
    fn a_session_without_folder_access_refuses_folder_commands() {
        let f = folder_env();
        let mut s = ControlSession::new(FakeProvider::default(), ON);
        assert_eq!(
            f.env.run(&mut s, &f.write()),
            Err(RunError::Refused(FailureCode::UnsupportedEnvironment))
        );
    }

    #[test]
    fn stops_and_revocation_end_folder_access() {
        let lanes: [fn(&GrantStore, &CommandEnvelope); 4] = [
            |st, _| st.device_lane().stop(),
            |st, c| st.session_lane(&c.session_id).unwrap().stop(),
            |st, c| st.agent_lane(&c.agent_id).unwrap().stop(),
            |st, c| st.resource_lane(&c.resource).unwrap().stop(),
        ];
        for stop in lanes {
            let f = folder_env();
            let cmd = f.write();
            let mut s = f.session(ON);
            stop(&f.env.store, &cmd);
            assert_eq!(
                f.env.run(&mut s, &cmd),
                Err(RunError::Refused(FailureCode::Stopped))
            );
            assert!(f.fake.calls().is_empty());
        }
        let mut f = folder_env();
        let cmd = f.write();
        let mut s = f.session(ON);
        f.env.store.revoke(&GrantId::new("g-folder").unwrap());
        assert_eq!(
            f.env.run(&mut s, &cmd),
            Err(RunError::Refused(FailureCode::GrantRevoked))
        );
        assert!(f.fake.calls().is_empty());
    }

    #[test]
    fn a_pause_refuses_every_folder_action_reads_included() {
        let f = folder_env();
        let mut s = f.session(ON);
        f.env.store.device_lane().pause();
        let read = f.cmd(
            "g-folder-read",
            observe(),
            "files.read",
            json!({"path": "a.txt"}),
        );
        let list = f.cmd(
            "g-folder-read",
            observe(),
            "files.list",
            json!({"path": ""}),
        );
        for cmd in [read, list, f.write()] {
            assert_eq!(
                f.env.run(&mut s, &cmd),
                Err(RunError::Refused(FailureCode::Paused)),
                "{}",
                cmd.action.as_str()
            );
        }
        assert!(f.fake.calls().is_empty());
    }

    #[test]
    fn a_folder_no_longer_as_picked_is_the_wrong_resource() {
        let f = folder_env();
        let mut s = f.session(ON);
        f.fake.intact.store(false, Ordering::SeqCst);
        let read = f.cmd("g-folder", control(), "files.read", json!({"path": "a"}));
        assert_eq!(
            f.env.run(&mut s, &read),
            Err(RunError::Refused(FailureCode::WrongResource))
        );
        assert!(f.fake.calls().is_empty());
    }

    #[test]
    fn writing_is_high_risk_and_asks_under_the_adaptive_mode() {
        let f = folder_env();
        let mut s = f.session(ON);
        let policy = adaptive_policy();
        let write = f.write();
        assert_eq!(
            f.env.run_with(&mut s, &write, NOW, &policy, None),
            Err(RunError::Refused(FailureCode::ApprovalRequired))
        );
        assert!(f.fake.calls().is_empty());
        // Reading does not ask.
        let read = f.cmd("g-folder", control(), "files.read", json!({"path": "a"}));
        assert!(f.env.run_with(&mut s, &read, NOW, &policy, None).is_ok());
        // The person's approval of these exact args lets the write run once; an approval
        // of other args answers nothing.
        let approval = approval_for(&write);
        assert!(f
            .env
            .run_with(&mut s, &write, NOW, &policy, Some(&approval))
            .is_ok());
        let mut other = write.clone();
        other.args.insert("mode".into(), json!("replace"));
        other.command_id = CommandId::new("cmd-g").unwrap();
        let mut approval = approval_for(&write);
        approval.command_id = other.command_id.clone();
        assert_eq!(
            f.env
                .run_with(&mut s, &other, NOW, &policy, Some(&approval)),
            Err(RunError::Refused(FailureCode::ApprovalRequired))
        );
        assert_eq!(f.fake.calls(), ["files.read", "files.write"]);
    }

    #[test]
    fn a_write_waits_for_the_control_slot() {
        let f = folder_env();
        let mut s = f.session(ON);
        let held = f
            .env
            .store
            .control_slot()
            .begin(&CommandId::new("cmd-other").unwrap())
            .unwrap();
        assert_eq!(
            f.env.run(&mut s, &f.write()),
            Err(RunError::Refused(FailureCode::Busy))
        );
        // Reading is not control and does not wait.
        let read = f.cmd("g-folder", control(), "files.read", json!({"path": "a"}));
        assert!(f.env.run(&mut s, &read).is_ok());
        drop(held);
        assert!(f.env.run(&mut s, &f.write()).is_ok());
    }

    #[test]
    fn the_action_table_refuses_before_anything_else() {
        let f = folder_env();
        let mut s = f.session(ON);
        let cases = [
            (
                f.cmd("g-folder", control(), "files.read", json!({"path": "../x"})),
                FailureCode::WrongResource,
            ),
            (
                f.cmd(
                    "g-folder",
                    control(),
                    "files.read",
                    json!({"path": "/etc/passwd"}),
                ),
                FailureCode::WrongResource,
            ),
            (
                f.cmd(
                    "g-folder",
                    control(),
                    "files.read",
                    json!({"path": "a\u{0}"}),
                ),
                FailureCode::InvalidCommand,
            ),
            (
                f.cmd(
                    "g-folder-read",
                    observe(),
                    "files.write",
                    json!({"path": "a", "content_base64": "", "mode": "create"}),
                ),
                FailureCode::WrongMode,
            ),
            // A desktop action under the folder.
            (
                f.cmd("g-folder", control(), "keyboard.type", json!({"text": "x"})),
                FailureCode::InvalidCommand,
            ),
            // A folder action under the desktop.
            (
                Cmd {
                    grant_id: "g-desk",
                    mode: control(),
                    resource: DESKTOP,
                    target: "screen",
                    command_id: "cmd-x",
                }
                .build("files.read", json!({"path": "a"})),
                FailureCode::InvalidCommand,
            ),
            // A target other than the folder itself.
            (
                Cmd {
                    grant_id: "g-folder",
                    mode: control(),
                    resource: &f.folder,
                    target: "screen",
                    command_id: "cmd-y",
                }
                .build("files.read", json!({"path": "a"})),
                FailureCode::InvalidCommand,
            ),
        ];
        for (cmd, code) in cases {
            assert_eq!(
                f.env.run(&mut s, &cmd),
                Err(RunError::Refused(code)),
                "{}",
                cmd.action.as_str()
            );
        }
        assert!(f.fake.calls().is_empty());
        assert!(s.provider().performed.is_empty());
    }

    #[test]
    fn provider_failures_keep_their_codes_and_an_uncertain_write_is_unknown() {
        let f = folder_env();
        let mut s = f.session(ON);
        let read = f.cmd("g-folder", control(), "files.read", json!({"path": "a"}));
        for (e, code) in [
            (ProviderError::PathNotFound, FailureCode::PathNotFound),
            (ProviderError::PathExists, FailureCode::PathExists),
            (ProviderError::NotAFile, FailureCode::NotAFile),
            (ProviderError::FileTooLarge, FailureCode::FileTooLarge),
            (ProviderError::OutsideFolder, FailureCode::WrongResource),
            (
                ProviderError::OsPermissionMissing(Permission::FileAccess),
                FailureCode::OsPermissionMissing,
            ),
            (ProviderError::FileFailed, FailureCode::ProviderFailed),
        ] {
            *f.fake.fail.lock().unwrap() = Some(e);
            assert_eq!(f.env.run(&mut s, &read), Err(RunError::Refused(code)));
        }
        *f.fake.fail.lock().unwrap() = Some(ProviderError::FailedAfterStart);
        assert_eq!(f.env.run(&mut s, &f.write()), Err(RunError::OutcomeUnknown));
    }

    #[test]
    fn a_write_command_debug_never_shows_its_content() {
        let f = folder_env();
        let action = crate::check_files_command(&f.write()).unwrap();
        assert!(matches!(
            action,
            FilesAction::Write {
                mode: WriteMode::Create,
                ..
            }
        ));
        assert!(!format!("{action:?}").contains("out.txt"));
    }
}

const FIXTURE: &str = "dev.dewee.fixture";
const OTHER: &str = "com.example.other";

/// The session policy with one workspace rule on an application.
fn app_policy(app: &str, agent: Option<&str>, action: &str, then: Restriction) -> Policy {
    let mut policy = session_policy();
    policy.layers[0].rules.push(Rule {
        when: Matcher {
            agent: agent.map(|a| AgentId::new(a).unwrap()),
            action: Some(ActionName::new(action).unwrap()),
            resource: Some(ResourceRef::new(format!("app:{app}")).unwrap()),
            ..Matcher::default()
        },
        then,
    });
    policy
}

fn window_capture(id: &str) -> CommandEnvelope {
    command_on(
        "g-observe",
        observe(),
        &format!("window:{id}"),
        "screen.capture",
        json!({"target": "window", "window_id": id}),
    )
}

fn focus_window(id: &str) -> CommandEnvelope {
    command_on(
        "g-control",
        control(),
        &format!("window:{id}"),
        "windows.focus",
        json!({"window_id": id}),
    )
}

fn denied() -> Result<ActionOutput, RunError> {
    Err(RunError::Refused(FailureCode::PolicyDenied))
}

#[test]
fn a_denied_application_is_kept_out_of_whole_desktop_access() {
    let env = Env::new();
    let mut s = session();
    let screen = command(
        "g-observe",
        observe(),
        "screen.capture",
        json!({"target": "screen"}),
    );
    let policy = app_policy(OTHER, None, "screen.capture", Restriction::Deny);
    assert_eq!(env.run_with(&mut s, &screen, NOW, &policy, None), denied());
    assert_eq!(
        env.run_with(&mut s, &window_capture("other-1"), NOW, &policy, None),
        denied()
    );
    // A window nobody listed cannot be told apart, so it is refused too.
    assert_eq!(
        env.run_with(&mut s, &window_capture("hidden-9"), NOW, &policy, None),
        denied()
    );
    assert!(matches!(
        env.run_with(&mut s, &window_capture("fixture-1"), NOW, &policy, None),
        Ok(ActionOutput::Capture { .. })
    ));
    // Once it has no window on screen, the whole screen can be looked at again.
    s.provider_mut_for_tests().windows[2].minimized = true;
    assert!(matches!(
        env.run_with(&mut s, &screen, NOW, &policy, None),
        Ok(ActionOutput::Capture { .. })
    ));
    // With no window listed at all, the list may be unreadable.
    s.provider_mut_for_tests().windows.clear();
    assert_eq!(env.run_with(&mut s, &screen, NOW, &policy, None), denied());
}

#[test]
fn a_panel_or_popup_of_a_denied_application_stops_a_screen_capture() {
    let env = Env::new();
    let mut s = session();
    let screen = command(
        "g-observe",
        observe(),
        "screen.capture",
        json!({"target": "screen"}),
    );
    let policy = app_policy(
        "com.example.vault",
        None,
        "screen.capture",
        Restriction::Deny,
    );
    assert!(matches!(
        env.run_with(&mut s, &screen, NOW, &policy, None),
        Ok(ActionOutput::Capture { .. })
    ));
    // It is in no window list, and on screen all the same.
    s.provider_mut_for_tests().panels = vec![AppId::new("com.Example.Vault").unwrap()];
    assert_eq!(env.run_with(&mut s, &screen, NOW, &policy, None), denied());
    // One window on its own shows no panel.
    assert!(matches!(
        env.run_with(&mut s, &window_capture("fixture-1"), NOW, &policy, None),
        Ok(ActionOutput::Capture { .. })
    ));
}

#[test]
fn a_denied_application_is_not_listed_focused_clicked_or_typed_into() {
    let env = Env::new();
    let mut s = session();
    let list = command("g-observe", observe(), "windows.list", json!({}));
    let policy = app_policy(OTHER, None, "windows.list", Restriction::Deny);
    let Ok(ActionOutput::Windows(windows)) = env.run_with(&mut s, &list, NOW, &policy, None) else {
        panic!("expected the windows")
    };
    assert_eq!(
        windows.iter().map(|w| w.id.as_str()).collect::<Vec<_>>(),
        ["fixture-1", "fixture-2"]
    );

    let policy = app_policy(OTHER, None, "windows.focus", Restriction::Deny);
    assert_eq!(
        env.run_with(&mut s, &focus_window("other-1"), NOW, &policy, None),
        denied()
    );
    env.run_with(&mut s, &focus_window("fixture-2"), NOW, &policy, None)
        .unwrap();

    // The window appears on the captured display after the capture.
    s.provider_mut_for_tests().windows[2].minimized = true;
    let side = env.capture(&mut s, "side");
    s.provider_mut_for_tests().windows[2].minimized = false;
    let policy = app_policy(OTHER, None, "pointer.click", Restriction::Deny);
    // Global (1700, 600), inside the other application's window.
    assert_eq!(
        env.run_with(&mut s, &click_on(&side, 260, 600), NOW, &policy, None),
        denied()
    );
    let policy = app_policy(FIXTURE, None, "keyboard.key", Restriction::Deny);
    let performed = s.provider().input_events;
    assert_eq!(
        env.run_with(&mut s, &key(&["a"]), NOW, &policy, None),
        denied()
    );
    assert_eq!(s.provider().input_events, performed);
}

#[test]
fn a_rule_reaches_an_application_under_every_id_it_goes_by() {
    let env = Env::new();
    let mut s = session();
    let app = |id: &str| AppId::new(id).unwrap();
    s.provider_mut_for_tests().aliases = vec![
        (app("org.example.Tool"), app(OTHER)),
        (app("org.example.Opener"), app(FIXTURE)),
    ];
    // Kept out of whole-desktop access under the id its window has.
    let policy = app_policy(
        "org.example.Tool",
        None,
        "screen.capture",
        Restriction::Deny,
    );
    assert_eq!(
        env.run_with(&mut s, &window_capture("other-1"), NOW, &policy, None),
        denied()
    );
    assert!(matches!(
        env.run_with(&mut s, &window_capture("fixture-1"), NOW, &policy, None),
        Ok(ActionOutput::Capture { .. })
    ));
    // And opening it under another of its ids follows the same rule.
    let open = command(
        "g-control",
        control(),
        "apps.focus",
        json!({"app_id": FIXTURE}),
    );
    let policy = app_policy("org.example.Opener", None, "apps.focus", Restriction::Deny);
    assert_eq!(env.run_with(&mut s, &open, NOW, &policy, None), denied());
}

#[test]
fn a_rule_for_another_agent_does_not_keep_an_application_out() {
    let env = Env::new();
    let mut s = session();
    let policy = app_policy(OTHER, Some("agent-2"), "screen.capture", Restriction::Deny);
    assert!(matches!(
        env.run_with(&mut s, &window_capture("other-1"), NOW, &policy, None),
        Ok(ActionOutput::Capture { .. })
    ));
}

#[test]
fn an_application_is_kept_out_only_where_windows_have_owners() {
    let env = Env::new();
    let mut s = session();
    s.provider_mut_for_tests().reads_window_owners = false;
    let policy = app_policy(OTHER, None, "screen.capture", Restriction::Deny);
    assert_eq!(
        env.run_with(&mut s, &window_capture("fixture-1"), NOW, &policy, None),
        denied()
    );
}

#[test]
fn an_application_rule_applies_to_opening_it_from_the_desktop() {
    let env = Env::new();
    let mut s = session();
    let open = command(
        "g-control",
        control(),
        "apps.focus",
        json!({"app_id": FIXTURE}),
    );
    let policy = app_policy(FIXTURE, None, "apps.focus", Restriction::Deny);
    assert_eq!(env.run_with(&mut s, &open, NOW, &policy, None), denied());

    // The id is compared without regard to case.
    let policy = app_policy("Dev.Dewee.FIXTURE", None, "apps.focus", Restriction::Ask);
    assert_eq!(
        env.run_with(&mut s, &open, NOW, &policy, None),
        Err(RunError::Refused(FailureCode::ApprovalRequired))
    );
    env.run_with(&mut s, &open, NOW, &policy, Some(&approval_for(&open)))
        .unwrap();
    assert_eq!(s.provider().performed, ["apps.focus"]);
}
