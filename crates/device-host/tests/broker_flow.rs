//! The broker core over the fake provider and a file journal: consent, commands, stop and
//! resume, and refusals.

use dewee_desktop_control::{
    Clock, Enablement, FakeProvider, GrantCreate, Hook, LiveTakeover, TakeoverSupport,
};
use dewee_device_broker::{
    FileJournal, GovernanceMode, Grant, LaneState, Policy, PolicyLayer, Risk, StoreJournal,
};
use dewee_device_host::broker::{
    ApprovalAsk, Broker, CommandInputs, Connection, ConsentAnswerError, Inbound, StopSwitch,
    CONSENT_REQUEST_TTL_MS, MAX_HELD_GRANTS,
};
use dewee_device_host::ipc::{Answer, ApprovalAnswer, ConsentAnswer, PausedBy, ShownAccess};
use dewee_device_protocol::{
    params_digest, Access, ApprovalId, DeviceId, FailureCode, GrantId, OutgoingMessage,
    PrincipalId, RequestId, ResourceRef, TenantId,
};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const NOW: u64 = 1_800_000_000_000;

const ON: Enablement = Enablement {
    staging_build: true,
    server_switch_on: true,
    device_consent: true,
};

struct Env {
    broker: Broker<FakeProvider>,
    now: Arc<AtomicU64>,
    switch: StopSwitch,
    next_command: u32,
    next_grant: u32,
    /// The policy epoch the Gateway issues grants under.
    epoch: u64,
    /// The host's indicator shows each grant as soon as it comes.
    indicator: bool,
    _dir: tempfile::TempDir,
}

fn connection() -> Connection {
    Connection {
        tenant_id: TenantId::new("ws-1").unwrap(),
        principal_id: PrincipalId::new("user-1").unwrap(),
        policy: Policy {
            epoch: 3,
            layers: vec![PolicyLayer {
                mode: Some(GovernanceMode::Session),
                ..Default::default()
            }],
        },
        capability_enabled: true,
        clock_offset_ms: 0,
    }
}

fn inputs() -> CommandInputs<'static> {
    CommandInputs {
        gateway_risk: Risk::Low,
        approval: None,
        within_session_grant: true,
    }
}

fn value(message: &OutgoingMessage) -> Value {
    serde_json::from_slice(message.as_bytes()).unwrap()
}

fn failure(message: &OutgoingMessage) -> Option<String> {
    let v = value(message);
    (v["outcome"]["status"] == "failed").then(|| v["outcome"]["code"].as_str().unwrap().into())
}

impl Env {
    fn new(enablement: Enablement) -> Self {
        Self::with_provider(enablement, FakeProvider::default())
    }

    fn with_provider(enablement: Enablement, provider: FakeProvider) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let now = Arc::new(AtomicU64::new(NOW));
        let switch = StopSwitch::new(|| {});
        let broker = Self::open(dir.path(), &now, &switch, enablement, provider);
        Self {
            broker,
            now,
            switch,
            next_command: 0,
            next_grant: 0,
            epoch: 3,
            indicator: true,
            _dir: dir,
        }
    }

    fn open(
        dir: &std::path::Path,
        now: &Arc<AtomicU64>,
        switch: &StopSwitch,
        enablement: Enablement,
        provider: FakeProvider,
    ) -> Broker<FakeProvider> {
        let journal: Arc<dyn StoreJournal> =
            Arc::new(FileJournal::open(dir.join("grants.journal")).unwrap());
        let read = Arc::clone(now);
        let clock = Clock::new(move || read.load(Ordering::SeqCst));
        let (mut broker, _) =
            Broker::open(provider, journal, enablement, clock, switch.clone()).unwrap();
        broker.set_device_id(DeviceId::new("dev-1").unwrap());
        broker.set_connection(Some(connection()));
        broker
    }

    /// The broker's process ends, and a new one opens the same journal.
    fn reopen(&mut self, provider: FakeProvider) {
        // The journal is locked while a broker has it open.
        let elsewhere = tempfile::tempdir().unwrap();
        self.broker = Self::open(
            elsewhere.path(),
            &self.now,
            &self.switch,
            ON,
            FakeProvider::default(),
        );
        self.broker = Self::open(self._dir.path(), &self.now, &self.switch, ON, provider);
    }

    /// The lease generation the Gateway holds for the desktop.
    fn generation(&self) -> u64 {
        self.broker
            .lease_generation(&ResourceRef::new("desktop:dev-1").unwrap())
    }

    fn command_bytes(&mut self, grant: &str, action: &str, args: Value) -> Vec<u8> {
        self.next_command += 1;
        let issued = self.now.load(Ordering::SeqCst);
        let generation = self.generation();
        json!({
            "v": 1,
            "command_id": format!("cmd-{}", self.next_command),
            "trace_id": "trace-1",
            "tenant_id": "ws-1",
            "principal_id": "user-1",
            "device_id": "dev-1",
            "target_id": "screen",
            "grant_id": grant,
            "agent_id": "agent-1",
            "session_id": "sess-1",
            "mode": {"access": "control", "presence": "foreground"},
            "resource": "desktop:dev-1",
            "action": action,
            "args": args,
            "policy_epoch": 3,
            "lease_generation": generation,
            "issued_at_ms": issued,
            "deadline_ms": issued + 30_000,
        })
        .to_string()
        .into_bytes()
    }

    /// Runs `bytes` as a fresh command and returns its outcome message.
    fn run_bytes(&mut self, bytes: &[u8]) -> OutgoingMessage {
        let Inbound::Fresh(pending) = self.broker.receive_command(bytes).unwrap() else {
            panic!("a fresh command")
        };
        let ack = value(pending.ack());
        assert_eq!(ack["kind"], "ack");
        if self.indicator {
            self.broker.set_indicator(self.shown_now());
        }
        self.broker.run_command(pending, inputs()).message
    }

    fn run(&mut self, grant: &str, action: &str) -> OutgoingMessage {
        let bytes = self.command_bytes(grant, action, json!({}));
        self.run_bytes(&bytes)
    }

    fn request_bytes(request_id: &str, device: &str) -> Vec<u8> {
        json!({
            "device_id": device,
            "request_id": request_id,
            "agent_id": "agent-1",
            "agent_name": "Research assistant",
            "session_id": "sess-1",
            "mode": {"access": "control", "presence": "foreground"},
            "resource": format!("desktop:{device}"),
            "actions": ["displays.list", "screen.capture", "keyboard.type"],
            "reason": "Fill in the form",
        })
        .to_string()
        .into_bytes()
    }

    fn answer(
        &mut self,
        request_id: &str,
        answer: Answer,
        lifetime_s: Option<u64>,
    ) -> Result<Option<GrantCreate>, ConsentAnswerError> {
        self.broker.answer_consent(&ConsentAnswer {
            request_id: RequestId::new(request_id).unwrap(),
            answer,
            lifetime_s,
            folder_path: None,
        })
    }

    /// The grant the Gateway creates from `create`, accepted by the broker. Returns its id.
    fn gateway_grants(&mut self, create: &GrantCreate) -> String {
        self.next_grant += 1;
        let id = format!("g-{}", self.next_grant);
        let now = self.now.load(Ordering::SeqCst);
        let grant = Grant {
            grant_id: GrantId::new(id.as_str()).unwrap(),
            tenant_id: TenantId::new("ws-1").unwrap(),
            principal_id: PrincipalId::new("user-1").unwrap(),
            device_id: create.device_id.clone(),
            agent_id: create.agent_id.clone(),
            session_id: create.session_id.clone(),
            mode: create.mode,
            resource: create.resource.clone(),
            actions: create.actions.iter().cloned().collect(),
            issued_at_ms: now,
            expires_at_ms: now + create.ttl_seconds * 1000,
            policy_epoch: self.epoch,
            lease_generation: self.generation(),
        };
        self.broker.accept_grant(grant, &create.consent_id).unwrap();
        id
    }

    /// What the host says once its indicator shows what the broker reports now.
    fn shown_now(&self) -> Option<ShownAccess> {
        self.broker.active_grant().map(|g| ShownAccess {
            grant_id: g.grant_id,
            live_grants: g.live_grants,
            live_agents: g.live_agents,
        })
    }

    /// Asks for `access` on the desktop as `agent`, allows it for `ttl` seconds and accepts
    /// the grant; returns its id. Time moves on first, so no two grants share an issue time.
    fn desktop_grant(&mut self, agent: (&str, &str), access: &str, ttl: u64) -> String {
        self.now.fetch_add(1000, Ordering::SeqCst);
        let request_id = format!("req-g{}", self.next_grant + 1);
        let mut request: Value =
            serde_json::from_slice(&Self::request_bytes(&request_id, "dev-1")).unwrap();
        request["agent_id"] = json!(agent.0);
        request["agent_name"] = json!(agent.1);
        request["mode"]["access"] = json!(access);
        if access == "observe" {
            request["actions"] = json!(["displays.list", "screen.capture"]);
        }
        self.broker
            .consent_request(request.to_string().as_bytes())
            .unwrap();
        let create = self
            .answer(&request_id, Answer::Allow, Some(ttl))
            .unwrap()
            .unwrap();
        self.gateway_grants(&create)
    }

    /// Asks, allows and accepts a grant; returns its id.
    fn consented_grant(&mut self, request_id: &str) -> String {
        let prompt = self
            .broker
            .consent_request(&Self::request_bytes(request_id, "dev-1"))
            .unwrap();
        assert_eq!(prompt.request_id.as_str(), request_id);
        let create = self
            .answer(request_id, Answer::Allow, Some(600))
            .unwrap()
            .unwrap();
        self.gateway_grants(&create)
    }
}

