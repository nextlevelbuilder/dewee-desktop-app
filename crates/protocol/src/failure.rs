//! Stable failure codes.

use serde::{Deserialize, Serialize};
use std::fmt;

/// PROPOSAL: a stable, typed reason a command did not run or did not succeed.
///
/// The wire form is the snake_case name ([`FailureCode::as_str`]). Codes are only ever
/// added; an existing code never changes meaning or name, and a reader treats a code it
/// does not know as a failure, never as success.
///
/// Every code except [`FailureCode::ProviderFailed`] is raised before any side effect,
/// so the command is known to have done nothing. A provider failure is a definite,
/// reported failure, not an uncertain outcome: uncertainty is
/// [`crate::OutcomeUnknown`], never a failure code.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureCode {
    /// The message's protocol version is not one this side speaks.
    UnsupportedVersion,
    /// The message is malformed, too large, or fails validation.
    InvalidCommand,
    /// An earlier command on the same resource has an unreconciled unknown outcome.
    ReconcileFirst,
    /// The Computer Use capability is off (flag, kill switch or tenant narrowing).
    CapabilityOff,
    /// The local stop lane is stopped; nothing more dispatches in this session.
    Stopped,
    /// The local stop lane is paused; nothing dispatches until resumed with fresh authority.
    Paused,
    /// No grant with this id is held.
    GrantUnknown,
    /// The grant was revoked.
    GrantRevoked,
    /// The grant has expired.
    GrantExpired,
    /// The grant or command belongs to another tenant.
    WrongTenant,
    /// The grant or command belongs to another principal.
    WrongPrincipal,
    /// The grant was issued for another device.
    WrongDevice,
    /// The grant was issued to another agent.
    WrongAgent,
    /// The grant was issued for another session.
    WrongSession,
    /// The grant does not cover the requested mode.
    WrongMode,
    /// The grant does not cover the requested resource.
    WrongResource,
    /// The grant does not list the requested action.
    ActionNotGranted,
    /// The policy epoch is not the current one.
    StalePolicyEpoch,
    /// The lease generation is not the current one (the lease was fenced).
    StaleGeneration,
    /// Policy denies the action.
    PolicyDenied,
    /// Policy requires a trusted approval that is missing or no longer valid.
    ApprovalRequired,
    /// The command's deadline passed before it could run.
    DeadlineExceeded,
    /// The target is gone, locked or protected.
    TargetUnavailable,
    /// The provider attempted the action and reported failure.
    ProviderFailed,
    /// An OS permission the provider needs (for example Screen Recording or Accessibility) is not granted. The person grants it; nothing approves it automatically.
    PermissionMissing,
    /// The session is locked or not the active console session. The lock screen is never driven.
    ScreenLocked,
    /// Secure input, a permission prompt or another protected surface is in front. It is never driven.
    SecureInput,
    /// The display server or compositor offers no supported, consented path for this action.
    UnsupportedCompositor,
    /// The provider on this device does not support the action.
    UnsupportedAction,
    /// The person used the mouse or keyboard, so the session paused and needs fresh authority to resume.
    TakenOver,
}

impl FailureCode {
    /// Every code, in declaration order.
    pub const ALL: &'static [FailureCode] = &[
        Self::UnsupportedVersion,
        Self::InvalidCommand,
        Self::ReconcileFirst,
        Self::CapabilityOff,
        Self::Stopped,
        Self::Paused,
        Self::GrantUnknown,
        Self::GrantRevoked,
        Self::GrantExpired,
        Self::WrongTenant,
        Self::WrongPrincipal,
        Self::WrongDevice,
        Self::WrongAgent,
        Self::WrongSession,
        Self::WrongMode,
        Self::WrongResource,
        Self::ActionNotGranted,
        Self::StalePolicyEpoch,
        Self::StaleGeneration,
        Self::PolicyDenied,
        Self::ApprovalRequired,
        Self::DeadlineExceeded,
        Self::TargetUnavailable,
        Self::ProviderFailed,
        Self::PermissionMissing,
        Self::ScreenLocked,
        Self::SecureInput,
        Self::UnsupportedCompositor,
        Self::UnsupportedAction,
        Self::TakenOver,
    ];

    /// The wire name.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UnsupportedVersion => "unsupported_version",
            Self::InvalidCommand => "invalid_command",
            Self::ReconcileFirst => "reconcile_first",
            Self::CapabilityOff => "capability_off",
            Self::Stopped => "stopped",
            Self::Paused => "paused",
            Self::GrantUnknown => "grant_unknown",
            Self::GrantRevoked => "grant_revoked",
            Self::GrantExpired => "grant_expired",
            Self::WrongTenant => "wrong_tenant",
            Self::WrongPrincipal => "wrong_principal",
            Self::WrongDevice => "wrong_device",
            Self::WrongAgent => "wrong_agent",
            Self::WrongSession => "wrong_session",
            Self::WrongMode => "wrong_mode",
            Self::WrongResource => "wrong_resource",
            Self::ActionNotGranted => "action_not_granted",
            Self::StalePolicyEpoch => "stale_policy_epoch",
            Self::StaleGeneration => "stale_generation",
            Self::PolicyDenied => "policy_denied",
            Self::ApprovalRequired => "approval_required",
            Self::DeadlineExceeded => "deadline_exceeded",
            Self::TargetUnavailable => "target_unavailable",
            Self::ProviderFailed => "provider_failed",
            Self::PermissionMissing => "permission_missing",
            Self::ScreenLocked => "screen_locked",
            Self::SecureInput => "secure_input",
            Self::UnsupportedCompositor => "unsupported_compositor",
            Self::UnsupportedAction => "unsupported_action",
            Self::TakenOver => "taken_over",
        }
    }

    /// True when the provider may have started the action. Only
    /// [`FailureCode::ProviderFailed`]; every other code is raised before any effect.
    pub const fn effect_attempted(self) -> bool {
        matches!(self, Self::ProviderFailed)
    }
}

impl fmt::Display for FailureCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The wire names are a contract: this list changes only by appending.
    #[test]
    fn wire_names_are_pinned() {
        let names: Vec<&str> = FailureCode::ALL.iter().map(|c| c.as_str()).collect();
        assert_eq!(
            names,
            [
                "unsupported_version",
                "invalid_command",
                "reconcile_first",
                "capability_off",
                "stopped",
                "paused",
                "grant_unknown",
                "grant_revoked",
                "grant_expired",
                "wrong_tenant",
                "wrong_principal",
                "wrong_device",
                "wrong_agent",
                "wrong_session",
                "wrong_mode",
                "wrong_resource",
                "action_not_granted",
                "stale_policy_epoch",
                "stale_generation",
                "policy_denied",
                "approval_required",
                "deadline_exceeded",
                "target_unavailable",
                "provider_failed",
                "permission_missing",
                "screen_locked",
                "secure_input",
                "unsupported_compositor",
                "unsupported_action",
                "taken_over",
            ]
        );
    }

    #[test]
    fn serde_uses_the_wire_names() {
        for code in FailureCode::ALL {
            let json = serde_json::to_string(code).unwrap();
            assert_eq!(json, format!("\"{}\"", code.as_str()));
            assert_eq!(serde_json::from_str::<FailureCode>(&json).unwrap(), *code);
        }
        assert!(serde_json::from_str::<FailureCode>("\"made_up\"").is_err());
    }

    #[test]
    fn only_provider_failure_may_have_attempted_an_effect() {
        let attempted: Vec<_> = FailureCode::ALL
            .iter()
            .filter(|c| c.effect_attempted())
            .collect();
        assert_eq!(attempted, [&FailureCode::ProviderFailed]);
    }
}
