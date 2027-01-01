//! Tests of background element commands through the control session over the fake provider.

use crate::{
    ActionOutput, AppId, BackgroundReason, Clock, ControlSession, ElementRole, ElementView,
    Enablement, FakeProvider, ImageFormat, Permission, ProviderError, Request, RunError, WindowId,
    ELEMENT_TTL_MS,
};
use dewee_device_broker::{
    AuthorityContext, ConsentScope, GovernanceMode, Grant, GrantStore, Matcher, Policy,
    PolicyLayer, Resolved, Restriction, Risk, Rule, TargetState,
};
use dewee_device_protocol::{
    Access, ActionName, AgentId, CommandEnvelope, CommandId, DeviceId, FailureCode, GrantId, Mode,
    Presence, PrincipalId, ResourceRef, SessionId, TargetId, TenantId, TraceId,
    MAX_CAPTURE_IMAGE_BYTES, PROTOCOL_VERSION,
};
use serde_json::{json, Value};
use std::collections::BTreeSet;

const NOW: u64 = 5_000_000;
const APP: &str = "app:dev.dewee.fixture";
const OTHER_APP: &str = "app:com.example.other";
const ALL: &[&str] = &[
    "elements.find",
    "elements.read",
    "elements.press",
    "elements.set_value",
];

fn background() -> Mode {
    Mode {
        access: Access::Control,
        presence: Presence::Background,
    }
}

fn context() -> AuthorityContext {
    AuthorityContext {
        tenant_id: TenantId::new("ws-1").unwrap(),
        principal_id: PrincipalId::new("user-1").unwrap(),
        device_id: DeviceId::new("dev-1").unwrap(),
        policy_epoch: 3,
        now_ms: NOW,
        received_at_ms: NOW,
        target: TargetState {
            target_id: TargetId::new("screen").unwrap(),
            resolved: Resolved::Missing,
        },
        capability_enabled: true,
    }
}

fn policy() -> Policy {
    Policy {
        epoch: 3,
        layers: vec![PolicyLayer {
            mode: Some(GovernanceMode::Session),
            ..Default::default()
        }],
    }
}

const WITH_PICTURES: &[&str] = &["elements.find", "elements.read", "elements.capture"];

/// One background grant per application, of the element actions: none holds a picture.
fn store() -> GrantStore {
    store_of(ALL)
}

fn store_of(actions: &[&str]) -> GrantStore {
    let mut store = GrantStore::new();
    let window = store.consent_window().unwrap();
    for (id, resource) in [("g-app", APP), ("g-other", OTHER_APP)] {
        let grant = Grant {
            grant_id: GrantId::new(id).unwrap(),
            tenant_id: TenantId::new("ws-1").unwrap(),
            principal_id: PrincipalId::new("user-1").unwrap(),
            device_id: DeviceId::new("dev-1").unwrap(),
            agent_id: AgentId::new("agent-1").unwrap(),
            session_id: SessionId::new("sess-1").unwrap(),
            mode: background(),
            resource: ResourceRef::new(resource).unwrap(),
            actions: actions
                .iter()
                .map(|a| ActionName::new(*a).unwrap())
                .collect::<BTreeSet<_>>(),
            issued_at_ms: NOW - 1_000,
            expires_at_ms: NOW + 600_000,
            policy_epoch: 3,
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
        let consent = store.mint_consent(&window, scope, NOW).unwrap();
        store.insert(grant, consent.as_str(), &context()).unwrap();
    }
    store
}

fn command(resource: &str, target: &str, action: &str, args: Value) -> CommandEnvelope {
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
        target_id: TargetId::new(target).unwrap(),
        grant_id: GrantId::new(if resource == APP { "g-app" } else { "g-other" }).unwrap(),
        agent_id: AgentId::new("agent-1").unwrap(),
        session_id: SessionId::new("sess-1").unwrap(),
        mode: background(),
        resource: ResourceRef::new(resource).unwrap(),
        action: ActionName::new(action).unwrap(),
        args,
        policy_epoch: 3,
        lease_generation: 0,
        issued_at_ms: NOW - 10,
        deadline_ms: NOW + 30_000,
        approval: None,
    }
}

struct Env {
    store: GrantStore,
    policy: Policy,
    session: ControlSession<FakeProvider>,
}

impl Env {
    fn new() -> Self {
        Self::over(FakeProvider::with_background())
    }

