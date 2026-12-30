//! The access indicator: a small native window that says who can use this computer, until
//! when, and has a Stop button, for as long as an agent holds access. Dewee's own window may
//! be hidden, minimised or behind others meanwhile.
//!
//! The supervisor decides what it says, from the broker's own report of its live grants,
//! never from the page. The window is `native_indicator`. The broker runs no command until
//! the host has told it the indicator is on screen, so an indicator that cannot be shown
//! stops the agent rather than leaving the person without one.

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use super::consent::{quoted_agent, Locale, Screen};
use super::view::PausedBy;
use super::wire::ActiveGrant;

/// Whether the person can see the indicator, as far as the system tells.
// Only the windows of macOS, Linux and Windows report it.
#[cfg_attr(
    not(any(target_os = "macos", target_os = "linux", windows)),
    allow(dead_code)
)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Seen {
    Yes,
    /// It is shown, but the system does not say whether another window is over it.
    MayBeCovered,
    No,
}

/// What the indicator's window tells the supervisor.
// Only the windows of macOS, Linux and Windows report it.
#[cfg_attr(
    not(any(target_os = "macos", target_os = "linux", windows)),
    allow(dead_code)
)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    /// The person pressed Stop.
    Stop,
    Seen(Seen),
}

/// A rectangle on screen.
#[cfg_attr(
    not(any(target_os = "macos", target_os = "linux", windows)),
    allow(dead_code)
)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Area {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[cfg_attr(
    not(any(target_os = "macos", target_os = "linux", windows)),
    allow(dead_code)
)]
impl Area {
    fn size(self) -> i64 {
        i64::from(self.width.max(0)) * i64::from(self.height.max(0))
    }

    /// How much of it lies within `others`; what several of them share counts once.
    fn within(self, others: &[Area]) -> i64 {
        let ends = |from: i32, length: i32| (i64::from(from), i64::from(from) + i64::from(length));
        let clip = |(from, to): (i64, i64), (low, high): (i64, i64)| (from.max(low), to.min(high));
        let (across, down) = (ends(self.x, self.width), ends(self.y, self.height));
        let parts: Vec<_> = others
            .iter()
            .map(|o| {
                (
                    clip(ends(o.x, o.width), across),
                    clip(ends(o.y, o.height), down),
                )
            })
            .filter(|(x, y)| x.0 < x.1 && y.0 < y.1)
            .collect();
        let mut edges: Vec<i64> = parts.iter().flat_map(|(x, _)| [x.0, x.1]).collect();
        edges.sort_unstable();
        edges.dedup();
        // Between two edges, the parts there are bands of the same width.
        edges
            .windows(2)
            .map(|e| {
                let mut bands: Vec<_> = parts
                    .iter()
                    .filter(|(x, _)| x.0 <= e[0] && x.1 >= e[1])
                    .map(|(_, y)| *y)
                    .collect();
                bands.sort_unstable();
                let mut reached = i64::MIN;
                let mut height = 0;
                for (from, to) in bands {
                    height += (to - from.max(reached)).max(0);
                    reached = reached.max(to);
                }
                (e[1] - e[0]) * height
            })
            .sum()
    }

    /// Whether `over` hides half of Stop, or more than half of the whole window: a tooltip
    /// at its edge does not take it away from the person.
    // macOS answers this itself (`occlusionState`), so only the X11 and Windows windows ask.
    #[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
    pub fn hidden_by(self, stop: Area, over: &[Area]) -> bool {
        (stop.size() > 0 && stop.within(over) * 2 >= stop.size())
            || self.within(over) * 2 > self.size()
    }

    /// Whether all of it is on `screens`, which may share it.
    pub fn is_on(self, screens: &[Area]) -> bool {
        self.within(screens) == self.size()
    }
}

pub type Events = Arc<dyn Fn(Event) + Send + Sync>;

/// The indicator's window. None of its calls waits for the window.
pub trait Indicator: Send + Sync {
    /// Shows the indicator, or changes its words. It reports on `events` from then on.
    fn show(&self, words: Words, events: Events);
    /// Looks again whether the person can see it, and brings it back if not.
    fn check(&self);
    fn hide(&self);
}

/// Where the access the indicator is about stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Standing {
    /// An agent can use this computer. While paused, `by` is who paused it, when the broker
    /// knows.
    Live { paused: bool, by: Option<PausedBy> },
    /// Stop was pressed and the broker has not said yet that it stopped.
    Stopping,
    /// The same, for longer than a stop takes.
    NotConfirmed,
    /// The broker stopped.
    Stopped,
    /// Dewee is ending the broker, and every grant with it.
    Ending,
    /// The broker has ended, and every grant with it.
    Ended,
}

