//! The full parse of a desktop command: the envelope, the action table and the mode check.

use crate::action::DesktopAction;
use dewee_device_protocol::{parse_command, Access, CommandEnvelope, FailureCode, Presence};

/// Checks a parsed envelope against the action table and its mode, with the contract's
/// codes:
///
/// - an unknown action, bad arguments (including a pointer action without `capture_id`),
///   or arguments naming another display or window than `target_id` are
///   `invalid_command`;
/// - a control action under observe access, or under any presence but foreground (the
///   only one version 1 issues), is `wrong_mode`.
///
/// An observe action under control access passes here: a control grant also covers the
/// observe actions it lists, and the grant check decides.
///
/// Run it before [`ReceiptLedger::issue`], as [`parse_desktop_command`] does, so a command
/// the action table refuses is reported with its own code and never takes a receipt.
///
/// [`ReceiptLedger::issue`]: dewee_device_protocol::ReceiptLedger::issue
pub fn check_command(cmd: &CommandEnvelope) -> Result<DesktopAction, FailureCode> {
    let action =
        DesktopAction::parse(&cmd.action, &cmd.args).map_err(|_| FailureCode::InvalidCommand)?;
    if action.access() == Access::Control
        && (cmd.mode.access != Access::Control || cmd.mode.presence != Presence::Foreground)
    {
        return Err(FailureCode::WrongMode);
    }
    if !action.target_matches(&cmd.target_id) {
        return Err(FailureCode::InvalidCommand);
    }
    Ok(action)
}

/// Parses a command from the wire and checks it with [`check_command`]. Envelope refusals
/// keep their own codes (`unsupported_version`, `invalid_command`).
pub fn parse_desktop_command(
    bytes: &[u8],
) -> Result<(CommandEnvelope, DesktopAction), FailureCode> {
    let cmd = parse_command(bytes).map_err(|e| e.code)?;
    let action = check_command(&cmd)?;
    Ok((cmd, action))
}
