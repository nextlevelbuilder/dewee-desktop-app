//! Grants and the local authority check at the side effect.

use crate::lease::LeaseTable;
use dewee_device_protocol::{
    ActionName, AgentId, CommandEnvelope, DeviceId, FailureCode, GrantId, Mode, PrincipalId,
    ResourceRef, SessionId, TenantId,
};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fmt;

/// PROPOSAL: the longest lifetime a grant may have, 8 hours. Unmeasured; a placeholder
/// for the limit the upstream grant contract sets.
pub const MAX_GRANT_DURATION_MS: u64 = 8 * 60 * 60 * 1000;

/// PROPOSAL: a grant as issued by the Gateway after policy and consent. It binds every
/// field below; a command matches it only when each one is equal. Enrollment of a device
/// creates no grant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Grant {
    /// Grant id.
    pub grant_id: GrantId,
    /// Workspace.
    pub tenant_id: TenantId,
    /// Verified requester.
    pub principal_id: PrincipalId,
    /// The installation or isolated target it is valid on.
    pub device_id: DeviceId,
    /// The agent it is issued to.
    pub agent_id: AgentId,
    /// The agent session it is bound to.
    pub session_id: SessionId,
    /// Exact mode (observe or control, background or foreground).
    pub mode: Mode,
    /// Exact resource.
    pub resource: ResourceRef,
    /// Permitted actions. Never empty.
    pub actions: BTreeSet<ActionName>,
    /// Issue time, Unix milliseconds.
    pub issued_at_ms: u64,
    /// Expiry, Unix milliseconds; the grant is expired at and after this instant.
    pub expires_at_ms: u64,
    /// Policy epoch it was evaluated under.
    pub policy_epoch: u64,
    /// Lease generation of `resource` it was issued under.
    pub lease_generation: u64,
}

impl Grant {
    fn validate(&self) -> Result<(), GrantError> {
        if self.actions.is_empty() {
            return Err(GrantError::Invalid("no actions"));
        }
        if self.expires_at_ms <= self.issued_at_ms {
            return Err(GrantError::Invalid("expiry not after issue time"));
        }
        if self.expires_at_ms - self.issued_at_ms > MAX_GRANT_DURATION_MS {
            return Err(GrantError::Invalid("lifetime too long"));
        }
        Ok(())
    }
}

/// PROPOSAL: what the broker knows to be true at the moment of a check, from its own
/// sources: the verified connection (tenant and principal), its own installation identity,
/// the latest policy epoch, its clock, and the current capability flag. Build a fresh one
/// for every check; never reuse one from an earlier step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthorityContext {
    /// Tenant of the verified connection.
    pub tenant_id: TenantId,
    /// Principal of the verified connection.
    pub principal_id: PrincipalId,
    /// This installation.
    pub device_id: DeviceId,
    /// The current policy epoch.
    pub policy_epoch: u64,
    /// Now, Unix milliseconds.
    pub now_ms: u64,
    /// The Computer Use capability as currently negotiated. False when the flag is off,
    /// the kill switch is on, or the tenant narrowed it away.
    pub capability_enabled: bool,
}

/// A grant the store refused to hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GrantError {
    /// The grant is malformed.
    Invalid(&'static str),
    /// A different grant was already held under this id.
    IdReused,
    /// The grant is not valid here and now, for a stable reason.
    Refused(FailureCode),
}

impl fmt::Display for GrantError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(why) => write!(f, "invalid grant: {why}"),
            Self::IdReused => f.write_str("grant id reused"),
            Self::Refused(code) => write!(f, "grant refused: {code}"),
        }
    }
}

impl std::error::Error for GrantError {}

/// PROPOSAL: the grants this broker holds, their revocations and the lease table.
///
/// Revocation is permanent for the id: a revoked grant cannot be inserted again. Fencing a
/// resource makes every grant issued under an earlier generation stale. A side effect runs
/// only through [`crate::execute_guarded`], which checks the stop lanes and then the
/// grant immediately before calling it. That is the only public effect path: the grant-only
/// path is private to this crate, so no caller can skip the lanes.
#[derive(Debug, Default)]
pub struct GrantStore {
    grants: HashMap<GrantId, Grant>,
    revoked: HashSet<GrantId>,
    leases: LeaseTable,
}

impl GrantStore {
    /// An empty store.
    pub fn new() -> Self {
        Self::default()
    }

