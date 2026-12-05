//! The control session: the only path from a command to a provider.

use crate::action::{combine_risk, ActionError, DesktopAction};
use crate::provider::{ActionOutput, DesktopProvider, ProviderError};
use dewee_device_broker::{
    decide, execute_guarded, Approval, AuthorityContext, Grant, GrantStore, LaneTicket, Policy,
    PolicyRequest, Risk, StopLane,
};
use dewee_device_protocol::{Access, CommandEnvelope, FailureCode, Presence};

/// PROPOSAL: the three conditions that must all hold before any provider is used. The
/// host derives each from its own sources, never from the WebView or a command:
///
/// - `staging_build`: this is a beta build compiled against a non-production issuer;
/// - `server_switch_on`: the server's capability read for the open workspace reports
///   `computer_use` as `on` (unread, failed or offline counts as off);
/// - `device_consent`: the person gave consent on this device, in the trusted native UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Enablement {
    /// Beta build against a non-production issuer.
    pub staging_build: bool,
    /// `computer_use` reported `on` by the server for the open workspace.
    pub server_switch_on: bool,
    /// Consent given on this device.
    pub device_consent: bool,
}

impl Enablement {
    /// True only when all three hold. Use it for [`AuthorityContext::capability_enabled`].
    pub fn allows(&self) -> bool {
        self.staging_build && self.server_switch_on && self.device_consent
    }
}

/// The stop lanes a command runs under: the device-wide lane, always, plus any session,
/// agent or resource lanes.
#[derive(Debug, Clone, Copy)]
pub struct Lanes<'a> {
    /// The device-wide lane and the ticket the command was admitted with.
    pub device: (&'a StopLane, LaneTicket),
    /// Narrower lanes.
    pub scoped: &'a [(&'a StopLane, LaneTicket)],
}

/// Everything the broker knows about one command at the moment it runs. Build it then,
/// never at dispatch time.
pub struct Request<'a> {
    /// The command.
    pub cmd: &'a CommandEnvelope,
    /// Authority from the broker's own sources, built now.
    pub ctx: &'a AuthorityContext,
    /// Grants.
    pub store: &'a GrantStore,
    /// The effective policy the Gateway sent.
    pub policy: &'a Policy,
    /// A trusted human approval for this exact request, if any.
    pub approval: Option<&'a Approval>,
    /// The Gateway's verified risk classification for this request.
    pub gateway_risk: Risk,
    /// Digest of the exact parameters an approval binds to.
    pub params_digest: String,
    /// True when an approved session grant covers this exact resource and action.
    pub within_session_grant: bool,
}

/// Why a command did not complete.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunError {
    /// Refused before any effect.
    Refused(FailureCode),
    /// The provider started the action and failed, so part of it may have happened.
    /// Report `outcome_unknown` and observe again; never retry it blindly.
    OutcomeUnknown,
}

impl From<FailureCode> for RunError {
    fn from(code: FailureCode) -> Self {
        Self::Refused(code)
    }
}

impl From<ActionError> for RunError {
    fn from(_: ActionError) -> Self {
        Self::Refused(FailureCode::InvalidCommand)
    }
}

fn is_clipboard_name(name: &str) -> bool {
    name.starts_with("clipboard.")
}

/// Clipboard access needs a grant of its own: a grant that mixes clipboard actions with
/// anything else is refused for every action.
fn grant_mixes_clipboard(grant: &Grant) -> bool {
    let clip = grant
        .actions
        .iter()
        .filter(|a| is_clipboard_name(a.as_str()))
        .count();
    clip > 0 && clip < grant.actions.len()
}

/// PROPOSAL: one control session over one provider.
///
/// [`ControlSession::run`] is the only way to reach the provider. In order, it checks:
/// enablement; the action table; that the command's mode matches the action (control
/// needs a foreground grant, mode B); that the provider supports the action; local
/// policy with the stricter of the Gateway's risk and the local floor; takeover; the
/// provider's preflight (permissions, lock screen, secure input); and then, immediately
/// before the effect, the stop lanes and the full grant recheck. Held input is released
/// on every stop, pause, takeover and uncertain failure, and when the session is dropped.
pub struct ControlSession<P: DesktopProvider> {
    pub(crate) provider: P,
    enablement: Enablement,
    /// Clock time of the last input effect this session made.
    last_input_ms: Option<u64>,
}