#[test]
fn no_command_runs_without_a_consented_grant() {
    let mut env = Env::new(ON);
    let refused = env.run("g-1", "displays.list");
    assert_eq!(failure(&refused).as_deref(), Some("grant_unknown"));
    assert!(env.broker.session().provider().performed.is_empty());
}

#[test]
fn no_command_runs_while_the_person_has_no_indicator() {
    let mut env = Env::new(ON);
    env.indicator = false;
    let grant = env.consented_grant("req-1");
    let busy = |env: &mut Env, why: &str| {
        let refused = env.run(&grant, "displays.list");
        assert_eq!(failure(&refused).as_deref(), Some("busy"), "{why}");
        assert!(
            env.broker.session().provider().performed.is_empty(),
            "{why}"
        );
    };
    busy(&mut env, "before the host says anything");
    let shown = env.shown_now();
    let other = shown.clone().map(|s| ShownAccess {
        grant_id: GrantId::new("g-other").unwrap(),
        ..s
    });
    env.broker.set_indicator(other);
    busy(&mut env, "an indicator for a grant that is not live");
    env.broker.set_indicator(shown.clone());
    env.broker.set_indicator(None);
    busy(&mut env, "taken off the screen");
    env.broker.set_indicator(shown);
    assert_eq!(failure(&env.run(&grant, "displays.list")), None);
}

/// Each change that the words on screen do not tell of holds every command.
#[test]
fn no_command_runs_until_the_indicator_shows_the_access_that_is_live() {
    let mut env = Env::new(ON);
    env.indicator = false;
    let first = env.desktop_grant(BILLING, "control", 600);
    env.broker.set_indicator(env.shown_now());
    assert_eq!(failure(&env.run(&first, "displays.list")), None);

    let busy = |env: &mut Env, grant: &str, why: &str| {
        let refused = env.run(grant, "displays.list");
        assert_eq!(failure(&refused).as_deref(), Some("busy"), "{why}");
    };
    // The shown grant stays the strongest; only the count beside it changes.
    let words = env.shown_now();
    let second = env.desktop_grant(BILLING, "control", 300);
    busy(&mut env, &second, "a second grant");
    env.broker.set_indicator(words);
    busy(&mut env, &second, "words from before it");
    let words = env.shown_now();
    env.broker.set_indicator(words);
    assert_eq!(failure(&env.run(&second, "displays.list")), None);

    // Fewer than the words count is still told.
    env.broker
        .revoke_grant(&GrantId::new(second.as_str()).unwrap());
    assert_eq!(failure(&env.run(&first, "displays.list")), None);

    // Another agent in its place: as many grants, one agent more.
    env.broker.set_indicator(env.shown_now());
    let third = env.desktop_grant(BILLING, "control", 300);
    env.broker.set_indicator(env.shown_now());
    env.broker
        .revoke_grant(&GrantId::new(third.as_str()).unwrap());
    env.desktop_grant(NOTES, "control", 300);
    busy(&mut env, &first, "another agent");

    // A stronger grant names another one.
    env.broker.set_indicator(env.shown_now());
    assert_eq!(failure(&env.run(&first, "displays.list")), None);
    let stronger = env.desktop_grant(BILLING, "control", 1200);
    assert_eq!(
        env.broker.active_grant().unwrap().grant_id.as_str(),
        stronger
    );
    busy(&mut env, &stronger, "another grant is the strongest");
    // It ends, and the words still name it.
    env.broker.set_indicator(env.shown_now());
    env.broker
        .revoke_grant(&GrantId::new(stronger.as_str()).unwrap());
    busy(&mut env, &first, "the shown grant ended before another");
}

#[test]
fn an_indicator_does_not_outlast_the_last_live_grant() {
    let mut env = Env::new(ON);
    env.indicator = false;
    let first = env.desktop_grant(BILLING, "control", 600);
    env.broker.set_indicator(env.shown_now());
    // Its time passes, and the host takes its window down; another grant is made, and the
    // clock is set back.
    env.now.fetch_add(700_000, Ordering::SeqCst);
    env.desktop_grant(BILLING, "observe", 60);
    env.now.fetch_sub(701_000, Ordering::SeqCst);
    assert_eq!(
        env.broker.active_grant().unwrap().grant_id.as_str(),
        first.as_str()
    );
    let refused = env.run(&first, "displays.list");
    assert_eq!(failure(&refused).as_deref(), Some("busy"));
}

#[test]
fn consent_then_a_command_is_allowed() {
    let mut env = Env::new(ON);
    let prompt = env
        .broker
        .consent_request(&Env::request_bytes("req-1", "dev-1"))
        .unwrap();
    assert_eq!(prompt.agent_name, "Research assistant");
    assert_eq!(prompt.reason.as_deref(), Some("Fill in the form"));
    assert_eq!(prompt.resource.as_str(), "desktop:dev-1");

    let create = env
        .answer("req-1", Answer::Allow, Some(600))
        .unwrap()
        .unwrap();
    assert_eq!(create.ttl_seconds, 600);
    assert!(create.consent_id.starts_with("cns-"));
    assert!(create.check().is_ok());
    let grant = env.gateway_grants(&create);
    assert_eq!(
        env.broker.active_grant().unwrap().grant_id.as_str(),
        grant.as_str()
    );

    env.broker.set_indicator(env.shown_now());
    let bytes = env.command_bytes(&grant, "displays.list", json!({}));
    let Inbound::Fresh(pending) = env.broker.receive_command(&bytes).unwrap() else {
        panic!("fresh")
    };
    let outcome = env.broker.run_command(pending, inputs());
    let v = value(&outcome.message);
    assert_eq!(v["kind"], "result");
    assert_eq!(v["outcome"]["status"], "succeeded");
    assert_eq!(v["outcome"]["output"]["displays"][0]["id"], "main");
    let activity = outcome.activity.unwrap();
    assert_eq!(activity.action.as_str(), "displays.list");
    assert_eq!(env.broker.session().provider().performed, ["displays.list"]);
}

