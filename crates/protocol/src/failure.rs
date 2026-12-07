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
    /// The local stop lane is paused; nothing dispatches until it is resumed and the command
    /// is admitted and checked again.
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
    /// An OS permission is missing: Screen Recording, Accessibility or the portal grant. The person grants it; nothing approves it automatically.
    OsPermissionMissing,
    /// The session is locked or the screen saver is active. The lock screen is never driven.
    ScreenLocked,
    /// A secure input field or password prompt has focus. It is never driven.
    SecureInput,
    /// The compositor or session type has no supported path for the action.
    UnsupportedEnvironment,
    /// The `capture_id` a pointer action names is unknown, expired, or from before a display change.
    CaptureStale,
    /// The person moved the mouse or typed; control paused until they hand it back.
    TakenOver,
    /// Gateway side only: no attached socket for the device.
    DeviceOffline,
    /// The command's args do not hash to the parameters digest of its approval.
    ApprovalMismatch,
    /// Retryable: nothing happened. Another control command is in flight on the
    /// installation, or the Gateway's in-flight cap is reached. Try again later under a new
    /// `command_id`.
    Busy,
    /// The run stopped asking: an observe command, or a control command the broker had not
    /// acknowledged, ended with no effect. An acknowledged control command ends with an
    /// unknown outcome instead.
    Cancelled,
    /// The broker could not make a change to its own durable state, such as recording an
    /// approval as used, so it refused before any effect. Not retryable.
    BrokerStateUnavailable,
    /// Folder access: the path names no entry below the granted folder. Nothing happened.
    PathNotFound,
    /// Folder access: a `files.write` with mode `create` names an entry that exists.
    /// Nothing happened.
    PathExists,
    /// Folder access: the file is larger than the action allows. Nothing happened.
    FileTooLarge,
    /// Folder access: the path names an entry of the wrong kind for the action: a directory
    /// or another kind of entry to read or write, or a file to list. Nothing happened.
    NotAFile,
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
        Self::OsPermissionMissing,
        Self::ScreenLocked,
        Self::SecureInput,
        Self::UnsupportedEnvironment,
        Self::CaptureStale,
        Self::TakenOver,
        Self::DeviceOffline,
        Self::ApprovalMismatch,
        Self::Busy,
        Self::Cancelled,
        Self::BrokerStateUnavailable,
        Self::PathNotFound,
        Self::PathExists,
        Self::FileTooLarge,
        Self::NotAFile,
    ];

    /// The codes that had no effect and may be retried later as they are, under a new
    /// `command_id`. Every other failure is final for its command.
    pub const RETRYABLE: &'static [FailureCode] = &[Self::Busy];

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
            Self::OsPermissionMissing => "os_permission_missing",
            Self::ScreenLocked => "screen_locked",
            Self::SecureInput => "secure_input",
            Self::UnsupportedEnvironment => "unsupported_environment",
            Self::CaptureStale => "capture_stale",
            Self::TakenOver => "taken_over",
            Self::DeviceOffline => "device_offline",
            Self::ApprovalMismatch => "approval_mismatch",
            Self::Busy => "busy",
            Self::Cancelled => "cancelled",
            Self::BrokerStateUnavailable => "broker_state_unavailable",
            Self::PathNotFound => "path_not_found",
            Self::PathExists => "path_exists",
            Self::FileTooLarge => "file_too_large",
            Self::NotAFile => "not_a_file",
        }
    }

    /// True for a code in [`FailureCode::RETRYABLE`].
    pub const fn is_retryable(self) -> bool {
        matches!(self, Self::Busy)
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
                "os_permission_missing",
                "screen_locked",
                "secure_input",
                "unsupported_environment",
                "capture_stale",
                "taken_over",
                "device_offline",
                "approval_mismatch",
                "busy",
                "cancelled",
                "broker_state_unavailable",
                "path_not_found",
                "path_exists",
                "file_too_large",
                "not_a_file",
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

    #[test]
    fn only_busy_is_retryable() {
        let retryable: Vec<_> = FailureCode::ALL
            .iter()
            .copied()
            .filter(|c| c.is_retryable())
            .collect();
        assert_eq!(retryable, FailureCode::RETRYABLE);
    }
}
