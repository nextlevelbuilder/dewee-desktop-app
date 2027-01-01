//! What the Linux and macOS parity self-tests share: the report, stop-latency statistics,
//! CPU load and the text samples. The macOS example includes this file by path.

#![allow(dead_code)]

use std::fmt::Write as _;
use std::process::{Child, Command, ExitCode, Stdio};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// The longest a stop may take at the 95th percentile, from the hotkey press until no more
/// input is sent and everything held is released.
pub const STOP_P95_LIMIT_MS: f64 = 250.0;

/// Set in a child run that only burns CPU until its input closes.
pub const BURN_ROLE: &str = "DEWEE_SELFTEST_BURN";

/// Vietnamese in composed form (NFC).
pub const VIETNAMESE_NFC: &str = "Ti\u{1ebf}ng Vi\u{1ec7}t: \u{110}\u{1af}\u{1edc}NG \u{110}\u{1ed7} Ng\u{1ecd}c Qu\u{1ef3}nh, ng\u{1ef1}a \u{1b0}\u{1ee1}n \u{1eb9}o.";
/// The same sentence in decomposed form (NFD): base letters followed by combining marks.
pub const VIETNAMESE_NFD: &str = "Tie\u{302}\u{301}ng Vie\u{323}\u{302}t: \u{110}U\u{31b}O\u{31b}\u{300}NG \u{110}o\u{302}\u{303} Ngo\u{323}c Quy\u{300}nh, ngu\u{31b}\u{323}a u\u{31b}o\u{31b}\u{303}n e\u{323}o.";
/// Emoji outside the basic plane, with a skin tone, a joined family, a flag and a
/// variation selector.
pub const EMOJI: &str = "\u{1f600}\u{1f44d}\u{1f3fd}\u{1f468}\u{200d}\u{1f469}\u{200d}\u{1f467}\u{1f1fb}\u{1f1f3}\u{2764}\u{fe0f}";
/// Japanese, Chinese and Korean.
pub const CJK: &str = "\u{65e5}\u{672c}\u{8a9e} \u{4e2d}\u{6587} \u{d55c}\u{ad6d}\u{c5b4}";

/// The text samples, by name.
pub const SAMPLES: [(&str, &str); 4] = [
    ("Vietnamese NFC", VIETNAMESE_NFC),
    ("Vietnamese NFD", VIETNAMESE_NFD),
    ("emoji", EMOJI),
    ("CJK", CJK),
];

/// One step's outcome: passed, skipped with a reason, or failed.
pub enum Outcome {
    Pass(String),
    Skip(String),
    Fail(String),
}

/// `Ok` passes with its detail, `Err` fails with it.
pub fn outcome(result: Result<String, String>) -> Outcome {
    match result {
        Ok(d) => Outcome::Pass(d),
        Err(d) => Outcome::Fail(d),
    }
}

/// `Ok(())` when `got` is exactly `want`, else both, escaped, with where they first differ.
pub fn same_text(want: &str, got: &str) -> Result<(), String> {
    if want == got {
        return Ok(());
    }
    let at = want
        .chars()
        .zip(got.chars())
        .position(|(a, b)| a != b)
        .unwrap_or_else(|| want.chars().count().min(got.chars().count()));
    Err(format!(
        "differs at character {at}: wanted {} characters {:?}, got {} characters {:?}",
        want.chars().count(),
        want.escape_unicode().to_string(),
        got.chars().count(),
        got.escape_unicode().to_string()
    ))
}

/// The nearest-rank percentile `p` (0 to 100) of `samples`, in any order.
pub fn percentile(samples: &[f64], p: f64) -> Option<f64> {
    if samples.is_empty() {
        return None;
    }
    let mut sorted = samples.to_vec();
    sorted.sort_by(f64::total_cmp);
    let rank = ((p / 100.0) * sorted.len() as f64).ceil() as usize;
    Some(sorted[rank.clamp(1, sorted.len()) - 1])
}

/// Milliseconds from `from` to `to`; 0 when `to` is earlier.
pub fn ms(from: Instant, to: Instant) -> f64 {
    to.saturating_duration_since(from).as_secs_f64() * 1000.0
}

/// One call into the OS, and when it ran.
#[derive(Debug, Clone, Copy)]
pub struct Call {
    pub name: &'static str,
    pub start: Instant,
    pub end: Instant,
}

