//! What is left down and running when a process holding input is killed, on a copy of this
//! program standing in for the broker: it holds F13 and the middle button, and is killed
//! outright, with and without its guard, and through a job like the one the host puts the
//! broker in, with a process of its own and an app it opened for the person.

use super::*;
use dewee_provider_windows::win::{release_held_on_eof, KillJob};
use dewee_provider_windows::{Backend, MouseButton};
use std::io::{BufRead, BufReader, Write};
use std::os::windows::io::AsRawHandle;
use std::process::{Child, Command, Stdio};

/// The stand-in broker.
const HOLDER: &str = "holder";
/// Its guard.
const GUARD: &str = "guard";
/// A process it started, which belongs in its job.
const SLEEPER: &str = "sleeper";

const MIDDLE_BUTTON: u16 = 0x04;
const APP: &str = "charmap.exe";

/// What the holder is asked to do, after it is in whatever job it is tested in.
struct Ask {
    at: OsPoint,
    guard: bool,
    /// Open an app and start a process of its own, as well as holding.
    start: bool,
}

/// The roles a copy of this program plays.
pub(super) fn fixture(role: &str) -> ExitCode {
    match role {
        HOLDER => match hold() {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                println!("failed: {e}");
                ExitCode::FAILURE
            }
        },
        GUARD => {
            release_held_on_eof();
            ExitCode::SUCCESS
        }
        SLEEPER => {
            std::thread::sleep(Duration::from_secs(60));
            ExitCode::SUCCESS
        }
        other => {
            eprintln!("selftest: no fixture {other:?}");
            ExitCode::FAILURE
        }
    }
}

fn copy_as(role: &str) -> std::io::Result<Command> {
    let mut command = Command::new(std::env::current_exe()?);
    command.env("DEWEE_SELFTEST_FIXTURE", role);
    Ok(command)
}

/// Reads what to do, presses F13 and the middle button, says so, and waits to be killed.
fn hold() -> Result<(), String> {
    let mut line = String::new();
    std::io::stdin()
        .read_line(&mut line)
        .map_err(|e| e.to_string())?;
    let mut words = line.split_ascii_whitespace();
    let mut number = || -> Result<f64, String> {
        words
            .next()
            .and_then(|w| w.parse().ok())
            .ok_or_else(|| format!("not an instruction: {line:?}"))
    };
    let at = OsPoint {
        x: number()?,
        y: number()?,
    };
    let (guard, start) = (number()? == 1.0, number()? == 1.0);
    let mut system = System::new();
    if guard {
        let program = std::env::current_exe().map_err(|e| e.to_string())?;
        system
            .guard_held_input(move || {
                let mut command = Command::new(&program);
                command.env("DEWEE_SELFTEST_FIXTURE", GUARD);
                command
            })
            .map_err(|e| format!("no guard: {e}"))?;
    }
    system
        .send(&InputEvent::KeyDown {
            vk: F13,
            extended: false,
        })
        .map_err(|e| format!("{e:?}"))?;
    system
        .send(&InputEvent::MouseDown {
            button: MouseButton::Middle,
            at,
        })
        .map_err(|e| format!("{e:?}"))?;
    let mut sleeper = 0;
    if start {
        let app = AppId::new(APP).map_err(|e| format!("{e:?}"))?;
        system.open_app(&app).map_err(|e| format!("{e:?}"))?;
        sleeper = copy_as(SLEEPER)
            .map_err(|e| e.to_string())?
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?
            .id();
    }
    println!("held {sleeper}");
    std::thread::sleep(Duration::from_secs(60));
    // Not reached in a run: the test kills this process. Nothing is released on the way.
    std::process::exit(2);
}

/// A holder, started and told what to do, after `before` had it.
fn start(
    ask: &Ask,
    before: impl FnOnce(&Child) -> Result<(), String>,
) -> Result<(Child, u32), String> {
    let mut child = copy_as(HOLDER)
        .map_err(|e| e.to_string())?
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|e| format!("the holder did not start: {e}"))?;
    let told = before(&child).and_then(|()| {
        let Ask { at, guard, start } = ask;
        let stdin = child.stdin.as_mut().ok_or("no input")?;
        writeln!(
            stdin,
            "{} {} {} {}",
            at.x,
            at.y,
            u8::from(*guard),
            u8::from(*start)
        )
        .map_err(|e| e.to_string())
    });
    let said = told.and_then(|()| {
        let mut line = String::new();
        let out = child.stdout.take().ok_or("no output")?;
        BufReader::new(out)
            .read_line(&mut line)
            .map_err(|e| e.to_string())?;
        line.trim()
            .strip_prefix("held ")
            .and_then(|n| n.parse().ok())
            .ok_or_else(|| format!("the holder said {line:?}"))
    });
    match said {
        Ok(sleeper) => Ok((child, sleeper)),
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            release_as_person(ask.at);
            Err(e)
        }
    }
}

fn both_down() -> bool {
    key_is_down(F13) && key_is_down(MIDDLE_BUTTON)
}

