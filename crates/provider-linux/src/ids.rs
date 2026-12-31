//! Window and app ids on Linux, worked out from what the OS reports. Nothing here calls the
//! OS, so every rule is tested on every OS.

use crate::names::{is_runtime, script_name};
use dewee_desktop_control::{AppId, WindowId};
use dewee_provider_shared::app_id;

/// How many hex digits of the boot id name a boot in ids.
const BOOT_TAG_LEN: usize = 12;

/// The tag naming this boot in ids: the first 12 hex digits of the kernel's random boot id
/// (`/proc/sys/kernel/random/boot_id`), lower case. Pids and start times repeat across
/// boots, so every id that names a process also names the boot, and no grant or consent
/// made in an earlier boot matches. `None` when `boot_id` is not a boot id.
pub fn boot_tag(boot_id: &str) -> Option<String> {
    let hex: String = boot_id.trim().chars().filter(|c| *c != '-').collect();
    let valid = hex.len() == 32 && hex.chars().all(|c| c.is_ascii_hexdigit());
    valid.then(|| hex[..BOOT_TAG_LEN].to_ascii_lowercase())
}

fn is_boot_tag(tag: &str) -> bool {
    tag.len() == BOOT_TAG_LEN
        && tag
            .chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
}

/// The process owning a window, as its id names it: pid, start time and boot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcessKey<'a> {
    /// The process id.
    pub pid: i32,
    /// Its start, in clock ticks since boot.
    pub start: u64,
    /// The boot it runs in, from [`boot_tag`].
    pub boot: &'a str,
}

/// The id of an X11 window: `<xid>.<owner pid>.<owner start>.<boot>`. The X server reuses
/// window ids, so the id also names the process owning the window, with its start time
/// and the boot ([`boot_tag`]): a window that reuses the id of another app's window, in
/// this boot or a later one, gets another id, and inherits no grant or constraint made for
/// the first.
pub fn window_id(xid: u32, owner_pid: i32, owner_start: u64, boot: &str) -> Option<WindowId> {
    if owner_pid <= 0 || !is_boot_tag(boot) {
        return None;
    }
    WindowId::new(format!("{xid}.{owner_pid}.{owner_start}.{boot}")).ok()
}

fn window_parts(id: &WindowId) -> Option<(u32, ProcessKey<'_>)> {
    let mut parts = id.as_str().split('.');
    let xid = parts.next()?.parse().ok()?;
    let pid: i32 = parts.next()?.parse().ok()?;
    let start: u64 = parts.next()?.parse().ok()?;
    let boot = parts.next()?;
    let valid = parts.next().is_none() && pid > 0 && is_boot_tag(boot);
    valid.then_some((xid, ProcessKey { pid, start, boot }))
}

/// The X window id inside a [`window_id`], or `None` when `id` is not one.
pub fn window_xid(id: &WindowId) -> Option<u32> {
    window_parts(id).map(|(xid, _)| xid)
}

/// The owner process inside a [`window_id`].
pub fn window_owner(id: &WindowId) -> Option<ProcessKey<'_>> {
    window_parts(id).map(|(_, owner)| owner)
}

fn env_var<'a>(environ: &'a [u8], name: &str) -> Option<&'a str> {
    environ.split(|b| *b == 0).find_map(|entry| {
        let entry = std::str::from_utf8(entry).ok()?;
        let (k, v) = entry.split_once('=')?;
        (k == name && !v.is_empty()).then_some(v)
    })
}

/// The desktop entry the launcher marked this very process with.
fn launched_entry(environ: &[u8], pid: i32) -> Option<&str> {
    let marked = env_var(environ, "GIO_LAUNCHED_DESKTOP_FILE_PID")?
        .parse::<i32>()
        .ok()?
        == pid;
    let file = env_var(environ, "GIO_LAUNCHED_DESKTOP_FILE").filter(|_| marked)?;
    file.rsplit('/').next()?.strip_suffix(".desktop")
}

/// Every name a process gives its app, whichever of them its id was made from: its Flatpak
/// id, the desktop entry it was launched from, and its executable, or the script when that
/// is an interpreter. `cmdline` is NUL separated, as `/proc/<pid>/cmdline`.
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub(crate) fn process_names(
    environ: &[u8],
    exe: Option<&str>,
    cmdline: &[u8],
    pid: i32,
) -> Vec<String> {
    let program = exe.and_then(|exe| {
        if !is_runtime(exe) {
            return Some(exe);
        }
        let args = cmdline
            .split(|b| *b == 0)
            .skip(1)
            .filter_map(|a| std::str::from_utf8(a).ok());
        script_name(args)
    });
    [
        env_var(environ, "FLATPAK_ID"),
        launched_entry(environ, pid),
        program,
    ]
    .into_iter()
    .flatten()
    .map(str::to_owned)
    .collect()
}

