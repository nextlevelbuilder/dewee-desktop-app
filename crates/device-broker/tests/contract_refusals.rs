//! The execute-time refusals in the vendored v1 contract fixtures, run through the broker's
//! only effect path. Parse-time refusals are checked in the protocol crate.

use dewee_device_broker::{
    execute_guarded, Approval, ApproverKind, AuthorityContext, ConsentScope, GovernanceMode, Grant,
    GrantError, GrantStore, MemoryJournal, Policy, PolicyLayer, PolicyRequest, ResolveTarget,
    Resolved, Risk, TargetState, MAX_GRANT_DURATION_MS,
};
use dewee_device_protocol::{
    params_digest, parse_command, ActionName, CommandEnvelope, CommandId, FailureCode, PrincipalId,
    TargetId,
};
use serde_json::Value;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../protocol/fixtures/v1")
}

fn read(name: &str) -> Vec<u8> {
    std::fs::read(fixtures().join(name)).unwrap_or_else(|e| panic!("{name}: {e}"))
}

/// A desktop that resolves every target the same way.
struct Desktop(Resolved);

impl Desktop {
    fn app(app_id: &str) -> Self {
        Self(Resolved::Window {
            app_id: app_id.to_string(),
        })
    }
}

impl ResolveTarget for Desktop {
    fn resolve(&self, target: &TargetId) -> TargetState {
        TargetState {
            target_id: target.clone(),
            resolved: self.0.clone(),
        }
    }
}

/// Reads a refusal fixture's sidecar, checks it is refused at execute, and returns its code.
fn execute_refusal(name: &str) -> String {
    let expect: Value =
        serde_json::from_slice(&read(&name.replace(".json", ".expect.json"))).unwrap();
    assert_eq!(expect["fixture"], name);
    assert_eq!(expect["refused_at"], "execute");
    let want = expect["code"].as_str().unwrap().to_string();
    let result: Value =
        serde_json::from_slice(&read(&format!("device.result.failed.{want}.json"))).unwrap();
    assert_eq!(result["outcome"]["code"], want.as_str());
    want
}

/// A store holding a grant for exactly `cmd`, and the authority context at its issue time.
fn granted(cmd: &CommandEnvelope, desktop: &Desktop) -> (GrantStore, AuthorityContext) {
    grant_into(GrantStore::new(), cmd, desktop)
}