/// Where the time of one stopped action went, from the calls it made. In ms.
pub struct AfterStop {
    /// Hotkey press to the action returning.
    pub to_return: f64,
    /// The stop landing to the action returning.
    pub after_stop: f64,
    /// The call the stop found running: its name, how long it took in all, and how much of
    /// that came after the stop. A call in flight cannot be cancelled.
    pub in_flight: Option<(&'static str, f64, f64)>,
    /// The calls started after the stop, by name: how many, and how long they took.
    pub later: Vec<(&'static str, usize, f64)>,
}

impl AfterStop {
    /// `calls` are those of the one thread that ran the action.
    pub fn new(calls: &[Call], pressed: Instant, stopped: Instant, returned: Instant) -> Self {
        let in_flight = calls
            .iter()
            .find(|c| c.start <= stopped && stopped < c.end)
            .map(|c| (c.name, ms(c.start, c.end), ms(stopped, c.end)));
        let mut later: Vec<(&'static str, usize, f64)> = Vec::new();
        for call in calls
            .iter()
            .filter(|c| c.start > stopped && c.start < returned)
        {
            let took = ms(call.start, call.end);
            match later.iter_mut().find(|l| l.0 == call.name) {
                Some(l) => (l.1, l.2) = (l.1 + 1, l.2 + took),
                None => later.push((call.name, 1, took)),
            }
        }
        Self {
            to_return: ms(pressed, returned),
            after_stop: ms(stopped, returned),
            in_flight,
            later,
        }
    }

    /// The part of [`AfterStop::after_stop`] spent in no recorded call: the thread waiting
    /// for a processor, or the control session's own work.
    fn elsewhere(&self) -> f64 {
        let in_calls =
            self.in_flight.map_or(0.0, |c| c.2) + self.later.iter().map(|l| l.2).sum::<f64>();
        (self.after_stop - in_calls).max(0.0)
    }

    fn describe(&self) -> String {
        let in_flight = self.in_flight.map_or_else(
            || "no call in flight".into(),
            |(name, whole, after)| {
                format!("in flight {name}, {whole:.1} ms in all and {after:.1} after the stop")
            },
        );
        let later: Vec<String> = self
            .later
            .iter()
            .map(|(name, count, took)| format!("{name} x{count} {took:.1} ms"))
            .collect();
        let later = if later.is_empty() {
            "none".into()
        } else {
            later.join(", ")
        };
        format!(
            "{:.1} ms from the press, {:.1} from the stop: {in_flight}; started after it: \
             {later}; in no call {:.1} ms",
            self.to_return,
            self.after_stop,
            self.elsewhere()
        )
    }
}

/// The stop latency of one scenario under one load.
#[derive(Default)]
pub struct StopRun {
    pub scenario: String,
    pub load: String,
    pub trials: usize,
    /// Trials whose action had already finished when the stop arrived: not measured.
    pub finished_first: usize,
    /// What was seen around each press that did not stop the lane at all. Any of them
    /// fails the run.
    pub missed: Vec<String>,
    /// Hotkey press to the lane being stopped.
    pub to_lane: Vec<f64>,
    /// Hotkey press to the action returning, held input released.
    pub to_return: Vec<f64>,
    /// Hotkey press to the last event sent that was not a release; 0 when none followed.
    pub to_last_input: Vec<f64>,
    /// Per measured trial, what the action was doing when the stop landed and after. Left
    /// empty by a self-test that does not record its calls.
    pub after_stop: Vec<AfterStop>,
}

impl StopRun {
    /// Per measured trial, the later of the lane stopping and the action returning.
    pub fn to_stopped(&self) -> Vec<f64> {
        self.to_lane
            .iter()
            .zip(&self.to_return)
            .map(|(a, b)| a.max(*b))
            .collect()
    }

    fn slowest(&self) -> Option<&AfterStop> {
        self.after_stop
            .iter()
            .max_by(|a, b| a.to_return.total_cmp(&b.to_return))
    }

    fn cells(samples: &[f64]) -> String {
        let cell = |p: f64| percentile(samples, p).map_or("-".into(), |v| format!("{v:.1}"));
        format!("{} / {} / {}", cell(50.0), cell(95.0), cell(100.0))
    }
}

/// What a parity run found, printed as it goes.
pub struct Report {
    platform: &'static str,
    steps: Vec<(String, Outcome)>,
    stops: Vec<StopRun>,
    notes: Vec<String>,
}

impl Report {
    pub fn new(platform: &'static str) -> Self {
        Self {
            platform,
            steps: Vec::new(),
            stops: Vec::new(),
            notes: Vec::new(),
        }
    }

    pub fn note(&mut self, text: impl Into<String>) {
        let text = text.into();
        println!("parity: NOTE {text}");
        self.notes.push(text);
    }

    /// Records and prints one step, at once, so a later hang loses nothing.
    pub fn step(&mut self, name: impl Into<String>, outcome: Outcome) {
        let name = name.into();
        let (label, detail) = label(&outcome);
        println!("parity: {label} {name}: {detail}");
        self.steps.push((name, outcome));
    }

    pub fn check(&mut self, name: impl Into<String>, result: Result<String, String>) {
        self.step(name, outcome(result));
    }

    /// Adds a scenario's latencies, and the step that holds them to the limit: at least
    /// half of the trials must have been stopped mid-action.
    pub fn stop_run(&mut self, run: StopRun) {
        let name = format!("stop while {} ({})", run.scenario, run.load);
        let stopped = run.to_stopped();
        let p95 = percentile(&stopped, 95.0);
        let mut detail = format!(
            "{} of {} trials stopped mid-action; hotkey to stopped p50/p95/max {} ms",
            stopped.len(),
            run.trials,
            StopRun::cells(&stopped)
        );
        if let Some(slowest) = run.slowest() {
            let _ = write!(detail, "; slowest: {}", slowest.describe());
        }
        let outcome = match p95 {
            _ if !run.missed.is_empty() => Outcome::Fail(format!(
                "{detail}; {} presses did not stop the lane: {}",
                run.missed.len(),
                run.missed.join(", ")
            )),
            _ if stopped.len() * 2 < run.trials => Outcome::Fail(format!(
                "{detail}; too few trials were stopped mid-action to judge"
            )),
            Some(p95) if p95 <= STOP_P95_LIMIT_MS => Outcome::Pass(detail),
            _ => Outcome::Fail(format!("{detail}; over {STOP_P95_LIMIT_MS} ms")),
        };
        self.step(name, outcome);
        self.stops.push(run);
    }

    fn markdown(&self) -> String {
        let mut out = format!(
            "## Computer Use parity self-test: {} (VM evidence, not a physical machine)\n\n",
            self.platform
        );
        for note in &self.notes {
            let _ = writeln!(out, "- {note}");
        }
        out.push_str("\n| Result | Step | Detail |\n|---|---|---|\n");
        for (name, outcome) in &self.steps {
            let (label, detail) = label(outcome);
            let detail = detail.replace('|', "\\|").replace('\n', " ");
            let _ = writeln!(out, "| {label} | {name} | {detail} |");
        }
        if !self.stops.is_empty() {
            let _ = writeln!(
                out,
                "\n### Stop latency in ms, p50 / p95 / max (limit: p95 <= {STOP_P95_LIMIT_MS})\n"
            );
            out.push_str(
                "| Scenario | Load | Mid-action / trials | Missed presses | Hotkey to lane stopped | Hotkey to stopped and released | Hotkey to last input sent |\n|---|---|---|---|---|---|---|\n",
            );
            for run in &self.stops {
                let _ = writeln!(
                    out,
                    "| {} | {} | {} / {} | {} | {} | {} | {} |",
                    run.scenario,
                    run.load,
                    run.to_return.len(),
                    run.trials,
                    run.missed.len(),
                    StopRun::cells(&run.to_lane),
                    StopRun::cells(&run.to_stopped()),
                    StopRun::cells(&run.to_last_input),
                );
            }
        }
        self.calls_markdown(&mut out);
        out
    }

    /// The calls the stops found running, and those started after them.
    fn calls_markdown(&self, out: &mut String) {
        let runs: Vec<&StopRun> = self
            .stops
            .iter()
            .filter(|r| !r.after_stop.is_empty())
            .collect();
        if runs.is_empty() {
            return;
        }
        out.push_str(
            "\n### OS calls around the stop, ms, p50 / p95 / max over the trials that had them\n\n\
             A call in flight when the stop lands cannot be cancelled.\n\n\
             | Scenario | Load | When | Call | Trials | Whole call | After the stop |\n\
             |---|---|---|---|---|---|---|\n",
        );
        for run in runs {
            let mut in_flight: Vec<(&str, Vec<f64>, Vec<f64>)> = Vec::new();
            let mut later: Vec<(&str, Vec<f64>)> = Vec::new();
            for trial in &run.after_stop {
                let (name, whole, after) = trial.in_flight.unwrap_or(("none", 0.0, 0.0));
                match in_flight.iter_mut().find(|c| c.0 == name) {
                    Some(c) => {
                        c.1.push(whole);
                        c.2.push(after);
                    }
                    None => in_flight.push((name, vec![whole], vec![after])),
                }
                for &(name, _, took) in &trial.later {
                    match later.iter_mut().find(|c| c.0 == name) {
                        Some(c) => c.1.push(took),
                        None => later.push((name, vec![took])),
                    }
                }
            }
            for (name, whole, after) in &in_flight {
                let _ = writeln!(
                    out,
                    "| {} | {} | in flight | {name} | {} | {} | {} |",
                    run.scenario,
                    run.load,
                    whole.len(),
                    StopRun::cells(whole),
                    StopRun::cells(after),
                );
            }
            for (name, took) in &later {
                let _ = writeln!(
                    out,
                    "| {} | {} | started after | {name} | {} | {} | {} |",
                    run.scenario,
                    run.load,
                    took.len(),
                    StopRun::cells(took),
                    StopRun::cells(took),
                );
            }
        }
    }

    /// Prints the summary, writes it to `$DEWEE_SELFTEST_REPORT` when set, and fails when
    /// any step failed.
    pub fn finish(self) -> ExitCode {
        let text = self.markdown();
        println!("\n{text}");
        if let Ok(path) = std::env::var("DEWEE_SELFTEST_REPORT") {
            if let Err(e) = std::fs::write(&path, &text) {
                eprintln!("parity: the report could not be written to {path}: {e}");
                return ExitCode::FAILURE;
            }
        }
        let failed = self
            .steps
            .iter()
            .filter(|(_, o)| matches!(o, Outcome::Fail(_)))
            .count();
        println!("parity: {} steps, {failed} failed", self.steps.len());
        if failed > 0 {
            ExitCode::FAILURE
        } else {
            ExitCode::SUCCESS
        }
    }
}

fn label(outcome: &Outcome) -> (&'static str, &str) {
    match outcome {
        Outcome::Pass(d) => ("PASS", d),
        Outcome::Skip(d) => ("SKIP", d),
        Outcome::Fail(d) => ("FAIL", d),
    }
}

/// Processes spinning on the CPU, two per core, stopped when dropped. Each also ends when
/// this process does, as its input then closes.
pub struct Load(Vec<Child>);

impl Load {
    pub fn start() -> Result<Self, String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let cores = std::thread::available_parallelism().map_or(2, |n| n.get());
        let mut load = Self(Vec::new());
        for _ in 0..cores * 3 {
            let mut command = Command::new(&exe);
            // High priority, so that the others are woken late while one is busy.
            #[cfg(windows)]
            std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0000_0080);
            load.0.push(
                command
                    .env(BURN_ROLE, "1")
                    .stdin(Stdio::piped())
                    .stdout(Stdio::null())
                    .spawn()
                    .map_err(|e| e.to_string())?,
            );
        }
        // Let them all reach full speed.
        std::thread::sleep(std::time::Duration::from_millis(500));
        Ok(load)
    }

    pub fn processes(&self) -> usize {
        self.0.len()
    }
}

impl Drop for Load {
    fn drop(&mut self) {
        for child in &mut self.0 {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// The child run of [`Load`].
pub fn burn() -> ! {
    std::thread::spawn(|| {
        let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
        std::process::exit(0);
    });
    let mut x = 0u64;
    let mut rng = Rng::new();
    loop {
        let busy = std::time::Duration::from_millis(rng.between(20, 150));
        let from = std::time::Instant::now();
        while from.elapsed() < busy {
            x = std::hint::black_box(x.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1));
        }
        std::thread::sleep(std::time::Duration::from_millis(rng.between(50, 250)));
    }
}

/// A small pseudo-random source for when to press the stop: no run repeats another's
/// timing.
pub struct Rng(u64);

impl Rng {
    pub fn new() -> Self {
        let seed = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(1, |d| u64::try_from(d.as_nanos()).unwrap_or(1));
        Self(seed | 1)
    }

    /// A number in `from..=to`.
    pub fn between(&mut self, from: u64, to: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        from + self.0 % (to - from + 1)
    }
}

/// How many stop trials each scenario runs: `$DEWEE_SELFTEST_TRIALS`, else 40.
pub fn trials() -> usize {
    std::env::var("DEWEE_SELFTEST_TRIALS")
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|n| *n > 0)
        .unwrap_or(40)
}