/// The id of the app a process runs, from its environment (`/proc/<pid>/environ`, NUL
/// separated) and executable name, as the contract names Linux apps:
///
/// 1. its Flatpak app id (`FLATPAK_ID`);
/// 2. the desktop entry it was launched from (`GIO_LAUNCHED_DESKTOP_FILE`), only when the
///    launcher marked this very process (`GIO_LAUNCHED_DESKTOP_FILE_PID`), as children
///    inherit the variable;
/// 3. its executable's name, unless it is an interpreter or runtime, which names every app
///    it runs;
/// 4. otherwise, or when the name is not a valid app id or starts with `pid.`, the
///    generated `pid.<pid>.<start>.<boot>`, valid only while that process lives (`start`
///    from [`process_start_ticks`], `boot` from [`boot_tag`]).
pub fn linux_app_id(
    environ: &[u8],
    exe: Option<&str>,
    pid: i32,
    start: impl FnOnce() -> Option<u64>,
    boot: &str,
) -> Option<AppId> {
    let name = env_var(environ, "FLATPAK_ID")
        .or_else(|| launched_entry(environ, pid))
        .or_else(|| exe.filter(|e| !is_runtime(e)));
    // The shared rule decides whether the name is usable; with no start time it makes no
    // generated id, which on Linux also names the boot.
    if let Some(named) = name.and_then(|n| app_id(Some(n), pid, || None)) {
        return Some(named);
    }
    if pid <= 0 || !is_boot_tag(boot) {
        return None;
    }
    AppId::new(format!("pid.{pid}.{}.{boot}", start()?)).ok()
}

/// True when the machine a window names (`WM_CLIENT_MACHINE`) is this one, `local`: the
/// same name, ignoring case, or one the other's short name when only one is qualified.
pub fn same_host(local: &str, claimed: &str) -> bool {
    let (local, claimed) = (local.trim(), claimed.trim());
    if local.is_empty() || claimed.is_empty() {
        return false;
    }
    let short = |h: &str| h.split('.').next().unwrap_or(h).to_ascii_lowercase();
    local.eq_ignore_ascii_case(claimed)
        || (local.contains('.') != claimed.contains('.') && short(local) == short(claimed))
}