#[test]
fn a_control_command_sent_again_is_answered_not_run_again() {
    let mut env = Env::new(ON);
    let grant = env.consented_grant("req-1");
    let bytes = env.command_bytes(&grant, "keyboard.type", json!({"text": "hi"}));
    let first = env.run_bytes(&bytes);
    assert!(failure(&first).is_none(), "{:?}", value(&first));
    let Inbound::Repeat(again) = env.broker.receive_command(&bytes).unwrap() else {
        panic!("a repeat")
    };
    assert_eq!(again, first);
    assert_eq!(env.broker.session().provider().performed, ["keyboard.type"]);
}

#[test]
fn an_observation_sent_again_runs_again_and_no_capture_is_kept() {
    let mut env = Env::new(ON);
    let grant = env.consented_grant("req-1");
    let bytes = env.command_bytes(&grant, "screen.capture", json!({"target": "screen"}));
    for _ in 0..2 {
        let result = env.run_bytes(&bytes);
        let v = value(&result);
        assert_eq!(v["outcome"]["status"], "succeeded", "{v}");
        assert!(v["outcome"]["output"]["image"]["data_base64"].is_string());
    }
    assert_eq!(
        env.broker.session().provider().performed,
        ["screen.capture", "screen.capture"]
    );
}

#[test]
fn input_waits_while_a_consent_prompt_is_open() {
    let mut env = Env::new(ON);
    let grant = env.consented_grant("req-1");
    let typing = |env: &mut Env| {
        let bytes = env.command_bytes(&grant, "keyboard.type", json!({"text": "hi"}));
        failure(&env.run_bytes(&bytes))
    };
    let request = |env: &mut Env, id: &str| {
        env.broker
            .consent_request(&Env::request_bytes(id, "dev-1"))
            .unwrap();
    };
    assert_eq!(typing(&mut env), None);

    // While a prompt is open no input runs, so an agent cannot answer it by clicking or
    // typing; an observation still runs.
    request(&mut env, "req-2");
    assert_eq!(typing(&mut env).as_deref(), Some("busy"));
    assert_eq!(failure(&env.run(&grant, "displays.list")), None);
    // Denied: input runs again.
    env.answer("req-2", Answer::Deny, None).unwrap();
    assert_eq!(typing(&mut env), None);

    // Allowed: input runs again, under the earlier grant and the new one.
    request(&mut env, "req-3");
    assert_eq!(typing(&mut env).as_deref(), Some("busy"));
    let create = env
        .answer("req-3", Answer::Allow, Some(600))
        .unwrap()
        .unwrap();
    env.gateway_grants(&create);
    assert_eq!(typing(&mut env), None);

    // Unanswered: the request ends with the Gateway's request lifetime, and input runs
    // again; a late answer finds nothing to grant.
    request(&mut env, "req-4");
    env.now
        .fetch_add(CONSENT_REQUEST_TTL_MS - 1, Ordering::SeqCst);
    assert_eq!(typing(&mut env).as_deref(), Some("busy"));
    env.now.fetch_add(1, Ordering::SeqCst);
    assert_eq!(typing(&mut env), None);
    assert!(env.broker.pending_consents().is_empty());
    assert!(matches!(
        env.answer("req-4", Answer::Allow, Some(600)),
        Err(ConsentAnswerError::UnknownRequest)
    ));

    // No input reached the desktop while a prompt was open.
    let typed = env
        .broker
        .session()
        .provider()
        .performed
        .iter()
        .filter(|a| **a == "keyboard.type")
        .count();
    assert_eq!(typed, 4);
}

#[test]
fn deny_leaves_no_grant() {
    let mut env = Env::new(ON);
    env.broker
        .consent_request(&Env::request_bytes("req-1", "dev-1"))
        .unwrap();
    assert_eq!(env.answer("req-1", Answer::Deny, None), Ok(None));
    assert!(env.broker.pending_consents().is_empty());
    // The answer was used up.
    assert_eq!(
        env.answer("req-1", Answer::Allow, None),
        Err(ConsentAnswerError::UnknownRequest)
    );
    let refused = env.run("g-1", "displays.list");
    assert_eq!(failure(&refused).as_deref(), Some("grant_unknown"));
    assert!(env.broker.active_grant().is_none());
}

#[test]
fn stop_refuses_then_resume_needs_new_consent() {
    let mut env = Env::new(ON);
    let grant = env.consented_grant("req-1");
    assert!(failure(&env.run(&grant, "displays.list")).is_none());
    let before = env.generation();

    env.broker.stop();
    assert!(env.broker.is_stopped());
    // The stop fences the desktop: anything issued at the old generation is stale.
    let after = env.generation();
    assert!(after > before, "{before} -> {after}");
    assert!(env.broker.active_grant().is_none());
    let refused = env.run(&grant, "displays.list");
    assert_eq!(failure(&refused).as_deref(), Some("stopped"));
    assert_eq!(
        env.broker
            .consent_request(&Env::request_bytes("req-2", "dev-1")),
        Err(FailureCode::Stopped)
    );
    assert!(env.broker.session().provider().releases > 0);

    env.broker.resume().unwrap();
    assert!(!env.broker.is_stopped());
    // Every grant from before the stop is gone.
    let refused = env.run(&grant, "displays.list");
    assert_eq!(failure(&refused).as_deref(), Some("grant_unknown"));

    let fresh = env.consented_grant("req-3");
    let allowed = env.run(&fresh, "displays.list");
    assert!(failure(&allowed).is_none(), "{:?}", value(&allowed));

    // A command under the new grant that still carries the generation from before the
    // stop is refused.
    let mut old: Value =
        serde_json::from_slice(&env.command_bytes(&fresh, "displays.list", json!({}))).unwrap();
    old["lease_generation"] = json!(before);
    let refused = env.run_bytes(old.to_string().as_bytes());
    assert_eq!(failure(&refused).as_deref(), Some("stale_generation"));
}

#[test]
fn a_stop_from_another_thread_lands_before_the_next_command() {
    let mut env = Env::new(ON);
    let grant = env.consented_grant("req-1");
    let switch = env.switch.clone();
    std::thread::spawn(move || switch.trip()).join().unwrap();
    let refused = env.run(&grant, "displays.list");
    assert_eq!(failure(&refused).as_deref(), Some("stopped"));
    assert!(env.broker.is_stopped());
    // The provider's interrupt lane is not running while stopped.
    assert_ne!(
        env.switch.interrupt_lane().state(),
        dewee_device_broker::LaneState::Running
    );
    env.broker.resume().unwrap();
    assert_eq!(
        env.switch.interrupt_lane().state(),
        dewee_device_broker::LaneState::Running
    );
    let fresh = env.consented_grant("req-2");
    assert!(failure(&env.run(&fresh, "displays.list")).is_none());
}

#[test]
fn a_stop_not_yet_handled_already_shows_no_grant() {
    let mut env = Env::new(ON);
    env.consented_grant("req-1");
    env.switch.trip();
    // What a state written now says: stopped, so nothing has access.
    assert!(env.broker.is_stopped());
    assert!(env.broker.active_grant().is_none());
    assert!(env.broker.live_grant_list().is_empty());
}

