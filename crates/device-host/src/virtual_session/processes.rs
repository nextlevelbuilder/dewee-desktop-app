//! Finding and ending the processes of a virtual session, through `/proc`: those that carry
//! its marker (in their environment or, for the broker, whose environment is closed, among
//! their arguments) and, for the keeper, its own descendants. Only this user's processes are
//! looked at.

use std::collections::HashMap;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::time::{Duration, Instant};

use rustix::process::{Pid, Signal, WaitOptions};

use super::{is_marker, MARKER_VAR};

/// How long the session's processes have to end before they are killed, and how long a
/// kill is waited for. Together under the host's three seconds for the broker to end.
const TERM_WITHIN: Duration = Duration::from_millis(800);
const KILL_WITHIN: Duration = Duration::from_millis(400);

/// One process, as `/proc` shows it.
struct Proc {
    pid: i32,
    parent: i32,
    zombie: bool,
}

/// The processes of this user.
fn processes() -> Vec<Proc> {
    let uid = rustix::process::getuid().as_raw();
    fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let pid: i32 = entry.file_name().to_str()?.parse().ok()?;
            if entry.metadata().ok()?.uid() != uid {
                return None;
            }
            let stat = fs::read_to_string(entry.path().join("stat")).ok()?;
            // The name, in parentheses, may hold anything; the state and parent follow it.
            let mut rest = stat.get(stat.rfind(')')? + 1..)?.split_whitespace();
            let zombie = rest.next()? == "Z";
            let parent = rest.next()?.parse().ok()?;
            Some(Proc {
                pid,
                parent,
                zombie,
            })
        })
        .collect()
}

/// The ids above `pid` in `parents`, nearest first.
fn ancestors(parents: &HashMap<i32, i32>, mut pid: i32) -> Vec<i32> {
    let mut above = Vec::new();
    while let Some(parent) = parents.get(&pid).copied() {
        // A process id read twice (reused while reading) must not loop.
        if parent <= 1 || above.contains(&parent) {
            break;
        }
        above.push(parent);
        pid = parent;
    }
    above
}

/// The running processes of the session `marker`: those that carry it and, for the keeper,
/// every descendant of `root`, which covers one that cleared its environment. Never this
/// process or one above it.
fn members(marker: &str, root: Option<i32>) -> Vec<i32> {
    let all = processes();
    let parents: HashMap<i32, i32> = all.iter().map(|p| (p.pid, p.parent)).collect();
    let me = i32::try_from(std::process::id()).unwrap_or(0);
    let mine = ancestors(&parents, me);
    let tag = format!("{MARKER_VAR}={marker}").into_bytes();
    let carries = |pid: i32, file: &str| {
        fs::read(format!("/proc/{pid}/{file}"))
            .is_ok_and(|values| values.split(|b| *b == 0).any(|v| v == tag))
    };
    all.iter()
        .filter(|p| !p.zombie && p.pid != me && !mine.contains(&p.pid))
        .filter(|p| {
            root.is_some_and(|r| ancestors(&parents, p.pid).contains(&r))
                || carries(p.pid, "environ")
                || carries(p.pid, "cmdline")
        })
        .map(|p| p.pid)
        .collect()
}

fn signal(pids: &[i32], signal: Signal) {
    for pid in pids.iter().filter_map(|p| Pid::from_raw(*p)) {
        // Already gone is fine.
        let _ = rustix::process::kill_process(pid, signal);
    }
}

/// Waits up to `within` for the session to have no process left.
fn wait_empty(marker: &str, root: Option<i32>, within: Duration) -> Vec<i32> {
    let end = Instant::now() + within;
    loop {
        let left = members(marker, root);
        if left.is_empty() || Instant::now() >= end {
            return left;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

/// Ends every process of the session.
pub fn sweep(marker: &str, root: Option<i32>) {
    signal(&members(marker, root), Signal::TERM);
    let left = wait_empty(marker, root, TERM_WITHIN);
    if !left.is_empty() {
        signal(&left, Signal::KILL);
        let left = wait_empty(marker, root, KILL_WITHIN);
        if !left.is_empty() {
            signal(&left, Signal::KILL);
        }
    }
}

/// Ends the session of this process, when it is in one. The virtual broker calls it as it
/// ends.
pub fn sweep_own() {
    if let Ok(marker) = std::env::var(MARKER_VAR) {
        if is_marker(&marker) {
            sweep(&marker, None);
        }
    }
}

/// Reaps ended processes that were left to the keeper, other than those it waits for itself.
pub(super) fn reap_adopted(own: &[u32]) {
    let me = i32::try_from(std::process::id()).unwrap_or(0);
    for p in processes() {
        if p.zombie && p.parent == me && !own.iter().any(|o| i32::try_from(*o) == Ok(p.pid)) {
            let _ = rustix::process::waitpid(Pid::from_raw(p.pid), WaitOptions::NOHANG);
        }
    }
}