/// A process's start time as the kernel records it, in clock ticks since boot: field 22
/// (`starttime`) of `/proc/<pid>/stat`, unconverted, so two processes that reuse a pid
/// differ even within one second.
pub fn process_start_ticks(pid_stat: &str) -> Option<u64> {
    // The command name, in parentheses, may hold spaces and parentheses: fields resume
    // after the last `)`. `starttime` is field 22, the 20th after it.
    let rest = &pid_stat[pid_stat.rfind(')')? + 1..];
    rest.split_whitespace().nth(19)?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(vars: &[&str]) -> Vec<u8> {
        vars.join("\0").into_bytes()
    }

    const BOOT: &str = "3f0c9a5e71b2";
    const LATER_BOOT: &str = "9d41e07c2a55";

    #[test]
    fn a_process_gives_every_name_of_its_app() {
        let marked = env(&[
            "GIO_LAUNCHED_DESKTOP_FILE=/usr/share/applications/org.example.Tool.desktop",
            "GIO_LAUNCHED_DESKTOP_FILE_PID=7",
        ]);
        let cmdline = b"/usr/bin/python3\0-u\0/usr/bin/example-tool\0";
        assert_eq!(
            process_names(&marked, Some("python3.12"), cmdline, 7),
            ["org.example.Tool", "example-tool"]
        );
        // A child inherits the variables; only the marked process is that entry's.
        assert_eq!(
            process_names(&marked, Some("gedit"), b"gedit\0", 8),
            ["gedit"]
        );
        assert_eq!(
            process_names(&env(&["FLATPAK_ID=org.gimp.GIMP"]), Some("gimp"), b"", 8),
            ["org.gimp.GIMP", "gimp"]
        );
    }

    #[test]
    fn a_reused_window_id_of_another_app_is_another_window() {
        let first = window_id(0x0420_0007, 1234, 1_765_000_000, BOOT).unwrap();
        assert_eq!(first.as_str(), "69206023.1234.1765000000.3f0c9a5e71b2");
        assert_eq!(window_xid(&first), Some(0x0420_0007));
        let owner = ProcessKey {
            pid: 1234,
            start: 1_765_000_000,
            boot: BOOT,
        };
        assert_eq!(window_owner(&first), Some(owner));
        // The X server hands the same id to a window of another process, or of a later
        // process with the same pid.
        assert_ne!(
            window_id(0x0420_0007, 999, 1_765_000_000, BOOT),
            Some(first.clone())
        );
        assert_ne!(
            window_id(0x0420_0007, 1234, 1_765_000_100, BOOT),
            Some(first)
        );
        // A window with no identified owner, or no known boot, has no id.
        assert_eq!(window_id(7, 0, 1, BOOT), None);
        assert_eq!(window_id(7, 1, 1, ""), None);
        assert_eq!(window_id(7, 1, 1, "3F0C9A5E71B2"), None);
        for bad in [
            "7",
            "7.1",
            "7.0.1",
            "7.1.2",
            "7.1.2.3",
            "7.0.2.3f0c9a5e71b2",
            "7.1.2.3f0c9a5e71b2.1",
            "x.1.2.3f0c9a5e71b2",
        ] {
            assert_eq!(window_xid(&WindowId::new(bad).unwrap()), None, "{bad}");
            assert_eq!(window_owner(&WindowId::new(bad).unwrap()), None, "{bad}");
        }
    }

    #[test]
    fn ids_from_an_earlier_boot_never_match_the_same_process_numbers_now() {
        assert_eq!(
            boot_tag("3F0C9A5E-71B2-4c3d-8e9f-0123456789ab\n").as_deref(),
            Some(BOOT)
        );
        assert_eq!(boot_tag(""), None);
        assert_eq!(boot_tag("3f0c9a5e-71b2"), None);
        assert_eq!(boot_tag("zz0c9a5e-71b2-4c3d-8e9f-0123456789ab"), None);
        // The same window number, pid and start time in a later boot.
        assert_ne!(
            window_id(7, 1234, 99, BOOT),
            window_id(7, 1234, 99, LATER_BOOT)
        );
        let earlier = window_id(7, 1234, 99, BOOT).unwrap();
        let now = window_id(7, 1234, 99, LATER_BOOT).unwrap();
        assert_ne!(window_owner(&earlier), window_owner(&now));
        // A generated app id names the boot too.
        let app = |boot| linux_app_id(&[], Some("python3"), 50, || Some(9), boot);
        assert_ne!(app(BOOT), app(LATER_BOOT));
        assert_eq!(app("not-a-boot"), None);
        // A named app is the same app in every boot.
        let named = |boot| linux_app_id(&[], Some("gedit"), 50, || Some(9), boot);
        assert_eq!(named(BOOT), named(LATER_BOOT));
    }

    #[test]
    fn an_app_is_named_by_flatpak_id_then_its_own_desktop_entry_then_its_executable() {
        let id = |environ: &[&str], exe: Option<&str>| {
            linux_app_id(&env(environ), exe, 50, || Some(9), BOOT).map(|a| a.as_str().to_owned())
        };
        assert_eq!(
            id(
                &["FLATPAK_ID=org.gnome.Calculator"],
                Some("gnome-calculator")
            )
            .as_deref(),
            Some("org.gnome.Calculator")
        );
        let entry = "GIO_LAUNCHED_DESKTOP_FILE=/usr/share/applications/org.gnome.Nautilus.desktop";
        assert_eq!(
            id(
                &[entry, "GIO_LAUNCHED_DESKTOP_FILE_PID=50"],
                Some("nautilus")
            )
            .as_deref(),
            Some("org.gnome.Nautilus")
        );
        // A child that inherited the launcher's variables is named by its executable.
        assert_eq!(
            id(&[entry, "GIO_LAUNCHED_DESKTOP_FILE_PID=49"], Some("gedit")).as_deref(),
            Some("gedit")
        );
        // An interpreter or runtime names no app; an id that could pass for a generated
        // one, or an invalid one, is replaced by the generated id.
        for exe in [
            "python3.12",
            "java",
            "bash",
            "wine64-preloader",
            "pid.1.2",
            "my app",
        ] {
            assert_eq!(
                id(&[], Some(exe)).as_deref(),
                Some("pid.50.9.3f0c9a5e71b2"),
                "{exe}"
            );
        }
        assert_eq!(id(&[], None).as_deref(), Some("pid.50.9.3f0c9a5e71b2"));
        assert_eq!(linux_app_id(&[], None, 50, || None, BOOT), None);
    }

    #[test]
    fn a_window_s_machine_is_this_one_only_by_name() {
        assert!(same_host("box", "box"));
        assert!(same_host("Box", "box.lan"));
        assert!(same_host("box.lan", "box"));
        assert!(!same_host("box", "other"));
        assert!(!same_host("box.lan", "box.example.org"));
        assert!(!same_host("box", ""));
        assert!(!same_host("", "box"));
    }

    #[test]
    fn a_process_start_time_survives_spaces_and_parentheses_in_its_name() {
        let fields: Vec<String> = (3..=22).map(|n| n.to_string()).collect();
        let mut stat = format!("77 (a ) b (c) {}", fields.join(" "));
        // Field 22, starttime, in ticks since boot.
        stat = stat.replacen(" 22", " 123401", 1);
        assert_eq!(process_start_ticks(&stat), Some(123_401));
        assert_eq!(process_start_ticks("77 (x) S"), None);
        assert_eq!(process_start_ticks("77 (x"), None);
    }
}