#[test]
fn a_grant_consented_before_a_stop_is_refused_after_resume() {
    let mut env = Env::new(ON);
    env.broker
        .consent_request(&Env::request_bytes("req-1", "dev-1"))
        .unwrap();
    let create = env
        .answer("req-1", Answer::Allow, Some(600))
        .unwrap()
        .unwrap();
    env.broker.stop();
    env.broker.resume().unwrap();
    // The Gateway's grant for the consent from before the stop arrives afterwards.
    let now = env.now.load(Ordering::SeqCst);
    let generation = env.generation();
    let late = Grant {
        grant_id: GrantId::new("g-late").unwrap(),
        tenant_id: TenantId::new("ws-1").unwrap(),
        principal_id: PrincipalId::new("user-1").unwrap(),
        device_id: create.device_id.clone(),
        agent_id: create.agent_id.clone(),
        session_id: create.session_id.clone(),
        mode: create.mode,
        resource: create.resource.clone(),
        actions: create.actions.iter().cloned().collect(),
        issued_at_ms: now,
        expires_at_ms: now + 600_000,
        policy_epoch: 3,
        lease_generation: generation,
    };
    // The store opened at resume forgot every consent from before the stop.
    let refused = env
        .broker
        .accept_grant(late, &create.consent_id)
        .unwrap_err();
    assert_eq!(refused.code(), FailureCode::InvalidCommand, "{refused}");
    let refused = env.run("g-late", "displays.list");
    assert_eq!(failure(&refused).as_deref(), Some("grant_unknown"));
}

#[test]
fn every_command_is_refused_unless_enabled() {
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
    ] {
        let mut env = Env::new(enablement);
        let grant = env.consented_grant("req-1");
        let refused = env.run(&grant, "displays.list");
        assert_eq!(failure(&refused).as_deref(), Some("capability_off"));
        assert!(env.broker.session().provider().performed.is_empty());
    }
    // Without the Gateway connection nothing runs either.
    let mut env = Env::new(ON);
    let grant = env.consented_grant("req-1");
    env.broker.set_connection(None);
    let refused = env.run(&grant, "displays.list");
    assert_eq!(failure(&refused).as_deref(), Some("capability_off"));
}

#[test]
fn consent_requests_and_answers_are_checked() {
    let mut env = Env::new(ON);
    assert_eq!(
        env.broker
            .consent_request(&Env::request_bytes("req-1", "dev-2")),
        Err(FailureCode::WrongDevice)
    );
    assert_eq!(
        env.broker.consent_request(b"{\"device_id\":\"dev-1\"}"),
        Err(FailureCode::InvalidCommand)
    );
    env.broker
        .consent_request(&Env::request_bytes("req-1", "dev-1"))
        .unwrap();
    // The same request twice is refused.
    assert_eq!(
        env.broker
            .consent_request(&Env::request_bytes("req-1", "dev-1")),
        Err(FailureCode::InvalidCommand)
    );
    for lifetime in [59, 3601] {
        assert_eq!(
            env.answer("req-1", Answer::Allow, Some(lifetime)),
            Err(ConsentAnswerError::Lifetime)
        );
    }
    // Still pending after a refused answer; the default lifetime is an hour.
    let create = env.answer("req-1", Answer::Allow, None).unwrap().unwrap();
    assert_eq!(create.ttl_seconds, 3600);
    assert_eq!(
        env.answer("req-9", Answer::Allow, None),
        Err(ConsentAnswerError::UnknownRequest)
    );

    // The oldest prompt gives way once too many are pending.
    for i in 0..=dewee_device_host::broker::MAX_PENDING_CONSENTS {
        env.broker
            .consent_request(&Env::request_bytes(&format!("req-p{i}"), "dev-1"))
            .unwrap();
    }
    let pending = env.broker.pending_consents();
    assert_eq!(
        pending.len(),
        dewee_device_host::broker::MAX_PENDING_CONSENTS
    );
    assert_eq!(pending[0].as_str(), "req-p1");
}

#[test]
fn a_command_that_does_not_parse_gets_no_ack() {
    let mut env = Env::new(ON);
    assert_eq!(
        env.broker.receive_command(b"{}").map(|_| ()),
        Err(FailureCode::InvalidCommand)
    );
    let mut bytes: Value =
        serde_json::from_slice(&env.command_bytes("g-1", "x", json!({}))).unwrap();
    bytes["v"] = json!(2);
    assert_eq!(
        env.broker
            .receive_command(bytes.to_string().as_bytes())
            .map(|_| ()),
        Err(FailureCode::UnsupportedVersion)
    );
}

const BILLING: (&str, &str) = ("agent-1", "Billing helper");
const NOTES: (&str, &str) = ("agent-2", "Notes helper");

#[test]
fn an_observe_grant_issued_after_control_does_not_hide_the_control() {
    let mut env = Env::new(ON);
    let control = env.desktop_grant(BILLING, "control", 600);
    env.desktop_grant(BILLING, "observe", 1200);
    // The control grant still runs input, so it is the one the person has to see.
    let bytes = env.command_bytes(&control, "keyboard.type", json!({"text": "hi"}));
    assert_eq!(failure(&env.run_bytes(&bytes)), None);
    let shown = env.broker.active_grant().unwrap();
    assert_eq!(shown.grant_id.as_str(), control);
    assert_eq!(shown.mode.access, Access::Control);
    assert_eq!(shown.resource.as_str(), "desktop:dev-1");
    assert_eq!(shown.agent_name.as_deref(), Some("Billing helper"));
    // Its own expiry, not the longer one of the weaker grant.
    assert_eq!(shown.expires_at_ms, NOW + 1_000 + 600_000);
    assert_eq!((shown.live_grants, shown.live_agents), (2, 1));
}

#[test]
fn the_shown_grant_falls_back_when_the_strongest_expires_or_is_revoked() {
    let mut env = Env::new(ON);
    let observe = env.desktop_grant(BILLING, "observe", 3600);
    let control = env.desktop_grant(BILLING, "control", 600);
    let shown = |env: &Env| {
        env.broker
            .active_grant()
            .map(|g| (g.grant_id.as_str().to_owned(), g.live_grants))
    };
    assert_eq!(shown(&env), Some((control, 2)));
    assert_eq!(
        env.broker.until_grant_expiry(),
        Some(Duration::from_secs(600))
    );
    env.now.fetch_add(600_000 - 1, Ordering::SeqCst);
    assert_eq!(shown(&env).unwrap().1, 2);
    env.now.fetch_add(1, Ordering::SeqCst);
    assert_eq!(shown(&env), Some((observe.clone(), 1)));

    let control = env.desktop_grant(BILLING, "control", 600);
    assert_eq!(shown(&env), Some((control.clone(), 2)));
    env.broker.revoke_grant(&GrantId::new(control).unwrap());
    assert_eq!(shown(&env), Some((observe.clone(), 1)));
    env.broker.revoke_grant(&GrantId::new(observe).unwrap());
    assert_eq!(shown(&env), None);
    assert_eq!(env.broker.until_grant_expiry(), None);
}

#[test]
fn of_two_control_grants_the_one_that_lasts_longest_is_shown() {
    let mut env = Env::new(ON);
    let long = env.desktop_grant(BILLING, "control", 1200);
    env.desktop_grant(BILLING, "control", 600);
    assert_eq!(env.broker.active_grant().unwrap().grant_id.as_str(), long);
}

#[test]
fn a_clipboard_grant_never_passes_for_control_of_the_computer() {
    let mut env = Env::new(ON);
    let observe = env.desktop_grant(BILLING, "observe", 600);
    env.now.fetch_add(1000, Ordering::SeqCst);
    let mut request: Value = serde_json::from_slice(&Env::request_bytes("req-c", "dev-1")).unwrap();
    request["actions"] = json!(["clipboard.read", "clipboard.write"]);
    env.broker
        .consent_request(request.to_string().as_bytes())
        .unwrap();
    let create = env
        .answer("req-c", Answer::Allow, Some(3600))
        .unwrap()
        .unwrap();
    env.gateway_grants(&create);
    let shown = env.broker.active_grant().unwrap();
    assert_eq!((shown.grant_id.as_str(), shown.live_grants), (&*observe, 2));
}

