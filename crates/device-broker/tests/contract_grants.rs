//! The grant-creation fixtures in the vendored v1 contract, run through
//! `GrantStore::insert`, which is where the device creates a grant.

use dewee_device_broker::{
    AuthorityContext, ConsentError, ConsentScope, ConsentWindow, FolderIdentity, FolderOwner,
    Grant, GrantError, GrantStore, PickedFolder, Resolved, TargetState,
};
use dewee_device_protocol::{
    ActionName, AgentId, DeviceId, FailureCode, GrantId, Mode, PrincipalId, ResourceRef, SessionId,
    TargetId, TenantId,
};
use serde_json::Value;
use std::path::{Path, PathBuf};

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../protocol/fixtures/v1")
}

fn json(name: &str) -> Value {
    let bytes = std::fs::read(fixtures().join(name)).unwrap_or_else(|e| panic!("{name}: {e}"));
    serde_json::from_slice(&bytes).unwrap()
}

const NOW: u64 = 1_764_921_600_000;

fn context(device: &str) -> AuthorityContext {
    AuthorityContext {
        tenant_id: TenantId::new("0193a5b0-7000-7000-8000-000000000223").unwrap(),
        principal_id: PrincipalId::new("usr_0123456789abcdef0123456789abcdef").unwrap(),
        device_id: DeviceId::new(device).unwrap(),
        policy_epoch: 7,
        now_ms: NOW,
        received_at_ms: NOW,
        target: TargetState {
            target_id: TargetId::new("screen").unwrap(),
            resolved: Resolved::Screen,
        },
        capability_enabled: true,
    }
}

