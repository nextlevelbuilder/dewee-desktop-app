//! Governance: strict, session and adaptive modes, layered rules and trusted approvals.

use crate::journal::{JournalLink, JournalRecord};
use crate::stop::Admission;
use dewee_device_protocol::{
    ActionName, AgentId, CommandId, DeviceId, FailureCode, PrincipalId, ResourceRef, TenantId,
};
use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

/// PROPOSAL: how much trusted approval a workspace asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum GovernanceMode {
    /// Every effectful action asks.
    Strict,
    /// Effectful actions inside an approved session grant run; outside it they ask.
    Session,
    /// Risk-based. The proposed default.
    #[default]
    Adaptive,
}

/// PROPOSAL: the risk of an action in its context, as classified by verified rules
/// upstream of this module, never by a model alone. This module takes the class as input;
/// it does not map action names to risk (that is the action table, which depends on P0).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Risk {
    /// Read or observe.
    Low,
    /// Scoped edit.
    Medium,
    /// Send, publish, export or delete.
    High,
    /// Financial or permission change; needs explicit step-up.
    Critical,
    /// Elevation, bypass or automated consent; always denied.
    Restricted,
    /// Not classified. Never allowed without approval.
    Unknown,
}

/// What policy requires before an action may run. Ordered from least to most strict;
/// when several apply, the strictest wins.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Verdict {
    /// No further approval is needed. The grant check still applies.
    Allow,
    /// A trusted human approval is needed.
    Ask,
    /// A trusted human approval with explicit step-up is needed.
    StepUp,
    /// Not allowed; no approval can change that.
    Deny,
}

/// PROPOSAL: what to do with [`Risk::Unknown`]. There is deliberately no allow option.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, PartialOrd, Ord)]
pub enum UnknownRisk {
    /// Ask for a trusted approval.
    #[default]
    Ask,
    /// Deny.
    Deny,
}

/// What a matching rule imposes. Rules can only narrow: there is no allow rule, so no
/// layer can loosen what another layer or the mode requires.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Restriction {
    /// Require approval.
    Ask,
    /// Require approval with step-up.
    StepUp,
    /// Deny.
    Deny,
}

impl From<Restriction> for Verdict {
    fn from(r: Restriction) -> Self {
        match r {
            Restriction::Ask => Self::Ask,
            Restriction::StepUp => Self::StepUp,
            Restriction::Deny => Self::Deny,
        }
    }
}

/// PROPOSAL: which requests a rule applies to. Each dimension is either unset (any) or
/// compared exactly; there are no wildcards or prefixes.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Matcher {
    /// Workspace.
    pub workspace: Option<TenantId>,
    /// Agent.
    pub agent: Option<AgentId>,
    /// Device.
    pub device: Option<DeviceId>,
    /// App or resource.
    pub resource: Option<ResourceRef>,
    /// Action.
    pub action: Option<ActionName>,
    /// Risk class.
    pub risk: Option<Risk>,
}

impl Matcher {
    fn matches(&self, req: &PolicyRequest) -> bool {
        fn dim<T: PartialEq>(want: &Option<T>, got: &T) -> bool {
            want.as_ref().map_or(true, |w| w == got)
        }
        dim(&self.workspace, &req.workspace)
            && dim(&self.agent, &req.agent)
            && dim(&self.device, &req.device)
            && dim(&self.resource, &req.resource)
            && dim(&self.action, &req.action)
            && dim(&self.risk, &req.risk)
    }
}

/// PROPOSAL: one rule.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rule {
    /// Which requests it applies to.
    pub when: Matcher,
    /// What it imposes.
    pub then: Restriction,
}

/// PROPOSAL: one policy layer, such as the platform or operator cap, the workspace, or a
/// narrower scope inside it. Every layer applies; the strictest result wins, so a later
/// layer can narrow but never widen an earlier one.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PolicyLayer {
    /// The mode this layer requires, if it sets one. A layer without a mode adds only
    /// its rules; it does not impose the default mode on layers that set one.
    pub mode: Option<GovernanceMode>,
    /// How this layer treats unknown risk.
    pub unknown_risk: UnknownRisk,
    /// Restrictions.
    pub rules: Vec<Rule>,
}

/// PROPOSAL: the effective policy as sent by the Gateway, which owns it. The broker
/// evaluates it locally as a second check.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Policy {
    /// The epoch this policy belongs to.
    pub epoch: u64,
    /// Layers, broadest first. No layers means no known policy, which denies.
    pub layers: Vec<PolicyLayer>,
}