#[test]
fn stop_clears_every_shown_grant() {
    let mut env = Env::new(ON);
    env.desktop_grant(BILLING, "control", 600);
    env.desktop_grant(NOTES, "observe", 1200);
    env.broker.stop();
    assert_eq!(env.broker.active_grant(), None);
    env.broker.resume().unwrap();
    assert_eq!(env.broker.active_grant(), None);
}

#[test]
fn one_agents_access_is_never_shown_as_anothers() {
    let mut env = Env::new(ON);
    let control = env.desktop_grant(BILLING, "control", 600);
    let observe = env.desktop_grant(NOTES, "observe", 1200);
    let shown = env.broker.active_grant().unwrap();
    assert_eq!(shown.grant_id.as_str(), control);
    assert_eq!(shown.agent_id.as_str(), BILLING.0);
    assert_eq!(shown.agent_name.as_deref(), Some(BILLING.1));
    assert_eq!(shown.expires_at_ms, NOW + 1_000 + 600_000);
    assert_eq!((shown.live_grants, shown.live_agents), (2, 2));

    env.broker.revoke_grant(&GrantId::new(control).unwrap());
    let shown = env.broker.active_grant().unwrap();
    assert_eq!(shown.grant_id.as_str(), observe);
    assert_eq!(shown.agent_id.as_str(), NOTES.0);
    assert_eq!(shown.agent_name.as_deref(), Some(NOTES.1));
    assert_eq!(shown.mode.access, Access::Observe);
    assert_eq!((shown.live_grants, shown.live_agents), (1, 1));
}

#[test]
fn each_grant_keeps_the_name_of_the_request_it_was_approved_in() {
    let mut env = Env::new(ON);
    // Two requests are open at once and their grants come back in the other order.
    let mut creates = Vec::new();
    for (id, agent) in [("req-a", BILLING), ("req-b", NOTES)] {
        let mut request: Value = serde_json::from_slice(&Env::request_bytes(id, "dev-1")).unwrap();
        request["agent_id"] = json!(agent.0);
        request["agent_name"] = json!(agent.1);
        env.broker
            .consent_request(request.to_string().as_bytes())
            .unwrap();
        creates.push(env.answer(id, Answer::Allow, Some(600)).unwrap().unwrap());
    }
    env.gateway_grants(&creates[1]);
    let shown = env.broker.active_grant().unwrap();
    assert_eq!(shown.agent_name.as_deref(), Some(NOTES.1));
    let first = env.gateway_grants(&creates[0]);
    env.broker.revoke_grant(&GrantId::new("g-1").unwrap());
    let shown = env.broker.active_grant().unwrap();
    assert_eq!(shown.grant_id.as_str(), first);
    assert_eq!(shown.agent_name.as_deref(), Some(BILLING.1));
}

#[test]
fn a_grant_from_an_earlier_policy_epoch_is_not_shown_as_live() {
    let mut env = Env::new(ON);
    let grant = env.desktop_grant(BILLING, "control", 600);
    let mut moved = connection();
    moved.policy.epoch = 4;
    env.broker.set_connection(Some(moved));
    let mut old: Value =
        serde_json::from_slice(&env.command_bytes(&grant, "displays.list", json!({}))).unwrap();
    old["policy_epoch"] = json!(4);
    let refused = env.run_bytes(old.to_string().as_bytes());
    assert_eq!(failure(&refused).as_deref(), Some("stale_policy_epoch"));
    assert_eq!(env.broker.active_grant(), None);
}

#[test]
fn the_consent_prompt_says_what_the_provider_can_tell_about_the_person() {
    for takeover in [
        TakeoverSupport::Reliable,
        TakeoverSupport::BestEffort,
        TakeoverSupport::None,
    ] {
        let mut env = Env::with_provider(
            ON,
            FakeProvider {
                takeover,
                ..FakeProvider::default()
            },
        );
        let prompt = env
            .broker
            .consent_request(&Env::request_bytes("req-1", "dev-1"))
            .unwrap();
        assert_eq!(prompt.takeover, takeover);
    }
}

/// The person at the computer, as the provider's input watch reports them.
struct Person(Arc<Mutex<LiveTakeover>>);

impl Person {
    /// A broker whose provider's watch reports `support`, and the person at it.
    fn at_a_broker(support: TakeoverSupport) -> (Env, Self) {
        let live = Arc::new(Mutex::new(LiveTakeover {
            support,
            human_idle_ms: Some(60_000),
        }));
        let provider = FakeProvider {
            live_takeover: Some(Arc::clone(&live)),
            ..FakeProvider::default()
        };
        (Env::with_provider(ON, provider), Self(live))
    }

    fn time_passes(&self, env: &Env, ms: u64) {
        env.now.fetch_add(ms, Ordering::SeqCst);
        let mut live = self.0.lock().unwrap();
        live.human_idle_ms = live.human_idle_ms.map(|idle| idle + ms);
    }

    /// The person uses the mouse, or the watch comes back after a gap, which counts the
    /// same; then a moment passes.
    fn acts(&self, env: &Env) {
        self.watched_again();
        self.time_passes(env, 100);
    }

    fn watched_again(&self) {
        *self.0.lock().unwrap() = LiveTakeover {
            support: TakeoverSupport::Reliable,
            human_idle_ms: Some(0),
        };
    }

    fn unwatched(&self) {
        *self.0.lock().unwrap() = LiveTakeover {
            support: TakeoverSupport::BestEffort,
            human_idle_ms: None,
        };
    }
}

fn type_hi(env: &mut Env, grant: &str) -> Option<String> {
    type_hi_as(env, BILLING, grant)
}

fn type_hi_as(env: &mut Env, agent: (&str, &str), grant: &str) -> Option<String> {
    let bytes = env.command_bytes(grant, "keyboard.type", json!({"text": "hi"}));
    let mut command: Value = serde_json::from_slice(&bytes).unwrap();
    command["agent_id"] = json!(agent.0);
    failure(&env.run_bytes(command.to_string().as_bytes()))
}

/// An agent working under `grant` that the person has just taken over from.
fn taken_over(env: &mut Env, person: &Person, grant: &str) {
    assert_eq!(type_hi(env, grant), None);
    person.time_passes(env, 1000);
    person.acts(env);
    assert_eq!(type_hi(env, grant).as_deref(), Some("taken_over"));
    assert!(env.broker.is_paused());
}

#[test]
fn after_a_resume_input_runs_until_the_person_acts_again() {
    let (mut env, person) = Person::at_a_broker(TakeoverSupport::Reliable);
    let grant = env.consented_grant("req-1");
    taken_over(&mut env, &person, &grant);
    // The click on Resume, and the mouse moving on after it.
    person.acts(&env);
    env.broker.resume().unwrap();
    person.acts(&env);
    person.time_passes(&env, 1000);
    assert_eq!(type_hi(&mut env, &grant), None);
    person.time_passes(&env, 1000);
    assert_eq!(type_hi(&mut env, &grant), None);
    taken_over(&mut env, &person, &grant);
}

#[test]
fn after_a_stop_and_a_resume_a_new_grant_runs_until_the_person_acts_again() {
    let (mut env, person) = Person::at_a_broker(TakeoverSupport::Reliable);
    let grant = env.consented_grant("req-1");
    taken_over(&mut env, &person, &grant);
    env.broker.stop();
    person.acts(&env);
    env.broker.resume().unwrap();
    let grant = env.consented_grant("req-2");
    person.time_passes(&env, 1000);
    taken_over(&mut env, &person, &grant);
}

