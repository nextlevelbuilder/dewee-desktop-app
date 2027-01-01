//! The element lanes' run of the macOS self-test (`DEWEE_SELFTEST_LANES=1`): background
//! element actions on two applications at once through the whole broker, on AppKit windows
//! of child processes, while a further child's window has the keyboard focus and is typed
//! into, standing for the person. It needs the Accessibility permission.
//!
//! macOS offers no lanes as it ships: a stop with two at work took more than 250 ms at the
//! 95th percentile on a hosted runner. This run asks for two, and CI does not run it.

use super::elements::{self, look, type_as_the_person, PRESS_ME};
use super::{press_stop, run_until, Fixture, HotkeySlot, Log, Session, Tap};
use crate::common::Report;
use crate::revoke::lanes::{self, Apps, HANG};
use crate::revoke::Rig;
use dewee_desktop_control::AppId;
use dewee_device_host::broker::StopSwitch;
use dewee_provider_macos::mac::{StopHotkey, System};
use dewee_provider_macos::{Backend, MacProvider, OwnProcesses};
use objc2::MainThreadMarker;
use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy, NSPasteboard};
use objc2_core_foundation::CGPoint;
use objc2_core_graphics::CGWarpMouseCursorPosition;
use serde_json::json;
use std::collections::BTreeMap;
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const CLIPBOARD: &str = "dewee selftest: the person's clipboard";

/// Where the stop hotkey finds the running broker's switch.
type SwitchSlot = Arc<Mutex<Option<StopSwitch>>>;

/// A, B, the two with many buttons and C, and the applications their windows run as.
struct Fixtures {
    apps: [Fixture; 5],
    ids: [String; 5],
    /// Every lane's calls into the OS.
    log: Arc<Mutex<Log>>,
}

impl Apps for Fixtures {
    fn id(&self, n: usize) -> &str {
        &self.ids[n]
    }

    fn button(&self) -> &'static str {
        "Press me"
    }

    fn pressed(&mut self, n: usize) -> Result<u64, String> {
        let state = self.apps[n].ask(json!({ "cmd": "state" }))?;
        Ok(state["presses"][PRESS_ME.to_string()].as_u64().unwrap_or(0))
    }

    fn hang(&mut self) -> Result<(), String> {
        self.apps[0]
            .ask(json!({ "cmd": "hang", "seconds": HANG.as_secs() }))
            .map(|_| ())
    }

    fn field(&self) -> &'static str {
        "Name field"
    }

    fn written(&mut self) -> Result<String, String> {
        let state = self.apps[4].ask(json!({ "cmd": "state" }))?;
        state["name"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| format!("no field in {state}"))
    }

    fn open_dialog(&mut self) -> Result<(), String> {
        self.apps[4].ask(json!({ "cmd": "sheet" })).map(|_| ())
    }

    fn stop_hotkey(&mut self) -> Result<(), String> {
        press_stop()
    }

    fn calls_after(&mut self, at: Instant) -> String {
        let Ok(log) = self.log.lock() else {
            return String::new();
        };
        let mut late: Vec<_> = log.calls.iter().filter(|call| call.end > at).collect();
        late.sort_by_key(|call| std::cmp::Reverse(call.end));
        let mut out = String::new();
        for call in late.into_iter().take(4) {
            let began = call.start.saturating_duration_since(at).as_secs_f64() * 1e3
                - at.saturating_duration_since(call.start).as_secs_f64() * 1e3;
            let ended = call.end.saturating_duration_since(at).as_secs_f64() * 1e3;
            out.push_str(&format!("; {} {began:.1} to {ended:.1}", call.name));
        }
        out
    }
}

/// Holds the main thread for the stop hotkey while the run is on a worker thread.
pub(crate) fn run(main: MainThreadMarker) -> ExitCode {
    let app = NSApplication::sharedApplication(main);
    app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
    app.finishLaunching();
    let slot: SwitchSlot = Arc::default();
    let pressed = Arc::clone(&slot);
    let hotkey = match StopHotkey::register(main, move || {
        if let Some(switch) = pressed.lock().ok().and_then(|slot| slot.clone()) {
            lanes::trip(&switch);
        }
    }) {
        Ok(h) => h,
        Err(e) => {
            eprintln!("parity: {e}");
            return ExitCode::FAILURE;
        }
    };
    let worker = std::thread::spawn(move || {
        let mut report = Report::new("macOS, element lanes through the broker");
        if let Err(e) = scenario(&mut report, slot) {
            report.check("setup", Err(e));
        }
        report
    });
    run_until(main, || worker.is_finished());
    drop(hotkey);
    match worker.join() {
        Ok(report) => report.finish(),
        Err(_) => {
            eprintln!("parity: the worker panicked");
            ExitCode::FAILURE
        }
    }
}

/// The application the window `id` of a fixture runs as.
fn app_of(system: &System, id: &str) -> Result<AppId, String> {
    system
        .window_app(id)
        .ok_or_else(|| format!("window {id} is not listed"))
}

