//! The element lanes' run (`DEWEE_SELFTEST_LANES=1`): background element actions on two
//! applications at once through the whole broker, on the classic controls of copies of this
//! program, while the self-test's own window has the keyboard focus and is typed into,
//! standing for the person: the foreground, the focus, the pointer and the clipboard must
//! stay theirs.

use super::common::Report;
use super::revoke::lanes::{self, Apps, HANG};
use super::revoke::Rig;
use super::*;
use dewee_provider_windows::parse_window_id;
use dewee_provider_windows::win::{
    background as fixture, control_text, desktop_sample, post_value, set_foreground_lock_timeout,
};
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};

/// The copies of this program that are the applications A and B, the two with many buttons,
/// and C.
const PROGRAMS: [&str; 5] = [
    "dewee-lanes-a.exe",
    "dewee-lanes-b.exe",
    "dewee-lanes-long-a.exe",
    "dewee-lanes-long-b.exe",
    "dewee-lanes-c.exe",
];
/// The buttons added to each of the long two.
const BUTTONS: usize = 300;
const CLIPBOARD: &str = "dewee selftest: the person's clipboard";

/// One application: a copy of this program showing the background fixture's window.
struct Application {
    child: Child,
    window: u32,
}

impl Application {
    fn start(folder: &std::path::Path, program: &str) -> Result<Self, String> {
        let program = folder.join(program);
        std::fs::create_dir_all(folder)
            .and_then(|()| std::env::current_exe())
            .and_then(|own| std::fs::copy(own, &program))
            .map_err(|e| format!("could not copy the fixture: {e}"))?;
        let mut command = Command::new(program);
        command.env("DEWEE_SELFTEST_FIXTURE", "background");
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|e| format!("the fixture did not start: {e}"))?;
        let mut line = String::new();
        let read = child
            .stdout
            .take()
            .map(|out| BufReader::new(out).read_line(&mut line));
        let window = line
            .trim()
            .strip_prefix("window=")
            .and_then(|n| n.parse().ok());
        match (read, window) {
            (Some(Ok(_)), Some(window)) => Ok(Self { child, window }),
            _ => {
                let _ = child.kill();
                Err(format!("the fixture named no window: {line:?}"))
            }
        }
    }
}

impl Drop for Application {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Fixtures {
    apps: Vec<Application>,
    ids: Vec<String>,
}

impl Apps for Fixtures {
    fn id(&self, n: usize) -> &str {
        &self.ids[n]
    }

    fn button(&self) -> &'static str {
        "Apply"
    }

    fn pressed(&mut self, n: usize) -> Result<u64, String> {
        let status = control_text(self.apps[n].window, fixture::STATUS)
            .ok_or("the fixture did not say what it counted")?;
        status
            .split_whitespace()
            .find_map(|word| word.strip_prefix("clicks="))
            .and_then(|n| n.parse().ok())
            .ok_or_else(|| format!("no count in {status:?}"))
    }

    fn hang(&mut self) -> Result<(), String> {
        let seconds = usize::try_from(HANG.as_secs()).map_err(|e| e.to_string())?;
        post_value(self.apps[0].window, fixture::HANG, seconds);
        Ok(())
    }

    fn field(&self) -> &'static str {
        "Name:"
    }

    fn written(&mut self) -> Result<String, String> {
        control_text(self.apps[4].window, fixture::NAME)
            .ok_or_else(|| "the fixture did not say what its field holds".into())
    }

    fn open_dialog(&mut self) -> Result<(), String> {
        post_value(self.apps[4].window, fixture::ASK, 0);
        Ok(())
    }

    fn stop_hotkey(&mut self) -> Result<(), String> {
        let keys = [CONTROL, ALT, SHIFT, PERIOD];
        let downs = keys.map(|vk| InputEvent::KeyDown {
            vk,
            extended: false,
        });
        let ups = keys.map(|vk| InputEvent::KeyUp {
            vk,
            extended: false,
        });
        for event in downs.iter().chain(ups.iter().rev()) {
            act_as_person(event).map_err(|e| format!("{e:?}"))?;
        }
        Ok(())
    }
}

