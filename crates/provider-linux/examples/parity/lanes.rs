//! The element lanes' run of each OS's self-test: background element actions on two
//! applications at once, through the broker's own host loop and relay over the real
//! provider, with a fake Gateway on the loopback. Each OS gives its own applications and
//! what stands for the person; the checks are the same.
//!
//! One application is made to hang its main thread, and an action on another must be
//! answered while the first is still waited for. Reads of two applications must overlap,
//! commands on one application must run in order, and the stop hotkey must end what both
//! lanes are doing.

use super::super::common::{ms, percentile, trials, Report, Rng, STOP_P95_LIMIT_MS};
use super::{now, Rig, DEVICE, EPOCH, WAIT};
use dewee_desktop_control::ElementRole;
use dewee_device_host::broker::StopSwitch;
use serde_json::{json, Value};
use std::io::Write as _;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How often the stop hotkey's press has been taken in full.
static TRIPS: AtomicUsize = AtomicUsize::new(0);

/// When the work of the press taken last began and ended.
static TAKEN: Mutex<Option<(Instant, Instant)>> = Mutex::new(None);

/// What every OS's stop hotkey does in this run: the stop, counted once it has returned.
pub fn trip(switch: &StopSwitch) {
    let began = Instant::now();
    switch.trip();
    if let Ok(mut taken) = TAKEN.lock() {
        *taken = Some((began, Instant::now()));
    }
    TRIPS.fetch_add(1, Ordering::SeqCst);
}

/// How long application A's main thread is held for.
pub const HANG: Duration = Duration::from_secs(12);

const ACTIONS: [&str; 4] = [
    "elements.find",
    "elements.read",
    "elements.press",
    "elements.set_value",
];

/// The applications of one OS's run. A and B, numbers 0 and 1, have a button that counts
/// its presses; 2 and 3 show so many elements that reading them takes a while; C, number 4,
/// has a text field and a modal dialog.
pub trait Apps {
    /// `app:<id>` of application `n`.
    fn id(&self, n: usize) -> &str;
    /// The name of the button of A and of B.
    fn button(&self) -> &'static str;
    /// The presses application `n`, A or B, has counted.
    fn pressed(&mut self, n: usize) -> Result<u64, String>;
    /// Holds A's main thread for [`HANG`].
    fn hang(&mut self) -> Result<(), String>;
    /// The name of C's text field.
    fn field(&self) -> &'static str;
    /// What C's text field holds.
    fn written(&mut self) -> Result<String, String>;
    /// Opens C's modal dialog over its window.
    fn open_dialog(&mut self) -> Result<(), String>;
    /// Presses the stop hotkey, as the person would.
    fn stop_hotkey(&mut self) -> Result<(), String>;
    /// The calls into the OS that ended after `at`, longest after it first, for saying
    /// what a stop was waiting for. Empty where a run does not record its calls.
    fn calls_after(&mut self, _at: Instant) -> String {
        String::new()
    }
}

/// Where one stop's time went: each moment in ms from the press.
struct Spent {
    trial: usize,
    /// The hotkey's work began, and ended with the stop recorded.
    began: f64,
    recorded: f64,
    /// The broker told the app it had stopped.
    told: Option<f64>,
    /// The two commands' answers reached this test.
    answers: [f64; 2],
    /// Lines the broker's journal grew by.
    records: usize,
    calls: String,
}

/// The lines in the files of `dir` and below, which the broker's journal is one of.
fn lines_under(dir: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .map(|entry| {
            let path = entry.path();
            if path.is_dir() {
                lines_under(&path)
            } else {
                std::fs::read(&path).map_or(0, |b| b.iter().filter(|b| **b == b'\n').count())
            }
        })
        .sum()
}

/// What one line synced to this disk costs, as the broker's journal writes each record.
fn synced_append(dir: &Path) -> Result<String, String> {
    let path = dir.join("synced-append-probe");
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    let mut took = Vec::new();
    for _ in 0..40 {
        let from = Instant::now();
        file.write_all(b"{\"probe\":\"a line about as long as a journal record\"}\n")
            .and_then(|()| file.sync_data())
            .map_err(|e| e.to_string())?;
        took.push(ms(from, Instant::now()));
    }
    drop(file);
    let _ = std::fs::remove_file(path);
    Ok(percentiles(&took))
}

