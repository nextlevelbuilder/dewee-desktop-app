//! The grant-creation fixtures in the vendored v1 contract, run through
//! `GrantStore::insert`, which is where the device creates a grant.

use dewee_device_broker::{
    AuthorityContext, ConsentScope, Grant, GrantError, GrantStore, Resolved, TargetState,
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