    fn over(provider: FakeProvider) -> Self {
        Self {
            store: store(),
            policy: policy(),
            session: ControlSession::new(
                provider,
                Enablement {
                    staging_build: true,
                    server_switch_on: true,
                    device_consent: true,
                },
            ),
        }
    }

    /// Under a grant the person gave for pictures.
    fn picturing() -> Self {
        let mut env = Self::new();
        env.store = store_of(WITH_PICTURES);
        env
    }

    fn picture(&mut self, args: Value) -> Result<ActionOutput, RunError> {
        let window = args["window_id"].as_str().unwrap_or_default();
        let cmd = command(
            APP,
            &format!("window:{window}"),
            "elements.capture",
            args.clone(),
        );
        self.run(&cmd)
    }

    fn run(&mut self, cmd: &CommandEnvelope) -> Result<ActionOutput, RunError> {
        let received = Clock::new(|| NOW).receive();
        let ctx = context();
        self.session.run(Request {
            received: &received,
            cmd,
            ctx: &ctx,
            store: &self.store,
            policy: &self.policy,
            approval: None,
            gateway_risk: Risk::Low,
            within_session_grant: true,
            takeover_promised: true,
        })
    }

    fn find(&mut self, resource: &str, args: Value) -> Vec<ElementView> {
        let cmd = command(resource, resource, "elements.find", args);
        match self.run(&cmd) {
            Ok(ActionOutput::Elements { elements, .. }) => elements,
            other => panic!("expected elements, got {other:?}"),
        }
    }

    /// The id of the granted application's element named `name`.
    fn id_of(&mut self, name: &str) -> String {
        self.find(APP, json!({"name": name}))[0].element_id.clone()
    }

    /// Runs `action` on element `id` of window `fixture-1`.
    fn act(
        &mut self,
        action: &str,
        id: &str,
        value: Option<&str>,
    ) -> Result<ActionOutput, RunError> {
        let mut args = json!({"window_id": "fixture-1", "element_id": id});
        if let Some(value) = value {
            args["value"] = json!(value);
        }
        self.run(&command(APP, "window:fixture-1", action, args))
    }

    /// What the person would notice: the pointer, keyboard focus, the clipboard and input.
    fn person_view(&self) -> (String, Option<String>, String, usize, usize) {
        let p = self.session.provider();
        (
            format!("{:?}", p.cursor),
            p.windows
                .iter()
                .find(|w| w.focused)
                .map(|w| w.id.as_str().to_owned()),
            p.clipboard.clone(),
            p.input_events,
            p.typed.len(),
        )
    }

    fn effects(&self) -> Vec<&'static str> {
        self.session
            .provider()
            .performed
            .iter()
            .filter(|a| matches!(**a, "elements.press" | "elements.set_value"))
            .copied()
            .collect()
    }
}

fn refused(code: FailureCode) -> Result<ActionOutput, RunError> {
    Err(RunError::Refused(code))
}

#[test]
fn a_provider_without_background_actions_refuses_and_never_falls_back() {
    let fake = FakeProvider::default();
    assert_eq!(
        fake.background.reason,
        Some(BackgroundReason::NotImplemented)
    );
    let mut env = Env::over(fake);
    for (action, args) in [
        ("elements.find", json!({})),
        (
            "elements.press",
            json!({"window_id": "fixture-1", "element_id": "el-1"}),
        ),
    ] {
        let target = if args.get("window_id").is_some() {
            "window:fixture-1"
        } else {
            APP
        };
        assert_eq!(
            env.run(&command(APP, target, action, args)),
            refused(FailureCode::UnsupportedEnvironment),
            "{action}"
        );
    }
    let p = env.session.provider();
    assert!(p.performed.is_empty());
    assert_eq!(p.input_events, 0);
}

#[test]
fn find_lists_only_the_granted_application_s_elements() {
    let mut env = Env::new();
    let all = env.find(APP, json!({}));
    let names: Vec<&str> = all.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, ["Save", "Title", "Password"]);
    let password = &all[2];
    assert!(password.secure && password.value.is_none() && !password.set_value);
    assert_eq!(all[1].value.as_deref(), Some("Quarterly report"));
    assert_eq!(env.find(APP, json!({"role": "button"})).len(), 1);
    assert_eq!(env.find(APP, json!({"name": "titl"})).len(), 1);
    assert_eq!(env.find(APP, json!({"limit": 2})).len(), 2);
    // Ids are the broker's, and the same element keeps its id.
    assert!(all[0].element_id.starts_with("el-"));
    assert_eq!(env.id_of("Save"), all[0].element_id);
    // A window of another application is outside the grant.
    let cmd = command(
        APP,
        "window:other-1",
        "elements.find",
        json!({"window_id": "other-1"}),
    );
    assert_eq!(env.run(&cmd), refused(FailureCode::WrongResource));
}

