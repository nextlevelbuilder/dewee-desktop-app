//! Decisions about what Windows reports that need no OS call, so every OS tests them: what
//! input can reach, whether the input hooks still see what happens, and window ids.

use crate::backend::Desktop;
use dewee_desktop_control::WindowId;
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// How far Windows' last input may lie ahead of the last one the hooks saw, in
/// milliseconds, before the hooks count as gone.
const HOOK_TOLERANCE_MS: i32 = 250;

/// How long the person's input is remembered with the process that was in front.
const ACTIVITY_KEPT: Duration = Duration::from_secs(10);

/// Where the person's input went lately.
#[derive(Debug, Default)]
pub(crate) struct Activity {
    fronts: Vec<(i32, Instant)>,
    mouse: Option<Instant>,
}

impl Activity {
    /// The person used the mouse or keyboard while process `front` was in front; 0 when
    /// none was.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(crate) fn note(&mut self, front: i32, mouse: bool, now: Instant) {
        self.fronts
            .retain(|(pid, at)| *pid != front && now.duration_since(*at) <= ACTIVITY_KEPT);
        if front > 0 {
            self.fronts.push((front, now));
        }
        if mouse {
            self.mouse = Some(now);
        }
    }

    /// The processes that were in front during their input of the last `within`, and
    /// whether they used the mouse in it.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(crate) fn within(&self, within: Duration, now: Instant) -> (Vec<i32>, bool) {
        let lately = |at: Instant| now.duration_since(at) <= within;
        let fronts = self
            .fronts
            .iter()
            .filter(|(_, at)| lately(*at))
            .map(|(pid, _)| *pid)
            .collect();
        (fronts, self.mouse.is_some_and(lately))
    }
}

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

/// The processes of a WebView2 view, the embedded browser of Dewee Desktop and other apps.
const WEBVIEW_PROCESS: &str = "msedgewebview2.exe";

/// For a WebView2 process `pid`, the process that hosts it: the nearest one up its chain of
/// parents that is not a WebView2 process itself. `None` for any other process.
/// `processes` maps each running process to its parent and lower-cased executable name.
pub fn webview_host(processes: &HashMap<i32, (i32, String)>, pid: i32) -> Option<i32> {
    let (mut parent, name) = processes.get(&pid)?;
    if name != WEBVIEW_PROCESS {
        return None;
    }
    // The chain is short (a renderer, its browser process, the app); the bound ends a
    // cycle that reused process ids could form.
    for _ in 0..8 {
        match processes.get(&parent) {
            Some((next, name)) if name == WEBVIEW_PROCESS => parent = *next,
            _ => break,
        }
    }
    Some(parent)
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
    fn a_webview_process_is_hosted_by_the_app_up_its_chain() {
        let processes: HashMap<i32, (i32, String)> = [
            (10, 1, "dewee-desktop.exe"),
            (11, 10, "msedgewebview2.exe"),
            (12, 11, "msedgewebview2.exe"),
            (20, 10, "dewee-device-broker.exe"),
            (21, 20, "notepad.exe"),
            (30, 1, "teams.exe"),
            (31, 30, "msedgewebview2.exe"),
            // The host is gone.
            (40, 99, "msedgewebview2.exe"),
            // Reused ids forming a cycle.
            (50, 51, "msedgewebview2.exe"),
            (51, 50, "msedgewebview2.exe"),
        ]
        .into_iter()
        .map(|(pid, parent, name)| (pid, (parent, name.to_owned())))
        .collect();
        assert_eq!(webview_host(&processes, 11), Some(10));
        assert_eq!(webview_host(&processes, 12), Some(10));
        assert_eq!(webview_host(&processes, 31), Some(30));
        assert_eq!(webview_host(&processes, 40), Some(99));
        assert!(webview_host(&processes, 50).is_some());
        // Not a WebView2 process: also a program the broker started for an agent.
        for pid in [10, 20, 21, 30, 77] {
            assert_eq!(webview_host(&processes, pid), None, "{pid}");
        }
    }

    #[test]
    fn the_persons_input_is_remembered_with_the_window_in_front_for_a_while() {
        let start = Instant::now();
        let at = |s| start + Duration::from_secs(s);
        let mut activity = Activity::default();
        activity.note(10, false, at(0));
        activity.note(20, true, at(4));
        let three = Duration::from_secs(3);
        assert_eq!(activity.within(three, at(5)), (vec![20], true));
        assert_eq!(
            activity.within(Duration::from_secs(6), at(5)),
            (vec![10, 20], true)
        );
        assert_eq!(activity.within(three, at(8)), (vec![], false));
        // Old entries are dropped, and no process in front is no entry.
        activity.note(0, false, at(30));
        assert_eq!(
            activity.within(Duration::from_secs(60), at(30)).0,
            Vec::<i32>::new()
        );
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