    /// Accepts a grant from the Gateway. It must be well formed, for this device and
    /// connection, unexpired, on the current policy epoch and on the current lease
    /// generation of its resource. Inserting the same grant twice is a no-op.
    pub fn insert(&mut self, grant: Grant, ctx: &AuthorityContext) -> Result<(), GrantError> {
        grant.validate()?;
        if self.revoked.contains(&grant.grant_id) {
            return Err(GrantError::Refused(FailureCode::GrantRevoked));
        }
        if let Some(held) = self.grants.get(&grant.grant_id) {
            return if *held == grant {
                Ok(())
            } else {
                Err(GrantError::IdReused)
            };
        }
        let refuse = |code| Err(GrantError::Refused(code));
        if !ctx.capability_enabled {
            return refuse(FailureCode::CapabilityOff);
        }
        if grant.tenant_id != ctx.tenant_id {
            return refuse(FailureCode::WrongTenant);
        }
        if grant.principal_id != ctx.principal_id {
            return refuse(FailureCode::WrongPrincipal);
        }
        if grant.device_id != ctx.device_id {
            return refuse(FailureCode::WrongDevice);
        }
        if ctx.now_ms >= grant.expires_at_ms {
            return refuse(FailureCode::GrantExpired);
        }
        if grant.policy_epoch != ctx.policy_epoch {
            return refuse(FailureCode::StalePolicyEpoch);
        }
        if grant.lease_generation != self.leases.current(&grant.resource) {
            return refuse(FailureCode::StaleGeneration);
        }
        self.grants.insert(grant.grant_id.clone(), grant);
        Ok(())
    }

    /// Revokes a grant. The id stays revoked even if it was not held, so a grant that
    /// arrives after its revocation is refused. Returns whether it was held.
    pub fn revoke(&mut self, id: &GrantId) -> bool {
        self.revoked.insert(id.clone());
        self.grants.remove(id).is_some()
    }

    /// Revokes every grant of a session. Returns how many were held.
    pub fn revoke_session(&mut self, session: &SessionId) -> usize {
        self.revoke_where(|g| g.session_id == *session)
    }

    /// Revokes every grant of an agent. Returns how many were held.
    pub fn revoke_agent(&mut self, agent: &AgentId) -> usize {
        self.revoke_where(|g| g.agent_id == *agent)
    }

    /// Revokes every grant. Returns how many were held.
    pub fn revoke_all(&mut self) -> usize {
        self.revoke_where(|_| true)
    }

    fn revoke_where(&mut self, pick: impl Fn(&Grant) -> bool) -> usize {
        let ids: Vec<GrantId> = self
            .grants
            .values()
            .filter(|g| pick(g))
            .map(|g| g.grant_id.clone())
            .collect();
        for id in &ids {
            self.revoke(id);
        }
        ids.len()
    }

    /// Advances the lease generation of `resource`, fencing every grant and queued command
    /// issued under an earlier one. Returns the new generation.
    pub fn fence(&mut self, resource: &ResourceRef) -> u64 {
        self.leases.fence(resource)
    }

    /// The current lease generation of `resource`.
    pub fn generation(&self, resource: &ResourceRef) -> u64 {
        self.leases.current(resource)
    }

    /// Checks that `cmd` is authorised right now: the capability is on, its grant is held,
    /// unrevoked and unexpired, every bound field matches exactly, the policy epoch and the
    /// lease generation are the current ones, and the deadline has not passed. The first
    /// failing check gives the code.
    pub fn check(
        &self,
        cmd: &CommandEnvelope,
        ctx: &AuthorityContext,
    ) -> Result<&Grant, FailureCode> {
        use FailureCode as F;
        if !ctx.capability_enabled {
            return Err(F::CapabilityOff);
        }
        if self.revoked.contains(&cmd.grant_id) {
            return Err(F::GrantRevoked);
        }
        let grant = self.grants.get(&cmd.grant_id).ok_or(F::GrantUnknown)?;
        if ctx.now_ms >= grant.expires_at_ms {
            return Err(F::GrantExpired);
        }
        let checks = [
            (
                grant.tenant_id == ctx.tenant_id && cmd.tenant_id == ctx.tenant_id,
                F::WrongTenant,
            ),
            (
                grant.principal_id == ctx.principal_id && cmd.principal_id == ctx.principal_id,
                F::WrongPrincipal,
            ),
            (
                grant.device_id == ctx.device_id && cmd.device_id == ctx.device_id,
                F::WrongDevice,
            ),
            (cmd.agent_id == grant.agent_id, F::WrongAgent),
            (cmd.session_id == grant.session_id, F::WrongSession),
            (cmd.mode == grant.mode, F::WrongMode),
            (cmd.resource == grant.resource, F::WrongResource),
            (grant.actions.contains(&cmd.action), F::ActionNotGranted),
            (
                grant.policy_epoch == ctx.policy_epoch && cmd.policy_epoch == grant.policy_epoch,
                F::StalePolicyEpoch,
            ),
            (
                grant.lease_generation == self.leases.current(&grant.resource)
                    && cmd.lease_generation == grant.lease_generation,
                F::StaleGeneration,
            ),
            (ctx.now_ms <= cmd.deadline_ms, F::DeadlineExceeded),
        ];
        match checks.into_iter().find(|(ok, _)| !ok) {
            Some((_, code)) => Err(code),
            None => Ok(grant),
        }
    }