#[test]
fn a_new_consent_to_input_lets_it_run_until_the_person_acts_again() {
    let (mut env, person) = Person::at_a_broker(TakeoverSupport::Reliable);
    let first = env.consented_grant("req-1");
    assert_eq!(type_hi(&mut env, &first), None);
    person.time_passes(&env, 1000);
    // The click on Allow is the person's input too.
    person.acts(&env);
    let second = env.consented_grant("req-2");
    person.acts(&env);
    person.time_passes(&env, 1000);
    taken_over(&mut env, &person, &second);
}

#[test]
fn after_a_hand_over_input_waits_for_the_person_to_be_still_and_pauses_nothing() {
    let (mut env, person) = Person::at_a_broker(TakeoverSupport::Reliable);
    let grant = env.consented_grant("req-1");
    taken_over(&mut env, &person, &grant);
    env.broker.resume().unwrap();
    let typed = env.broker.session().provider().typed.len();
    for _ in 0..3 {
        person.time_passes(&env, 500);
        person.acts(&env);
        assert_eq!(type_hi(&mut env, &grant).as_deref(), Some("busy"));
        assert!(!env.broker.is_paused());
    }
    assert_eq!(env.broker.session().provider().typed.len(), typed);
    person.time_passes(&env, 1000);
    taken_over(&mut env, &person, &grant);
}

#[test]
fn allowing_an_agent_while_another_works_makes_both_wait_for_the_person() {
    let (mut env, person) = Person::at_a_broker(TakeoverSupport::Reliable);
    let working = env.desktop_grant(BILLING, "control", 600);
    assert_eq!(type_hi(&mut env, &working), None);
    person.time_passes(&env, 1000);
    // The click on Allow for the other agent, after the first one's input.
    person.acts(&env);
    let allowed = env.desktop_grant(NOTES, "control", 600);
    for (agent, grant) in [(BILLING, &working), (NOTES, &allowed)] {
        assert_eq!(type_hi_as(&mut env, agent, grant).as_deref(), Some("busy"));
        assert!(!env.broker.is_paused());
    }
    assert_eq!(env.broker.session().provider().typed.len(), 1);
    person.time_passes(&env, 1000);
    assert_eq!(type_hi(&mut env, &working), None);
    assert_eq!(type_hi_as(&mut env, NOTES, &allowed), None);
    taken_over(&mut env, &person, &working);
}

#[test]
fn only_a_new_consent_to_input_forgives_what_the_person_did_before() {
    // Seeing the screen is no word about input.
    let (mut env, person) = Person::at_a_broker(TakeoverSupport::Reliable);
    let grant = env.consented_grant("req-1");
    assert_eq!(type_hi(&mut env, &grant), None);
    person.time_passes(&env, 1000);
    person.acts(&env);
    env.desktop_grant(NOTES, "observe", 600);
    assert_eq!(type_hi(&mut env, &grant).as_deref(), Some("taken_over"));

    // Neither is a refusal, nor the same grant sent again.
    let (mut env, person) = Person::at_a_broker(TakeoverSupport::Reliable);
    env.broker
        .consent_request(&Env::request_bytes("req-1", "dev-1"))
        .unwrap();
    let create = env.answer("req-1", Answer::Allow, Some(600));
    let create = create.unwrap().unwrap();
    let issued = env.now.load(Ordering::SeqCst);
    let grant = env.gateway_grants(&create);
    assert_eq!(type_hi(&mut env, &grant), None);
    person.time_passes(&env, 1000);
    person.acts(&env);
    env.broker
        .consent_request(&Env::request_bytes("req-2", "dev-1"))
        .unwrap();
    assert!(env.answer("req-2", Answer::Deny, None).unwrap().is_none());
    let now = env.now.swap(issued, Ordering::SeqCst);
    env.next_grant -= 1;
    assert_eq!(env.gateway_grants(&create), grant);
    env.now.store(now, Ordering::SeqCst);
    assert_eq!(type_hi(&mut env, &grant).as_deref(), Some("taken_over"));
}

/// A policy approval of typing "hi", as the Gateway asks for it.
fn typing_approval(grant: &str) -> Vec<u8> {
    let args = json!({"text": "hi"});
    json!({
        "device_id": "dev-1", "approval_id": "apr-1", "agent_id": BILLING.0,
        "agent_name": "Billing", "session_id": "sess-1", "grant_id": grant,
        "resource": "desktop:dev-1", "action": "keyboard.type",
        "params_digest": params_digest(args.as_object().unwrap()),
        "preview": {"text_head": "hi", "truncated": false},
        "expires_at_ms": u64::MAX / 2, "required_by": "policy",
    })
    .to_string()
    .into_bytes()
}

#[test]
fn approving_input_counts_the_click_as_the_persons_word_not_a_takeover() {
    let (mut env, person) = Person::at_a_broker(TakeoverSupport::Reliable);
    let grant = env.consented_grant("req-1");
    assert_eq!(type_hi(&mut env, &grant), None);
    person.time_passes(&env, 1000);
    let asked = env.broker.approval_request(&typing_approval(&grant));
    assert!(matches!(asked, Ok(ApprovalAsk::Prompt(_))), "{asked:?}");
    // The click on Allow in the approval prompt is the person's input too.
    person.acts(&env);
    env.broker
        .answer_approval(&ApprovalAnswer {
            approval_id: ApprovalId::new("apr-1").unwrap(),
            answer: Answer::Allow,
        })
        .unwrap();
    assert_eq!(type_hi(&mut env, &grant).as_deref(), Some("busy"));
    assert!(!env.broker.is_paused());
    person.time_passes(&env, 1000);
    assert_eq!(type_hi(&mut env, &grant), None);
}

#[test]
fn input_pauses_when_the_promised_takeover_cannot_be_told_any_more() {
    let (mut env, person) = Person::at_a_broker(TakeoverSupport::Reliable);
    let grant = env.consented_grant("req-1");
    assert_eq!(type_hi(&mut env, &grant), None);

    person.unwatched();
    // Only input needs the promise.
    assert_eq!(failure(&env.run(&grant, "displays.list")), None);
    assert!(!env.broker.is_paused());
    let releases = env.broker.session().provider().releases;
    assert_eq!(type_hi(&mut env, &grant).as_deref(), Some("taken_over"));
    assert!(env.broker.is_paused());
    assert_eq!(env.broker.session().provider().typed.len(), 1);
    let released = env.broker.session().provider().releases;
    assert!(released > releases, "held input is let go");

    // The pause, and then a stop, are what later input is refused for.
    assert_eq!(type_hi(&mut env, &grant).as_deref(), Some("paused"));
    env.switch.trip();
    assert_eq!(type_hi(&mut env, &grant).as_deref(), Some("stopped"));
}

/// The watch can end after the provider last said it runs: what counts is whether it can
/// tell when the input is about to be sent.
#[test]
fn input_pauses_when_the_watch_ends_just_before_it() {
    let (mut env, person) = Person::at_a_broker(TakeoverSupport::Reliable);
    let grant = env.consented_grant("req-1");
    person.0.lock().unwrap().human_idle_ms = None;
    assert_eq!(type_hi(&mut env, &grant).as_deref(), Some("taken_over"));
    assert!(env.broker.session().provider().typed.is_empty());
}

#[test]
fn input_that_may_not_run_is_refused_and_pauses_nothing() {
    let (mut env, person) = Person::at_a_broker(TakeoverSupport::Reliable);
    let view = env.desktop_grant(("agent-1", "Viewer"), "observe", 600);
    let control = env.consented_grant("req-1");
    assert_eq!(type_hi(&mut env, &control), None);
    person.time_passes(&env, 1000);
    let watch_lost: fn(&Person, &Env) = |person, _| person.unwatched();
    for change in [Person::acts, watch_lost] {
        change(&person, &env);
        assert_eq!(type_hi(&mut env, &view).as_deref(), Some("wrong_mode"));
        let late = env.command_bytes(&control, "keyboard.type", json!({"text": "hi"}));
        let Inbound::Fresh(pending) = env.broker.receive_command(&late).unwrap() else {
            panic!("a fresh command")
        };
        person.time_passes(&env, 31_000);
        env.broker.set_indicator(env.shown_now());
        let refused = env.broker.run_command(pending, inputs()).message;
        assert_eq!(failure(&refused).as_deref(), Some("deadline_exceeded"));
        assert!(!env.broker.is_paused());
    }
}