#[test]
fn a_find_asks_about_each_window_once_however_many_elements_it_holds() {
    let mut env = Env::new();
    assert_eq!(env.find(APP, json!({})).len(), 3);
    let lookups = &env.session.provider().window_lookups;
    assert_eq!(lookups.load(std::sync::atomic::Ordering::Relaxed), 1);
}

#[test]
fn a_press_and_a_new_value_take_nothing_from_the_person() {
    let mut env = Env::new();
    let (save, title) = (env.id_of("Save"), env.id_of("Title"));
    let before = env.person_view();
    assert_eq!(
        env.act("elements.press", &save, None),
        Ok(ActionOutput::Done)
    );
    assert_eq!(env.person_view(), before);
    assert_eq!(
        env.act("elements.set_value", &title, Some("Draft 2")),
        Ok(ActionOutput::Done)
    );
    assert_eq!(env.person_view(), before);
    assert_eq!(env.session.provider().pressed, ["h-save"]);
    match env.act("elements.read", &title, None) {
        Ok(ActionOutput::Element(e)) => assert_eq!(e.value.as_deref(), Some("Draft 2")),
        other => panic!("expected the element, got {other:?}"),
    }
}

#[test]
fn the_person_using_the_application_comes_first() {
    let mut env = Env::new();
    let save = env.id_of("Save");
    env.session.provider.get_mut().person_app = Some(AppId::new("dev.dewee.fixture").unwrap());
    assert_eq!(
        env.act("elements.press", &save, None),
        refused(FailureCode::Busy)
    );
    assert!(env.effects().is_empty());
    // Looking does not disturb them.
    assert!(env.act("elements.read", &save, None).is_ok());
}

#[test]
fn an_element_that_is_gone_changed_or_of_another_grant_is_refused() {
    let gone = refused(FailureCode::TargetUnavailable);
    let mut env = Env::new();
    let save = env.id_of("Save");
    assert_eq!(env.act("elements.press", "el-000000000000", None), gone);
    // The same id under another application's grant names nothing.
    let cmd = command(
        OTHER_APP,
        "window:other-1",
        "elements.press",
        json!({"window_id": "other-1", "element_id": save}),
    );
    assert_eq!(env.run(&cmd), gone);
    // The button now says something else.
    env.session.provider.get_mut().elements[0].name = "Delete everything".into();
    assert_eq!(env.act("elements.press", &save, None), gone);
    env.session.provider.get_mut().elements[0].name = "Save".into();
    // Its window is gone, so the target is outside the grant.
    env.session
        .provider
        .get_mut()
        .windows
        .retain(|w| w.id != WindowId::new("fixture-1").unwrap());
    assert_eq!(
        env.act("elements.press", &save, None),
        refused(FailureCode::WrongResource)
    );
    assert!(env.effects().is_empty());
}

#[test]
fn a_secure_field_is_never_written_and_a_disabled_element_never_pressed() {
    let mut env = Env::new();
    let password = env.id_of("Password");
    assert_eq!(
        env.act("elements.set_value", &password, Some("x")),
        refused(FailureCode::SecureInput)
    );
    assert_eq!(
        env.act("elements.press", &password, None),
        refused(FailureCode::SecureInput)
    );
    let save = env.id_of("Save");
    env.session.provider.get_mut().elements[0].enabled = false;
    assert_eq!(
        env.act("elements.press", &save, None),
        refused(FailureCode::TargetUnavailable)
    );
    assert!(env.effects().is_empty());
}

#[test]
fn a_stop_before_the_effect_presses_nothing() {
    let mut env = Env::new();
    let save = env.id_of("Save");
    let lane = std::sync::Arc::clone(env.store.device_lane());
    env.session.provider.get_mut().stop_during_preflight = Some(lane);
    assert_eq!(
        env.act("elements.press", &save, None),
        refused(FailureCode::Stopped)
    );
    assert!(env.effects().is_empty());
}

