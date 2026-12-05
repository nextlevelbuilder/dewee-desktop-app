//! Test fixtures shared by the unit tests of this crate.

use crate::grants::{AuthorityContext, Grant, Resolved, TargetState};
use crate::stop::{Admission, StopLane};
use dewee_device_protocol::{
    Access, ActionName, AgentId, CommandEnvelope, CommandId, DeviceId, GrantId, Mode, Presence,
    PrincipalId, ResourceRef, SessionId, TargetId, TenantId, TraceId, PROTOCOL_VERSION,
};
use std::collections::BTreeSet;

pub(crate) const NOW: u64 = 1_000_000;

pub(crate) fn mode() -> Mode {
    Mode {
        access: Access::Control,
        presence: Presence::Foreground,
    }
}

pub(crate) fn resource() -> ResourceRef {
    ResourceRef::new("desktop:dev-1").unwrap()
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
            ActionName::new("screen.capture").unwrap(),
            ActionName::new("pointer.click").unwrap(),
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
        target_id: TargetId::new("screen").unwrap(),
        grant_id: GrantId::new("grant-1").unwrap(),
        agent_id: AgentId::new("agent-1").unwrap(),
        session_id: SessionId::new("sess-1").unwrap(),
        mode: mode(),
        resource: resource(),
        action: ActionName::new("pointer.click").unwrap(),
        args: Default::default(),
        policy_epoch: 7,
        lease_generation: 0,
        issued_at_ms: NOW - 10,
        deadline_ms: NOW + 30_000,
        approval: None,
    }
}

pub(crate) fn context() -> AuthorityContext {
    AuthorityContext {
        tenant_id: TenantId::new("ws-1").unwrap(),
        principal_id: PrincipalId::new("user-1").unwrap(),
        device_id: DeviceId::new("dev-1").unwrap(),
        policy_epoch: 7,
        now_ms: NOW,
        received_at_ms: NOW,
        target: target(),
        capability_enabled: true,
    }
}

/// The fixture command's target, resolved.
pub(crate) fn target() -> TargetState {
    TargetState {
        target_id: TargetId::new("screen").unwrap(),
        resolved: Resolved::Screen,
    }
}

/// An admission on fresh lanes of no store, for decisions that never reach an effect.
pub(crate) fn admission() -> Admission {
    let ticket = || StopLane::new().admit().unwrap();
    Admission {
        device: ticket(),
        session: ticket(),
        agent: ticket(),
        resource: ticket(),
    }
}