#[test]
fn resuming_does_not_weaken_the_promised_takeover() {
    let (mut env, person) = Person::at_a_broker(TakeoverSupport::Reliable);
    let grant = env.consented_grant("req-1");
    person.unwatched();
    assert_eq!(type_hi(&mut env, &grant).as_deref(), Some("taken_over"));
    env.broker.resume().unwrap();
    assert_eq!(type_hi(&mut env, &grant).as_deref(), Some("taken_over"));

    // A new prompt tells the person, and its grant runs on those words.
    env.broker.resume().unwrap();
    let prompt = env
        .broker
        .consent_request(&Env::request_bytes("req-2", "dev-1"))
        .unwrap();
    assert_eq!(prompt.takeover, TakeoverSupport::BestEffort);
    let create = env.answer("req-2", Answer::Allow, Some(600));
    let told = env.gateway_grants(&create.unwrap().unwrap());
    assert_eq!(type_hi(&mut env, &told), None);

    // The first one runs again once the watch does.
    assert_eq!(type_hi(&mut env, &grant).as_deref(), Some("taken_over"));
    person.watched_again();
    env.broker.resume().unwrap();
    person.time_passes(&env, 1000);
    assert_eq!(type_hi(&mut env, &grant), None);
}

#[test]
fn the_promise_is_what_the_prompt_said_not_what_was_true_when_it_was_answered() {
    let (mut env, person) = Person::at_a_broker(TakeoverSupport::Reliable);
    env.broker
        .consent_request(&Env::request_bytes("req-1", "dev-1"))
        .unwrap();
    person.unwatched();
    let create = env.answer("req-1", Answer::Allow, Some(600));
    let grant = env.gateway_grants(&create.unwrap().unwrap());
    assert_eq!(type_hi(&mut env, &grant).as_deref(), Some("taken_over"));
}

#[test]
fn a_grant_sent_again_keeps_what_its_prompt_said() {
    for (said, then) in [
        (TakeoverSupport::Reliable, Some("taken_over")),
        (TakeoverSupport::BestEffort, None),
    ] {
        let (mut env, person) = Person::at_a_broker(said);
        env.broker
            .consent_request(&Env::request_bytes("req-1", "dev-1"))
            .unwrap();
        let create = env.answer("req-1", Answer::Allow, Some(600));
        let create = create.unwrap().unwrap();
        let grant = env.gateway_grants(&create);
        env.next_grant -= 1;
        assert_eq!(env.gateway_grants(&create), grant);
        person.unwatched();
        assert_eq!(type_hi(&mut env, &grant).as_deref(), then, "{said:?}");
    }
}

#[test]
fn a_grant_whose_prompt_is_not_known_is_held_to_the_promise() {
    let (mut env, person) = Person::at_a_broker(TakeoverSupport::BestEffort);
    env.broker
        .consent_request(&Env::request_bytes("req-1", "dev-1"))
        .unwrap();
    let create = env.answer("req-1", Answer::Allow, Some(600));
    let create = create.unwrap().unwrap();
    // A clean restart keeps the consent, not what its prompt said.
    env.broker.shutdown().unwrap();
    let live = Arc::clone(&person.0);
    env.reopen(FakeProvider {
        live_takeover: Some(live),
        ..FakeProvider::default()
    });
    let grant = env.gateway_grants(&create);
    person.unwatched();
    assert_eq!(type_hi(&mut env, &grant).as_deref(), Some("taken_over"));
}

#[test]
fn a_grant_that_promised_no_reliable_takeover_keeps_running_without_it() {
    let (mut env, person) = Person::at_a_broker(TakeoverSupport::BestEffort);
    let grant = env.consented_grant("req-1");
    person.unwatched();
    assert_eq!(type_hi(&mut env, &grant), None);
    assert_eq!(type_hi(&mut env, &grant), None);
}

#[test]
fn a_control_grant_hidden_by_a_clock_jump_is_shown_again_once_the_clock_is_corrected() {
    let mut env = Env::new(ON);
    let control = env.desktop_grant(BILLING, "control", 600);
    // The clock jumps past its expiry, and another agent gets a grant meanwhile.
    env.now.fetch_add(700_000, Ordering::SeqCst);
    let observe = env.desktop_grant(NOTES, "observe", 1200);
    let shown = env.broker.active_grant().unwrap();
    assert_eq!((shown.grant_id.as_str(), shown.live_grants), (&*observe, 1));

    env.now.fetch_sub(700_000, Ordering::SeqCst);
    // The store checks only the current time, so the first agent can type again.
    let bytes = env.command_bytes(&control, "keyboard.type", json!({"text": "hi"}));
    assert_eq!(failure(&env.run_bytes(&bytes)), None);
    let shown = env.broker.active_grant().unwrap();
    assert_eq!(shown.grant_id.as_str(), control);
    assert_eq!(shown.agent_name.as_deref(), Some(BILLING.1));
    assert_eq!((shown.live_grants, shown.live_agents), (2, 2));
}

#[test]
fn an_expired_grant_let_go_to_keep_the_list_short_can_never_run_again() {
    let mut env = Env::new(ON);
    let first = env.desktop_grant(BILLING, "control", 600);
    let start = env.now.load(Ordering::SeqCst);
    for _ in 0..MAX_HELD_GRANTS {
        env.now.fetch_add(700_000, Ordering::SeqCst);
        env.desktop_grant(NOTES, "observe", 600);
    }
    env.now.store(start, Ordering::SeqCst);
    let bytes = env.command_bytes(&first, "keyboard.type", json!({"text": "hi"}));
    assert_eq!(
        failure(&env.run_bytes(&bytes)).as_deref(),
        Some("grant_revoked")
    );
    let shown = env.broker.active_grant().unwrap();
    assert_eq!(shown.agent_id.as_str(), NOTES.0);
    assert_eq!(shown.live_grants, MAX_HELD_GRANTS);
}

#[test]
fn a_grant_from_an_earlier_policy_epoch_stays_hidden_after_the_socket_drops() {
    let moved = || {
        let mut moved = connection();
        moved.policy.epoch = 4;
        Some(moved)
    };
    let mut env = Env::new(ON);
    env.desktop_grant(BILLING, "control", 600);
    env.broker.set_connection(moved());
    env.broker.set_connection(None);
    assert_eq!(env.broker.active_grant(), None);

    // Another agent's grant under the new policy is the one shown, connected or not.
    env.broker.set_connection(moved());
    env.epoch = 4;
    let observe = env.desktop_grant(NOTES, "observe", 600);
    for connection in [moved(), None] {
        env.broker.set_connection(connection);
        let shown = env.broker.active_grant().unwrap();
        assert_eq!(shown.grant_id.as_str(), observe);
        assert_eq!(shown.agent_name.as_deref(), Some(NOTES.1));
        assert_eq!((shown.live_grants, shown.live_agents), (1, 1));
    }
}

