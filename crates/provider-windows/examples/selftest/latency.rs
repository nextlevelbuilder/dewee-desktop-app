//! Stop latency on a real Windows desktop: an action on the fixture window is stopped at a
//! random moment while it sends input, by the stop hotkey pressed as the person or by the
//! lane alone, as the app's stop does, with the processors idle and busy. Measured from the
//! stop to the later of the lane stopping and the action returning with nothing held, and
//! held to the same 250 ms at the 95th percentile as the other systems.
//!
//! The hotkey is the person's input, so the takeover watch may end the action before the
//! hotkey's own stop lands: that is what a press does on a person's computer. The cases
//! stopped by the lane alone measure the stop without it.

use super::*;
use dewee_device_broker::LaneState;

// Shared with the Linux and macOS self-tests: the report, statistics and CPU load.
use super::common::{self, ms, trials, Load, Report, Rng, StopRun, VIETNAMESE_NFD};

/// Ends this process as a CPU burner when it was started as one.
pub(super) fn burn_if_asked() {
    if std::env::var_os(common::BURN_ROLE).is_some() {
        common::burn();
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Scenario {
    TypingAscii,
    TypingVietnamese,
    Dragging,
    /// Typing ASCII, stopped from the app: no key of the person's.
    TypingFromTheApp,
}

impl Scenario {
    fn name(self) -> &'static str {
        match self {
            Self::TypingAscii => "typing ASCII, hotkey",
            Self::TypingVietnamese => "typing Vietnamese NFD, hotkey",
            Self::Dragging => "dragging, hotkey",
            Self::TypingFromTheApp => "typing ASCII, stop from the app",
        }
    }
}

/// What one trial's action has sent, and when the lane was stopped.
#[derive(Default)]
struct Log {
    /// The last event that was not a release.
    last_input: Option<Instant>,
    /// Told once the action is under way: its first text, or its button going down.
    underway: Option<mpsc::Sender<()>>,
    stopped_at: Option<Instant>,
}

fn lock(log: &Mutex<Log>) -> std::sync::MutexGuard<'_, Log> {
    log.lock().unwrap_or_else(PoisonError::into_inner)
}

/// One trial: a new session, the action started, the stop sent while it runs.
fn trial(
    scenario: Scenario,
    fixture: FixtureWindow,
    rng: &mut Rng,
    run: &mut StopRun,
) -> Result<(), String> {
    let log = Arc::new(Mutex::new(Log::default()));
    let mut system = System::new();
    let sent = Arc::clone(&log);
    let dragging = scenario == Scenario::Dragging;
    system.observe_sends(move |event| {
        let starts = match event {
            InputEvent::Unicode { .. } => !dragging,
            InputEvent::MouseDown { .. } => dragging,
            InputEvent::MouseMove { .. } => false,
            _ => return,
        };
        let mut log = lock(&sent);
        log.last_input = Some(Instant::now());
        if starts {
            if let Some(tell) = log.underway.take() {
                let _ = tell.send(());
            }
        }
    });
    let stopped = Arc::clone(&log);
    let (mut r, hotkey) = Runner::open(fixture, system, move |lane: &StopLane| {
        lane.stop();
        lock(&stopped).stopped_at.get_or_insert_with(Instant::now);
    })?;
    // The last trial's press counts as the person's input for a second.
    std::thread::sleep(Duration::from_millis(1_100));
    r.focus()?;
    Runner::settle();
    let (action, args, delay) = match scenario {
        Scenario::TypingAscii | Scenario::TypingFromTheApp => (
            "keyboard.type",
            json!({ "text": "dewee stop ".repeat(900) }),
            rng.between(10, 500),
        ),
        Scenario::TypingVietnamese => (
            "keyboard.type",
            json!({ "text": format!("{VIETNAMESE_NFD} ").repeat(20) }),
            rng.between(10, 800),
        ),
        Scenario::Dragging => {
            fixture.set_text("drag to select part of this line");
            Runner::settle();
            let origin = fixture.text_origin().ok_or("no text field")?;
            let at = |dx: f64| OsPoint {
                x: origin.x + dx,
                y: origin.y + 9.0,
            };
            let (id, p) = r.aim(&[at(4.0), at(160.0)])?;
            (
                "pointer.drag",
                json!({
                    "capture_id": id,
                    "from": { "x": p[0].0, "y": p[0].1 },
                    "to": { "x": p[1].0, "y": p[1].1 },
                    "button": "left"
                }),
                rng.between(0, 40),
            )
        }
    };
    if !dragging {
        fixture.set_text("");
        Runner::settle();
    }
    let (tell, underway) = mpsc::channel();
    *lock(&log) = Log {
        underway: Some(tell),
        ..Log::default()
    };
    let from_app = scenario == Scenario::TypingFromTheApp;
    let lane = Arc::clone(r.store.device_lane());
    let app_log = Arc::clone(&log);
    let stopping = std::thread::spawn(move || -> Result<Instant, String> {
        underway
            .recv_timeout(Duration::from_secs(45))
            .map_err(|e| format!("the action never started: {e}"))?;
        std::thread::sleep(Duration::from_millis(delay));
        let at = Instant::now();
        if from_app {
            lane.stop();
            lock(&app_log).stopped_at = Some(Instant::now());
        } else {
            Runner::press_stop_hotkey()?;
        }
        Ok(at)
    });
    let result = r.run(action, args);
    let returned = Instant::now();
    // Drops the sender of an action that ended without ever starting.
    lock(&log).underway = None;
    let pressed = stopping
        .join()
        .map_err(|_| "the stopping thread panicked")?;
    let pressed = match (pressed, &result) {
        (Ok(at), _) => at,
        (Err(e), result) => {
            return Err(format!(
                "{e}; the action gave {:?}, refused by {:?}",
                result
                    .as_ref()
                    .map(|_| "success")
                    .map_err(|e| format!("{e:?}")),
                r.session.provider().last_secure_check()
            ))
        }
    };
    // The takeover watch can pause the lane on the hotkey's own keys before the hotkey's
    // stop lands, so wait for the stop itself.
    let deadline = Instant::now() + Duration::from_secs(2);
    while r.store.device_lane().state() != LaneState::Stopped && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(1));
    }
    run.trials += 1;
    if r.store.device_lane().state() != LaneState::Stopped {
        run.missed.push(format!(
            "[the action ended {:.0} ms after the press]",
            ms(pressed, returned)
        ));
        return Ok(());
    }
    std::thread::sleep(Duration::from_millis(50));
    // Ctrl, Alt, Shift and the left button, all of which are up once the press is over.
    let held: Vec<u16> = [CONTROL, ALT, SHIFT, 0x01]
        .into_iter()
        .filter(|vk| key_is_down(*vk))
        .collect();
    if !held.is_empty() {
        return Err(format!("still held after the stop: virtual keys {held:?}"));
    }
    match result {
        Ok(_) => run.finished_first += 1,
        Err(RunError::Refused(FailureCode::Stopped | FailureCode::TakenOver))
        | Err(RunError::OutcomeUnknown) => {
            let next = r.run("keyboard.key", json!({ "keys": ["a"] }));
            if !matches!(next, Err(RunError::Refused(FailureCode::Stopped))) {
                return Err(format!(
                    "the next command was not refused as stopped: {:?}",
                    next.map_err(describe)
                ));
            }
            let log = lock(&log);
            let stopped = log.stopped_at.ok_or("the lane stopped without a stop")?;
            run.to_lane.push(ms(pressed, stopped));
            run.to_return.push(ms(pressed, returned));
            run.to_last_input
                .push(log.last_input.map_or(0.0, |last| ms(pressed, last)));
        }
        Err(e) => return Err(format!("ended with {}", describe(e))),
    }
    drop(hotkey);
    Ok(())
}