/// Everything the indicator says.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Words {
    pub title: &'static str,
    /// What the window is about now, in one or two sentences.
    pub line: String,
    /// Smaller text below it; empty when there is none.
    pub note: String,
    /// The Stop button. It is there but cannot be pressed when `can_stop` is false.
    pub stop: &'static str,
    /// The button's full name, for a screen reader.
    pub stop_name: &'static str,
    pub can_stop: bool,
}

/// What `grant` lets its agent do on the virtual screen.
fn virtual_grant_line(grant: &ActiveGrant, now_ms: u64, locale: Locale) -> String {
    let agent = quoted_agent(grant.agent_name.as_deref().unwrap_or_default(), locale);
    let time = local_time(grant.expires_at_ms, now_ms, locale);
    let control = grant.mode.access == "control";
    match (locale, control) {
        (Locale::En, true) => format!("{agent} can use the virtual screen until {time}."),
        (Locale::En, false) => format!("{agent} can see the virtual screen until {time}."),
        (Locale::Vi, true) => format!("{agent} được sử dụng màn hình ảo đến {time}."),
        (Locale::Vi, false) => format!("{agent} được xem màn hình ảo đến {time}."),
    }
}

/// What `grant` lets its agent do, as the page's stop bar says it.
fn grant_line(grant: &ActiveGrant, now_ms: u64, locale: Locale) -> String {
    let agent = quoted_agent(grant.agent_name.as_deref().unwrap_or_default(), locale);
    let time = local_time(grant.expires_at_ms, now_ms, locale);
    let control = grant.mode.access == "control";
    let clipboard =
        !grant.actions.is_empty() && grant.actions.iter().all(|a| a.starts_with("clipboard."));
    let app = grant.resource.starts_with("app:");
    let can = match locale {
        Locale::En if grant.resource.starts_with("folder:") => match control {
            true => "can read and change files in a folder you chose",
            false => "can read files in a folder you chose",
        },
        Locale::Vi if grant.resource.starts_with("folder:") => match control {
            true => "được đọc và thay đổi tệp trong một thư mục bạn chọn",
            false => "được đọc tệp trong một thư mục bạn chọn",
        },
        Locale::En if clipboard => "has access to the clipboard",
        Locale::Vi if clipboard => "được truy cập bộ nhớ tạm",
        Locale::En => match (control, app) {
            (true, false) => "can use this computer",
            (true, true) => "can use one app",
            (false, false) => "can see this computer",
            (false, true) => "can see one app",
        },
        Locale::Vi => match (control, app) {
            (true, false) => "được sử dụng máy tính này",
            (true, true) => "được sử dụng một ứng dụng",
            (false, false) => "được xem máy tính này",
            (false, true) => "được xem một ứng dụng",
        },
    };
    let (n, agents) = (grant.live_grants, grant.live_agents);
    let (until, more) = match locale {
        Locale::En if n <= 1 => ("until", String::new()),
        Locale::Vi if n <= 1 => ("đến", String::new()),
        Locale::En if agents > 1 => (
            "until",
            format!(" {n} permissions are active, held by {agents} agents."),
        ),
        Locale::Vi if agents > 1 => (
            "đến",
            format!(" Đang có {n} quyền còn hiệu lực, thuộc về {agents} agent."),
        ),
        Locale::En => (
            "until",
            format!(" {n} permissions are active for this agent."),
        ),
        Locale::Vi => ("đến", format!(" Agent này đang có {n} quyền còn hiệu lực.")),
    };
    format!("{agent} {can} {until} {time}.{more}")
}

/// The indicator's words about `screen`. `grant` is the broker's strongest live grant, and
/// `stop_keys` the stop shortcut that works from any app.
pub fn words_on(
    screen: Screen,
    standing: Standing,
    grant: Option<&ActiveGrant>,
    now_ms: u64,
    locale: Locale,
    stop_keys: &str,
) -> Words {
    let mut words = words(standing, grant, now_ms, locale, stop_keys);
    if screen == Screen::Virtual {
        words.title = match locale {
            Locale::En => "Agent access to the virtual screen",
            Locale::Vi => "Quyền của agent trên màn hình ảo",
        };
        if let (Standing::Live { .. }, Some(grant)) = (standing, grant) {
            words.line = virtual_grant_line(grant, now_ms, locale);
        }
    }
    words
}