/// `store`, given a grant for exactly `cmd`, and the authority context at its issue time.
fn grant_into(
    mut store: GrantStore,
    cmd: &CommandEnvelope,
    desktop: &Desktop,
) -> (GrantStore, AuthorityContext) {
    let now = cmd.issued_at_ms;
    let ctx = AuthorityContext {
        tenant_id: cmd.tenant_id.clone(),
        principal_id: cmd.principal_id.clone(),
        device_id: cmd.device_id.clone(),
        policy_epoch: cmd.policy_epoch,
        now_ms: now,
        received_at_ms: now,
        target: desktop.resolve(&cmd.target_id),
        capability_enabled: true,
    };
    // Leases start at generation 0; advance to the fixture's generation first.
    while store.generation(&cmd.resource) < cmd.lease_generation {
        store.fence(&cmd.resource);
    }
    insert_consented(
        &mut store,
        Grant {
            grant_id: cmd.grant_id.clone(),
            tenant_id: cmd.tenant_id.clone(),
            principal_id: cmd.principal_id.clone(),
            device_id: cmd.device_id.clone(),
            agent_id: cmd.agent_id.clone(),
            session_id: cmd.session_id.clone(),
            mode: cmd.mode,
            resource: cmd.resource.clone(),
            actions: BTreeSet::from([ActionName::new(cmd.action.as_str()).unwrap()]),
            issued_at_ms: now,
            expires_at_ms: now + 600_000,
            policy_epoch: cmd.policy_epoch,
            lease_generation: cmd.lease_generation,
        },
        &ctx,
    )
    .unwrap();
    (store, ctx)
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

/// Asks policy for `cmd` after admitting it, then runs it through the guarded path.
fn run(
    store: &GrantStore,
    desktop: &Desktop,
    cmd: &CommandEnvelope,
    ctx: &AuthorityContext,
) -> Result<(), FailureCode> {
    run_under(store, desktop, cmd, ctx, None)
}

/// [`run`] with `approval`. A command with one is high risk under strict governance, so it
/// needs it; one without is low risk under adaptive governance, so it needs none.
fn run_under(
    store: &GrantStore,
    desktop: &Desktop,
    cmd: &CommandEnvelope,
    ctx: &AuthorityContext,
    approval: Option<&Approval>,
) -> Result<(), FailureCode> {
    let (mode, risk) = match approval {
        Some(_) => (GovernanceMode::Strict, Risk::High),
        None => (GovernanceMode::Adaptive, Risk::Low),
    };
    let policy = Policy {
        epoch: cmd.policy_epoch,
        layers: vec![PolicyLayer {
            mode: Some(mode),
            ..Default::default()
        }],
    };
    let admission = store.admit(cmd).unwrap();
    let pass = store.decide(
        &policy,
        &PolicyRequest {
            command_id: cmd.command_id.clone(),
            workspace: cmd.tenant_id.clone(),
            agent: cmd.agent_id.clone(),
            device: cmd.device_id.clone(),
            resource: cmd.resource.clone(),
            action: cmd.action.clone(),
            risk,
            params_digest: params_digest(&cmd.args),
            within_session_grant: false,
        },
        &admission,
        approval,
        cmd.issued_at_ms,
    )?;
    execute_guarded(store, pass, desktop, cmd, ctx, |_| ())
}

#[test]
fn a_target_outside_the_granted_app_is_refused_at_execute() {
    let name = "refused.command.target_outside_resource.json";
    let want = execute_refusal(name);
    let cmd = parse_command(&read(name)).unwrap();
    let elsewhere = Desktop::app("com.example.other");
    let (store, ctx) = granted(&cmd, &elsewhere);
    let code = run(&store, &elsewhere, &cmd, &ctx).unwrap_err();
    assert_eq!(code, FailureCode::WrongResource);
    assert_eq!(code.as_str(), want);

    // The same command on a window of the granted app passes the target check.
    let inside = Desktop::app(cmd.resource.as_str().strip_prefix("app:").unwrap());
    let mut ok_ctx = ctx.clone();
    ok_ctx.target = inside.resolve(&cmd.target_id);
    assert_eq!(run(&store, &inside, &cmd, &ok_ctx), Ok(()));
}

#[test]
fn an_approval_for_other_args_is_refused_at_execute() {
    let name = "refused.command.approval_mismatch.json";
    let want = execute_refusal(name);
    let mut cmd = parse_command(&read(name)).unwrap().into_envelope();
    let screen = Desktop(Resolved::Screen);
    let (store, ctx) = granted(&cmd, &screen);
    let code = run(&store, &screen, &cmd, &ctx).unwrap_err();
    assert_eq!(code, FailureCode::ApprovalMismatch);
    assert_eq!(code.as_str(), want);

    // Approved for these exact args, it runs.
    cmd.approval.as_mut().unwrap().params_digest = params_digest(&cmd.args);
    assert_eq!(run(&store, &screen, &cmd, &ctx), Ok(()));
}

#[test]
fn a_control_command_while_another_is_in_flight_is_busy() {
    let name = "refused.command.busy.json";
    let want = execute_refusal(name);
    let expect: Value = serde_json::from_slice(&read("refused.command.busy.expect.json")).unwrap();
    assert_eq!(expect["retryable"], true);
    let cmd = parse_command(&read(name)).unwrap();
    let in_flight = &expect["given"]["in_flight"][0];
    assert_eq!(in_flight["access"], "control");
    let other = CommandId::new(in_flight["command_id"].as_str().unwrap()).unwrap();
    let screen = Desktop(Resolved::Screen);
    let (store, _ctx) = granted(&cmd, &screen);
    let held = store.control_slot().begin(&other).unwrap();
    let code = store.control_slot().begin(&cmd.command_id).unwrap_err();
    assert_eq!(code, FailureCode::Busy);
    assert_eq!(code.as_str(), want);
    assert!(code.is_retryable());
    drop(held);
    assert!(store.control_slot().begin(&cmd.command_id).is_ok());
}

#[test]
fn an_approval_whose_use_cannot_be_recorded_is_refused_at_execute() {
    let name = "refused.command.broker_state_unavailable.json";
    let want = execute_refusal(name);
    let expect: Value = serde_json::from_slice(&read(
        "refused.command.broker_state_unavailable.expect.json",
    ))
    .unwrap();
    assert_eq!(expect["given"]["used_approval_store"], "write_fails");
    assert_ne!(expect["retryable"], true);
    let cmd = parse_command(&read(name)).unwrap();
    let carried = cmd.approval.as_ref().unwrap();
    assert_eq!(expect["given"]["approval"], carried.approval_id.as_str());
    let approval = Approval {
        approver_id: PrincipalId::new(cmd.principal_id.as_str()).unwrap(),
        approver_kind: ApproverKind::Human,
        command_id: cmd.command_id.clone(),
        step_up: false,
        workspace: cmd.tenant_id.clone(),
        agent: cmd.agent_id.clone(),
        device: cmd.device_id.clone(),
        resource: cmd.resource.clone(),
        action: cmd.action.clone(),
        params_digest: carried.params_digest.clone(),
        policy_epoch: cmd.policy_epoch,
        expires_at_ms: cmd.issued_at_ms + 60_000,
    };

    // A store first run long enough ago, then shut down cleanly: every approval that
    // could have been used before its first, unclean, run has expired.
    let journal = Arc::new(MemoryJournal::new());
    let long_ago = cmd.issued_at_ms - MAX_GRANT_DURATION_MS;
    let (mut first, _) = GrantStore::open(journal.clone(), long_ago).unwrap();
    first.shutdown(long_ago).unwrap();
    let (store, _) = GrantStore::open(journal.clone(), cmd.issued_at_ms).unwrap();
    let screen = Desktop(Resolved::Screen);
    let (store, ctx) = grant_into(store, &cmd, &screen);

    journal.fail_writes(true);
    let code = run_under(&store, &screen, &cmd, &ctx, Some(&approval)).unwrap_err();
    assert_eq!(code, FailureCode::BrokerStateUnavailable);
    assert_eq!(code.as_str(), want);
    assert!(!code.is_retryable());

    // The approval was not used: once the journal is whole again, it runs once.
    journal.fail_writes(false);
    let mut store = store;
    store.compact(cmd.issued_at_ms).unwrap();
    assert_eq!(
        run_under(&store, &screen, &cmd, &ctx, Some(&approval)),
        Ok(())
    );
    assert_eq!(
        run_under(&store, &screen, &cmd, &ctx, Some(&approval)),
        Err(FailureCode::ApprovalRequired)
    );
}
