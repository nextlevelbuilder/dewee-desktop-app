//! Decisions about what Windows reports that need no OS call, so every OS tests them: what
//! input can reach, whether the input hooks still see what happens, and window ids.

use crate::backend::Desktop;
use dewee_desktop_control::WindowId;

/// How far Windows' last input may lie ahead of the last one the hooks saw, in
/// milliseconds, before the hooks count as gone.
const HOOK_TOLERANCE_MS: i32 = 250;

/// What input can reach, from the name of the desktop that receives input (`None` when it
/// cannot be opened, as during a UAC prompt), whether the session is locked and whether it
/// is the active one (`None` when not told). Anything that cannot be told is not
/// [`Desktop::Normal`].
pub fn desktop_state(
    input_desktop: Option<&str>,
    locked: Option<bool>,
    active: Option<bool>,
) -> Desktop {
    if locked != Some(false) || active != Some(true) {
        return Desktop::Locked;
    }
    match input_desktop {
        Some(name) if name.eq_ignore_ascii_case("Default") => Desktop::Normal,
        Some(name) if name.eq_ignore_ascii_case("Screen-saver") => Desktop::Locked,
        _ => Desktop::Secure,
    }
}

/// True when Windows had input (`last_input`, a tick count from `GetLastInputInfo`) that
/// the low-level hooks did not see (`last_seen`, the tick of the newest event they did).
/// Windows removes a slow hook without telling anyone, and hides elevated windows' input
/// from it. Tick counts wrap, so they are compared by their difference.
pub fn hook_behind(last_input: u32, last_seen: u32) -> bool {
    (last_input.wrapping_sub(last_seen) as i32) > HOOK_TOLERANCE_MS
}

/// The id of a window: its handle, and the process (with its start time, Unix seconds) that
/// owns it, so a handle Windows gives to another window later is another id.
pub fn window_id(handle: u32, pid: i32, started_at_secs: u64) -> Option<WindowId> {
    WindowId::new(format!("{handle}-{pid}-{started_at_secs}")).ok()
}

/// The handle, process and start time a [`window_id`] names.
pub fn parse_window_id(id: &WindowId) -> Option<(u32, i32, u64)> {
    let mut parts = id.as_str().split('-');
    let handle = parts.next()?.parse().ok()?;
    let pid = parts.next()?.parse().ok()?;
    let started = parts.next()?.parse().ok()?;
    parts.next().is_none().then_some((handle, pid, started))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_persons_own_unlocked_active_desktop_is_normal() {
        use Desktop::{Locked, Normal, Secure};
        let cases = [
            (Some("Default"), Some(false), Some(true), Normal),
            (Some("default"), Some(false), Some(true), Normal),
            (Some("Winlogon"), Some(false), Some(true), Secure),
            (None, Some(false), Some(true), Secure),
            (Some("Screen-saver"), Some(false), Some(true), Locked),
            (Some("Default"), Some(true), Some(true), Locked),
            (Some("Default"), None, Some(true), Locked),
            (Some("Default"), Some(false), Some(false), Locked),
            (Some("Default"), Some(false), None, Locked),
        ];
        for (name, locked, active, want) in cases {
            assert_eq!(
                desktop_state(name, locked, active),
                want,
                "{name:?} {locked:?} {active:?}"
            );
        }
    }

    #[test]
    fn the_hooks_are_behind_only_when_newer_input_passed_them_by() {
        assert!(!hook_behind(1_000, 1_000));
        assert!(!hook_behind(1_200, 1_000));
        assert!(hook_behind(2_000, 1_000));
        // The last input reported can be older than the newest event seen.
        assert!(!hook_behind(900, 1_000));
        // Across the wrap of the tick count.
        assert!(hook_behind(500, u32::MAX - 100));
        assert!(!hook_behind(u32::MAX - 100, 500));
    }

    #[test]
    fn a_window_id_names_the_handle_and_its_process() {
        let id = window_id(66_052, 4_100, 1_700_000_000).unwrap();
        assert_eq!(parse_window_id(&id), Some((66_052, 4_100, 1_700_000_000)));
        for bad in ["1", "1-2", "a-2-3", "1-2-3-4"] {
            assert_eq!(parse_window_id(&WindowId::new(bad).unwrap()), None, "{bad}");
        }
    }
}