/// The indicator's words about the person's own screen.
pub fn words(
    standing: Standing,
    grant: Option<&ActiveGrant>,
    now_ms: u64,
    locale: Locale,
    stop_keys: &str,
) -> Words {
    let en = locale == Locale::En;
    let pick = |a: &str, b: &str| if en { a.to_owned() } else { b.to_owned() };
    let line = match standing {
        Standing::Live { .. } => grant.map_or_else(
            || {
                pick(
                    "An agent has access to this computer.",
                    "Một agent đang có quyền trên máy tính này.",
                )
            },
            |g| grant_line(g, now_ms, locale),
        ),
        Standing::Stopping => pick("Stopping…", "Đang dừng…"),
        Standing::NotConfirmed => pick(
            "Dewee asked for the stop, but it is not confirmed yet.",
            "Dewee đã yêu cầu dừng nhưng chưa có xác nhận.",
        ),
        Standing::Stopped => pick(
            "Stopped. Nothing runs until you resume in Dewee.",
            "Đã dừng. Không thao tác nào chạy cho đến khi bạn tiếp tục trong Dewee.",
        ),
        Standing::Ending => pick(
            "Ending the agent’s access…",
            "Đang kết thúc quyền của agent…",
        ),
        Standing::Ended => pick(
            "The agent’s access has ended.",
            "Quyền của agent đã kết thúc.",
        ),
    };
    let note = match standing {
        Standing::Live { paused, by } => {
            let keys = match locale {
                Locale::En => format!("Stop from any app: {stop_keys} (default)."),
                Locale::Vi => format!("Dừng từ mọi ứng dụng: {stop_keys} (mặc định)."),
            };
            if paused {
                let why = match by {
                    Some(PausedBy::Person) => pick(
                        "You paused it. No agent can act until you resume.",
                        "Bạn đã tạm dừng. Không agent nào thao tác được cho đến khi bạn tiếp tục.",
                    ),
                    Some(PausedBy::Takeover) => pick(
                        "Paused because you used the mouse or keyboard.",
                        "Đã tạm dừng vì bạn dùng chuột hoặc bàn phím.",
                    ),
                    None => pick(
                        "Paused because you used the mouse or keyboard, or because Dewee couldn’t check for that.",
                        "Đã tạm dừng vì bạn dùng chuột hoặc bàn phím, hoặc vì Dewee không kiểm tra được việc đó.",
                    ),
                };
                format!("{why} {keys}")
            } else {
                keys
            }
        }
        Standing::NotConfirmed => match locale {
            Locale::En => format!("Press {stop_keys} (default), or quit Dewee."),
            Locale::Vi => format!("Hãy bấm {stop_keys} (mặc định) hoặc thoát Dewee."),
        },
        _ => String::new(),
    };
    Words {
        title: if en {
            "Agent access to this computer"
        } else {
            "Quyền của agent trên máy tính này"
        },
        line,
        note,
        stop: if en { "Stop" } else { "Dừng" },
        stop_name: if en {
            "Stop all agent access to this computer"
        } else {
            "Dừng mọi quyền của agent trên máy tính này"
        },
        can_stop: matches!(standing, Standing::Live { .. } | Standing::NotConfirmed),
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

/// `at_ms` on this computer's clock, in 24 hours, with its date when that is not today.
fn local_time(at_ms: u64, now_ms: u64, locale: Locale) -> String {
    match (civil(at_ms), civil(now_ms)) {
        (Some(at), now) => time_text(at, now, locale),
        // No local time to give: the instant itself, which is still true.
        (None, _) => format!("{} (Unix)", at_ms / 1000),
    }
}

/// Year, month, day, hour and minute.
type Civil = (i32, i32, i32, i32, i32);

fn time_text(at: Civil, now: Option<Civil>, locale: Locale) -> String {
    let (year, month, day, hour, minute) = at;
    let clock = format!("{hour:02}:{minute:02}");
    if now.is_some_and(|n| (n.0, n.1, n.2) == (year, month, day)) {
        return clock;
    }
    match locale {
        Locale::En => format!("{clock} on {year}-{month:02}-{day:02}"),
        Locale::Vi => format!("{clock} ngày {day:02}/{month:02}/{year}"),
    }
}

#[cfg(unix)]
fn civil(at_ms: u64) -> Option<Civil> {
    let at = libc::time_t::try_from(at_ms / 1000).ok()?;
    // SAFETY: an all-zero `tm` is a valid value (its zone name is a null pointer), and it is
    // read only after `localtime_r` filled it.
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    // SAFETY: both point to live values of this function, and `localtime_r` keeps neither.
    let filled = unsafe { libc::localtime_r(&at, &mut tm) };
    (!filled.is_null()).then(|| {
        (
            tm.tm_year.saturating_add(1900),
            tm.tm_mon + 1,
            tm.tm_mday,
            tm.tm_hour,
            tm.tm_min,
        )
    })
}

#[cfg(windows)]
fn civil(at_ms: u64) -> Option<Civil> {
    use windows_sys::Win32::Foundation::{FILETIME, SYSTEMTIME};
    use windows_sys::Win32::System::Time::{FileTimeToSystemTime, SystemTimeToTzSpecificLocalTime};

    // A FILETIME counts 100 ns from 1601.
    let ticks = at_ms
        .checked_mul(10_000)?
        .checked_add(116_444_736_000_000_000)?;
    let file = FILETIME {
        dwLowDateTime: ticks as u32,
        dwHighDateTime: (ticks >> 32) as u32,
    };
    // SAFETY: an all-zero SYSTEMTIME is a valid value, read only after it was filled.
    let (mut utc, mut local): (SYSTEMTIME, SYSTEMTIME) = unsafe { std::mem::zeroed() };
    // SAFETY: both point to live values of this function.
    let filled = unsafe {
        FileTimeToSystemTime(&file, &mut utc) != 0
            // A null time zone is the one this computer is set to.
            && SystemTimeToTzSpecificLocalTime(std::ptr::null(), &utc, &mut local) != 0
    };
    filled.then(|| {
        (
            i32::from(local.wYear),
            i32::from(local.wMonth),
            i32::from(local.wDay),
            i32::from(local.wHour),
            i32::from(local.wMinute),
        )
    })
}

/// No broker runs here, so there is never a grant to tell the time of.
#[cfg(not(any(unix, windows)))]
fn civil(_at_ms: u64) -> Option<Civil> {
    None
}

#[cfg(test)]
mod tests {
    use super::super::wire::Mode;
    use super::*;

    const KEYS: &str = "Ctrl+Alt+Super+.";

    fn grant(name: Option<&str>, access: &str, resource: &str, actions: &[&str]) -> ActiveGrant {
        ActiveGrant {
            grant_id: "g-1".into(),
            agent_id: "agent-1".into(),
            agent_name: name.map(str::to_owned),
            mode: Mode {
                access: access.into(),
                presence: "foreground".into(),
            },
            resource: resource.into(),
            actions: actions.iter().map(|a| (*a).to_owned()).collect(),
            expires_at_ms: now_ms(),
            live_grants: 1,
            live_agents: 1,
        }
    }

    fn live(grant: &ActiveGrant, locale: Locale) -> Words {
        let standing = Standing::Live {
            paused: false,
            by: None,
        };
        words(standing, Some(grant), grant.expires_at_ms, locale, KEYS)
    }

    fn area(x: i32, y: i32, width: i32, height: i32) -> Area {
        Area {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn a_tooltip_does_not_hide_it_but_a_popup_over_stop_does() {
        let window = area(100, 100, 400, 100);
        let stop = area(420, 130, 60, 40);
        let hidden = |over: &[Area]| window.hidden_by(stop, over);
        assert!(!hidden(&[]));
        assert!(!hidden(&[area(0, 0, 100, 600)]));
        assert!(!hidden(&[area(110, 90, 150, 60)]));
        assert!(!hidden(&[area(400, 90, 49, 200)]));
        assert!(hidden(&[area(400, 90, 50, 200)]));
        // Small ones that hide it together, and one place hidden twice.
        assert!(hidden(&[area(420, 130, 60, 10), area(420, 150, 60, 10)]));
        assert!(!hidden(&[area(420, 130, 60, 19), area(420, 130, 60, 19)]));
        // The words, with Stop left free.
        assert!(!hidden(&[area(100, 100, 200, 100)]));
        assert!(hidden(&[area(100, 100, 201, 100)]));
        assert!(hidden(&[
            area(100, 100, 150, 100),
            area(200, 100, 110, 100)
        ]));
        assert!(hidden(&[
            area(i32::MIN, i32::MIN, i32::MAX, i32::MAX),
            window
        ]));
    }

    #[test]
    fn a_window_across_two_displays_is_on_screen_and_one_past_the_edge_is_not() {
        let two = [area(0, 0, 1000, 800), area(1000, 0, 1000, 600)];
        assert!(area(0, 700, 400, 100).is_on(&two));
        assert!(area(800, 100, 400, 100).is_on(&two));
        assert!(!area(800, 550, 400, 100).is_on(&two));
        assert!(!area(-1, 100, 400, 100).is_on(&two));
        assert!(!area(3000, 100, 400, 100).is_on(&two));
        assert!(!area(0, 0, 400, 100).is_on(&[]));
    }

    #[test]
    fn says_who_has_which_access_until_when() {
        let cases = [
            (
                "control",
                "desktop:d",
                "screen.capture",
                "can use this computer",
                "được sử dụng máy tính này",
            ),
            (
                "observe",
                "desktop:d",
                "screen.capture",
                "can see this computer",
                "được xem máy tính này",
            ),
            (
                "control",
                "app:x",
                "screen.capture",
                "can use one app",
                "được sử dụng một ứng dụng",
            ),
            (
                "observe",
                "app:x",
                "screen.capture",
                "can see one app",
                "được xem một ứng dụng",
            ),
            (
                "control",
                "desktop:d",
                "clipboard.read",
                "has access to the clipboard",
                "được truy cập bộ nhớ tạm",
            ),
            (
                "control",
                "folder:f",
                "files.read",
                "can read and change files in a folder you chose",
                "được đọc và thay đổi tệp trong một thư mục bạn chọn",
            ),
            (
                "observe",
                "folder:f",
                "files.read",
                "can read files in a folder you chose",
                "được đọc tệp trong một thư mục bạn chọn",
            ),
        ];
        for (access, resource, action, en, vi) in cases {
            let g = grant(Some("Bot"), access, resource, &[action]);
            let time = local_time(g.expires_at_ms, g.expires_at_ms, Locale::En);
            assert_eq!(
                live(&g, Locale::En).line,
                format!("“\u{2068}Bot\u{2069}” {en} until {time}.")
            );
            assert_eq!(
                live(&g, Locale::Vi).line,
                format!("“\u{2068}Bot\u{2069}” {vi} đến {time}.")
            );
        }
    }

    #[test]
    fn counts_the_permissions_it_does_not_describe() {
        let mut g = grant(None, "control", "desktop:d", &["keyboard.type"]);
        g.live_grants = 3;
        let line = live(&g, Locale::En).line;
        assert!(line.starts_with("An agent can use this computer until "));
        assert!(
            line.ends_with(". 3 permissions are active for this agent."),
            "{line}"
        );
        g.live_agents = 2;
        let line = live(&g, Locale::En).line;
        assert!(
            line.ends_with(". 3 permissions are active, held by 2 agents."),
            "{line}"
        );
        let line = live(&g, Locale::Vi).line;
        assert!(
            line.ends_with(". Đang có 3 quyền còn hiệu lực, thuộc về 2 agent."),
            "{line}"
        );
    }

    #[test]
    fn names_the_day_when_access_does_not_end_today() {
        let at = (2026, 12, 24, 0, 5);
        let en = |now| time_text(at, now, Locale::En);
        assert_eq!(en(Some((2026, 12, 24, 23, 0))), "00:05");
        assert_eq!(en(Some((2026, 12, 23, 23, 0))), "00:05 on 2026-12-24");
        assert_eq!(en(None), "00:05 on 2026-12-24");
        assert_eq!(
            time_text(at, Some((2025, 12, 24, 0, 5)), Locale::Vi),
            "00:05 ngày 24/12/2026"
        );
    }

    /// Each word for a stop says only what is known: asked, confirmed, or ended.
    #[test]
    fn never_says_stopped_before_the_broker_did() {
        for locale in [Locale::En, Locale::Vi] {
            let say = |standing| words(standing, None, 0, locale, KEYS);
            let stopped = say(Standing::Stopped);
            for other in [
                Standing::Stopping,
                Standing::NotConfirmed,
                Standing::Ending,
                Standing::Ended,
            ] {
                assert_ne!(say(other).line, stopped.line, "{other:?}");
            }
            assert!(!stopped.can_stop);
            assert!(!say(Standing::Stopping).can_stop);
            // The person can press again, and is told what else to do.
            assert!(say(Standing::NotConfirmed).can_stop);
            assert!(say(Standing::NotConfirmed).note.contains(KEYS));
        }
    }

    #[test]
    fn a_pause_is_not_the_end_of_access() {
        let g = grant(Some("Bot"), "control", "desktop:d", &["keyboard.type"]);
        let say = |by| {
            words(
                Standing::Live { paused: true, by },
                Some(&g),
                0,
                Locale::En,
                KEYS,
            )
        };
        let paused = say(None);
        assert!(paused.line.contains("can use this computer until"));
        assert!(paused
            .note
            .starts_with("Paused because you used the mouse or keyboard, or because"));
        assert!(paused.note.contains(KEYS) && paused.can_stop);
        // A pause the person pressed is not blamed on their mouse or keyboard.
        assert!(say(Some(PausedBy::Person))
            .note
            .starts_with("You paused it."));
        assert!(say(Some(PausedBy::Takeover))
            .note
            .starts_with("Paused because you used the mouse or keyboard. "));
    }
}