    /// Runs `effect` only if [`GrantStore::check`] passes with `ctx`, immediately before
    /// the call. `ctx` must be built at this moment, after any queueing, approval or
    /// resume, never carried over from dispatch. A refusal never calls `effect`.
    ///
    /// Crate-private: it skips the stop lanes, so callers outside this crate use
    /// [`crate::execute_guarded`].
    pub(crate) fn execute<T>(
        &self,
        cmd: &CommandEnvelope,
        ctx: &AuthorityContext,
        effect: impl FnOnce(&Grant) -> T,
    ) -> Result<T, FailureCode> {
        let grant = self.check(cmd, ctx)?;
        Ok(effect(grant))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fixtures::{command, context, grant, NOW};
    use dewee_device_protocol::{Access, Presence};
    use std::cell::Cell;

    fn store() -> GrantStore {
        let mut s = GrantStore::new();
        s.insert(grant(), &context()).unwrap();
        s
    }

    /// Runs the command through `execute` and reports whether the effect was called.
    fn run(
        s: &GrantStore,
        cmd: &CommandEnvelope,
        ctx: &AuthorityContext,
    ) -> (Result<(), FailureCode>, bool) {
        let called = Cell::new(false);
        let r = s.execute(cmd, ctx, |_| called.set(true));
        (r, called.get())
    }

    #[test]
    fn happy_path_runs_the_effect_once() {
        let s = store();
        let calls = Cell::new(0);
        let out = s.execute(&command(), &context(), |g| {
            calls.set(calls.get() + 1);
            g.grant_id.to_string()
        });
        assert_eq!(out, Ok("grant-1".to_string()));
        assert_eq!(calls.get(), 1);
    }

    #[test]
    fn each_bound_field_mismatch_has_its_own_code() {
        let s = store();
        type Case = (
            FailureCode,
            Box<dyn Fn(&mut CommandEnvelope, &mut AuthorityContext)>,
        );
        let cases: Vec<Case> = vec![
            (
                FailureCode::WrongTenant,
                Box::new(|c, _| c.tenant_id = TenantId::new("ws-2").unwrap()),
            ),
            (
                FailureCode::WrongTenant,
                Box::new(|_, x| x.tenant_id = TenantId::new("ws-2").unwrap()),
            ),
            (
                FailureCode::WrongPrincipal,
                Box::new(|c, _| c.principal_id = PrincipalId::new("user-2").unwrap()),
            ),
            (
                FailureCode::WrongPrincipal,
                Box::new(|_, x| x.principal_id = PrincipalId::new("user-2").unwrap()),
            ),
            (
                FailureCode::WrongDevice,
                Box::new(|c, _| c.device_id = DeviceId::new("dev-2").unwrap()),
            ),
            (
                FailureCode::WrongDevice,
                Box::new(|_, x| x.device_id = DeviceId::new("dev-2").unwrap()),
            ),
            (
                FailureCode::WrongAgent,
                Box::new(|c, _| c.agent_id = AgentId::new("agent-2").unwrap()),
            ),
            (
                FailureCode::WrongSession,
                Box::new(|c, _| c.session_id = SessionId::new("sess-2").unwrap()),
            ),
            (
                FailureCode::WrongMode,
                Box::new(|c, _| c.mode.presence = Presence::Foreground),
            ),
            (
                FailureCode::WrongMode,
                Box::new(|c, _| c.mode.access = Access::Observe),
            ),
            (
                FailureCode::WrongResource,
                Box::new(|c, _| c.resource = ResourceRef::new("folder:other").unwrap()),
            ),
            (
                FailureCode::ActionNotGranted,
                Box::new(|c, _| c.action = ActionName::new("files.delete").unwrap()),
            ),
            (
                FailureCode::GrantUnknown,
                Box::new(|c, _| c.grant_id = GrantId::new("grant-9").unwrap()),
            ),
            (
                FailureCode::CapabilityOff,
                Box::new(|_, x| x.capability_enabled = false),
            ),
            (
                FailureCode::DeadlineExceeded,
                Box::new(|c, x| x.now_ms = c.deadline_ms + 1),
            ),
        ];
        for (code, mutate) in cases {
            let (mut cmd, mut ctx) = (command(), context());
            mutate(&mut cmd, &mut ctx);
            assert_eq!(run(&s, &cmd, &ctx), (Err(code), false), "{code}");
        }
    }

    #[test]
    fn a_policy_epoch_or_generation_other_than_current_is_stale_either_way() {
        let s = store();
        for epoch in [6, 8] {
            let mut cmd = command();
            cmd.policy_epoch = epoch;
            assert_eq!(
                run(&s, &cmd, &context()).0,
                Err(FailureCode::StalePolicyEpoch)
            );
            let mut ctx = context();
            ctx.policy_epoch = epoch;
            assert_eq!(
                run(&s, &command(), &ctx).0,
                Err(FailureCode::StalePolicyEpoch)
            );
        }
        let mut newer = command();
        newer.lease_generation = 1;
        assert_eq!(
            run(&s, &newer, &context()).0,
            Err(FailureCode::StaleGeneration)
        );
    }

    #[test]
    fn expired_grant_is_refused_at_and_after_expiry() {
        let s = store();
        let mut ctx = context();
        ctx.now_ms = grant().expires_at_ms;
        let mut cmd = command();
        cmd.deadline_ms = u64::MAX;
        assert_eq!(run(&s, &cmd, &ctx), (Err(FailureCode::GrantExpired), false));
        ctx.now_ms -= 1;
        assert_eq!(run(&s, &cmd, &ctx), (Ok(()), true));
    }

    #[test]
    fn revoked_between_dispatch_and_effect_never_runs() {
        let mut s = store();
        let cmd = command();
        assert!(s.check(&cmd, &context()).is_ok(), "valid at dispatch");
        assert!(s.revoke(&cmd.grant_id));
        assert_eq!(
            run(&s, &cmd, &context()),
            (Err(FailureCode::GrantRevoked), false)
        );
    }

    #[test]
    fn expired_between_dispatch_and_effect_never_runs() {
        let s = store();
        let cmd = command();
        assert!(s.check(&cmd, &context()).is_ok());
        let mut later = context();
        later.now_ms = grant().expires_at_ms + 1;
        assert_eq!(
            run(&s, &cmd, &later),
            (Err(FailureCode::GrantExpired), false)
        );
    }

    #[test]
    fn fenced_between_dispatch_and_effect_never_runs() {
        let mut s = store();
        let cmd = command();
        assert!(s.check(&cmd, &context()).is_ok());
        assert_eq!(s.fence(&cmd.resource), 1);
        assert_eq!(
            run(&s, &cmd, &context()),
            (Err(FailureCode::StaleGeneration), false)
        );
        // Even a command claiming the new generation fails: its grant is still the old one.
        let mut claims_new = cmd.clone();
        claims_new.lease_generation = 1;
        assert_eq!(
            run(&s, &claims_new, &context()),
            (Err(FailureCode::StaleGeneration), false)
        );
    }

    #[test]
    fn epoch_moved_between_dispatch_and_effect_never_runs() {
        let s = store();
        let cmd = command();
        assert!(s.check(&cmd, &context()).is_ok());
        let mut moved = context();
        moved.policy_epoch = 8;
        assert_eq!(
            run(&s, &cmd, &moved),
            (Err(FailureCode::StalePolicyEpoch), false)
        );
    }

    #[test]
    fn capability_turned_off_between_dispatch_and_effect_never_runs() {
        let s = store();
        let cmd = command();
        assert!(s.check(&cmd, &context()).is_ok());
        let mut off = context();
        off.capability_enabled = false;
        assert_eq!(
            run(&s, &cmd, &off),
            (Err(FailureCode::CapabilityOff), false)
        );
    }

    #[test]
    fn revocation_is_permanent_and_precedes_arrival() {
        let mut s = GrantStore::new();
        assert!(!s.revoke(&grant().grant_id), "not held yet");
        assert_eq!(
            s.insert(grant(), &context()),
            Err(GrantError::Refused(FailureCode::GrantRevoked))
        );
        assert_eq!(
            run(&s, &command(), &context()).0,
            Err(FailureCode::GrantRevoked)
        );
    }

    #[test]
    fn bulk_revocation_by_session_agent_and_all() {
        let mut s = store();
        let mut other = grant();
        other.grant_id = GrantId::new("grant-2").unwrap();
        other.session_id = SessionId::new("sess-2").unwrap();
        s.insert(other.clone(), &context()).unwrap();
        assert_eq!(s.revoke_session(&grant().session_id), 1);
        assert!(s.check(&command(), &context()).is_err());
        assert_eq!(s.revoke_agent(&AgentId::new("agent-9").unwrap()), 0);
        assert_eq!(s.revoke_all(), 1);
        let mut cmd2 = command();
        cmd2.grant_id = other.grant_id;
        cmd2.session_id = other.session_id;
        assert_eq!(run(&s, &cmd2, &context()).0, Err(FailureCode::GrantRevoked));
    }

    #[test]
    fn insert_refuses_grants_not_valid_here_and_now() {
        type Case = (GrantError, Box<dyn Fn(&mut Grant, &mut AuthorityContext)>);
        let cases: Vec<Case> = vec![
            (
                GrantError::Invalid("no actions"),
                Box::new(|g, _| g.actions.clear()),
            ),
            (
                GrantError::Invalid("expiry not after issue time"),
                Box::new(|g, _| g.expires_at_ms = g.issued_at_ms),
            ),
            (
                GrantError::Invalid("lifetime too long"),
                Box::new(|g, _| g.expires_at_ms = g.issued_at_ms + MAX_GRANT_DURATION_MS + 1),
            ),
            (
                GrantError::Refused(FailureCode::CapabilityOff),
                Box::new(|_, x| x.capability_enabled = false),
            ),
            (
                GrantError::Refused(FailureCode::WrongTenant),
                Box::new(|g, _| g.tenant_id = TenantId::new("ws-2").unwrap()),
            ),
            (
                GrantError::Refused(FailureCode::WrongPrincipal),
                Box::new(|g, _| g.principal_id = PrincipalId::new("user-2").unwrap()),
            ),
            (
                GrantError::Refused(FailureCode::WrongDevice),
                Box::new(|g, _| g.device_id = DeviceId::new("dev-2").unwrap()),
            ),
            (
                GrantError::Refused(FailureCode::GrantExpired),
                Box::new(|g, x| x.now_ms = g.expires_at_ms),
            ),
            (
                GrantError::Refused(FailureCode::StalePolicyEpoch),
                Box::new(|g, _| g.policy_epoch = 6),
            ),
            (
                GrantError::Refused(FailureCode::StaleGeneration),
                Box::new(|g, _| g.lease_generation = 1),
            ),
        ];
        for (want, mutate) in cases {
            let (mut g, mut ctx) = (grant(), context());
            mutate(&mut g, &mut ctx);
            assert_eq!(GrantStore::new().insert(g, &ctx), Err(want), "{want}");
        }
    }

    #[test]
    fn insert_is_idempotent_and_refuses_a_reused_id() {
        let mut s = store();
        assert_eq!(s.insert(grant(), &context()), Ok(()));
        let mut changed = grant();
        changed.expires_at_ms = NOW + 1;
        assert_eq!(s.insert(changed, &context()), Err(GrantError::IdReused));
    }

    #[test]
    fn a_grant_issued_before_a_fence_is_refused_on_insert() {
        let mut s = GrantStore::new();
        s.fence(&grant().resource);
        assert_eq!(
            s.insert(grant(), &context()),
            Err(GrantError::Refused(FailureCode::StaleGeneration))
        );
        let mut current = grant();
        current.lease_generation = s.generation(&current.resource);
        assert_eq!(s.insert(current, &context()), Ok(()));
    }
}
