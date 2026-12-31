//! Which app a process runs, read from `/proc`: the same answer for a window's owner and for
//! a connection on the accessibility bus, so a grant for an app reaches both or neither.

use crate::accessibility::Process;
use crate::ids::{boot_tag, linux_app_id, process_start_ticks};

/// This boot's tag.
pub(crate) fn boot() -> Option<String> {
    std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
        .ok()
        .and_then(|b| boot_tag(&b))
}

/// The process `pid` of the boot `boot`, when it can be identified.
pub(crate) fn identify(pid: i32, boot: &str) -> Option<Process> {
    let read = |file: &str| std::fs::read_to_string(format!("/proc/{pid}/{file}")).ok();
    let stat = read("stat")?;
    let start = process_start_ticks(&stat)?;
    // The command name, in parentheses, may hold spaces: fields resume after the last `)`,
    // with the state and then the parent.
    let parent = stat[stat.rfind(')')? + 1..]
        .split_whitespace()
        .nth(1)?
        .parse()
        .ok()?;
    let environ = std::fs::read(format!("/proc/{pid}/environ")).unwrap_or_default();
    let exe = std::fs::read_link(format!("/proc/{pid}/exe"))
        .ok()
        .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
        .or_else(|| read("comm").map(|c| c.trim().to_owned()));
    let app = linux_app_id(&environ, exe.as_deref(), pid, || Some(start), boot)?;
    Some(Process { start, app, parent })
}

/// What the capability declaration says of the system: the distribution's version and the
/// kernel release.
pub(crate) fn system() -> (Option<String>, Option<String>) {
    let version = std::fs::read_to_string("/etc/os-release")
        .ok()
        .and_then(|release| {
            release.lines().find_map(|line| {
                let value = line.strip_prefix("VERSION_ID=")?;
                Some(value.trim_matches('"').to_owned())
            })
        });
    let build = std::fs::read_to_string("/proc/sys/kernel/osrelease")
        .ok()
        .map(|b| b.trim().to_owned());
    (version, build)
}