fn percentiles(samples: &[f64]) -> String {
    let at = |p: f64| percentile(samples, p).map_or("-".into(), |v| format!("{v:.1}"));
    format!("{} / {} / {}", at(50.0), at(95.0), at(100.0))
}

/// Prints where the stops' time went. Nothing is judged by it.
fn print_spent(spent: &mut [Spent], append: Result<String, String>) {
    let of = |take: fn(&Spent) -> Option<f64>| {
        percentiles(&spent.iter().filter_map(take).collect::<Vec<_>>())
    };
    println!(
        "lanes-stop: ms from the press, p50 / p95 / max over {} stops",
        spent.len()
    );
    println!("lanes-stop: hotkey work began {}", of(|s| Some(s.began)));
    println!("lanes-stop: stop recorded {}", of(|s| Some(s.recorded)));
    println!("lanes-stop: broker told the app {}", of(|s| s.told));
    println!(
        "lanes-stop: first answer {}",
        of(|s| Some(s.answers[0].min(s.answers[1])))
    );
    println!(
        "lanes-stop: both answers {}",
        of(|s| Some(s.answers[0].max(s.answers[1])))
    );
    println!(
        "lanes-stop: journal lines per stop {}",
        of(|s| Some(s.records as f64))
    );
    match append {
        Ok(cost) => println!("lanes-stop: one synced append on this disk {cost}"),
        Err(e) => println!("lanes-stop: the synced append was not measured: {e}"),
    }
    spent.sort_by(|a, b| {
        let both = |s: &Spent| s.answers[0].max(s.answers[1]);
        both(b).total_cmp(&both(a))
    });
    for s in spent.iter().take(5) {
        println!(
            "lanes-stop: slow trial {}: began {:.1}, recorded {:.1}, told {:.1}, answers {:.1} \
             and {:.1}, {} journal lines{}",
            s.trial,
            s.began,
            s.recorded,
            s.told.unwrap_or(f64::NAN),
            s.answers[0],
            s.answers[1],
            s.records,
            s.calls
        );
    }
}

/// A background grant of one application, held by one agent session.
#[derive(Clone)]
struct Granted {
    resource: String,
    session: &'static str,
    grant: String,
}

/// A command that was answered: its id, when, and its outcome.
struct Answered {
    id: String,
    at: Instant,
    outcome: Value,
}

impl Answered {
    fn code(&self) -> &str {
        match self.outcome["status"].as_str() {
            Some("succeeded") => "succeeded",
            status => self.outcome["code"]
                .as_str()
                .or(status)
                .unwrap_or("unknown"),
        }
    }
}

impl Rig {
    /// The `max_concurrent` of the broker's last declaration.
    fn declared_concurrency(&mut self) -> Option<u64> {
        self.until("capability declaration", WAIT, |rig| {
            rig.declared.as_ref()?["background"]["max_concurrent"].as_u64()
        })
        .ok()
    }

    /// Consents to background control of `resource` for `session` and has the Gateway
    /// create the grant, then tells the broker the indicator shows.
    fn background_grant(
        &mut self,
        resource: &str,
        session: &'static str,
    ) -> Result<Granted, String> {
        self.n += 1;
        let (request_id, grant_id) = (format!("req-{}", self.n), format!("g-{}", self.n));
        self.event(
            "computer.grant.request",
            json!({"device_id": DEVICE, "request_id": request_id, "agent_id": "selftest-agent",
                   "agent_name": "Self-test", "session_id": session,
                   "mode": {"access": "control", "presence": "background"},
                   "resource": resource, "actions": ACTIONS}),
        )?;
        self.line(|l| l["type"] == "consent_request" && l["request_id"] == request_id.as_str())?;
        self.say(
            json!({"type": "consent", "request_id": request_id, "answer": "allow",
                        "lifetime_s": 600}),
        )?;
        let create = self.request("computer.grant.create")?;
        let issued = now();
        self.ok(
            &create,
            json!({"grant": {
                "grant_id": grant_id, "device_id": DEVICE, "agent_id": "selftest-agent",
                "session_id": session, "mode": create["params"]["mode"], "resource": resource,
                "actions": ACTIONS, "consent_id": create["params"]["consent_id"],
                "policy_epoch": EPOCH, "lease_generation": self.generation,
                "issued_at_ms": issued, "expires_at_ms": issued + 600_000,
            }}),
        )?;
        let (_, state) = self.line(|l| {
            l["type"] == "grant_failed"
                || (l["type"] == "state"
                    && l["grants"]
                        .as_array()
                        .is_some_and(|g| g.iter().any(|g| g["grant_id"] == grant_id.as_str())))
        })?;
        if state["type"] != "state" {
            return Err(format!("the grant was refused: {state}"));
        }
        let mut indicator = json!({"type": "indicator"});
        for key in ["grant_id", "live_grants", "live_agents"] {
            if let Some(value) = state["active_grant"].get(key) {
                indicator[key] = value.clone();
            }
        }
        self.say(indicator)?;
        // Answered in order, so the broker has read the indicator line before a command
        // from the socket can reach it.
        self.say(json!({"type": "public_key"}))?;
        self.line(|l| l["type"] == "public_key")?;
        Ok(Granted {
            resource: resource.to_owned(),
            session,
            grant: grant_id,
        })
    }

