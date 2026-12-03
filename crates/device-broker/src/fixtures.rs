//! Test fixtures shared by the unit tests of this crate.

use crate::grants::{AuthorityContext, Grant};
use dewee_device_protocol::{
    Access, ActionName, AgentId, CommandEnvelope, CommandId, DeviceId, GrantId, Mode, Presence,
    PrincipalId, ResourceRef, SessionId, TargetId, TenantId, TraceId, PROTOCOL_VERSION,
};
use std::collections::BTreeSet;

pub(crate) const NOW: u64 = 1_000_000;

pub(crate) fn mode() -> Mode {
    Mode {
        access: Access::Control,
        presence: Presence::Background,
    }
}

pub(crate) fn resource() -> ResourceRef {
    ResourceRef::new("folder:reports").unwrap()
}

pub(crate) fn grant() -> Grant {
    Grant {
        grant_id: GrantId::new("grant-1").unwrap(),
        tenant_id: TenantId::new("ws-1").unwrap(),
        principal_id: PrincipalId::new("user-1").unwrap(),
        device_id: DeviceId::new("dev-1").unwrap(),
        agent_id: AgentId::new("agent-1").unwrap(),
        session_id: SessionId::new("sess-1").unwrap(),
        mode: mode(),
        resource: resource(),
        actions: BTreeSet::from([
            ActionName::new("files.read").unwrap(),
            ActionName::new("files.write").unwrap(),
        ]),
        issued_at_ms: NOW - 1_000,
        expires_at_ms: NOW + 60_000,
        policy_epoch: 7,
        lease_generation: 0,
    }
}

pub(crate) fn command() -> CommandEnvelope {
    CommandEnvelope {
        v: PROTOCOL_VERSION,
        command_id: CommandId::new("cmd-1").unwrap(),
        trace_id: TraceId::new("trace-1").unwrap(),
        tenant_id: TenantId::new("ws-1").unwrap(),
        principal_id: PrincipalId::new("user-1").unwrap(),
        device_id: DeviceId::new("dev-1").unwrap(),
        target_id: TargetId::new("target-1").unwrap(),
        grant_id: GrantId::new("grant-1").unwrap(),
        agent_id: AgentId::new("agent-1").unwrap(),
        session_id: SessionId::new("sess-1").unwrap(),
        mode: mode(),
        resource: resource(),
        action: ActionName::new("files.write").unwrap(),
        args: Default::default(),
        policy_epoch: 7,
        lease_generation: 0,
        issued_at_ms: NOW - 10,
        deadline_ms: NOW + 30_000,
    }
}

pub(crate) fn context() -> AuthorityContext {
    AuthorityContext {
        tenant_id: TenantId::new("ws-1").unwrap(),
        principal_id: PrincipalId::new("user-1").unwrap(),
        device_id: DeviceId::new("dev-1").unwrap(),
        policy_epoch: 7,
        now_ms: NOW,
        capability_enabled: true,
    }
}