impl<P: DesktopProvider> ControlSession<P> {
    /// A session over `provider` under `enablement`.
    pub fn new(provider: P, enablement: Enablement) -> Self {
        Self {
            provider,
            enablement,
            last_input_ms: None,
        }
    }

    /// The provider, for capability discovery.
    pub fn provider(&self) -> &P {
        &self.provider
    }

    /// Updates enablement, for example when the server switch or consent changes. Turning
    /// any condition off releases held input at once.
    pub fn set_enablement(&mut self, enablement: Enablement) {
        self.enablement = enablement;
        if !enablement.allows() {
            self.provider.release_all();
        }
    }

    /// Releases held input. The host calls it on every stop, pause and revoke, in
    /// addition to the lanes refusing further dispatch.
    pub fn halt(&mut self) {
        self.provider.release_all();
    }

    /// Runs one command.
    pub fn run(&mut self, lanes: Lanes<'_>, req: Request<'_>) -> Result<ActionOutput, RunError> {
        let result = self.run_inner(lanes, &req);
        if matches!(
            result,
            Err(RunError::OutcomeUnknown)
                | Err(RunError::Refused(
                    FailureCode::Stopped | FailureCode::Paused | FailureCode::TakenOver
                ))
        ) {
            self.provider.release_all();
        }
        result
    }

    fn run_inner(&mut self, lanes: Lanes<'_>, req: &Request<'_>) -> Result<ActionOutput, RunError> {
        if !self.enablement.allows() || !req.ctx.capability_enabled {
            return Err(FailureCode::CapabilityOff.into());
        }
        let action = DesktopAction::parse(&req.cmd.action, &req.cmd.args)?;
        let mode = req.cmd.mode;
        if mode.access != action.access() {
            return Err(FailureCode::WrongMode.into());
        }
        // Background control (mode A) is not implemented; it never escalates to B.
        if action.access() == Access::Control && mode.presence != Presence::Foreground {
            return Err(FailureCode::WrongMode.into());
        }
        if !self.provider.info().actions.contains(&action.name()) {
            return Err(FailureCode::UnsupportedAction.into());
        }
        let policy_req = PolicyRequest {
            workspace: req.cmd.tenant_id.clone(),
            agent: req.cmd.agent_id.clone(),
            device: req.cmd.device_id.clone(),
            resource: req.cmd.resource.clone(),
            action: req.cmd.action.clone(),
            risk: combine_risk(req.gateway_risk, action.risk_floor()),
            params_digest: req.params_digest.clone(),
            within_session_grant: req.within_session_grant,
        };
        decide(req.policy, &policy_req, req.approval, req.ctx.now_ms)?;
        if action.uses_input() {
            self.check_takeover(lanes, req.ctx.now_ms)?;
        }
        self.provider.preflight(&action).map_err(refusal)?;

        let provider = &mut self.provider;
        let outcome = execute_guarded(
            lanes.device,
            lanes.scoped,
            req.store,
            req.cmd,
            req.ctx,
            |grant| {
                if grant_mixes_clipboard(grant) {
                    return Err(RunError::Refused(FailureCode::ActionNotGranted));
                }
                provider.perform(&action).map_err(|e| {
                    if e.effect_possible() {
                        RunError::OutcomeUnknown
                    } else {
                        refusal(e)
                    }
                })
            },
        )?;
        let output = outcome?;
        if action.uses_input() {
            self.last_input_ms = Some(req.ctx.now_ms);
        }
        Ok(output)
    }

    /// Pauses the device lane when the person used the mouse or keyboard after this
    /// session's last input. Resuming is a trusted local action with fresh authority.
    fn check_takeover(&mut self, lanes: Lanes<'_>, now_ms: u64) -> Result<(), RunError> {
        let (Some(last), Some(idle)) = (self.last_input_ms, self.provider.ms_since_human_input())
        else {
            return Ok(());
        };
        let human_at = now_ms.saturating_sub(idle);
        if human_at > last {
            lanes.device.0.pause();
            return Err(FailureCode::TakenOver.into());
        }
        Ok(())
    }
}

fn refusal(e: ProviderError) -> RunError {
    RunError::Refused(e.code())
}

impl<P: DesktopProvider> Drop for ControlSession<P> {
    fn drop(&mut self) {
        self.provider.release_all();
    }
}