#[test]
fn a_pause_refuses_everything_until_resume_and_keeps_the_grants() {
    let mut env = Env::new(ON);
    let grant = env.consented_grant("req-1");
    env.broker.pause();
    assert!(env.broker.is_paused() && !env.broker.is_stopped());
    assert_eq!(env.broker.paused_by(), Some(PausedBy::Person));
    assert_eq!(env.broker.live_grant_list().len(), 1);
    assert_ne!(env.switch.interrupt_lane().state(), LaneState::Running);
    let refused = env.run(&grant, "displays.list");
    assert_eq!(failure(&refused).as_deref(), Some("paused"));
    // A second pause changes nothing.
    env.broker.pause();
    env.broker.resume().unwrap();
    assert_eq!(env.broker.paused_by(), None);
    assert_eq!(env.switch.interrupt_lane().state(), LaneState::Running);
    assert!(failure(&env.run(&grant, "displays.list")).is_none());
}

#[test]
fn a_pause_is_kept_across_a_restart_without_its_cause() {
    let mut env = Env::new(ON);
    env.broker.pause();
    // A new process has a new switch.
    env.switch = StopSwitch::new(|| {});
    env.reopen(FakeProvider::default());
    assert!(env.broker.is_paused());
    assert_eq!(env.broker.paused_by(), None);
}

#[test]
fn a_stop_is_kept_across_restarts_until_the_person_resumes() {
    let mut env = Env::new(ON);
    let grant = env.consented_grant("req-1");
    env.broker.stop();
    for _ in 0..2 {
        // A new process has a new switch.
        env.switch = StopSwitch::new(|| {});
        env.reopen(FakeProvider::default());
        assert!(env.broker.is_stopped());
        let refused = env.run(&grant, "displays.list");
        assert_eq!(failure(&refused).as_deref(), Some("stopped"));
        assert_eq!(
            env.broker
                .consent_request(&Env::request_bytes("req-2", "dev-1")),
            Err(FailureCode::Stopped)
        );
    }
    env.broker.resume().unwrap();
    assert!(!env.broker.is_stopped());
    let fresh = env.consented_grant("req-3");
    assert!(failure(&env.run(&fresh, "displays.list")).is_none());

    // And the resume is kept too.
    env.switch = StopSwitch::new(|| {});
    env.reopen(FakeProvider::default());
    assert!(!env.broker.is_stopped());
}

#[test]
fn a_takeover_stays_a_takeover_when_the_person_then_pauses() {
    let (mut env, person) = Person::at_a_broker(TakeoverSupport::Reliable);
    let grant = env.consented_grant("req-1");
    taken_over(&mut env, &person, &grant);
    assert_eq!(env.broker.paused_by(), Some(PausedBy::Takeover));
    env.broker.pause();
    assert_eq!(env.broker.paused_by(), Some(PausedBy::Takeover));
    env.broker.resume().unwrap();
    env.broker.pause();
    assert_eq!(env.broker.paused_by(), Some(PausedBy::Person));
}

#[test]
fn stopping_one_grant_leaves_the_others_working() {
    let mut env = Env::new(ON);
    let control = env.desktop_grant(BILLING, "control", 600);
    let observe = env.desktop_grant(NOTES, "observe", 600);
    let listed: Vec<String> = env
        .broker
        .live_grant_list()
        .iter()
        .map(|g| g.grant_id.as_str().to_owned())
        .collect();
    assert_eq!(
        listed,
        [control.clone(), observe.clone()],
        "strongest first"
    );

    let id = GrantId::new(control.as_str()).unwrap();
    assert!(env.broker.stop_grant(&id).is_empty());
    assert_eq!(env.broker.live_grant_list().len(), 1);
    assert!(!env.broker.is_paused() && !env.broker.is_stopped());
    assert_eq!(
        type_hi(&mut env, &control).as_deref(),
        Some("grant_revoked")
    );
    let mut command: Value =
        serde_json::from_slice(&env.command_bytes(&observe, "displays.list", json!({}))).unwrap();
    command["agent_id"] = json!(NOTES.0);
    command["mode"]["access"] = json!("observe");
    let allowed = env.run_bytes(command.to_string().as_bytes());
    assert!(failure(&allowed).is_none(), "{:?}", value(&allowed));
}

#[test]
fn a_grant_stopped_while_its_command_waits_never_runs_it() {
    let mut env = Env::new(ON);
    let grant = env.consented_grant("req-1");
    let switch = env.switch.clone();
    let id = GrantId::new(grant.as_str()).unwrap();
    std::thread::spawn(move || switch.stop_grant(&id))
        .join()
        .unwrap();
    assert_eq!(type_hi(&mut env, &grant).as_deref(), Some("grant_revoked"));
    assert!(env.broker.session().provider().performed.is_empty());
    assert_eq!(env.switch.interrupt_lane().state(), LaneState::Running);
}

/// What [`during_typing`] saw: the interrupt lane while the action ran and after it.
fn during_typing(
    act: impl FnOnce(&StopSwitch, &GrantId) + Send + 'static,
) -> (Env, String, LaneState, LaneState) {
    type Target = Arc<Mutex<Option<(StopSwitch, GrantId)>>>;
    let target: Target = Arc::default();
    let seen = Arc::new(Mutex::new(LaneState::Running));
    let (set, saw) = (Arc::clone(&target), Arc::clone(&seen));
    let provider = FakeProvider {
        during_input: Some(Hook(Box::new(move || {
            let (switch, grant) = set.lock().unwrap().take().unwrap();
            act(&switch, &grant);
            *saw.lock().unwrap() = switch.interrupt_lane().state();
        }))),
        ..FakeProvider::default()
    };
    let mut env = Env::with_provider(ON, provider);
    let grant = env.consented_grant("req-1");
    *target.lock().unwrap() = Some((env.switch.clone(), GrantId::new(grant.as_str()).unwrap()));
    type_hi(&mut env, &grant);
    let ran = *seen.lock().unwrap();
    let after = env.switch.interrupt_lane().state();
    (env, grant, ran, after)
}

#[test]
fn a_pause_or_a_stop_of_its_grant_interrupts_the_running_action() {
    let (env, _, ran, after) = during_typing(|switch, _| switch.pause());
    assert_eq!((ran, after), (LaneState::Paused, LaneState::Paused));
    assert_eq!(env.broker.paused_by(), Some(PausedBy::Person));

    let (mut env, grant, ran, after) = during_typing(|switch, grant| switch.stop_grant(grant));
    assert_eq!((ran, after), (LaneState::Paused, LaneState::Running));
    assert!(!env.broker.is_paused());
    assert_eq!(type_hi(&mut env, &grant).as_deref(), Some("grant_revoked"));

    let (_, _, ran, after) =
        during_typing(|switch, _| switch.stop_grant(&GrantId::new("g-other").unwrap()));
    assert_eq!((ran, after), (LaneState::Running, LaneState::Running));
}

/// What was read while the person stopped or paused is not sent on.
#[test]
fn a_stop_or_pause_that_lands_while_an_observation_runs_keeps_its_result_back() {
    type Act = fn(&StopSwitch, &GrantId);
    let cases: [(Act, &str); 3] = [
        (|switch, grant| switch.stop_grant(grant), "grant_revoked"),
        (|switch, _| switch.trip(), "stopped"),
        (|switch, _| switch.pause(), "paused"),
    ];
    for (act, code) in cases {
        let target: Arc<Mutex<Option<(StopSwitch, GrantId)>>> = Arc::default();
        let set = Arc::clone(&target);
        let provider = FakeProvider {
            during_observation: Some(Hook(Box::new(move || {
                let (switch, grant) = set.lock().unwrap().take().unwrap();
                act(&switch, &grant);
            }))),
            ..FakeProvider::default()
        };
        let mut env = Env::with_provider(ON, provider);
        let grant = env.consented_grant("req-1");
        *target.lock().unwrap() = Some((env.switch.clone(), GrantId::new(grant.as_str()).unwrap()));
        let message = env.run(&grant, "displays.list");
        assert_eq!(failure(&message).as_deref(), Some(code));
    }
}