fn both_up() -> bool {
    !key_is_down(F13) && !key_is_down(MIDDLE_BUTTON)
}

/// Releases what a holder left, so that it does not decide the steps that follow.
fn release_as_person(at: OsPoint) {
    let _ = act_as_person(&InputEvent::MouseDown {
        button: MouseButton::Middle,
        at,
    });
    let _ = act_as_person(&InputEvent::MouseUp {
        button: MouseButton::Middle,
    });
    let _ = act_as_person(&InputEvent::KeyUp {
        vk: F13,
        extended: false,
    });
}

/// Milliseconds from `from` until both are up, or `None` after five seconds.
fn released_after(from: Instant) -> Option<u128> {
    while from.elapsed() < Duration::from_secs(5) {
        if both_up() {
            return Some(from.elapsed().as_millis());
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    None
}

/// The control: Windows itself releases nothing a killed process held, so the steps after
/// this one show the guard's work.
fn killed_without_a_guard(at: OsPoint) -> Step {
    let ask = Ask {
        at,
        guard: false,
        start: false,
    };
    let (mut holder, _) = start(&ask, |_| Ok(()))?;
    let held = both_down();
    let _ = holder.kill();
    let _ = holder.wait();
    std::thread::sleep(Duration::from_secs(1));
    let still = both_down();
    release_as_person(at);
    check(
        held && still,
        "F13 and the middle button stayed down a second after the process was killed",
        format!("held {held}, still down after the kill {still}"),
    )
}

fn killed_with_a_guard(at: OsPoint) -> Step {
    let ask = Ask {
        at,
        guard: true,
        start: false,
    };
    let (mut holder, _) = start(&ask, |_| Ok(()))?;
    let held = both_down();
    let from = Instant::now();
    let _ = holder.kill();
    let released = released_after(from);
    let _ = holder.wait();
    if released.is_none() {
        release_as_person(at);
    }
    check(
        held && released.is_some(),
        format!(
            "the guard released F13 and the middle button {} ms after the process was killed",
            released.unwrap_or_default()
        ),
        format!("held {held}, released {released:?}"),
    )
}

/// Whether `tasklist` shows the process.
fn running(pid: u32) -> bool {
    Command::new("tasklist")
        .args(["/NH", "/FO", "CSV", "/FI", &format!("PID eq {pid}")])
        .output()
        .map_or(true, |out| {
            String::from_utf8_lossy(&out.stdout).contains(&format!("\"{pid}\""))
        })
}

fn app_windows(system: &System) -> HashSet<u32> {
    system
        .windows()
        .into_iter()
        .filter(|w| w.app.as_str() == APP)
        .filter_map(|w| w.id.as_str().split('-').next()?.parse().ok())
        .collect()
}

/// The job ends the holder and what it started; the app it opened for the person stays, and
/// the guard, outside the job, releases what it held.
fn killed_through_its_job(at: OsPoint) -> Step {
    let system = System::new();
    let before = app_windows(&system);
    let ask = Ask {
        at,
        guard: true,
        start: true,
    };
    let mut job = None;
    let (mut holder, sleeper) = start(&ask, |child| {
        job = Some(KillJob::around(child.as_raw_handle()).map_err(|e| e.to_string())?);
        Ok(())
    })?;
    let job = job.ok_or("no job")?;
    let new_windows =
        || -> Vec<u32> { app_windows(&system).difference(&before).copied().collect() };
    eventually(|| !new_windows().is_empty());
    let opened = new_windows();
    let held = both_down();
    let sleeping = running(sleeper);
    let from = Instant::now();
    let ended = job.end().map_err(|e| e.to_string());
    let released = released_after(from);
    let _ = holder.wait();
    let gone = eventually(|| !running(sleeper));
    // Long enough for a closing window to leave the list.
    std::thread::sleep(Duration::from_secs(1));
    let kept = new_windows();
    for window in &kept {
        close_window(*window);
    }
    if released.is_none() {
        release_as_person(at);
    }
    ended?;
    check(
        held && released.is_some() && sleeping && gone && !opened.is_empty() && kept == opened,
        format!(
            "ending the job ended the process and the one it started, the guard released F13 \
             and the middle button {} ms later, and the app it opened ({APP}) stayed",
            released.unwrap_or_default()
        ),
        format!(
            "held {held}, released {released:?}; its process ran {sleeping} and ended {gone}; \
             app windows opened {opened:?}, left after {kept:?}"
        ),
    )
}

/// Runs the steps, on the fixture window's pad so the button lands on nothing else.
pub(super) fn run(fixture: FixtureWindow, record: &mut dyn FnMut(&'static str, Step)) {
    let Some(at) = fixture.pad_center() else {
        record("kill path", Err("no pad".into()));
        return;
    };
    record(
        "kill without a guard holds input",
        killed_without_a_guard(at),
    );
    record("kill releases held input", killed_with_a_guard(at));
    record("kill through the job", killed_through_its_job(at));
}