    fn say(&mut self, line: Value) -> Result<(), String> {
        self.host.send(line).map_err(|e| e.to_string())
    }

    /// Sends a background element command; its id.
    fn element(&mut self, under: &Granted, action: &str, args: Value) -> Result<String, String> {
        self.n += 1;
        let id = format!("cmd-{}", self.n);
        let target = args["window_id"]
            .as_str()
            .map_or_else(|| under.resource.clone(), |w| format!("window:{w}"));
        let issued = now();
        self.event(
            "computer.command",
            json!({
                "v": 1, "command_id": id, "trace_id": "selftest", "tenant_id": "selftest",
                "principal_id": "usr_selftest", "device_id": DEVICE, "target_id": target,
                "grant_id": under.grant, "agent_id": "selftest-agent",
                "session_id": under.session,
                "mode": {"access": "control", "presence": "background"},
                "resource": under.resource, "action": action, "args": args,
                "policy_epoch": EPOCH, "lease_generation": self.generation,
                "issued_at_ms": issued, "deadline_ms": issued + 60_000,
            }),
        )?;
        Ok(id)
    }

    /// The answers to `ids`, in the order they arrived.
    fn answers(&mut self, ids: &[&str]) -> Result<Vec<Answered>, String> {
        let mut answers: Vec<Answered> = Vec::new();
        self.until("command results", WAIT * 3, |rig| {
            while let Some(request) = rig.requests.pop_front() {
                let _ = rig.ok(&request, json!({}));
                let method = request["method"].as_str().unwrap_or_default();
                let id = request["params"]["command_id"].as_str().unwrap_or_default();
                if method == "computer.command.ack" || !ids.contains(&id) {
                    continue;
                }
                answers.push(Answered {
                    id: id.to_owned(),
                    at: Instant::now(),
                    outcome: match method {
                        "computer.command.outcome_unknown" => {
                            json!({"status": "outcome_unknown"})
                        }
                        _ => request["params"]["outcome"].clone(),
                    },
                });
            }
            (answers.len() == ids.len()).then_some(())
        })?;
        Ok(answers)
    }

    /// Runs one command to its end: its output and how long it took.
    fn one(
        &mut self,
        under: &Granted,
        action: &str,
        args: Value,
    ) -> Result<(Value, Duration), String> {
        let started = Instant::now();
        let id = self.element(under, action, args)?;
        let answer = self.answers(&[&id])?.remove(0);
        match answer.code() {
            "succeeded" => Ok((
                answer.outcome["output"].clone(),
                answer.at.saturating_duration_since(started),
            )),
            _ => Err(format!("{action} gave {}", answer.outcome)),
        }
    }

    /// The `window_id` and `element_id` of the element named `name`, to act on it.
    fn named(&mut self, under: &Granted, name: &str) -> Result<Value, String> {
        let (found, _) = self.one(under, "elements.find", json!({"name": name}))?;
        found["elements"]
            .as_array()
            .and_then(|all| all.iter().find(|e| e["name"] == name))
            .map(|e| json!({"window_id": e["window_id"], "element_id": e["element_id"]}))
            .ok_or_else(|| format!("no element {name:?} in {found}"))
    }
}

