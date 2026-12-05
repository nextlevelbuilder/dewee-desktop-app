//! The execute-time refusals in the vendored v1 contract fixtures, run through the broker's
//! only effect path. Parse-time refusals are checked in the protocol crate.

use dewee_device_broker::{
    decide, execute_guarded, Admission, AuthorityContext, GovernanceMode, Grant, GrantStore,
    Policy, PolicyLayer, PolicyRequest, ResolveTarget, Resolved, Risk, TargetState, UsedApprovals,
};
use dewee_device_protocol::{parse_command, ActionName, FailureCode, TargetId};
use serde_json::Value;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../protocol/fixtures/v1")
}

fn read(name: &str) -> Vec<u8> {
    std::fs::read(fixtures().join(name)).unwrap_or_else(|e| panic!("{name}: {e}"))
}

/// A desktop where every window belongs to one app.
struct Desktop {
    app_id: String,
}

impl ResolveTarget for Desktop {
    fn resolve(&self, target: &TargetId) -> TargetState {
        TargetState {
            target_id: target.clone(),
            resolved: Resolved::Window {
                app_id: self.app_id.clone(),
            },
        }
    }
}

#[test]
fn a_target_outside_the_granted_app_is_refused_at_execute() {
    let name = "refused.command.target_outside_resource.json";
    let expect: Value =
        serde_json::from_slice(&read("refused.command.target_outside_resource.expect.json"))
            .unwrap();
    assert_eq!(expect["fixture"], name);
    assert_eq!(expect["refused_at"], "execute");
    let want = expect["code"].as_str().unwrap();
    let result: Value =
        serde_json::from_slice(&read(&format!("device.result.failed.{want}.json"))).unwrap();
    assert_eq!(result["outcome"]["code"], want);

    let cmd = parse_command(&read(name)).unwrap();
    let now = cmd.issued_at_ms;
    let elsewhere = Desktop {
        app_id: "com.example.other".into(),
    };
    let ctx = AuthorityContext {
        tenant_id: cmd.tenant_id.clone(),
        principal_id: cmd.principal_id.clone(),
        device_id: cmd.device_id.clone(),
        policy_epoch: cmd.policy_epoch,
        now_ms: now,
        received_at_ms: now,
        target: elsewhere.resolve(&cmd.target_id),
        capability_enabled: true,
    };
    let mut store = GrantStore::new();
    // Leases start at generation 0; advance to the fixture's generation first.
    while store.generation(&cmd.resource) < cmd.lease_generation {
        store.fence(&cmd.resource);
    }
    store
        .insert(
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
    let policy = Policy {
        epoch: cmd.policy_epoch,
        layers: vec![PolicyLayer {
            mode: Some(GovernanceMode::Adaptive),
            ..Default::default()
        }],
    };
    let run = |store: &GrantStore, desktop: &Desktop, ctx: &AuthorityContext| {
        let pass = decide(
            &policy,
            &PolicyRequest {
                command_id: cmd.command_id.clone(),
                workspace: cmd.tenant_id.clone(),
                agent: cmd.agent_id.clone(),
                device: cmd.device_id.clone(),
                resource: cmd.resource.clone(),
                action: cmd.action.clone(),
                risk: Risk::Low,
                params_digest: String::new(),
                within_session_grant: false,
            },
            None,
            &mut UsedApprovals::new(),
            now,
        )
        .unwrap();
        let device = store.device_lane().admit().unwrap();
        execute_guarded(
            store,
            Admission {
                device,
                scoped: &[],
            },
            pass,
            desktop,
            &cmd,
            ctx,
            |_| (),
        )
    };
    let code = run(&store, &elsewhere, &ctx).unwrap_err();
    assert_eq!(code, FailureCode::WrongResource);
    assert_eq!(code.as_str(), want);

    // The same command on a window of the granted app passes the target check.
    let app = cmd.resource.as_str().strip_prefix("app:").unwrap();
    let inside = Desktop {
        app_id: app.to_string(),
    };
    let mut ok_ctx = ctx.clone();
    ok_ctx.target = inside.resolve(&cmd.target_id);
    assert_eq!(run(&store, &inside, &ok_ctx), Ok(()));
}