/// PROPOSAL: one request for an effect, in every governance dimension.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyRequest {
    /// The command this request is for. An approval answers exactly one.
    pub command_id: CommandId,
    /// Workspace.
    pub workspace: TenantId,
    /// Acting agent.
    pub agent: AgentId,
    /// Device.
    pub device: DeviceId,
    /// App or resource.
    pub resource: ResourceRef,
    /// Action.
    pub action: ActionName,
    /// Classified risk.
    pub risk: Risk,
    /// Opaque digest of the exact parameters (and target revision) an approval binds to.
    pub params_digest: String,
    /// True when an approved session grant covers this exact resource and action.
    pub within_session_grant: bool,
}

fn baseline(mode: GovernanceMode, req: &PolicyRequest, unknown: UnknownRisk) -> Verdict {
    match req.risk {
        Risk::Restricted => Verdict::Deny,
        Risk::Critical => Verdict::StepUp,
        Risk::Unknown => match unknown {
            UnknownRisk::Ask => Verdict::Ask,
            UnknownRisk::Deny => Verdict::Deny,
        },
        Risk::Low => Verdict::Allow,
        Risk::Medium | Risk::High => {
            let in_session = req.within_session_grant;
            match (mode, req.risk) {
                (GovernanceMode::Strict, _) => Verdict::Ask,
                (GovernanceMode::Session, _) if in_session => Verdict::Allow,
                (GovernanceMode::Adaptive, Risk::Medium) if in_session => Verdict::Allow,
                _ => Verdict::Ask,
            }
        }
    }
}

/// Evaluates `req` against every layer of `policy` and returns the strictest verdict.
///
/// Every mode set by any layer gives a baseline for the request's risk; when no layer sets
/// a mode, [`GovernanceMode::Adaptive`], the proposed default, gives it once. A layer
/// without a mode contributes only its rules. Each matching rule adds its restriction,
/// and the maximum wins: deny overrides everything, and the strictest approval
/// requirement applies. A policy with no layers is unknown and denies.
pub fn evaluate(policy: &Policy, req: &PolicyRequest) -> Verdict {
    if policy.layers.is_empty() {
        return Verdict::Deny;
    }
    // Unknown risk is handled by the strictest setting of any layer.
    let unknown = policy
        .layers
        .iter()
        .map(|l| l.unknown_risk)
        .max()
        .unwrap_or_default();
    let set_modes: Vec<GovernanceMode> = policy.layers.iter().filter_map(|l| l.mode).collect();
    let modes = if set_modes.is_empty() {
        vec![GovernanceMode::default()]
    } else {
        set_modes
    };
    let baselines = modes.into_iter().map(|m| baseline(m, req, unknown));
    let rules = policy
        .layers
        .iter()
        .flat_map(|layer| layer.rules.iter())
        .filter(|r| r.when.matches(req))
        .map(|r| Verdict::from(r.then));
    baselines.chain(rules).max().unwrap_or(Verdict::Deny)
}

/// PROPOSAL: who answered a trusted approval prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ApproverKind {
    /// A verified person, through trusted native UI.
    Human,
    /// An agent. Never accepted.
    Agent,
}

/// A trusted approval. It answers one `command_id` and is used once (contract v1). It
/// binds the exact request, the policy epoch and an expiry, and is revalidated at the
/// effect, after any wait. A retry under a new `command_id` asks again.
///
/// The host builds it from the trusted approval UI, so every field is public:
///
/// ```
/// use dewee_device_broker::{Approval, ApproverKind};
/// use dewee_device_protocol::{
///     ActionName, AgentId, CommandId, DeviceId, PrincipalId, ResourceRef, TenantId,
/// };
/// let _ = Approval {
///     approver_id: PrincipalId::new("p-1").unwrap(),
///     approver_kind: ApproverKind::Human,
///     command_id: CommandId::new("cmd-1").unwrap(),
///     step_up: false,
///     workspace: TenantId::new("t-1").unwrap(),
///     agent: AgentId::new("agent-1").unwrap(),
///     device: DeviceId::new("dev-1").unwrap(),
///     resource: ResourceRef::new("desktop:dev-1").unwrap(),
///     action: ActionName::new("pointer.click").unwrap(),
///     params_digest: String::new(),
///     policy_epoch: 7,
///     expires_at_ms: 1,
/// };
/// ```
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Approval {
    /// Who approved.
    pub approver_id: PrincipalId,
    /// What kind of party approved.
    pub approver_kind: ApproverKind,
    /// The one command it answers.
    pub command_id: CommandId,
    /// Whether the approver passed explicit step-up.
    pub step_up: bool,
    /// Workspace approved for.
    pub workspace: TenantId,
    /// Agent approved for.
    pub agent: AgentId,
    /// Device approved for.
    pub device: DeviceId,
    /// Resource approved for.
    pub resource: ResourceRef,
    /// Action approved for.
    pub action: ActionName,
    /// Exact parameters approved.
    pub params_digest: String,
    /// Policy epoch at approval.
    pub policy_epoch: u64,
    /// Expiry, Unix milliseconds; invalid at and after.
    pub expires_at_ms: u64,
}

