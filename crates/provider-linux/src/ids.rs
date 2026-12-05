//! Window and app ids on Linux, worked out from what the OS reports. Nothing here calls the
//! OS, so every rule is tested on every OS.

use dewee_desktop_control::{AppId, WindowId};
use dewee_provider_shared::app_id;

/// The id of an X11 window: `<xid>.<owner pid>.<owner start>`. The X server reuses window
/// ids, so the id also names the process owning the window, with its start time: a window
/// that reuses the id of another app's window gets another id, and inherits no grant or
/// constraint made for the first.
pub fn window_id(xid: u32, owner_pid: i32, owner_start_secs: u64) -> Option<WindowId> {
    if owner_pid <= 0 {
        return None;
    }
    WindowId::new(format!("{xid}.{owner_pid}.{owner_start_secs}")).ok()
}

/// The X window id inside a [`window_id`], or `None` when `id` is not one.
pub fn window_xid(id: &WindowId) -> Option<u32> {
    let mut parts = id.as_str().split('.');
    let xid = parts.next()?.parse().ok()?;
    let pid: i32 = parts.next()?.parse().ok()?;
    let _start: u64 = parts.next()?.parse().ok()?;
    (parts.next().is_none() && pid > 0).then_some(xid)
}

/// The owner process and its start time inside a [`window_id`].
pub fn window_owner(id: &WindowId) -> Option<(i32, u64)> {
    window_xid(id)?;
    let mut parts = id.as_str().split('.').skip(1);
    Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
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
///    generated `pid.<pid>.<start>`, valid only while that process lives.
pub fn linux_app_id(
    environ: &[u8],
    exe: Option<&str>,
    pid: i32,
    started_at_secs: impl FnOnce() -> Option<u64>,
) -> Option<AppId> {
    let var = |name: &str| {
        environ.split(|b| *b == 0).find_map(|entry| {
            let entry = std::str::from_utf8(entry).ok()?;
            let (k, v) = entry.split_once('=')?;
            (k == name && !v.is_empty()).then_some(v)
        })
    };
    let launched = || {
        let marked = var("GIO_LAUNCHED_DESKTOP_FILE_PID")?.parse::<i32>().ok()? == pid;
        let file = var("GIO_LAUNCHED_DESKTOP_FILE").filter(|_| marked)?;
        let name = file.rsplit('/').next()?;
        name.strip_suffix(".desktop")
    };
    let name = var("FLATPAK_ID")
        .or_else(launched)
        .or_else(|| exe.filter(|e| !is_runtime(e)));
    app_id(name, pid, started_at_secs)
}

/// True for an executable that runs other programs, so its name does not name one app.
fn is_runtime(exe: &str) -> bool {
    const RUNTIMES: [&str; 22] = [
        "python", "perl", "ruby", "node", "nodejs", "java", "mono", "dotnet", "gjs", "electron",
        "wine", "qemu", "sh", "bash", "dash", "zsh", "fish", "env", "php", "lua", "tclsh", "wish",
    ];
    let base = exe.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.' || c == '-');
    RUNTIMES.contains(&base) || exe.starts_with("wine") || exe.starts_with("qemu-")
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

/// A process's start time in Unix seconds, from `/proc/<pid>/stat` and the boot time
/// (`btime`) in `/proc/stat`. The start time is counted in `USER_HZ` ticks, which the
/// kernel fixes at 100 for user space.
pub fn process_start_secs(pid_stat: &str, proc_stat: &str) -> Option<u64> {
    let btime: u64 = proc_stat
        .lines()
        .find_map(|l| l.strip_prefix("btime "))?
        .trim()
        .parse()
        .ok()?;
    // The command name, in parentheses, may hold spaces and parentheses: fields resume
    // after the last `)`. `starttime` is field 22, the 20th after it.
    let rest = &pid_stat[pid_stat.rfind(')')? + 1..];
    let ticks: u64 = rest.split_whitespace().nth(19)?.parse().ok()?;
    btime.checked_add(ticks / 100)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(vars: &[&str]) -> Vec<u8> {
        vars.join("\0").into_bytes()
    }

    #[test]
    fn a_reused_window_id_of_another_app_is_another_window() {
        let first = window_id(0x0420_0007, 1234, 1_765_000_000).unwrap();
        assert_eq!(first.as_str(), "69206023.1234.1765000000");
        assert_eq!(window_xid(&first), Some(0x0420_0007));
        assert_eq!(window_owner(&first), Some((1234, 1_765_000_000)));
        // The X server hands the same id to a window of another process, or of a later
        // process with the same pid.
        assert_ne!(
            window_id(0x0420_0007, 999, 1_765_000_000),
            Some(first.clone())
        );
        assert_ne!(window_id(0x0420_0007, 1234, 1_765_000_100), Some(first));
        // A window with no identified owner has no id.
        assert_eq!(window_id(7, 0, 1), None);
        for bad in ["7", "7.1", "7.0.1", "7.1.2.3", "x.1.2"] {
            assert_eq!(window_xid(&WindowId::new(bad).unwrap()), None, "{bad}");
            assert_eq!(window_owner(&WindowId::new(bad).unwrap()), None, "{bad}");
        }
    }

    #[test]
    fn an_app_is_named_by_flatpak_id_then_its_own_desktop_entry_then_its_executable() {
        let id = |environ: &[&str], exe: Option<&str>| {
            linux_app_id(&env(environ), exe, 50, || Some(9)).map(|a| a.as_str().to_owned())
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
            assert_eq!(id(&[], Some(exe)).as_deref(), Some("pid.50.9"), "{exe}");
        }
        assert_eq!(id(&[], None).as_deref(), Some("pid.50.9"));
        assert_eq!(linux_app_id(&[], None, 50, || None), None);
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
        let proc_stat = "cpu  1 2 3\nbtime 1765000000\nprocesses 9\n";
        let fields: Vec<String> = (3..=22).map(|n| n.to_string()).collect();
        let mut stat = format!("77 (a ) b (c) {}", fields.join(" "));
        // Field 22, starttime, is 1234 seconds of ticks after boot.
        stat = stat.replacen(" 22", " 123400", 1);
        assert_eq!(process_start_secs(&stat, proc_stat), Some(1_765_001_234));
        assert_eq!(process_start_secs("77 (x) S", proc_stat), None);
        assert_eq!(process_start_secs(&stat, "cpu 1\n"), None);
    }
}