fn scenario(report: &mut Report, slot: SwitchSlot) -> Result<(), String> {
    let mut apps = Vec::new();
    for _ in 0..5 {
        apps.push(Fixture::start(elements::ROLE)?);
    }
    for big in &mut apps[2..4] {
        big.ask(json!({ "cmd": "bulk" }))?;
    }
    // Started last, so it comes to the front.
    let mut person = Fixture::start("text")?;
    std::thread::sleep(Duration::from_secs(2));
    Session::open(&HotkeySlot::default())?.focus(&person.window)?;

    let system = System::new().map_err(|e| e.to_string())?;
    let mut ids = Vec::new();
    for fixture in &apps {
        ids.push(format!("app:{}", app_of(&system, &fixture.window)?));
    }
    let theirs = app_of(&system, &person.window)?;
    let mine = system
        .windows()
        .into_iter()
        .find(|w| w.id.as_str() == person.window)
        .ok_or("the person's window is not listed")?;
    let mut watched = vec![theirs];
    for id in &ids {
        watched.push(AppId::new(id.trim_start_matches("app:")).map_err(|e| format!("{e:?}"))?);
    }
    // Every lane's calls into the OS, so that a slow stop can be traced to one.
    let log = Arc::new(Mutex::new(Log::default()));
    let mut apps = Fixtures {
        log: Arc::clone(&log),
        apps: apps
            .try_into()
            .map_err(|_| "five fixtures were not started")?,
        ids: ids.try_into().map_err(|_| "five ids were not read")?,
    };

    let switch = Arc::clone(&slot);
    let calls = Arc::clone(&log);
    let mut rig = Rig::start("macos", move |setup| {
        if let Ok(mut slot) = switch.lock() {
            *slot = Some(setup.switch.clone());
        }
        let system = System::new().map_err(|e| e.to_string())?;
        // The fixtures are processes this one started; only for them, none counts as
        // Dewee's own.
        let tap = Tap { inner: system, log };
        Ok(MacProvider::new(tap)
            .element_lane_count(2)
            .own_processes(OwnProcesses::new(&[]))
            .interrupt_on(setup.switch.interrupt_lane()))
    })?;
    report.check("declared concurrency", lanes::declared(&mut rig));

    // The person's pointer rests on their own window, and their clipboard holds something.
    let middle = CGPoint::new(
        (mine.bounds.x + i64::from(mine.bounds.width) / 2) as f64,
        (mine.bounds.y + i64::from(mine.bounds.height) / 2) as f64,
    );
    CGWarpMouseCursorPosition(middle);
    let board = NSPasteboard::generalPasteboard();
    board.clearContents();
    // SAFETY: an immutable AppKit string constant, initialised when AppKit loads.
    let kind = unsafe { objc2_app_kit::NSPasteboardTypeString };
    board.setString_forType(&objc2_foundation::NSString::from_str(CLIPBOARD), kind);
    person.ask(json!({ "cmd": "clear" }))?;
    std::thread::sleep(Duration::from_secs(3));
    let before = look(&system, &watched);

    let done = Arc::new(AtomicBool::new(false));
    let finished = Arc::clone(&done);
    let typing = std::thread::spawn(move || {
        let mut sent = 0;
        while !finished.load(Ordering::SeqCst) {
            type_as_the_person("a")?;
            sent += 1;
        }
        Ok::<usize, String>(sent)
    });
    lanes::steps(report, &mut rig, &mut apps);
    // Stopped by the hotkey, which types over the person's window: their text is compared
    // first.
    done.store(true, Ordering::SeqCst);
    let sent = typing.join().map_err(|_| "the typing thread panicked")??;
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut text = person.text()?;
    while text.len() < sent && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(200));
        text = person.text()?;
    }
    report.check(
        "the person kept typing",
        if text == "a".repeat(sent) {
            Ok(format!("all {sent} keys arrived in their window"))
        } else {
            Err(format!("{sent} keys sent, the window holds {text:?}"))
        },
    );
    let after = look(&system, &watched);
    let clipboard = board.stringForType(kind).map(|s| s.to_string());
    report.check(
        "focus, frontmost application, pointer, clipboard and window order",
        if before == after && clipboard.as_deref() == Some(CLIPBOARD) {
            Ok("unchanged".into())
        } else {
            Err(format!("before {before:?}, after {after:?}, {clipboard:?}"))
        },
    );
    lanes::dialog(report, &mut rig, &mut apps);
    lanes::stop(report, &mut rig, &mut apps);
    slowest_calls(&calls);
    Ok(())
}

/// Prints the OS calls that took longest: a stop waits for the ones in flight.
fn slowest_calls(log: &Mutex<Log>) {
    let Ok(log) = log.lock() else { return };
    // Name to the count, the count over 50 ms and the longest.
    let mut by_name = BTreeMap::<&str, (usize, usize, Duration)>::new();
    for call in &log.calls {
        let took = call.end.saturating_duration_since(call.start);
        let entry = by_name.entry(call.name).or_default();
        entry.0 += 1;
        entry.1 += usize::from(took > Duration::from_millis(50));
        entry.2 = entry.2.max(took);
    }
    let mut by_longest: Vec<_> = by_name.into_iter().collect();
    by_longest.sort_by_key(|(_, (.., longest))| std::cmp::Reverse(*longest));
    for (name, (count, slow, longest)) in by_longest.into_iter().take(8) {
        eprintln!(
            "parity: call {name}: {count} made, {slow} over 50 ms, longest {:.1} ms",
            longest.as_secs_f64() * 1000.0
        );
    }
}