/// Runs the window of the person on this thread and the checks on another.
pub(super) fn run(person: FixtureWindow) -> ExitCode {
    let done = Arc::new(AtomicBool::new(false));
    let finished = Arc::clone(&done);
    let worker = std::thread::spawn(move || {
        // Let the window show before it is listed.
        std::thread::sleep(Duration::from_millis(1_000));
        let mut report = Report::new("Windows, element lanes through the broker");
        let folder = std::env::temp_dir().join(format!("dewee-lanes-{}", std::process::id()));
        if let Err(e) = scenario(&mut report, person, &folder) {
            report.check("setup", Err(e));
        }
        let _ = std::fs::remove_dir_all(folder);
        report
    });
    let watcher = std::thread::spawn(move || {
        let report = worker.join();
        finished.store(true, Ordering::SeqCst);
        report
    });
    run_until(&done);
    match watcher.join() {
        Ok(Ok(report)) => report.finish(),
        _ => {
            eprintln!("selftest: the worker panicked");
            ExitCode::FAILURE
        }
    }
}

fn scenario(
    report: &mut Report,
    person: FixtureWindow,
    folder: &std::path::Path,
) -> Result<(), String> {
    // The worst case for a background action: any program may take the foreground.
    set_foreground_lock_timeout(0);
    let mut apps = Vec::new();
    for program in PROGRAMS {
        apps.push(Application::start(folder, program)?);
    }
    for long in &apps[2..4] {
        post_value(long.window, fixture::BULK, BUTTONS);
    }
    std::thread::sleep(Duration::from_secs(2));
    let mut system = System::new();
    let mine = system
        .windows()
        .into_iter()
        .find(|w| parse_window_id(&w.id).is_some_and(|(handle, ..)| handle == person.handle()))
        .ok_or("the person's window is not listed")?;
    system
        .raise_window(&mine.id)
        .map_err(|e| format!("the person's window did not come forward: {e:?}"))?;
    let mut apps = Fixtures {
        apps,
        ids: PROGRAMS.iter().map(|p| format!("app:{p}")).collect(),
    };

    // The stop hotkey stays registered for as long as this is held.
    let hotkey = Arc::new(Mutex::new(None));
    let registered = Arc::clone(&hotkey);
    let mut rig = Rig::start("windows", move |setup| {
        let switch = setup.switch.clone();
        let backend = System::new();
        let held = backend
            .register_stop_hotkey(move || lanes::trip(&switch))
            .map_err(|e| e.to_string())?;
        *registered.lock().unwrap_or_else(PoisonError::into_inner) = Some(held);
        // The fixtures are processes this one started; only for them, none counts as
        // Dewee's own.
        Ok(WinProvider::new(backend)
            .own_processes(OwnProcesses::new(&[]))
            .interrupt_on(setup.switch.interrupt_lane()))
    })?;
    report.check("declared concurrency", lanes::declared(&mut rig));

    // The person's pointer rests on their own window, and their clipboard holds something.
    let at = person.text_center().ok_or("no place for the pointer")?;
    act_as_person(&InputEvent::MouseMove { at }).map_err(|e| format!("{e:?}"))?;
    system
        .set_clipboard_text(CLIPBOARD)
        .map_err(|e| format!("{e:?}"))?;
    person.set_text("");
    std::thread::sleep(Duration::from_secs(4));
    let before = desktop_sample();

    let done = Arc::new(AtomicBool::new(false));
    let finished = Arc::clone(&done);
    let typing = std::thread::spawn(move || {
        let mut sent = 0;
        while !finished.load(Ordering::SeqCst) {
            act_as_person(&InputEvent::Unicode { text: "a".into() })
                .map_err(|e| format!("{e:?}"))?;
            sent += 1;
            std::thread::sleep(Duration::from_millis(20));
        }
        Ok::<usize, String>(sent)
    });
    lanes::steps(report, &mut rig, &mut apps);
    // The stop step presses the hotkey over the person's window, so their text is compared
    // before it.
    done.store(true, Ordering::SeqCst);
    let sent = typing.join().map_err(|_| "the typing thread panicked")??;
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut text = person.text();
    while text.len() < sent && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(200));
        text = person.text();
    }
    report.check(
        "the person kept typing",
        if text == "a".repeat(sent) {
            Ok(format!("all {sent} keys arrived in their window"))
        } else {
            Err(format!("{sent} keys sent, the window holds {text:?}"))
        },
    );
    let after = desktop_sample();
    let clipboard = system.clipboard_text().map_err(|e| format!("{e:?}"))?;
    report.check(
        "foreground, focus, pointer and clipboard",
        if before == after && clipboard.as_deref() == Some(CLIPBOARD) {
            Ok("unchanged".into())
        } else {
            Err(format!("before {before:?}, after {after:?}, {clipboard:?}"))
        },
    );
    lanes::dialog(report, &mut rig, &mut apps);
    lanes::stop(report, &mut rig, &mut apps);
    drop(rig);
    drop(hotkey);
    Ok(())
}