/// While A's main thread hangs with a command on it in flight, B is acted on.
fn hung_step(rig: &mut Rig, apps: &mut dyn Apps) -> Result<String, String> {
    let on_a = rig.background_grant(apps.id(0), "session-a")?;
    let on_b = rig.background_grant(apps.id(1), "session-b")?;
    let save_a = rig.named(&on_a, apps.button())?;
    let save_b = rig.named(&on_b, apps.button())?;
    let (saved_a, saved_b) = (apps.pressed(0)?, apps.pressed(1)?);
    apps.hang()?;
    let hung_at = Instant::now();
    std::thread::sleep(Duration::from_millis(100));
    let sent_a = Instant::now();
    let stuck = rig.element(&on_a, "elements.press", save_a)?;
    // Sent after the command on the hung application, and answered before it.
    let sent_b = Instant::now();
    let pressed = rig.element(&on_b, "elements.press", save_b)?;
    let answers = rig.answers(&[&stuck, &pressed])?;
    let [first, second] = answers.as_slice() else {
        return Err("not two answers".into());
    };
    let b_took = ms(sent_b, first.at.max(sent_b));
    let a_took = ms(sent_a, second.at.max(sent_a));
    if first.id != pressed || first.code() != "succeeded" {
        return Err(format!(
            "the first answer was {} {}, not the press on B",
            first.id,
            first.code()
        ));
    }
    if hung_at.elapsed() >= HANG {
        return Err("A's main thread woke before both answers".into());
    }
    if second.code() == "succeeded" {
        return Err("the press on the hung application succeeded".into());
    }
    let detail = format!(
        "B's press succeeded in {b_took:.0} ms while A's command was still waited for; A's \
         was answered {} after {a_took:.0} ms",
        second.code()
    );
    // A wakes: what it was asked to do while hung is now read by it.
    std::thread::sleep(HANG.saturating_sub(hung_at.elapsed()) + Duration::from_secs(1));
    let (after_a, after_b) = (apps.pressed(0)?, apps.pressed(1)?);
    if after_b != saved_b + 1 || after_a != saved_a {
        return Err(format!(
            "{detail}; but A counted {saved_a} then {after_a} presses, B {saved_b} then {after_b}"
        ));
    }
    Ok(detail)
}

/// Two sessions, each reading a long list of its own application: alone, then at once.
fn overlap_step(rig: &mut Rig, apps: &dyn Apps) -> Result<String, String> {
    let on_a = rig.background_grant(apps.id(2), "session-a")?;
    let on_b = rig.background_grant(apps.id(3), "session-b")?;
    let (_, alone_a) = rig.one(&on_a, "elements.find", json!({}))?;
    let (_, alone_b) = rig.one(&on_b, "elements.find", json!({}))?;
    let started = Instant::now();
    let first = rig.element(&on_a, "elements.find", json!({}))?;
    let second = rig.element(&on_b, "elements.find", json!({}))?;
    let answers = rig.answers(&[&first, &second])?;
    let together = started.elapsed();
    if answers.iter().any(|a| a.code() != "succeeded") {
        return Err(answers
            .iter()
            .map(|a| a.code())
            .collect::<Vec<_>>()
            .join(", "));
    }
    let detail = format!(
        "alone {} ms and {} ms, at once {} ms for both",
        alone_a.as_millis(),
        alone_b.as_millis(),
        together.as_millis()
    );
    // One after the other would take the sum.
    if together < (alone_a + alone_b).mul_f64(0.9) {
        Ok(detail)
    } else {
        Err(detail)
    }
}

/// Four presses on one application from two sessions run one at a time, in order.
fn order_step(rig: &mut Rig, apps: &mut dyn Apps) -> Result<String, String> {
    let one = rig.background_grant(apps.id(0), "session-a")?;
    let other = rig.background_grant(apps.id(0), "session-b")?;
    let saves = [
        rig.named(&one, apps.button())?,
        rig.named(&other, apps.button())?,
    ];
    let (_, alone) = rig.one(&one, "elements.press", saves[0].clone())?;
    let before = apps.pressed(0)?;
    let started = Instant::now();
    let mut sent = Vec::new();
    for n in 0..4 {
        let under = if n % 2 == 0 { &one } else { &other };
        sent.push(rig.element(under, "elements.press", saves[n % 2].clone())?);
    }
    let ids: Vec<&str> = sent.iter().map(String::as_str).collect();
    let answers = rig.answers(&ids)?;
    let together = started.elapsed();
    let order: Vec<&str> = answers.iter().map(|a| a.id.as_str()).collect();
    if order != ids || answers.iter().any(|a| a.code() != "succeeded") {
        return Err(format!("answered {order:?}, sent {ids:?}"));
    }
    std::thread::sleep(Duration::from_millis(400));
    let after = apps.pressed(0)?;
    if after != before + 4 {
        return Err(format!("{before} presses counted, then {after}"));
    }
    Ok(format!(
        "four presses answered in the order sent, {} ms in all, one alone {} ms",
        together.as_millis(),
        alone.as_millis()
    ))
}