/// Builds the grant the device would create from a `computer.grant.create` request.
fn grant_from(request: &Value, id: &str) -> (Grant, AuthorityContext) {
    let s = |k: &str| request[k].as_str().unwrap().to_string();
    let ctx = context(&s("device_id"));
    let mode: Mode = serde_json::from_value(request["mode"].clone()).unwrap();
    let grant = Grant {
        grant_id: GrantId::new(id).unwrap(),
        tenant_id: ctx.tenant_id.clone(),
        principal_id: ctx.principal_id.clone(),
        device_id: ctx.device_id.clone(),
        agent_id: AgentId::new(s("agent_id")).unwrap(),
        session_id: SessionId::new(s("session_id")).unwrap(),
        mode,
        resource: ResourceRef::new(s("resource")).unwrap(),
        actions: request["actions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| ActionName::new(a.as_str().unwrap()).unwrap())
            .collect(),
        issued_at_ms: NOW,
        expires_at_ms: NOW + request["ttl_seconds"].as_u64().unwrap() * 1000,
        policy_epoch: ctx.policy_epoch,
        lease_generation: 0,
    };
    (grant, ctx)
}

/// Inserts `grant` through a consent minted for exactly it on `store`'s consent window,
/// which this takes.
fn insert_consented(
    store: &mut GrantStore,
    grant: Grant,
    ctx: &AuthorityContext,
) -> Result<(), GrantError> {
    let window = store
        .consent_window()
        .expect("the consent window is taken once");
    let scope = ConsentScope {
        agent: grant.agent_id.clone(),
        session: grant.session_id.clone(),
        resource: grant.resource.clone(),
        mode: grant.mode,
        actions: grant.actions.clone(),
        max_ttl_ms: grant.expires_at_ms - grant.issued_at_ms,
    };
    let consent = store.mint_consent(&window, scope, ctx.now_ms).unwrap();
    store.insert(grant, consent.as_str(), ctx)
}

#[test]
fn valid_grant_requests_create_grants() {
    for name in [
        "request.computer.grant.create.json",
        "request.computer.grant.create.clipboard.json",
    ] {
        let (grant, ctx) = grant_from(&json(name), "0193a5b0-7000-4000-8000-0000000000a1");
        let r = insert_consented(&mut GrantStore::new(), grant, &ctx);
        assert_eq!(r, Ok(()), "{name}");
    }
}

#[test]
fn a_grant_request_mixing_clipboard_and_other_actions_is_refused() {
    let name = "invalid.request.computer.grant.create.clipboard_mixed.json";
    let expect = json("invalid.request.computer.grant.create.clipboard_mixed.expect.json");
    assert_eq!(expect["fixture"], name);
    assert_eq!(expect["refused_at"], "parse");
    let (grant, ctx) = grant_from(&json(name), "0193a5b0-7000-4000-8000-0000000000a3");
    let err = insert_consented(&mut GrantStore::new(), grant, &ctx).unwrap_err();
    assert_eq!(err.code(), FailureCode::InvalidCommand);
    assert_eq!(err.code().as_str(), expect["code"].as_str().unwrap());
}

/// A store with one folder picked for the fixtures' person, and that folder's resource.
/// The fixtures' folder id was minted on another device, so the grant is moved to the
/// folder this store minted.
fn store_with_folder(ctx: &AuthorityContext) -> (GrantStore, ResourceRef, ConsentWindow) {
    let mut store = GrantStore::new();
    let window = store.consent_window().unwrap();
    let owner = FolderOwner {
        tenant_id: ctx.tenant_id.clone(),
        principal_id: ctx.principal_id.clone(),
    };
    let folder = PickedFolder {
        path: "/home/someone/Meeting notes".into(),
        label: "Meeting notes".into(),
        identity: FolderIdentity {
            dev: 1,
            ino: 2,
            created_ns: 0,
        },
    };
    let id = store.register_folder(&window, &owner, folder, NOW).unwrap();
    (store, id.resource(), window)
}

fn consent_for(store: &mut GrantStore, window: &ConsentWindow, grant: &Grant) -> String {
    let scope = ConsentScope {
        agent: grant.agent_id.clone(),
        session: grant.session_id.clone(),
        resource: grant.resource.clone(),
        mode: grant.mode,
        actions: grant.actions.clone(),
        max_ttl_ms: grant.expires_at_ms - grant.issued_at_ms,
    };
    store
        .mint_consent(window, scope, NOW)
        .unwrap()
        .as_str()
        .to_owned()
}

#[test]
fn a_folder_grant_request_creates_a_grant_on_a_folder_this_device_minted() {
    let request = json("request.computer.grant.create.folder.json");
    let (mut grant, ctx) = grant_from(&request, "0193a5b0-7000-4000-8000-0000000000a5");
    // As sent, it names a folder this device never minted: no consent can name it.
    let (mut store, resource, window) = store_with_folder(&ctx);
    let scope = ConsentScope {
        agent: grant.agent_id.clone(),
        session: grant.session_id.clone(),
        resource: grant.resource.clone(),
        mode: grant.mode,
        actions: grant.actions.clone(),
        max_ttl_ms: 60_000,
    };
    assert_eq!(
        store.mint_consent(&window, scope, NOW),
        Err(ConsentError::UnknownFolder)
    );
    grant.resource = resource;
    let consent = consent_for(&mut store, &window, &grant);
    assert_eq!(store.insert(grant, &consent, &ctx), Ok(()));
}

#[test]
fn folder_grant_requests_the_contract_refuses_are_refused() {
    for (name, on_the_device_folder) in [
        ("folder_mixed_actions", true),
        ("desktop_files_action", false),
    ] {
        let fixture = format!("invalid.request.computer.grant.create.{name}.json");
        let expect = json(&fixture.replace(".json", ".expect.json"));
        assert_eq!(expect["fixture"], fixture.as_str());
        let (mut grant, ctx) = grant_from(&json(&fixture), "0193a5b0-7000-4000-8000-0000000000a6");
        let (mut store, resource, window) = store_with_folder(&ctx);
        if on_the_device_folder {
            grant.resource = resource;
        }
        let consent = consent_for(&mut store, &window, &grant);
        let err = store.insert(grant, &consent, &ctx).unwrap_err();
        assert_eq!(
            err.code().as_str(),
            expect["code"].as_str().unwrap(),
            "{name}"
        );
    }
    // `folder:pick` names no folder: no consent, and so no grant, can name it.
    let fixture = "invalid.request.computer.grant.create.folder_pick.json";
    let (grant, ctx) = grant_from(&json(fixture), "0193a5b0-7000-4000-8000-0000000000a7");
    let (mut store, _, window) = store_with_folder(&ctx);
    let scope = ConsentScope {
        agent: grant.agent_id.clone(),
        session: grant.session_id.clone(),
        resource: grant.resource.clone(),
        mode: grant.mode,
        actions: grant.actions.clone(),
        max_ttl_ms: 60_000,
    };
    assert_eq!(
        store.mint_consent(&window, scope, NOW),
        Err(ConsentError::UnknownFolder)
    );
    assert!(store.insert(grant, "cns-unused", &ctx).is_err());
}
