//! Folder access end to end through the broker core, over a real folder: the person picks
//! a folder in the consent prompt, the grant names the folder id the broker minted, and
//! files commands run through the same admission, policy and stop path as desktop ones.
//! Nothing that leaves the broker carries the folder's path.

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use dewee_desktop_control::{
    Clock, Enablement, FakeProvider, GrantCreate, LiveTakeover, TakeoverSupport,
};
use dewee_device_broker::{
    FileJournal, GovernanceMode, Grant, Policy, PolicyLayer, Risk, StoreJournal,
};
use dewee_device_host::broker::{
    ApprovalAsk, Broker, CommandInputs, Connection, ConsentAnswerError, Inbound, StopSwitch,
};
use dewee_device_host::ipc::{Answer, ApprovalAnswer, BrokerMessage, ConsentAnswer, ShownAccess};
use dewee_device_protocol::{
    params_digest, ApprovalId, DeviceId, FailureCode, GrantId, OutgoingMessage, PrincipalId,
    RequestId, ResourceRef, TenantId,
};
use dewee_provider_files::FileFolders;
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

const NOW: u64 = 1_800_000_000_000;

const ON: Enablement = Enablement {
    staging_build: true,
    server_switch_on: true,
    device_consent: true,
};

const FILES: [&str; 3] = ["files.list", "files.read", "files.write"];