#[test]
fn a_press_that_failed_after_it_began_is_an_unknown_outcome() {
    let mut env = Env::new();
    let save = env.id_of("Save");
    env.session.provider.get_mut().element_error = Some(ProviderError::FailedAfterStart);
    assert_eq!(
        env.act("elements.press", &save, None),
        Err(RunError::OutcomeUnknown)
    );
}

#[test]
fn a_workspace_rule_on_the_application_applies() {
    let mut env = Env::new();
    env.policy.layers.push(PolicyLayer {
        rules: vec![Rule {
            when: Matcher {
                resource: Some(ResourceRef::new("app:DEV.DEWEE.FIXTURE").unwrap()),
                ..Matcher::default()
            },
            then: Restriction::Deny,
        }],
        ..PolicyLayer::default()
    });
    let cmd = command(APP, APP, "elements.find", json!({}));
    assert_eq!(env.run(&cmd), refused(FailureCode::PolicyDenied));
    assert!(env.session.provider().performed.is_empty());
}

#[test]
fn a_workspace_rule_under_another_id_of_the_application_applies() {
    let mut fake = FakeProvider::with_background();
    let app = |id: &str| AppId::new(id).unwrap();
    fake.aliases = vec![(app("org.example.Opener"), app("dev.dewee.fixture"))];
    let mut env = Env::over(fake);
    env.policy.layers.push(PolicyLayer {
        rules: vec![Rule {
            when: Matcher {
                resource: Some(ResourceRef::new("app:org.example.Opener").unwrap()),
                ..Matcher::default()
            },
            then: Restriction::Deny,
        }],
        ..PolicyLayer::default()
    });
    let cmd = command(APP, APP, "elements.find", json!({}));
    assert_eq!(env.run(&cmd), refused(FailureCode::PolicyDenied));
    assert!(env.session.provider().performed.is_empty());
}

#[test]
fn the_element_ids_of_one_find_are_distinct() {
    let mut env = Env::new();
    let ids: BTreeSet<String> = env
        .find(APP, json!({}))
        .into_iter()
        .map(|e| e.element_id)
        .collect();
    assert_eq!(ids.len(), 3);
}

#[test]
fn an_approval_is_told_what_the_element_is_from_the_element_itself_and_nothing_it_holds() {
    let mut env = Env::new();
    let (save, title, password) = (env.id_of("Save"), env.id_of("Title"), env.id_of("Password"));
    let app = ResourceRef::new(APP).unwrap();
    let before = env.person_view();
    let target = env.session.element_target(&app, &save, NOW).unwrap();
    assert_eq!(
        (target.role, target.name.as_str()),
        (ElementRole::Button, "Save")
    );
    let target = env.session.element_target(&app, &title, NOW).unwrap();
    assert_eq!(
        (target.role, target.name.as_str()),
        (ElementRole::TextField, "Title")
    );
    assert_eq!(format!("{target:?}"), "ElementTarget(textfield)");
    assert_eq!(env.person_view(), before);
    assert!(env.effects().is_empty());

    // A secure field is never put to the person.
    assert_eq!(
        env.session.element_target(&app, &password, NOW),
        Err(FailureCode::SecureInput)
    );
    // Only an id handed out under this application, while it lives.
    let gone = Err(FailureCode::TargetUnavailable);
    let other = ResourceRef::new(OTHER_APP).unwrap();
    assert_eq!(env.session.element_target(&other, &save, NOW), gone);
    assert_eq!(
        env.session.element_target(&app, "el-000000000000", NOW),
        gone
    );
    assert_eq!(
        env.session
            .element_target(&app, &save, NOW + ELEMENT_TTL_MS + 1),
        gone
    );
    let folder = ResourceRef::new("desktop:dev-1").unwrap();
    assert_eq!(
        env.session.element_target(&folder, &save, NOW),
        Err(FailureCode::InvalidCommand)
    );
    // What was found has since changed: the person is not asked about the old name.
    env.session.provider.get_mut().elements[0].name = "Delete everything".into();
    assert_eq!(env.session.element_target(&app, &save, NOW), gone);
    env.session.provider.get_mut().elements.remove(0);
    assert_eq!(env.session.element_target(&app, &save, NOW), gone);
    // Nor when the provider cannot read it now.
    env.session.provider.get_mut().preflight_error = Some(ProviderError::ScreenLocked);
    assert!(env.session.element_target(&app, &title, NOW).is_err());
}

