//! The full parse of a desktop command: the envelope, the action table and the mode check.

use crate::action::{AppId, DesktopAction, DisplayId, WindowId};
use dewee_device_protocol::{
    parse_command, Access, CommandEnvelope, FailureCode, ParsedCommand, Presence, ResourceRef,
    TargetId,
};

/// Checks a parsed envelope against the action table and its mode, with the contract's
/// codes, in the contract's order:
///
/// - a resource other than `desktop:<device_id>` or `app:<app id>` (including a desktop
///   of another device), a `target_id` other than `screen`, `display:<id>` or
///   `window:<id>`, or any presence but foreground (only element actions run in the
///   background, see [`crate::check_elements_command`]) is `invalid_command`;
/// - an unknown action is `invalid_command`;
/// - a control action under observe access is `wrong_mode`;
/// - bad arguments (including a pointer action without `capture_id`), or arguments naming
///   another display or window than `target_id`, are `invalid_command`.
///
/// An observe action under control access passes here: a control grant also covers the
/// observe actions it lists, and the grant check decides.
///
/// Run it before [`ReceiptLedger::issue`], as [`parse_desktop_command`] does, so a command
/// the action table refuses is reported with its own code and never takes a receipt.
///
/// [`ReceiptLedger::issue`]: dewee_device_protocol::ReceiptLedger::issue
pub fn check_command(cmd: &CommandEnvelope) -> Result<DesktopAction, FailureCode> {
    let invalid = Err(FailureCode::InvalidCommand);
    if !resource_names_this_device(&cmd.resource, cmd.device_id.as_str())
        || !is_target(&cmd.target_id)
        || cmd.mode.presence != Presence::Foreground
    {
        return invalid;
    }
    match DesktopAction::access_of(cmd.action.as_str()) {
        None => return invalid,
        Some(Access::Control) if cmd.mode.access != Access::Control => {
            return Err(FailureCode::WrongMode)
        }
        Some(_) => {}
    }
    let action =
        DesktopAction::parse(&cmd.action, &cmd.args).map_err(|_| FailureCode::InvalidCommand)?;
    if !action.target_matches(&cmd.target_id) {
        return invalid;
    }
    Ok(action)
}

/// True for `desktop:<device_id>` naming `device_id` itself, or `app:<app id>`.
pub(crate) fn resource_names_this_device(resource: &ResourceRef, device_id: &str) -> bool {
    // Both forms name their id in the same alphabet as an app id (no `:`).
    let r = resource.as_str();
    match r.strip_prefix("desktop:") {
        Some(device) => device == device_id && AppId::new(device).is_ok(),
        None => r
            .strip_prefix("app:")
            .is_some_and(|app| AppId::new(app).is_ok()),
    }
}

pub(crate) fn is_target(target: &TargetId) -> bool {
    let t = target.as_str();
    t == "screen"
        || t.strip_prefix("display:")
            .is_some_and(|d| DisplayId::new(d).is_ok())
        || t.strip_prefix("window:")
            .is_some_and(|w| WindowId::new(w).is_ok())
}

/// Parses a command from the wire and checks it with [`check_command`]. Envelope refusals
/// keep their own codes (`unsupported_version`, `invalid_command`).
pub fn parse_desktop_command(bytes: &[u8]) -> Result<(ParsedCommand, DesktopAction), FailureCode> {
    let cmd = parse_command(bytes).map_err(|e| e.code)?;
    let action = check_command(&cmd)?;
    Ok((cmd, action))
}