/// Why an approval was not accepted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalError {
    /// An agent answered the prompt.
    AgentApprover,
    /// The approver is the acting agent.
    SelfApproval,
    /// It was given for a different request.
    WrongSubject,
    /// The policy epoch moved since approval.
    StaleEpoch,
    /// It has expired.
    Expired,
    /// The verdict needs step-up and the approval did not include it.
    StepUpRequired,
    /// It was already used.
    AlreadyUsed,
    /// More than [`MAX_APPROVAL_LIFETIME_MS`] of validity remains when it is used.
    LifetimeTooLong,
    /// It could have been used before an unclean restart, which lost the record of the
    /// approvals used.
    UsedBeforeRestart,
    /// Its use could not be recorded durably, so it was not used.
    NotRecorded,
}

impl fmt::Display for ApprovalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::AgentApprover => "approver is an agent",
            Self::SelfApproval => "approver is the acting agent",
            Self::WrongSubject => "approval is for a different request",
            Self::StaleEpoch => "policy changed since approval",
            Self::Expired => "approval expired",
            Self::StepUpRequired => "step-up required",
            Self::AlreadyUsed => "approval already used",
            Self::LifetimeTooLong => "approval valid for too long",
            Self::UsedBeforeRestart => "approval may have been used before a restart",
            Self::NotRecorded => "approval use could not be recorded",
        })
    }
}

impl std::error::Error for ApprovalError {}

/// Checks that `approval` answers exactly `req` under the current policy and time.
pub fn validate_approval(
    approval: &Approval,
    req: &PolicyRequest,
    verdict: Verdict,
    policy_epoch: u64,
    now_ms: u64,
) -> Result<(), ApprovalError> {
    if approval.approver_kind != ApproverKind::Human {
        return Err(ApprovalError::AgentApprover);
    }
    if approval.approver_id.as_str() == req.agent.as_str() {
        return Err(ApprovalError::SelfApproval);
    }
    let same = approval.command_id == req.command_id
        && approval.workspace == req.workspace
        && approval.agent == req.agent
        && approval.device == req.device
        && approval.resource == req.resource
        && approval.action == req.action
        && approval.params_digest == req.params_digest;
    if !same {
        return Err(ApprovalError::WrongSubject);
    }
    if approval.policy_epoch != policy_epoch {
        return Err(ApprovalError::StaleEpoch);
    }
    if now_ms >= approval.expires_at_ms {
        return Err(ApprovalError::Expired);
    }
    if approval.expires_at_ms - now_ms > MAX_APPROVAL_LIFETIME_MS {
        return Err(ApprovalError::LifetimeTooLong);
    }
    if verdict == Verdict::StepUp && !approval.step_up {
        return Err(ApprovalError::StepUpRequired);
    }
    Ok(())
}

/// The most validity an approval may have left when it is used, 1 hour. It bounds how
/// long a used approval is remembered. It does not limit how long ago the approval was
/// issued; that is the Gateway's rule.
pub const MAX_APPROVAL_LIFETIME_MS: u64 = 60 * 60 * 1000;

/// The approvals a store has used, by `command_id`, so none is used twice. The
/// [`crate::GrantStore`] holds the one set and records every use in its journal before the
/// approval counts as used ([`crate::GrantStore::decide`]). An entry is kept until its
/// approval expires; an expired approval is refused anyway.
#[derive(Debug, Default)]
pub(crate) struct UsedApprovals {
    pub(crate) used: HashMap<CommandId, u64>,
    /// The newest time seen. Entries are pruned against it, and an approval that expired
    /// by it is refused, so a clock that steps back cannot bring a used approval back.
    pub(crate) latest_ms: u64,
    /// After an unclean restart, every approval expiring at or before this time is
    /// refused: any of them could have been used before the restart.
    pub(crate) refused_until_ms: u64,
    /// Where each use is recorded before it counts.
    pub(crate) journal: Option<Arc<JournalLink>>,
}

impl UsedApprovals {
    /// None used yet, with no journal.
    #[cfg(test)]
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Records `approval` as used at `now_ms`. Fails when it was used before, when it
    /// expired by the newest time this store has seen, when it could have been used
    /// before an unclean restart, or when its use could not be recorded.
    fn consume(&mut self, approval: &Approval, now_ms: u64) -> Result<(), ApprovalError> {
        self.latest_ms = self.latest_ms.max(now_ms);
        let latest = self.latest_ms;
        self.used.retain(|_, expires| *expires > latest);
        if approval.expires_at_ms <= latest {
            return Err(ApprovalError::Expired);
        }
        if approval.expires_at_ms <= self.refused_until_ms {
            return Err(ApprovalError::UsedBeforeRestart);
        }
        if self.used.contains_key(&approval.command_id) {
            return Err(ApprovalError::AlreadyUsed);
        }
        // Durable first: a use that is not recorded never counts, so a restart cannot
        // forget it.
        if let Some(link) = &self.journal {
            link.append(&JournalRecord::ApprovalUsed {
                command_id: approval.command_id.clone(),
                expires_at_ms: approval.expires_at_ms,
            })
            .map_err(|_| ApprovalError::NotRecorded)?;
        }
        self.used
            .insert(approval.command_id.clone(), approval.expires_at_ms);
        Ok(())
    }
}