/// A write to the first window of an application waits for a lane; meanwhile a modal
/// dialog, its second window, opens over it. The write is refused, not delivered behind it.
fn dialog_step(rig: &mut Rig, apps: &mut dyn Apps) -> Result<String, String> {
    let on_a = rig.background_grant(apps.id(2), "session-a")?;
    let on_b = rig.background_grant(apps.id(3), "session-b")?;
    let on_c = rig.background_grant(apps.id(4), "session-c")?;
    // By role as well: a label beside the field may bear the same name.
    let field = apps.field();
    let query = json!({"name": field, "role": ElementRole::TextField.as_str()});
    let (found, _) = rig.one(&on_c, "elements.find", query)?;
    let mut write = found["elements"]
        .as_array()
        .and_then(|all| all.iter().find(|e| e["name"] == field))
        .map(|e| json!({"window_id": e["window_id"], "element_id": e["element_id"]}))
        .ok_or_else(|| format!("no field {field:?} in {found}"))?;
    write["value"] = json!("written behind a dialog");
    let before = apps.written()?;
    // Both lanes are taken, so the write waits for one.
    let first = rig.element(&on_a, "elements.find", json!({}))?;
    let second = rig.element(&on_b, "elements.find", json!({}))?;
    let waiting = rig.element(&on_c, "elements.set_value", write)?;
    apps.open_dialog()?;
    let answers = rig.answers(&[&first, &second, &waiting])?;
    if answers[0].id == waiting {
        return Err("the write did not wait for a lane".into());
    }
    let refused = answers
        .iter()
        .find(|a| a.id == waiting)
        .ok_or("the write was not answered")?;
    let after = apps.written()?;
    if refused.code() != "target_unavailable" || after != before {
        return Err(format!(
            "the write was answered {}, the field went from {before:?} to {after:?}",
            refused.code()
        ));
    }
    Ok("the queued write to the window under the dialog was refused target_unavailable".into())
}