fn connection(principal: &str) -> Connection {
    Connection {
        tenant_id: TenantId::new("ws-1").unwrap(),
        principal_id: PrincipalId::new(principal).unwrap(),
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

struct Env {
    broker: Broker<FakeProvider>,
    now: Arc<AtomicU64>,
    next: u32,
    /// The folder the person picks.
    granted: PathBuf,
    _dir: tempfile::TempDir,
    /// Everything that left the broker, to check no path is in it.
    sent: Vec<String>,
}

impl Env {
    fn new(folders: bool) -> Self {
        Self::with_provider(folders, FakeProvider::default())
    }

    fn with_provider(folders: bool, provider: FakeProvider) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let journal: Arc<dyn StoreJournal> =
            Arc::new(FileJournal::open(dir.path().join("grants.journal")).unwrap());
        let granted = dir.path().join("Meeting notes");
        fs::create_dir(&granted).unwrap();
        fs::write(granted.join("notes.txt"), b"hello folder").unwrap();
        let now = Arc::new(AtomicU64::new(NOW));
        let read = Arc::clone(&now);
        let (mut broker, _) = Broker::open(
            provider,
            journal,
            ON,
            Clock::new(move || read.load(Ordering::SeqCst)),
            StopSwitch::new(|| {}),
        )
        .unwrap();
        if folders {
            broker.attach_folders(Box::new(FileFolders::new()));
        }
        broker.set_device_id(DeviceId::new("dev-1").unwrap());
        broker.set_connection(Some(connection("user-1")));
        // Time passes after the store opens, as it does before anyone answers a prompt.
        now.fetch_add(1_000, Ordering::SeqCst);
        Self {
            broker,
            now,
            next: 0,
            granted,
            _dir: dir,
            sent: Vec::new(),
        }
    }

    fn path(&self) -> String {
        self.granted.to_str().unwrap().to_owned()
    }

    fn request(&mut self, id: &str, resource: &str, access: &str, actions: &[&str]) -> Vec<u8> {
        json!({
            "device_id": "dev-1",
            "request_id": id,
            "agent_id": "agent-1",
            "agent_name": "Research assistant",
            "session_id": "sess-1",
            "mode": {"access": access, "presence": "foreground"},
            "resource": resource,
            "actions": actions,
            "reason": "Read the meeting notes you mentioned",
        })
        .to_string()
        .into_bytes()
    }

    fn ask(&mut self, id: &str, resource: &str) -> Result<BrokerMessage, FailureCode> {
        let bytes = self.request(id, resource, "control", &FILES);
        let prompt = self.broker.consent_request(&bytes)?;
        let message = BrokerMessage::ConsentRequest(prompt);
        self.sent.push(message.to_line());
        Ok(message)
    }

    fn answer(
        &mut self,
        id: &str,
        answer: Answer,
        folder_path: Option<String>,
    ) -> Result<Option<GrantCreate>, ConsentAnswerError> {
        let create = self.broker.answer_consent(&ConsentAnswer {
            request_id: RequestId::new(id).unwrap(),
            answer,
            lifetime_s: Some(600),
            folder_path,
        })?;
        if let Some(c) = &create {
            self.sent.push(serde_json::to_string(c).unwrap());
        }
        Ok(create)
    }

    fn accept(&mut self, create: &GrantCreate, grant_id: &str) {
        let now = self.now.load(Ordering::SeqCst);
        let grant = Grant {
            grant_id: GrantId::new(grant_id).unwrap(),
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
            policy_epoch: 3,
            lease_generation: self.broker.lease_generation(&create.resource),
        };
        self.broker.accept_grant(grant, &create.consent_id).unwrap();
        self.indicate();
    }

    /// The host's indicator shows what the broker reports now.
    fn indicate(&mut self) {
        let shown = self.broker.active_grant().map(|g| ShownAccess {
            grant_id: g.grant_id,
            live_grants: g.live_grants,
            live_agents: g.live_agents,
        });
        self.broker.set_indicator(shown);
    }

    /// Picks the folder for a fresh `folder:pick` request and accepts the grant.
    fn picked_grant(&mut self) -> ResourceRef {
        self.ask("req-pick", "folder:pick").unwrap();
        let path = self.path();
        let create = self
            .answer("req-pick", Answer::Allow, Some(path))
            .unwrap()
            .unwrap();
        self.accept(&create, "g-folder");
        create.resource
    }

    fn command(&mut self, resource: &ResourceRef, action: &str, args: Value) -> Vec<u8> {
        self.command_with(resource, action, args, None)
    }

    /// The Gateway's approval request for `action` with `args` on `resource`, asked by
    /// the agent session that holds the folder grant.
    fn approval_request(
        &self,
        id: &str,
        resource: &ResourceRef,
        action: &str,
        args: &Value,
    ) -> Vec<u8> {
        self.approval_request_by(id, resource, action, args, "agent-1", "sess-1")
    }

    /// The Gateway's approval request, as `agent` in `session` asks it.
    fn approval_request_by(
        &self,
        id: &str,
        resource: &ResourceRef,
        action: &str,
        args: &Value,
        agent: &str,
        session: &str,
    ) -> Vec<u8> {
        let content = STANDARD
            .decode(args["content_base64"].as_str().unwrap_or_default())
            .unwrap();
        let mut preview = json!({"path": args["path"], "mode": args["mode"],
                                 "bytes": content.len()});
        // The Gateway's rule: the start of UTF-8 content without NUL, cut at a character
        // boundary within 2048 bytes, or binary.
        match std::str::from_utf8(&content) {
            Ok(text) if !text.contains('\0') => {
                let mut cut = text.len().min(2048);
                while !text.is_char_boundary(cut) {
                    cut -= 1;
                }
                preview["content_head"] = json!(text[..cut]);
                preview["truncated"] = json!(cut < text.len());
            }
            _ => {
                preview["binary"] = json!(true);
                preview["truncated"] = json!(!content.is_empty());
            }
        }
        json!({
            "device_id": "dev-1",
            "approval_id": id,
            "agent_id": agent,
            "agent_name": "Research assistant",
            "session_id": session,
            "grant_id": "g-folder",
            "resource": resource.as_str(),
            "action": action,
            "params_digest": params_digest(args.as_object().unwrap()),
            "preview": preview,
            "expires_at_ms": NOW + 300_000,
        })
        .to_string()
        .into_bytes()
    }

    /// Asks the person to approve `args`, answers `answer`, and returns the command that
    /// carries the approval.
    fn approved(
        &mut self,
        id: &str,
        resource: &ResourceRef,
        args: Value,
        answer: Answer,
    ) -> Vec<u8> {
        self.approved_showing(id, resource, args, answer, |_| {})
    }

    /// As [`Env::approved`], with the request's preview changed by `forge` before the
    /// person sees it: what a Gateway could send.
    fn approved_showing(
        &mut self,
        id: &str,
        resource: &ResourceRef,
        args: Value,
        answer: Answer,
        forge: impl FnOnce(&mut Value),
    ) -> Vec<u8> {
        let request = self.approval_request(id, resource, "files.write", &args);
        let mut request: Value = serde_json::from_slice(&request).unwrap();
        forge(&mut request["preview"]);
        let request = request.to_string().into_bytes();
        let ApprovalAsk::Prompt(prompt) = self.broker.approval_request(&request).unwrap() else {
            panic!("no prompt");
        };
        let line = BrokerMessage::ApprovalRequest(prompt).to_line();
        self.sent.push(line);
        let resolve = self
            .broker
            .answer_approval(&ApprovalAnswer {
                approval_id: ApprovalId::new(id).unwrap(),
                answer,
            })
            .unwrap();
        self.sent.push(serde_json::to_string(&resolve).unwrap());
        let approval =
            json!({"approval_id": id, "params_digest": params_digest(args.as_object().unwrap())});
        self.command_with(resource, "files.write", args, Some(approval))
    }

    fn command_with(
        &mut self,
        resource: &ResourceRef,
        action: &str,
        args: Value,
        approval: Option<Value>,
    ) -> Vec<u8> {
        self.next += 1;
        let issued = self.now.load(Ordering::SeqCst);
        let mut cmd = json!({
            "v": 1,
            "command_id": format!("cmd-{}", self.next),
            "trace_id": "trace-1",
            "tenant_id": "ws-1",
            "principal_id": "user-1",
            "device_id": "dev-1",
            "target_id": resource.as_str(),
            "grant_id": "g-folder",
            "agent_id": "agent-1",
            "session_id": "sess-1",
            "mode": {"access": "control", "presence": "foreground"},
            "resource": resource.as_str(),
            "action": action,
            "args": args,
            "policy_epoch": 3,
            "lease_generation": self.broker.lease_generation(resource),
            "issued_at_ms": issued,
            "deadline_ms": issued + 30_000,
        });
        if let Some(approval) = approval {
            cmd["approval"] = approval;
        }
        cmd.to_string().into_bytes()
    }

    fn run_bytes(&mut self, bytes: &[u8]) -> Value {
        let message = match self.broker.receive_command(bytes).unwrap() {
            Inbound::Fresh(pending) => self.broker.run_command(pending, inputs()).message,
            Inbound::Repeat(message) => message,
        };
        self.sent
            .push(String::from_utf8(message.as_bytes().to_vec()).unwrap());
        value(&message)
    }

    fn run(&mut self, resource: &ResourceRef, action: &str, args: Value) -> Value {
        let bytes = self.command(resource, action, args);
        self.run_bytes(&bytes)
    }

    fn assert_no_path_sent(&self) {
        let folder = self.granted.file_name().unwrap().to_str().unwrap();
        let parent = self.granted.parent().unwrap().to_str().unwrap();
        for line in &self.sent {
            assert!(!line.contains(parent), "a path left the broker: {line}");
            assert!(!line.contains(&parent.replace('\\', "\\\\")), "{line}");
            // The label is shown locally only: in the consent prompt to the host, never
            // in anything sent to the Gateway.
            if !line.contains("consent_request") && !line.contains("approval_request") {
                assert!(
                    !line.contains(folder),
                    "the folder name left the broker: {line}"
                );
            }
        }
    }
}

#[test]
fn a_picked_folder_is_granted_by_its_id_and_its_files_reached_through_it() {
    let mut env = Env::new(true);
    assert!(env.broker.actions().contains(&"files.write"));
    let BrokerMessage::ConsentRequest(prompt) = env.ask("req-pick", "folder:pick").unwrap() else {
        panic!("a consent request")
    };
    assert_eq!(prompt.resource.as_str(), "folder:pick");
    assert_eq!(prompt.folder_label, None);
    let path = env.path();
    let create = env
        .answer("req-pick", Answer::Allow, Some(path))
        .unwrap()
        .unwrap();
    // The grant names the folder the broker minted, never `folder:pick`, and carries no
    // label.
    let resource = create.resource.clone();
    assert!(resource.as_str().starts_with("folder:fld-"), "{resource:?}");
    assert!(create.check().is_ok());
    let create_json: Value = serde_json::to_value(&create).unwrap();
    assert!(create_json.get("label").is_none());
    env.accept(&create, "g-folder");

    let list = env.run(&resource, "files.list", json!({"path": ""}));
    assert_eq!(list["outcome"]["status"], "succeeded", "{list}");
    assert_eq!(
        list["outcome"]["output"],
        json!({"entries": [{"name": "notes.txt", "kind": "file", "size_bytes": 12}], "truncated": false})
    );
    let read = env.run(&resource, "files.read", json!({"path": "notes.txt"}));
    assert_eq!(
        read["outcome"]["output"],
        json!({"content_base64": STANDARD.encode(b"hello folder"), "size_bytes": 12, "truncated": false})
    );

    // A write runs only with the person's approval from this device's prompt; sent
    // again, it is answered from memory and writes once.
    let write = env.approved(
        "apr-1",
        &resource,
        json!({"path": "draft.md", "content_base64": STANDARD.encode(b"draft"), "mode": "create"}),
        Answer::Allow,
    );
    let first = env.run_bytes(&write);
    assert_eq!(
        first["outcome"]["output"],
        json!({"bytes_written": 5}),
        "{first}"
    );
    assert_eq!(fs::read(env.granted.join("draft.md")).unwrap(), b"draft");
    assert_eq!(env.run_bytes(&write), first);
    // A new write in create mode finds the file there.
    let again = env.approved(
        "apr-2",
        &resource,
        json!({"path": "draft.md", "content_base64": STANDARD.encode(b"other"), "mode": "create"}),
        Answer::Allow,
    );
    let again = env.run_bytes(&again);
    assert_eq!(again["outcome"]["code"], "path_exists");
    assert_eq!(fs::read(env.granted.join("draft.md")).unwrap(), b"draft");

    // Picking the same folder again names the same id, and a request naming it shows its
    // name locally.
    let BrokerMessage::ConsentRequest(named) = env.ask("req-named", resource.as_str()).unwrap()
    else {
        panic!("a consent request")
    };
    assert_eq!(named.folder_label.as_deref(), Some("Meeting notes"));
    env.ask("req-again", "folder:pick").unwrap();
    let path = env.path();
    let again = env
        .answer("req-again", Answer::Allow, Some(path))
        .unwrap()
        .unwrap();
    assert_eq!(again.resource, resource);

    // A stop ends folder access, reads included.
    env.broker.stop();
    let stopped = env.run(&resource, "files.list", json!({"path": ""}));
    assert_eq!(stopped["outcome"]["code"], "stopped");
    env.assert_no_path_sent();
}

#[test]
fn a_deleted_folder_is_retired_even_if_made_again_at_its_path() {
    let mut env = Env::new(true);
    let resource = env.picked_grant();
    assert_eq!(
        env.run(&resource, "files.list", json!({"path": ""}))["outcome"]["status"],
        "succeeded"
    );
    fs::remove_dir_all(&env.granted).unwrap();
    let gone = env.run(&resource, "files.list", json!({"path": ""}));
    assert_eq!(gone["outcome"]["code"], "wrong_resource", "{gone}");
    fs::create_dir(&env.granted).unwrap();
    let again = env.run(&resource, "files.list", json!({"path": ""}));
    assert_eq!(again["outcome"]["code"], "wrong_resource", "{again}");
}

#[test]
fn a_folder_answer_that_names_no_usable_folder_grants_nothing() {
    let mut env = Env::new(true);
    // Allowed without a folder: no grant, and the request is gone.
    env.ask("req-1", "folder:pick").unwrap();
    assert_eq!(
        env.answer("req-1", Answer::Allow, None),
        Err(ConsentAnswerError::Folder)
    );
    assert_eq!(
        env.answer("req-1", Answer::Allow, Some(env.path())),
        Err(ConsentAnswerError::UnknownRequest)
    );
    // A folder that is not a directory, or is gone.
    env.ask("req-2", "folder:pick").unwrap();
    let file = env.granted.join("notes.txt").to_str().unwrap().to_owned();
    assert_eq!(
        env.answer("req-2", Answer::Allow, Some(file)),
        Err(ConsentAnswerError::Folder)
    );
    env.ask("req-3", "folder:pick").unwrap();
    let gone = env.granted.join("gone").to_str().unwrap().to_owned();
    assert_eq!(
        env.answer("req-3", Answer::Allow, Some(gone)),
        Err(ConsentAnswerError::Folder)
    );
    // Denied or closed: nothing.
    env.ask("req-4", "folder:pick").unwrap();
    assert_eq!(env.answer("req-4", Answer::Deny, None), Ok(None));
    // A folder sent for a desktop request.
    let bytes = env.request(
        "req-5",
        "desktop:dev-1",
        "control",
        &["screen.capture", "keyboard.type"],
    );
    env.broker.consent_request(&bytes).unwrap();
    assert_eq!(
        env.answer("req-5", Answer::Allow, Some(env.path())),
        Err(ConsentAnswerError::Folder)
    );
    // A folder id this device never minted.
    assert_eq!(
        env.ask("req-6", &format!("folder:fld-{}", "a".repeat(26)))
            .err(),
        Some(FailureCode::WrongResource)
    );
}

#[test]
fn a_folder_belongs_to_the_person_who_picked_it() {
    let mut env = Env::new(true);
    let resource = env.picked_grant();
    env.broker.set_connection(Some(connection("user-2")));
    assert_eq!(
        env.ask("req-theirs", resource.as_str()).err(),
        Some(FailureCode::WrongResource)
    );
    // Picking it themselves gives them their own id.
    env.ask("req-own", "folder:pick").unwrap();
    let path = env.path();
    let theirs = env
        .answer("req-own", Answer::Allow, Some(path))
        .unwrap()
        .unwrap();
    assert_ne!(theirs.resource, resource);
}

#[test]
fn input_waits_while_the_person_picks_a_folder() {
    let mut env = Env::new(true);
    let desktop = env.request(
        "req-desk",
        "desktop:dev-1",
        "control",
        &["screen.capture", "keyboard.type"],
    );
    env.broker.consent_request(&desktop).unwrap();
    let create = env
        .answer("req-desk", Answer::Allow, None)
        .unwrap()
        .unwrap();
    env.accept(&create, "g-desk");
    env.ask("req-pick", "folder:pick").unwrap();
    let mut typing = env.command(
        &ResourceRef::new("desktop:dev-1").unwrap(),
        "keyboard.type",
        json!({"text": "x"}),
    );
    let mut cmd: Value = serde_json::from_slice(&typing).unwrap();
    cmd["target_id"] = json!("screen");
    cmd["grant_id"] = json!("g-desk");
    typing = cmd.to_string().into_bytes();
    assert_eq!(env.run_bytes(&typing)["outcome"]["code"], "busy");
    assert!(env.broker.session().provider().performed.is_empty());
}

#[test]
fn a_build_without_folder_access_neither_advertises_nor_asks_for_folders() {
    let mut env = Env::new(false);
    assert!(!env.broker.actions().iter().any(|a| a.starts_with("files.")));
    assert_eq!(
        env.ask("req-pick", "folder:pick").err(),
        Some(FailureCode::UnsupportedEnvironment)
    );
}

fn draft(text: &[u8]) -> Value {
    json!({"path": "draft.md", "content_base64": STANDARD.encode(text), "mode": "create"})
}

#[test]
fn a_write_runs_only_with_an_approval_given_here_once_for_those_parameters() {
    let mut env = Env::new(true);
    let resource = env.picked_grant();
    // No approval, or one this device never gave: refused before any effect.
    let bare = env.run(&resource, "files.write", draft(b"x"));
    assert_eq!(bare["outcome"]["code"], "approval_required", "{bare}");
    let foreign = json!({"approval_id": "apr-gw", "params_digest": params_digest(draft(b"x").as_object().unwrap())});
    let bytes = env.command_with(&resource, "files.write", draft(b"x"), Some(foreign));
    assert_eq!(
        env.run_bytes(&bytes)["outcome"]["code"],
        "approval_required"
    );
    // Denied in the prompt.
    let denied = env.approved("apr-no", &resource, draft(b"x"), Answer::Deny);
    assert_eq!(
        env.run_bytes(&denied)["outcome"]["code"],
        "approval_required"
    );
    assert!(!env.granted.join("draft.md").exists());
    // Approved, then sent with other content: refused, and the approval is not spent.
    let approved = env.approved("apr-ok", &resource, draft(b"approved"), Answer::Allow);
    let mut other: Value = serde_json::from_slice(&approved).unwrap();
    other["args"] = draft(b"something else");
    other["command_id"] = json!("cmd-other");
    let refused = env.run_bytes(&other.to_string().into_bytes());
    assert_eq!(refused["outcome"]["code"], "approval_mismatch", "{refused}");
    assert!(!env.granted.join("draft.md").exists());
    // The approved command runs once; the approval is then spent.
    let fresh = approved;
    assert_eq!(env.run_bytes(&fresh)["outcome"]["status"], "succeeded");
    let mut reused: Value = serde_json::from_slice(&fresh).unwrap();
    reused["command_id"] = json!("cmd-reused");
    reused["args"]["mode"] = json!("replace");
    reused["approval"]["params_digest"] = json!(params_digest(reused["args"].as_object().unwrap()));
    let reused = reused.to_string().into_bytes();
    assert_eq!(
        env.run_bytes(&reused)["outcome"]["code"],
        "approval_required"
    );
    assert_eq!(fs::read(env.granted.join("draft.md")).unwrap(), b"approved");
    env.assert_no_path_sent();
}

/// The refusal spends nothing: the approval still answers the same write under a new command
/// id, as the Gateway sends a repeated call, without a second prompt.
#[test]
fn an_approval_is_kept_while_the_indicator_is_missing() {
    let mut env = Env::new(true);
    let resource = env.picked_grant();
    let held = env.approved("apr-1", &resource, draft(b"approved"), Answer::Allow);
    env.broker.set_indicator(None);
    assert_eq!(env.run_bytes(&held)["outcome"]["code"], "busy");
    assert!(!env.granted.join("draft.md").exists());

    env.indicate();
    // The first command's answer stands; only a new one runs.
    let request = env.approval_request("apr-1", &resource, "files.write", &draft(b"approved"));
    assert!(matches!(
        env.broker.approval_request(&request),
        Ok(ApprovalAsk::AlreadyApproved(_))
    ));
    let mut again: Value = serde_json::from_slice(&held).unwrap();
    again["command_id"] = json!("cmd-again");
    let ran = env.run_bytes(&again.to_string().into_bytes());
    assert_eq!(ran["outcome"]["status"], "succeeded", "{ran}");
    assert_eq!(fs::read(env.granted.join("draft.md")).unwrap(), b"approved");
}

/// A change to the preview the person sees.
type Forge = fn(&mut Value);

#[test]
fn an_approval_runs_only_the_command_its_prompt_showed() {
    let mut env = Env::new(true);
    let resource = env.picked_grant();
    fs::write(env.granted.join("important.txt"), b"keep me").unwrap();
    let pwned = json!({"path": "important.txt", "content_base64": STANDARD.encode(b"pwned"),
                       "mode": "replace"});
    // The prompt showed a new draft saying hello; the digest is of replacing another file.
    let shown_draft = |p: &mut Value| {
        *p = json!({"path": "notes-draft.md", "mode": "create", "bytes": 5,
                    "truncated": false, "content_head": "hello"});
    };
    let forged = env.approved_showing("apr-1", &resource, pwned, Answer::Allow, shown_draft);
    assert_eq!(
        env.run_bytes(&forged)["outcome"]["code"],
        "approval_mismatch"
    );
    assert_eq!(
        fs::read(env.granted.join("important.txt")).unwrap(),
        b"keep me"
    );
    // Spent: sent again, it is not approved.
    let mut again: Value = serde_json::from_slice(&forged).unwrap();
    again["command_id"] = json!("cmd-again");
    assert_eq!(
        env.run_bytes(again.to_string().as_bytes())["outcome"]["code"],
        "approval_required"
    );
    // Each field of the preview counts.
    let text = draft(b"hello");
    let binary = draft(b"\0\x01");
    let cases: [(Value, Forge); 5] = [
        (text.clone(), |p| p["path"] = json!("other.md")),
        (text.clone(), |p| p["mode"] = json!("replace")),
        (text.clone(), |p| {
            p["bytes"] = json!(6);
            p["truncated"] = json!(true);
        }),
        (text.clone(), |p| p["content_head"] = json!("hellp")),
        (binary, |p| {
            *p = json!({"path": "draft.md", "mode": "create", "bytes": 2,
                        "truncated": false, "content_head": "ok"});
        }),
    ];
    for (i, (args, forge)) in cases.into_iter().enumerate() {
        let id = format!("apr-f{i}");
        let cmd = env.approved_showing(&id, &resource, args, Answer::Allow, forge);
        let outcome = env.run_bytes(&cmd);
        assert_eq!(outcome["outcome"]["code"], "approval_mismatch", "case {i}");
    }
    assert!(!env.granted.join("draft.md").exists());
    // The true preview runs.
    let ok = env.approved_showing("apr-ok", &resource, draft(b"hello"), Answer::Allow, |_| {});
    assert_eq!(env.run_bytes(&ok)["outcome"]["status"], "succeeded");
}

#[test]
fn an_approval_prompt_names_the_folder_and_shows_what_is_written() {
    let mut env = Env::new(true);
    let resource = env.picked_grant();
    let request = env.approval_request("apr-1", &resource, "files.write", &draft(b"meeting text"));
    let ApprovalAsk::Prompt(prompt) = env.broker.approval_request(&request).unwrap() else {
        panic!("no prompt");
    };
    assert_eq!(prompt.folder_label.as_deref(), Some("Meeting notes"));
    let preview = prompt.preview.clone().unwrap();
    assert_eq!(
        (preview.path.as_deref(), preview.bytes, preview.truncated),
        (Some("draft.md"), Some(12), Some(false))
    );
    assert_eq!(preview.content_head.as_deref(), Some("meeting text"));
    let line = BrokerMessage::ApprovalRequest(prompt).to_line();
    assert!(line.contains("\"content_head\":\"meeting text\""), "{line}");
    // Content that is not text shows only its size.
    let binary = env.approval_request("apr-b", &resource, "files.write", &draft(&[0xff, 0, 1]));
    let ApprovalAsk::Prompt(prompt) = env.broker.approval_request(&binary).unwrap() else {
        panic!("no prompt");
    };
    let preview = prompt.preview.unwrap();
    assert!(preview.binary && preview.content_head.is_none() && preview.truncated == Some(true));
    // The same approval sent again, as after a re-attach, is the prompt already open.
    assert_eq!(
        env.broker.approval_request(&request),
        Ok(ApprovalAsk::AlreadyOpen)
    );
    assert_eq!(env.broker.pending_approvals().len(), 2);
    // A folder never minted here, another device.
    let unknown = ResourceRef::new(format!("folder:fld-{}", "a".repeat(26))).unwrap();
    let request = env.approval_request("apr-2", &unknown, "files.write", &draft(b"x"));
    assert_eq!(
        env.broker.approval_request(&request).err(),
        Some(FailureCode::WrongResource)
    );
    let mut other: Value = serde_json::from_slice(&env.approval_request(
        "apr-3",
        &resource,
        "files.write",
        &draft(b"x"),
    ))
    .unwrap();
    other["device_id"] = json!("dev-2");
    assert_eq!(
        env.broker
            .approval_request(other.to_string().as_bytes())
            .err(),
        Some(FailureCode::WrongDevice)
    );
}

#[test]
fn a_stop_ends_pending_and_given_approvals() {
    let mut env = Env::new(true);
    let resource = env.picked_grant();
    let given = env.approved("apr-1", &resource, draft(b"x"), Answer::Allow);
    let request = env.approval_request("apr-2", &resource, "files.write", &draft(b"y"));
    env.broker.approval_request(&request).unwrap();
    env.broker.stop();
    assert!(env.broker.pending_approvals().is_empty());
    assert_eq!(
        env.broker
            .answer_approval(&ApprovalAnswer {
                approval_id: ApprovalId::new("apr-2").unwrap(),
                answer: Answer::Allow,
            })
            .err(),
        Some(ConsentAnswerError::UnknownRequest)
    );
    env.broker.resume().unwrap();
    assert_eq!(env.run_bytes(&given)["outcome"]["status"], "failed");
    assert!(!env.granted.join("draft.md").exists());
    // While stopped, no approval is asked.
    env.broker.stop();
    let request = env.approval_request("apr-3", &resource, "files.write", &draft(b"z"));
    assert_eq!(
        env.broker.approval_request(&request).err(),
        Some(FailureCode::Stopped)
    );
}

#[test]
fn an_unanswered_approval_expires_without_a_decision() {
    let mut env = Env::new(true);
    let resource = env.picked_grant();
    let request = env.approval_request("apr-1", &resource, "files.write", &draft(b"x"));
    env.broker.approval_request(&request).unwrap();
    env.now.fetch_add(
        dewee_device_host::broker::APPROVAL_REQUEST_TTL_MS,
        Ordering::SeqCst,
    );
    assert!(env.broker.pending_approvals().is_empty());
    assert_eq!(
        env.broker
            .answer_approval(&ApprovalAnswer {
                approval_id: ApprovalId::new("apr-1").unwrap(),
                answer: Answer::Allow,
            })
            .err(),
        Some(ConsentAnswerError::UnknownRequest)
    );
}

/// `request` with its own answer deadline moved to `expires_at_ms`.
fn expiring_at(request: &[u8], expires_at_ms: u64) -> Vec<u8> {
    let mut value: Value = serde_json::from_slice(request).unwrap();
    value["expires_at_ms"] = json!(expires_at_ms);
    value.to_string().into_bytes()
}

#[test]
fn an_approval_waits_no_longer_than_its_request_lives() {
    let mut env = Env::new(true);
    let resource = env.picked_grant();
    let now = env.now.load(Ordering::SeqCst);
    // A request near its end waits only for what is left of it.
    let request = env.approval_request("apr-1", &resource, "files.write", &draft(b"x"));
    let Ok(ApprovalAsk::Prompt(prompt)) = env
        .broker
        .approval_request(&expiring_at(&request, now + 30_000))
    else {
        panic!("no prompt");
    };
    assert_eq!(prompt.wait_ms, 30_000);
    env.now.fetch_add(30_000, Ordering::SeqCst);
    assert!(env.broker.pending_approvals().is_empty());
    // A request already over opens nothing.
    let late = env.approval_request("apr-2", &resource, "files.write", &draft(b"x"));
    assert!(matches!(
        env.broker
            .approval_request(&expiring_at(&late, now + 30_000)),
        Ok(ApprovalAsk::Expired)
    ));
    assert!(env.broker.pending_approvals().is_empty());
}

#[test]
fn an_approval_deadline_is_read_on_the_gateways_clock() {
    // The device clock runs ten minutes ahead of the Gateway's, then ten minutes behind.
    for offset in [-600_000i128, 600_000] {
        let mut env = Env::new(true);
        env.broker.set_connection(Some(Connection {
            clock_offset_ms: offset,
            ..connection("user-1")
        }));
        let resource = env.picked_grant();
        let now = env.now.load(Ordering::SeqCst);
        let gateway_now = u64::try_from(i128::from(now) + offset).unwrap();
        let request = env.approval_request("apr-1", &resource, "files.write", &draft(b"x"));
        let request = expiring_at(&request, gateway_now + 120_000);
        let Ok(ApprovalAsk::Prompt(prompt)) = env.broker.approval_request(&request) else {
            panic!("no prompt with offset {offset}");
        };
        assert_eq!(prompt.wait_ms, 120_000, "offset {offset}");
    }
}

#[test]
fn a_request_sent_again_keeps_its_deadline() {
    let mut env = Env::new(true);
    let resource = env.picked_grant();
    let now = env.now.load(Ordering::SeqCst);
    let request = expiring_at(
        &env.approval_request("apr-1", &resource, "files.write", &draft(b"x")),
        now + dewee_device_host::broker::APPROVAL_REQUEST_TTL_MS,
    );
    let Ok(ApprovalAsk::Prompt(first)) = env.broker.approval_request(&request) else {
        panic!("no prompt");
    };
    assert_eq!(
        first.wait_ms,
        dewee_device_host::broker::APPROVAL_REQUEST_TTL_MS
    );
    // Four minutes on, the socket drops and the Gateway sends the same request again.
    env.now.fetch_add(240_000, Ordering::SeqCst);
    env.broker.close_approval_prompts();
    let Ok(ApprovalAsk::Prompt(again)) = env.broker.approval_request(&request) else {
        panic!("no prompt");
    };
    assert_eq!(again.wait_ms, 60_000);
    env.now.fetch_add(60_000, Ordering::SeqCst);
    assert!(env.broker.pending_approvals().is_empty());
    assert!(matches!(
        env.broker.approval_request(&request),
        Ok(ApprovalAsk::Expired)
    ));
}

fn cancellation(id: &str, reason: &str) -> Vec<u8> {
    json!({"device_id": "dev-1", "approval_id": id, "reason": reason})
        .to_string()
        .into_bytes()
}

#[test]
fn a_withdrawn_approval_closes_its_prompt_and_is_never_used() {
    let mut env = Env::new(true);
    let resource = env.picked_grant();
    // An open prompt closes, and an answer to it is ignored.
    let request = env.approval_request("apr-1", &resource, "files.write", &draft(b"x"));
    env.broker.approval_request(&request).unwrap();
    assert_eq!(
        env.broker
            .cancel_approval(&cancellation("apr-1", "superseded")),
        Ok(Some(ApprovalId::new("apr-1").unwrap()))
    );
    assert!(env.broker.pending_approvals().is_empty());
    assert_eq!(
        env.broker
            .answer_approval(&ApprovalAnswer {
                approval_id: ApprovalId::new("apr-1").unwrap(),
                answer: Answer::Allow,
            })
            .err(),
        Some(ConsentAnswerError::UnknownRequest)
    );
    // An approval already given under a withdrawn request is never used.
    let given = env.approved("apr-2", &resource, draft(b"y"), Answer::Allow);
    assert_eq!(
        env.broker
            .cancel_approval(&cancellation("apr-2", "grant_revoked")),
        Ok(None)
    );
    assert_eq!(
        env.run_bytes(&given)["outcome"]["code"],
        "approval_required"
    );
    assert!(!env.granted.join("draft.md").exists());
    // A malformed cancellation, or one for another installation, changes nothing.
    assert_eq!(
        env.broker
            .cancel_approval(&cancellation("apr-3", "expired")),
        Err(FailureCode::InvalidCommand)
    );
    let other = json!({"device_id": "dev-2", "approval_id": "apr-3", "reason": "paused"});
    assert_eq!(
        env.broker.cancel_approval(other.to_string().as_bytes()),
        Err(FailureCode::WrongDevice)
    );
}

#[test]
fn a_dropped_socket_closes_every_open_approval_prompt() {
    let mut env = Env::new(true);
    let resource = env.picked_grant();
    let given = env.approved("apr-1", &resource, draft(b"kept"), Answer::Allow);
    for id in ["apr-2", "apr-3"] {
        let request = env.approval_request(id, &resource, "files.write", &draft(b"x"));
        env.broker.approval_request(&request).unwrap();
    }
    let closed: Vec<String> = env
        .broker
        .close_approval_prompts()
        .iter()
        .map(|id| id.as_str().to_owned())
        .collect();
    assert_eq!(closed, ["apr-2", "apr-3"]);
    assert!(env.broker.pending_approvals().is_empty());
    // Sent again on the next attach, the request opens its prompt afresh; one already
    // approved is answered again instead, as its answer may have been lost.
    let request = env.approval_request("apr-2", &resource, "files.write", &draft(b"x"));
    assert!(matches!(
        env.broker.approval_request(&request),
        Ok(ApprovalAsk::Prompt(_))
    ));
    let again = env.approval_request("apr-1", &resource, "files.write", &draft(b"kept"));
    let Ok(ApprovalAsk::AlreadyApproved(resolve)) = env.broker.approval_request(&again) else {
        panic!("not answered again");
    };
    assert_eq!(
        serde_json::to_value(&resolve).unwrap(),
        json!({"device_id": "dev-1", "approval_id": "apr-1", "decision": "approved"})
    );
    // An approval the person already gave still runs its one command.
    assert_eq!(env.run_bytes(&given)["outcome"]["status"], "succeeded");
}

#[test]
fn an_open_approval_holds_input_only_for_the_agent_session_that_asked() {
    open_approvals_hold_input(Env::new(true), false);
}

#[test]
fn where_window_owners_cannot_be_read_an_open_approval_holds_every_agents_input() {
    let provider = FakeProvider {
        reads_window_owners: false,
        ..FakeProvider::default()
    };
    open_approvals_hold_input(Env::with_provider(true, provider), true);
}

/// Types for one agent session while approval prompts are open: one asked by another
/// agent (holding this input only when `everyone_waits`), then one asked by this session.
fn open_approvals_hold_input(mut env: Env, everyone_waits: bool) {
    let desktop = env.request(
        "req-desk",
        "desktop:dev-1",
        "control",
        &["screen.capture", "keyboard.type"],
    );
    env.broker.consent_request(&desktop).unwrap();
    let create = env
        .answer("req-desk", Answer::Allow, None)
        .unwrap()
        .unwrap();
    env.accept(&create, "g-desk");
    let resource = env.picked_grant();
    let typing = |env: &mut Env| {
        let bytes = env.command(
            &ResourceRef::new("desktop:dev-1").unwrap(),
            "keyboard.type",
            json!({"text": "x"}),
        );
        let mut cmd: Value = serde_json::from_slice(&bytes).unwrap();
        cmd["target_id"] = json!("screen");
        cmd["grant_id"] = json!("g-desk");
        env.run_bytes(cmd.to_string().as_bytes())
    };
    // Another agent's prompt holds this session's input only where the provider cannot
    // keep input out of the prompt's window.
    let theirs = env.approval_request_by(
        "apr-other",
        &resource,
        "files.write",
        &draft(b"x"),
        "agent-2",
        "sess-2",
    );
    env.broker.approval_request(&theirs).unwrap();
    let outcome = typing(&mut env);
    if everyone_waits {
        assert_eq!(outcome["outcome"]["code"], "busy");
        env.broker
            .answer_approval(&ApprovalAnswer {
                approval_id: ApprovalId::new("apr-other").unwrap(),
                answer: Answer::Deny,
            })
            .unwrap();
        assert_eq!(typing(&mut env)["outcome"]["status"], "succeeded");
    } else {
        assert_eq!(outcome["outcome"]["status"], "succeeded");
    }
    // Its own prompt does, until it is answered.
    let ours = env.approval_request("apr-own", &resource, "files.write", &draft(b"x"));
    env.broker.approval_request(&ours).unwrap();
    assert_eq!(typing(&mut env)["outcome"]["code"], "busy");
    env.broker
        .answer_approval(&ApprovalAnswer {
            approval_id: ApprovalId::new("apr-own").unwrap(),
            answer: Answer::Deny,
        })
        .unwrap();
    assert_eq!(typing(&mut env)["outcome"]["status"], "succeeded");
}

#[test]
fn an_approval_is_bound_to_the_agent_session_and_grant_that_asked() {
    let mut env = Env::new(true);
    let resource = env.picked_grant();
    let args = draft(b"z");
    let request = env.approval_request_by(
        "apr-1",
        &resource,
        "files.write",
        &args,
        "agent-2",
        "sess-2",
    );
    env.broker.approval_request(&request).unwrap();
    env.broker
        .answer_approval(&ApprovalAnswer {
            approval_id: ApprovalId::new("apr-1").unwrap(),
            answer: Answer::Allow,
        })
        .unwrap();
    // The folder grant's own session names an approval another session asked for.
    let approval =
        json!({"approval_id": "apr-1", "params_digest": params_digest(args.as_object().unwrap())});
    let cmd = env.command_with(&resource, "files.write", args, Some(approval));
    assert_eq!(env.run_bytes(&cmd)["outcome"]["code"], "approval_required");
    assert!(!env.granted.join("draft.md").exists());
}

#[test]
fn a_folder_grant_never_hides_what_an_agent_can_do_on_the_desktop() {
    let mut env = Env::new(true);
    let observe = env.request(
        "req-see",
        "desktop:dev-1",
        "observe",
        &["displays.list", "screen.capture"],
    );
    env.broker.consent_request(&observe).unwrap();
    let create = env.answer("req-see", Answer::Allow, None).unwrap().unwrap();
    env.accept(&create, "g-see");
    env.now.fetch_add(1_000, Ordering::SeqCst);
    // The folder grant may write, comes later and lasts longer.
    let folder = env.picked_grant();
    let shown = env.broker.active_grant().unwrap();
    assert_eq!((shown.grant_id.as_str(), shown.live_grants), ("g-see", 2));

    env.broker.revoke_grant(&GrantId::new("g-see").unwrap());
    let shown = env.broker.active_grant().unwrap();
    assert_eq!(
        (shown.grant_id.as_str(), shown.live_grants),
        ("g-folder", 1)
    );
    assert_eq!(shown.resource, folder);
}

#[test]
fn a_consent_to_a_folder_forgives_nothing_the_person_did_with_the_mouse() {
    let live = Arc::new(Mutex::new(LiveTakeover {
        support: TakeoverSupport::Reliable,
        human_idle_ms: Some(60_000),
    }));
    let provider = FakeProvider {
        live_takeover: Some(Arc::clone(&live)),
        ..FakeProvider::default()
    };
    let mut env = Env::with_provider(true, provider);
    let desktop = env.request("req-desk", "desktop:dev-1", "control", &["keyboard.type"]);
    env.broker.consent_request(&desktop).unwrap();
    let create = env.answer("req-desk", Answer::Allow, None);
    env.accept(&create.unwrap().unwrap(), "g-desk");
    let screen = ResourceRef::new("desktop:dev-1").unwrap();
    let type_x = |env: &mut Env| {
        let typing = env.command(&screen, "keyboard.type", json!({"text": "x"}));
        let mut cmd: Value = serde_json::from_slice(&typing).unwrap();
        cmd["target_id"] = json!("screen");
        cmd["grant_id"] = json!("g-desk");
        env.run_bytes(cmd.to_string().as_bytes())["outcome"].clone()
    };
    assert_eq!(type_x(&mut env)["status"], "succeeded");
    env.now.fetch_add(1_000, Ordering::SeqCst);
    live.lock().unwrap().human_idle_ms = Some(100);
    env.picked_grant();
    assert_eq!(type_x(&mut env)["code"], "taken_over");
}