fn cases(fixture: FixtureWindow, report: &mut Report) {
    let mut rng = Rng::new();
    let _load = Load::start().expect("load");
    let started = Instant::now();
    let (mut trials, mut refused) = (0u32, 0u32);
    // The window is brought forward and typing follows while the wait for that to show as a
    // move of the focus is still running out.
    while started.elapsed() < Duration::from_secs(30 * 60) {
        let (mut r, _hotkey) =
            match Runner::open(fixture, System::new(), |lane: &StopLane| lane.stop()) {
                Ok(open) => open,
                Err(e) => {
                    eprintln!("DIAG open: {e}");
                    std::thread::sleep(Duration::from_secs(1));
                    continue;
                }
            };
        for _ in 0..100 {
            fixture.set_text("");
            if let Err(e) = r.focus() {
                eprintln!("DIAG focus: {e}");
                continue;
            }
            std::thread::sleep(Duration::from_millis(rng.between(300, 900)));
            let result = r.run("keyboard.type", json!({ "text": "ok" }));
            trials += 1;
            if let Err(e) = result {
                refused += 1;
                eprintln!(
                    "DIAG FAILED trial {trials}: {} ({:?})",
                    describe(e),
                    r.session.provider().last_secure_check()
                );
            }
        }
        eprintln!("DIAG progress: {trials} trials, {refused} refused");
    }
    let summary = format!("{refused} of {trials} typings refused under load");
    report.check(
        "typing after the window comes forward",
        if refused == 0 { Ok(summary) } else { Err(summary) },
    );
}

/// Runs the cases on a worker thread while this one runs the window.
pub(super) fn measure(fixture: FixtureWindow) -> ExitCode {
    let done = Arc::new(AtomicBool::new(false));
    let finished = Arc::clone(&done);
    let worker = std::thread::spawn(move || {
        // Let the window show before it is listed.
        std::thread::sleep(Duration::from_millis(1_000));
        let mut report = Report::new("Windows stop latency");
        report.note(format!(
            "{} logical processors; {} trials a case",
            std::thread::available_parallelism().map_or(0, |n| n.get()),
            trials()
        ));
        cases(fixture, &mut report);
        report.finish()
    });
    let watcher = std::thread::spawn(move || {
        let code = worker.join().unwrap_or(ExitCode::FAILURE);
        finished.store(true, Ordering::SeqCst);
        code
    });
    run_until(&done);
    watcher.join().unwrap_or(ExitCode::FAILURE)
}