/// Proof that policy allowed one exact request, made only by [`crate::GrantStore::decide`]. It names the
/// command, workspace, agent, device, resource, action, parameters digest and policy
/// epoch it was decided for, and carries the [`Admission`] the decision was made under.
/// The side-effect path takes it by value, checks it against the command it runs and
/// checks the lanes against its admission, so an effect cannot run without a decision for
/// that exact request, one decision runs one effect, and a decision made before a stop or
/// a pause never runs after it, even with a fresh admission.
///
/// It cannot be copied, cloned or built outside this crate:
///
/// ```compile_fail
/// fn copy(p: &dewee_device_broker::PolicyPass) -> dewee_device_broker::PolicyPass {
///     p.clone()
/// }
/// ```
///
/// ```compile_fail
/// fn retarget(p: &mut dewee_device_broker::PolicyPass, r: dewee_device_broker::PolicyRequest) {
///     p.request = r;
/// }
/// ```
///
/// ```compile_fail
/// fn reepoch(p: &mut dewee_device_broker::PolicyPass) {
///     p.policy_epoch = 8;
/// }
/// ```
///
/// ```compile_fail
/// fn readmit(p: &mut dewee_device_broker::PolicyPass, a: dewee_device_broker::Admission) {
///     p.admission = a;
/// }
/// ```
///
/// ```compile_fail
/// let _ = dewee_device_broker::PolicyPass {
///     request: todo!(),
///     policy_epoch: 7,
///     admission: todo!(),
/// };
/// ```
#[derive(Debug, PartialEq, Eq)]
pub struct PolicyPass {
    request: PolicyRequest,
    policy_epoch: u64,
    admission: Admission,
}

impl PolicyPass {
    /// The command the decision was for.
    pub fn command_id(&self) -> &CommandId {
        &self.request.command_id
    }

    /// The exact request the decision was for.
    pub fn request(&self) -> &PolicyRequest {
        &self.request
    }

    /// The policy epoch the decision was made under.
    pub fn policy_epoch(&self) -> u64 {
        self.policy_epoch
    }

    /// The admission the decision was made under.
    pub fn admission(&self) -> &Admission {
        &self.admission
    }
}