#[test]
fn a_picture_of_the_granted_window_takes_nothing_from_the_person() {
    let mut env = Env::picturing();
    let before = env.person_view();
    match env.picture(json!({"window_id": "fixture-1", "max_width": 400, "format": "png"})) {
        Ok(ActionOutput::WindowPicture { window, picture }) => {
            assert_eq!(window.as_str(), "fixture-1");
            assert_eq!(picture.width, 400);
        }
        other => panic!("expected a picture, got {other:?}"),
    }
    assert_eq!(env.person_view(), before);
}

#[test]
fn a_grant_made_without_pictures_never_takes_one() {
    let mut env = Env::new();
    assert!(env.picture(json!({"window_id": "fixture-1"})).is_err());
    assert!(env.session.provider().pictures.is_empty());
}

#[test]
fn a_picture_is_refused_for_another_application_s_window_and_a_minimised_one() {
    let mut env = Env::picturing();
    assert_eq!(
        env.picture(json!({"window_id": "other-1"})),
        refused(FailureCode::TargetUnavailable)
    );
    env.session.provider.get_mut().windows[0].minimized = true;
    assert_eq!(
        env.picture(json!({"window_id": "fixture-1"})),
        refused(FailureCode::TargetUnavailable)
    );
    assert!(env.session.provider().pictures.is_empty());
}

#[test]
fn a_picture_whose_process_id_was_recycled_is_discarded() {
    let mut env = Env::picturing();
    env.session.provider.get_mut().recycle_during_picture = true;
    assert_eq!(
        env.picture(json!({"window_id": "fixture-1"})),
        refused(FailureCode::TargetUnavailable)
    );
    assert_eq!(env.session.provider().pictures.len(), 1);
}

#[test]
fn a_missing_screen_recording_permission_stops_pictures_alone() {
    let mut env = Env::picturing();
    env.session.provider.get_mut().picture_error = Some(ProviderError::OsPermissionMissing(
        Permission::ScreenRecording,
    ));
    assert_eq!(
        env.picture(json!({"window_id": "fixture-1"})),
        refused(FailureCode::OsPermissionMissing)
    );
    assert!(!env.find(APP, json!({})).is_empty());
}

#[test]
fn a_picture_over_the_image_limit_is_taken_again_smaller_and_else_refused() {
    let mut env = Env::picturing();
    env.session.provider.get_mut().encoded_size = |format, width, _, _| {
        if format == ImageFormat::Png || width > 800 {
            MAX_CAPTURE_IMAGE_BYTES + 1
        } else {
            64
        }
    };
    match env.picture(json!({"window_id": "fixture-1"})) {
        Ok(ActionOutput::WindowPicture { picture, .. }) => {
            assert_eq!(picture.format, ImageFormat::Jpeg);
            assert_eq!(picture.width, 800);
        }
        other => panic!("expected a picture, got {other:?}"),
    }
    env.session.provider.get_mut().encoded_size = |_, _, _, _| MAX_CAPTURE_IMAGE_BYTES + 1;
    assert_eq!(
        env.picture(json!({"window_id": "fixture-1"})),
        refused(FailureCode::ProviderFailed)
    );
}

#[test]
fn a_stop_or_a_prompt_before_a_picture_takes_none() {
    let mut env = Env::picturing();
    let prompt = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    env.session.provider.get_mut().os_prompt = Some(prompt);
    assert_eq!(
        env.picture(json!({"window_id": "fixture-1"})),
        refused(FailureCode::TargetUnavailable)
    );
    env.session.provider.get_mut().os_prompt = None;
    env.session.provider.get_mut().stop_during_preflight =
        Some(std::sync::Arc::clone(env.store.device_lane()));
    assert_eq!(
        env.picture(json!({"window_id": "fixture-1"})),
        refused(FailureCode::Stopped)
    );
    assert!(env.session.provider().pictures.is_empty());
}

#[test]
fn a_picture_takes_no_region_or_coordinates() {
    let mut env = Env::picturing();
    for args in [
        json!({}),
        json!({"window_id": "fixture-1", "region": {"x": 0, "y": 0, "width": 1, "height": 1}}),
        json!({"window_id": "fixture-1", "display_id": "main"}),
        json!({"window_id": "fixture-1", "max_width": 0}),
        json!({"window_id": "fixture-1", "format": "gif"}),
    ] {
        assert_eq!(
            env.picture(args.clone()),
            refused(FailureCode::InvalidCommand),
            "{args}"
        );
    }
    assert!(env.session.provider().pictures.is_empty());
}
