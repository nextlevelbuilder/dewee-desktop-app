//! The guard process for held input: how the broker starts and tells it, and what it runs.
//! See [`crate::guard`] for why it is there and what a line says.

use super::{input, next_own_tag};
use std::io::{self, Write};
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, Stdio};
use windows::Win32::Foundation::ERROR_ACCESS_DENIED;
use windows::Win32::System::Threading::{
    CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW,
};

type Factory = Box<dyn Fn() -> Command + Send>;

/// A running guard.
pub(super) struct Guard {
    command: Factory,
    child: Option<Child>,
}

/// Starts it outside the broker's job: ending that job, which ends the broker, must leave
/// the guard to release what the broker held. A job that does not let it leave keeps it.
fn spawn(command: &Factory) -> io::Result<Child> {
    let flags = (CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP).0;
    let start = |flags: u32| {
        command()
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(flags)
            .spawn()
    };
    match start(flags | CREATE_BREAKAWAY_FROM_JOB.0) {
        Err(e) if e.raw_os_error() == i32::try_from(ERROR_ACCESS_DENIED.0).ok() => start(flags),
        started => started,
    }
}

impl Guard {
    pub(super) fn start(command: Factory) -> io::Result<Self> {
        let child = Some(spawn(&command)?);
        Ok(Self { command, child })
    }

    fn write(&mut self, line: &str) -> bool {
        let Some(stdin) = self.child.as_mut().and_then(|c| c.stdin.as_mut()) else {
            return false;
        };
        // One write, so the guard never reads half of what was meant.
        stdin.write_all(format!("{line}\n").as_bytes()).is_ok()
    }

    /// Tells the guard what is held now, starting another when this one has ended.
    pub(super) fn tell(&mut self, line: &str) {
        if !self.write(line) {
            self.child = spawn(&self.command).ok();
            if !self.write(line) {
                eprintln!("dewee-device-broker: the held input guard is not running");
            }
        }
    }
}

/// What the guard process runs: reads what the broker holds until its input ends, then
/// releases it.
pub fn release_held_on_eof() {
    let events = crate::guard::releases_at_end(io::stdin().lock());
    let tag = next_own_tag();
    for event in events {
        // Best effort: one failure must not keep the rest held.
        let _ = input::send(&event, tag);
    }
}