/// The stop hotkey pressed while both lanes read a long list: until both commands are
/// answered.
fn stop_step(rig: &mut Rig, apps: &mut dyn Apps) -> Result<String, String> {
    let trials = trials();
    let mut rng = Rng::new();
    let mut measured = Vec::new();
    let mut finished_first = 0;
    let mut spent = Vec::new();
    // How long one read takes, so that the press lands inside it.
    let whole = {
        let under = rig.background_grant(apps.id(2), "session-a")?;
        rig.one(&under, "elements.find", json!({}))?.1
    };
    let span = u64::try_from(whole.as_millis()).unwrap_or(1_000);
    let mut taken = TRIPS.load(Ordering::SeqCst);
    for trial in 0..trials {
        // A grant refused here means a stop reached the broker after its resume.
        let since = |e: String| {
            let fired = TRIPS.load(Ordering::SeqCst) - taken;
            format!("trial {trial}: {e}; the hotkey fired {fired} times for the press before")
        };
        let on_a = rig
            .background_grant(apps.id(2), "session-a")
            .map_err(since)?;
        let on_b = rig
            .background_grant(apps.id(3), "session-b")
            .map_err(since)?;
        let first = rig.element(&on_a, "elements.find", json!({}))?;
        let second = rig.element(&on_b, "elements.find", json!({}))?;
        let wait = Duration::from_millis(rng.between(5, (span * 3 / 4).max(6)));
        let from = Instant::now();
        while from.elapsed() < wait {
            rig.pump()?;
            std::thread::sleep(Duration::from_micros(500));
        }
        taken = TRIPS.load(Ordering::SeqCst);
        let written = lines_under(rig.data_dir());
        let pressed = Instant::now();
        apps.stop_hotkey()?;
        let answers = rig.answers(&[&first, &second])?;
        let stopped: Vec<&Answered> = answers.iter().filter(|a| a.code() == "stopped").collect();
        match stopped.len() {
            2 => measured.push(
                stopped
                    .iter()
                    .map(|a| ms(pressed, a.at.max(pressed)))
                    .fold(0.0, f64::max),
            ),
            _ if answers
                .iter()
                .all(|a| ["stopped", "succeeded"].contains(&a.code())) =>
            {
                finished_first += 1;
            }
            _ => {
                let codes: Vec<&str> = answers.iter().map(Answered::code).collect();
                return Err(format!("answered {codes:?} after the stop"));
            }
        }
        // The lanes see the stop before it is written to the journal. A person resumes long
        // after that, so this waits for the hotkey's work to be done.
        rig.until("stop taken in full", WAIT, |_| {
            (TRIPS.load(Ordering::SeqCst) > taken).then_some(())
        })?;
        if stopped.len() == 2 {
            let (began, recorded) = TAKEN
                .lock()
                .ok()
                .and_then(|taken| *taken)
                .ok_or("the hotkey's work was not timed")?;
            let told = rig
                .out
                .lines
                .lock()
                .map_err(|e| e.to_string())?
                .iter()
                .find_map(|(at, line)| {
                    (*at >= pressed && line["type"] == "state" && line["stopped"] == true)
                        .then(|| ms(pressed, *at))
                });
            spent.push(Spent {
                trial,
                began: ms(pressed, began),
                recorded: ms(pressed, recorded),
                told,
                answers: [
                    ms(pressed, stopped[0].at.max(pressed)),
                    ms(pressed, stopped[1].at.max(pressed)),
                ],
                records: lines_under(rig.data_dir()).saturating_sub(written),
                calls: apps.calls_after(pressed),
            });
        }
        // Nothing more runs until the person resumes.
        let after = rig.element(&on_a, "elements.find", json!({}))?;
        let refused = rig.answers(&[&after])?.remove(0);
        if refused.code() == "succeeded" {
            return Err("a command ran after the stop".into());
        }
        // Only a state written from here on answers this resume.
        rig.seen = rig.out.lines.lock().map_err(|e| e.to_string())?.len();
        rig.say(json!({"type": "resume"}))?;
        rig.line(|l| l["type"] == "state" && l["stopped"] == false)?;
        // The stop fenced what was granted: the Gateway moves the lease on before it
        // grants again.
        rig.generation += 1;
        rig.event(
            "computer.lease.fenced",
            json!({"device_id": DEVICE, "lease_generation": rig.generation,
                   "reason": "taken_over"}),
        )?;
    }
    print_spent(&mut spent, synced_append(rig.data_dir()));
    let at = |p: f64| percentile(&measured, p).map_or("-".into(), |v| format!("{v:.1}"));
    let detail = format!(
        "{} of {trials} trials stopped both lanes mid-read ({finished_first} had one finish \
         first); hotkey to both answered p50/p95/max {} / {} / {} ms",
        measured.len(),
        at(50.0),
        at(95.0),
        at(100.0)
    );
    let p95 = percentile(&measured, 95.0);
    if measured.len() * 2 >= trials && p95.is_some_and(|p| p <= STOP_P95_LIMIT_MS) {
        Ok(detail)
    } else {
        Err(format!("{detail}; limit p95 {STOP_P95_LIMIT_MS} ms"))
    }
}

/// The broker declared two commands at once.
pub fn declared(rig: &mut Rig) -> Result<String, String> {
    match rig.declared_concurrency() {
        Some(2) => Ok("max_concurrent 2".into()),
        other => Err(format!("{other:?}")),
    }
}

/// The checks of the applications, with the person at work all the while. The dialog and
/// the stop are not among them: a dialog adds a window to what is compared afterwards, and
/// the stop's hotkey is typed over the person's window (see [`dialog`] and [`stop`]).
pub fn steps(report: &mut Report, rig: &mut Rig, apps: &mut dyn Apps) {
    report.check(
        "a hung application does not hold back another",
        hung_step(rig, apps),
    );
    report.check(
        "two sessions on two applications overlap",
        overlap_step(rig, apps),
    );
    report.check(
        "commands on one application run in order",
        order_step(rig, apps),
    );
}

/// A dialog opened over a write that waits for a lane.
pub fn dialog(report: &mut Report, rig: &mut Rig, apps: &mut dyn Apps) {
    report.check(
        "a dialog opened over a waiting write",
        dialog_step(rig, apps),
    );
}

/// The stop hotkey while both lanes are at work.
pub fn stop(report: &mut Report, rig: &mut Rig, apps: &mut dyn Apps) {
    report.check("stop with two lanes running", stop_step(rig, apps));
}