/// Decides whether `req`, admitted as `admission`, may proceed now: allowed by policy, or
/// needing approval and carrying a valid one that has not been used. A valid approval is
/// used up here. Deny is final whatever the approval. Admit the command first
/// ([`crate::GrantStore::admit`]); the pass carries that admission to the effect. An
/// approval whose use could not be recorded is refused with `broker_state_unavailable`.
pub(crate) fn decide(
    policy: &Policy,
    req: &PolicyRequest,
    admission: &Admission,
    approval: Option<&Approval>,
    used: &mut UsedApprovals,
    now_ms: u64,
) -> Result<PolicyPass, FailureCode> {
    match evaluate(policy, req) {
        Verdict::Allow => {}
        Verdict::Deny => return Err(FailureCode::PolicyDenied),
        verdict @ (Verdict::Ask | Verdict::StepUp) => {
            let a = approval.ok_or(FailureCode::ApprovalRequired)?;
            validate_approval(a, req, verdict, policy.epoch, now_ms)
                .and_then(|()| used.consume(a, now_ms))
                .map_err(|e| match e {
                    ApprovalError::NotRecorded => FailureCode::BrokerStateUnavailable,
                    _ => FailureCode::ApprovalRequired,
                })?;
        }
    }
    Ok(PolicyPass {
        request: req.clone(),
        policy_epoch: policy.epoch,
        admission: *admission,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fixtures::admission;

    const NOW: u64 = 1_000_000;

    fn req(risk: Risk) -> PolicyRequest {
        PolicyRequest {
            command_id: CommandId::new("cmd-1").unwrap(),
            workspace: TenantId::new("ws-1").unwrap(),
            agent: AgentId::new("agent-1").unwrap(),
            device: DeviceId::new("dev-1").unwrap(),
            resource: ResourceRef::new("folder:reports").unwrap(),
            action: ActionName::new("files.write").unwrap(),
            risk,
            params_digest: "digest-1".into(),
            within_session_grant: false,
        }
    }

    fn policy(layers: Vec<PolicyLayer>) -> Policy {
        Policy { epoch: 7, layers }
    }

    fn mode(m: GovernanceMode) -> PolicyLayer {
        PolicyLayer {
            mode: Some(m),
            ..Default::default()
        }
    }

    fn approval(r: &PolicyRequest) -> Approval {
        Approval {
            approver_id: PrincipalId::new("user-1").unwrap(),
            approver_kind: ApproverKind::Human,
            command_id: r.command_id.clone(),
            step_up: false,
            workspace: r.workspace.clone(),
            agent: r.agent.clone(),
            device: r.device.clone(),
            resource: r.resource.clone(),
            action: r.action.clone(),
            params_digest: r.params_digest.clone(),
            policy_epoch: 7,
            expires_at_ms: NOW + 60_000,
        }
    }

    fn verdicts(m: GovernanceMode, in_session: bool) -> [Verdict; 6] {
        [
            Risk::Low,
            Risk::Medium,
            Risk::High,
            Risk::Critical,
            Risk::Restricted,
            Risk::Unknown,
        ]
        .map(|risk| {
            let mut r = req(risk);
            r.within_session_grant = in_session;
            evaluate(&policy(vec![mode(m)]), &r)
        })
    }

    #[test]
    fn adaptive_is_the_default_mode() {
        assert_eq!(GovernanceMode::default(), GovernanceMode::Adaptive);
        let unset = policy(vec![PolicyLayer::default()]);
        let explicit = policy(vec![mode(GovernanceMode::Adaptive)]);
        for risk in [
            Risk::Low,
            Risk::Medium,
            Risk::High,
            Risk::Critical,
            Risk::Restricted,
            Risk::Unknown,
        ] {
            assert_eq!(
                evaluate(&unset, &req(risk)),
                evaluate(&explicit, &req(risk))
            );
        }
    }

    #[test]
    fn a_rules_only_layer_does_not_impose_the_default_mode() {
        let mut r = req(Risk::High);
        r.within_session_grant = true;
        let rules_only = PolicyLayer {
            rules: vec![Rule {
                when: Matcher {
                    risk: Some(Risk::Critical),
                    ..Default::default()
                },
                then: Restriction::Deny,
            }],
            ..Default::default()
        };
        for layers in [
            vec![rules_only.clone(), mode(GovernanceMode::Session)],
            vec![mode(GovernanceMode::Session), rules_only.clone()],
            vec![PolicyLayer::default(), mode(GovernanceMode::Session)],
        ] {
            assert_eq!(evaluate(&policy(layers), &r), Verdict::Allow);
        }
        // Its rules still apply.
        let critical = req(Risk::Critical);
        let p = policy(vec![rules_only, mode(GovernanceMode::Session)]);
        assert_eq!(evaluate(&p, &critical), Verdict::Deny);
        // With no mode anywhere, adaptive applies.
        assert_eq!(
            evaluate(&policy(vec![PolicyLayer::default()]), &r),
            Verdict::Ask
        );
    }

    #[test]
    fn mode_baselines() {
        use Verdict::*;
        // Low, Medium, High, Critical, Restricted, Unknown
        assert_eq!(
            verdicts(GovernanceMode::Strict, false),
            [Allow, Ask, Ask, StepUp, Deny, Ask]
        );
        assert_eq!(
            verdicts(GovernanceMode::Strict, true),
            [Allow, Ask, Ask, StepUp, Deny, Ask]
        );
        assert_eq!(
            verdicts(GovernanceMode::Session, false),
            [Allow, Ask, Ask, StepUp, Deny, Ask]
        );
        assert_eq!(
            verdicts(GovernanceMode::Session, true),
            [Allow, Allow, Allow, StepUp, Deny, Ask]
        );
        assert_eq!(
            verdicts(GovernanceMode::Adaptive, false),
            [Allow, Ask, Ask, StepUp, Deny, Ask]
        );
        assert_eq!(
            verdicts(GovernanceMode::Adaptive, true),
            [Allow, Allow, Ask, StepUp, Deny, Ask]
        );
    }

    #[test]
    fn unknown_risk_asks_or_denies_never_allows() {
        let mut deny = mode(GovernanceMode::Session);
        deny.unknown_risk = UnknownRisk::Deny;
        let mut r = req(Risk::Unknown);
        r.within_session_grant = true;
        assert_eq!(
            evaluate(&policy(vec![mode(GovernanceMode::Session)]), &r),
            Verdict::Ask
        );
        // Any layer choosing deny makes unknown risk deny for all.
        assert_eq!(
            evaluate(&policy(vec![mode(GovernanceMode::Session), deny]), &r),
            Verdict::Deny
        );
    }

    #[test]
    fn unknown_policy_denies() {
        assert_eq!(evaluate(&Policy::default(), &req(Risk::Low)), Verdict::Deny);
        assert_eq!(
            decide(
                &Policy::default(),
                &req(Risk::Low),
                &admission(),
                None,
                &mut UsedApprovals::new(),
                NOW
            ),
            Err(FailureCode::PolicyDenied)
        );
    }

    #[test]
    fn a_narrower_layer_cannot_widen_a_stricter_one() {
        let mut r = req(Risk::High);
        r.within_session_grant = true;
        // Platform requires strict; the workspace choosing session cannot loosen it.
        let p = policy(vec![
            mode(GovernanceMode::Strict),
            mode(GovernanceMode::Session),
        ]);
        assert_eq!(evaluate(&p, &r), Verdict::Ask);
        // The other order gives the same answer: strictest wins regardless of position.
        let p = policy(vec![
            mode(GovernanceMode::Session),
            mode(GovernanceMode::Strict),
        ]);
        assert_eq!(evaluate(&p, &r), Verdict::Ask);
    }

    #[test]
    fn deny_overrides_and_strictest_restriction_wins() {
        let r = req(Risk::Low);
        let deny_agent = Rule {
            when: Matcher {
                agent: Some(r.agent.clone()),
                ..Default::default()
            },
            then: Restriction::Deny,
        };
        let ask_all = Rule {
            when: Matcher::default(),
            then: Restriction::Ask,
        };
        let step_up_device = Rule {
            when: Matcher {
                device: Some(r.device.clone()),
                ..Default::default()
            },
            then: Restriction::StepUp,
        };

        let layer = |rules| PolicyLayer {
            rules,
            ..Default::default()
        };
        assert_eq!(
            evaluate(&policy(vec![layer(vec![ask_all.clone()])]), &r),
            Verdict::Ask
        );
        assert_eq!(
            evaluate(
                &policy(vec![layer(vec![ask_all.clone(), step_up_device.clone()])]),
                &r
            ),
            Verdict::StepUp
        );
        assert_eq!(
            evaluate(
                &policy(vec![
                    layer(vec![ask_all]),
                    layer(vec![deny_agent, step_up_device])
                ]),
                &r
            ),
            Verdict::Deny
        );
    }

    #[test]
    fn rules_match_each_dimension_exactly() {
        let r = req(Risk::Medium);
        let other_ws = TenantId::new("ws-2").unwrap();
        let cases = [
            (
                Matcher {
                    workspace: Some(r.workspace.clone()),
                    ..Default::default()
                },
                true,
            ),
            (
                Matcher {
                    workspace: Some(other_ws),
                    ..Default::default()
                },
                false,
            ),
            (
                Matcher {
                    agent: Some(AgentId::new("agent-2").unwrap()),
                    ..Default::default()
                },
                false,
            ),
            (
                Matcher {
                    device: Some(DeviceId::new("dev-2").unwrap()),
                    ..Default::default()
                },
                false,
            ),
            (
                Matcher {
                    resource: Some(ResourceRef::new("folder:report").unwrap()),
                    ..Default::default()
                },
                false,
            ),
            (
                Matcher {
                    resource: Some(r.resource.clone()),
                    ..Default::default()
                },
                true,
            ),
            (
                Matcher {
                    action: Some(ActionName::new("files.read").unwrap()),
                    ..Default::default()
                },
                false,
            ),
            (
                Matcher {
                    risk: Some(Risk::Medium),
                    ..Default::default()
                },
                true,
            ),
            (
                Matcher {
                    risk: Some(Risk::High),
                    ..Default::default()
                },
                false,
            ),
            (
                Matcher {
                    workspace: Some(r.workspace.clone()),
                    action: Some(r.action.clone()),
                    risk: Some(Risk::Medium),
                    ..Default::default()
                },
                true,
            ),
        ];
        for (m, want) in cases {
            assert_eq!(m.matches(&r), want, "{m:?}");
            let p = policy(vec![PolicyLayer {
                rules: vec![Rule {
                    when: m,
                    then: Restriction::Deny,
                }],
                ..Default::default()
            }]);
            assert_eq!(evaluate(&p, &r) == Verdict::Deny, want);
        }
    }

    #[test]
    fn decide_happy_paths() {
        let p = policy(vec![mode(GovernanceMode::Adaptive)]);
        assert_eq!(
            decide(
                &p,
                &req(Risk::Low),
                &admission(),
                None,
                &mut UsedApprovals::new(),
                NOW
            )
            .map(drop),
            Ok(())
        );
        let high = req(Risk::High);
        assert_eq!(
            decide(
                &p,
                &high,
                &admission(),
                None,
                &mut UsedApprovals::new(),
                NOW
            ),
            Err(FailureCode::ApprovalRequired)
        );
        assert_eq!(
            decide(
                &p,
                &high,
                &admission(),
                Some(&approval(&high)),
                &mut UsedApprovals::new(),
                NOW
            )
            .map(drop),
            Ok(())
        );
        let critical = req(Risk::Critical);
        let mut stepped = approval(&critical);
        stepped.step_up = true;
        assert_eq!(
            decide(
                &p,
                &critical,
                &admission(),
                Some(&stepped),
                &mut UsedApprovals::new(),
                NOW
            )
            .map(drop),
            Ok(())
        );
    }

    #[test]
    fn deny_is_final_even_with_an_approval() {
        let p = policy(vec![mode(GovernanceMode::Adaptive)]);
        let r = req(Risk::Restricted);
        let mut a = approval(&r);
        a.step_up = true;
        assert_eq!(
            decide(
                &p,
                &r,
                &admission(),
                Some(&a),
                &mut UsedApprovals::new(),
                NOW
            ),
            Err(FailureCode::PolicyDenied)
        );
    }

    #[test]
    fn approvals_that_do_not_answer_this_request_are_refused() {
        let r = req(Risk::High);
        let v = Verdict::Ask;
        type Case = (ApprovalError, Box<dyn Fn(&mut Approval)>);
        let cases: Vec<Case> = vec![
            (
                ApprovalError::AgentApprover,
                Box::new(|a| a.approver_kind = ApproverKind::Agent),
            ),
            (
                ApprovalError::SelfApproval,
                Box::new(|a| a.approver_id = PrincipalId::new("agent-1").unwrap()),
            ),
            (
                ApprovalError::WrongSubject,
                Box::new(|a| a.workspace = TenantId::new("ws-2").unwrap()),
            ),
            (
                ApprovalError::WrongSubject,
                Box::new(|a| a.agent = AgentId::new("agent-2").unwrap()),
            ),
            (
                ApprovalError::WrongSubject,
                Box::new(|a| a.device = DeviceId::new("dev-2").unwrap()),
            ),
            (
                ApprovalError::WrongSubject,
                Box::new(|a| a.resource = ResourceRef::new("folder:other").unwrap()),
            ),
            (
                ApprovalError::WrongSubject,
                Box::new(|a| a.action = ActionName::new("files.read").unwrap()),
            ),
            (
                ApprovalError::WrongSubject,
                Box::new(|a| a.params_digest = "digest-2".into()),
            ),
            (
                ApprovalError::WrongSubject,
                Box::new(|a| a.command_id = CommandId::new("cmd-2").unwrap()),
            ),
            (ApprovalError::StaleEpoch, Box::new(|a| a.policy_epoch = 6)),
            (ApprovalError::Expired, Box::new(|a| a.expires_at_ms = NOW)),
        ];
        for (want, mutate) in cases {
            let mut a = approval(&r);
            mutate(&mut a);
            assert_eq!(validate_approval(&a, &r, v, 7, NOW), Err(want), "{want}");
            let p = policy(vec![mode(GovernanceMode::Adaptive)]);
            assert_eq!(
                decide(
                    &p,
                    &r,
                    &admission(),
                    Some(&a),
                    &mut UsedApprovals::new(),
                    NOW
                ),
                Err(FailureCode::ApprovalRequired)
            );
        }
        assert_eq!(
            validate_approval(&approval(&r), &r, Verdict::StepUp, 7, NOW),
            Err(ApprovalError::StepUpRequired)
        );
    }

    #[test]
    fn an_approval_expires_between_decision_and_effect() {
        let p = policy(vec![mode(GovernanceMode::Strict)]);
        let r = req(Risk::Medium);
        let a = approval(&r);
        assert_eq!(
            decide(
                &p,
                &r,
                &admission(),
                Some(&a),
                &mut UsedApprovals::new(),
                NOW
            )
            .map(drop),
            Ok(())
        );
        assert_eq!(
            decide(
                &p,
                &r,
                &admission(),
                Some(&a),
                &mut UsedApprovals::new(),
                a.expires_at_ms
            ),
            Err(FailureCode::ApprovalRequired)
        );
        let moved = Policy { epoch: 8, ..p };
        assert_eq!(
            decide(
                &moved,
                &r,
                &admission(),
                Some(&a),
                &mut UsedApprovals::new(),
                NOW
            ),
            Err(FailureCode::ApprovalRequired)
        );
    }

    #[test]
    fn an_approval_is_used_once_and_answers_one_command() {
        let p = policy(vec![mode(GovernanceMode::Strict)]);
        let r = req(Risk::Medium);
        let a = approval(&r);
        let mut used = UsedApprovals::new();
        let pass = decide(&p, &r, &admission(), Some(&a), &mut used, NOW).unwrap();
        assert_eq!(pass.command_id(), &r.command_id);
        assert_eq!(
            decide(&p, &r, &admission(), Some(&a), &mut used, NOW + 1),
            Err(FailureCode::ApprovalRequired),
            "a second use is refused"
        );
        // A retry under a new command id asks again; the old approval does not cover it.
        let mut retry = r.clone();
        retry.command_id = CommandId::new("cmd-2").unwrap();
        assert_eq!(
            decide(&p, &retry, &admission(), Some(&a), &mut used, NOW + 1),
            Err(FailureCode::ApprovalRequired)
        );
        let fresh = approval(&retry);
        assert!(decide(&p, &retry, &admission(), Some(&fresh), &mut used, NOW + 1).is_ok());
        // A refused approval is not used up.
        let mut other = r.clone();
        other.command_id = CommandId::new("cmd-3").unwrap();
        let mut stale = approval(&other);
        stale.policy_epoch = 6;
        assert!(decide(&p, &other, &admission(), Some(&stale), &mut used, NOW).is_err());
        assert!(decide(
            &p,
            &other,
            &admission(),
            Some(&approval(&other)),
            &mut used,
            NOW
        )
        .is_ok());
    }

    #[test]
    fn used_approvals_are_forgotten_once_they_expire() {
        let p = policy(vec![mode(GovernanceMode::Strict)]);
        let r = req(Risk::Medium);
        let a = approval(&r);
        let mut used = UsedApprovals::new();
        decide(&p, &r, &admission(), Some(&a), &mut used, NOW).unwrap();
        let mut later = r.clone();
        later.command_id = CommandId::new("cmd-9").unwrap();
        let mut b = approval(&later);
        b.expires_at_ms = a.expires_at_ms + 60_000;
        decide(
            &p,
            &later,
            &admission(),
            Some(&b),
            &mut used,
            a.expires_at_ms,
        )
        .unwrap();
        assert_eq!(used.used.len(), 1, "the expired entry was pruned");
    }

    #[test]
    fn an_allowed_request_gets_a_pass_for_its_command() {
        let p = policy(vec![mode(GovernanceMode::Adaptive)]);
        let r = req(Risk::Low);
        let pass = decide(&p, &r, &admission(), None, &mut UsedApprovals::new(), NOW).unwrap();
        assert_eq!(pass.command_id().as_str(), "cmd-1");
    }

    #[test]
    fn a_used_approval_stays_used_when_the_clock_steps_back() {
        let p = policy(vec![mode(GovernanceMode::Strict)]);
        let r = req(Risk::Medium);
        let a = approval(&r);
        let mut used = UsedApprovals::new();
        decide(&p, &r, &admission(), Some(&a), &mut used, NOW).unwrap();
        // A later decision prunes nothing still valid, and a step back changes nothing.
        let mut later = r.clone();
        later.command_id = CommandId::new("cmd-later").unwrap();
        let mut b = approval(&later);
        b.expires_at_ms = a.expires_at_ms + 60_000;
        decide(
            &p,
            &later,
            &admission(),
            Some(&b),
            &mut used,
            a.expires_at_ms + 10,
        )
        .unwrap();
        assert_eq!(
            decide(&p, &r, &admission(), Some(&a), &mut used, NOW + 5),
            Err(FailureCode::ApprovalRequired)
        );
    }

    #[test]
    fn a_used_approval_is_refused_when_the_clock_has_reached_its_expiry() {
        let p = policy(vec![mode(GovernanceMode::Strict)]);
        let r = req(Risk::Medium);
        let a = approval(&r);
        let mut used = UsedApprovals::new();
        decide(&p, &r, &admission(), Some(&a), &mut used, NOW).unwrap();
        // Another decision at exactly the expiry prunes the entry; the approval must not
        // come back on a clock that then steps back.
        let mut other = r.clone();
        other.command_id = CommandId::new("cmd-other").unwrap();
        let mut b = approval(&other);
        b.expires_at_ms = a.expires_at_ms + 60_000;
        decide(
            &p,
            &other,
            &admission(),
            Some(&b),
            &mut used,
            a.expires_at_ms,
        )
        .unwrap();
        assert_eq!(
            decide(&p, &r, &admission(), Some(&a), &mut used, NOW + 5),
            Err(FailureCode::ApprovalRequired)
        );
    }

    #[test]
    fn an_approval_valid_for_more_than_an_hour_is_refused() {
        let r = req(Risk::High);
        let mut a = approval(&r);
        a.expires_at_ms = NOW + MAX_APPROVAL_LIFETIME_MS + 1;
        assert_eq!(
            validate_approval(&a, &r, Verdict::Ask, 7, NOW),
            Err(ApprovalError::LifetimeTooLong)
        );
        a.expires_at_ms = u64::MAX;
        assert_eq!(
            validate_approval(&a, &r, Verdict::Ask, 7, NOW),
            Err(ApprovalError::LifetimeTooLong)
        );
    }

    #[test]
    fn a_pass_names_the_whole_request_and_epoch() {
        let p = policy(vec![mode(GovernanceMode::Adaptive)]);
        let r = req(Risk::Low);
        let pass = decide(&p, &r, &admission(), None, &mut UsedApprovals::new(), NOW).unwrap();
        assert_eq!(pass.request(), &r);
        assert_eq!(pass.policy_epoch(), 7);
    }
}
