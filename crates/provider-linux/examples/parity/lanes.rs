//! The element lanes' run of the Linux self-test (`DEWEE_SELFTEST_LANES=1`, X11): background
//! element actions on two applications at once, through the broker's own host loop and relay
//! over the real provider, with a fake Gateway on the loopback. It needs what the element
//! actions' run needs: `python3-gi` with GTK 3, `at-spi2-core` and a session bus.
//!
//! The applications are GTK 3 processes of their own. One of them is made to hang its main
//! thread, and an action on another must be answered while the first is still waited for.
//! All the while a further window has the keyboard focus and is typed into, standing for the
//! person: the focus, the active window, the pointer and the clipboard must stay theirs.

use super::{now, Rig, DEVICE, EPOCH, WAIT};
use crate::common::{ms, percentile, trials, Report, Rng, STOP_P95_LIMIT_MS};
use crate::elements::{app_of, Desk, Gtk, Typing};
use dewee_device_host::host::ProviderSetup;
use dewee_provider_linux::x11::X11System;
use dewee_provider_linux::{LinuxProvider, OwnProcesses};
use serde_json::{json, Value};
use std::process::ExitCode;
use std::time::{Duration, Instant};

const A: &str = "Dewee selftest: application A";
const B: &str = "Dewee selftest: application B";
const LONG_A: &str = "Dewee selftest: a long list A";
const LONG_B: &str = "Dewee selftest: a long list B";
const C: &str = "Dewee selftest: application C";
const PERSON: &str = "Dewee selftest: the person";
const CLIPBOARD: &str = "the person's own clipboard";
const ACTIONS: [&str; 4] = [
    "elements.find",
    "elements.read",
    "elements.press",
    "elements.set_value",
];
/// How long application A's main thread is held for.
const HANG: Duration = Duration::from_secs(12);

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

fn saved(app: &mut Gtk) -> Result<u64, String> {
    let state = app.state()?;
    state["saved"]
        .as_u64()
        .ok_or_else(|| format!("no count in {state}"))
}

/// The fixtures and the applications their windows run as.
struct Apps {
    a: Gtk,
    b: Gtk,
    c: Gtk,
    /// A, B, the two long lists, and C.
    ids: [String; 5],
}

/// While A's main thread hangs with a command on it in flight, B is acted on.
fn hung_step(rig: &mut Rig, apps: &mut Apps) -> Result<String, String> {
    let on_a = rig.background_grant(&apps.ids[0], "session-a")?;
    let on_b = rig.background_grant(&apps.ids[1], "session-b")?;
    let save_a = rig.named(&on_a, "Save")?;
    let save_b = rig.named(&on_b, "Save")?;
    let (saved_a, saved_b) = (saved(&mut apps.a)?, saved(&mut apps.b)?);
    apps.a
        .ask(json!({"cmd": "hang", "seconds": HANG.as_secs()}))?;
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
    let (after_a, after_b) = (saved(&mut apps.a)?, saved(&mut apps.b)?);
    if after_b != saved_b + 1 || after_a != saved_a {
        return Err(format!(
            "{detail}; but A saved {saved_a} then {after_a}, B {saved_b} then {after_b}"
        ));
    }
    Ok(detail)
}

/// Two sessions, each reading a long list of its own application: alone, then at once.
fn overlap_step(rig: &mut Rig, apps: &Apps) -> Result<String, String> {
    let on_a = rig.background_grant(&apps.ids[2], "session-a")?;
    let on_b = rig.background_grant(&apps.ids[3], "session-b")?;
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
fn order_step(rig: &mut Rig, apps: &mut Apps) -> Result<String, String> {
    let one = rig.background_grant(&apps.ids[0], "session-a")?;
    let other = rig.background_grant(&apps.ids[0], "session-b")?;
    let saves = [rig.named(&one, "Save")?, rig.named(&other, "Save")?];
    let (_, alone) = rig.one(&one, "elements.press", saves[0].clone())?;
    let before = saved(&mut apps.a)?;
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
    let after = saved(&mut apps.a)?;
    if after != before + 4 {
        return Err(format!("saved {before} then {after}"));
    }
    Ok(format!(
        "four presses answered in the order sent, {} ms in all, one alone {} ms",
        together.as_millis(),
        alone.as_millis()
    ))
}

/// A write to the first window of an application waits for a lane; meanwhile a modal
/// dialog, its second window, opens over it. The write is refused, not delivered behind it.
fn dialog_step(rig: &mut Rig, apps: &mut Apps) -> Result<String, String> {
    let on_a = rig.background_grant(&apps.ids[2], "session-a")?;
    let on_b = rig.background_grant(&apps.ids[3], "session-b")?;
    let on_c = rig.background_grant(&apps.ids[4], "session-c")?;
    let mut write = rig.named(&on_c, "Title")?;
    write["value"] = json!("written behind a dialog");
    let before = apps.c.state()?["title"].clone();
    // Both lanes are taken, so the write waits for one.
    let first = rig.element(&on_a, "elements.find", json!({}))?;
    let second = rig.element(&on_b, "elements.find", json!({}))?;
    let waiting = rig.element(&on_c, "elements.set_value", write)?;
    apps.c.ask(json!({"cmd": "dialog"}))?;
    let answers = rig.answers(&[&first, &second, &waiting])?;
    if answers[0].id == waiting {
        return Err("the write did not wait for a lane".into());
    }
    let refused = answers
        .iter()
        .find(|a| a.id == waiting)
        .ok_or("the write was not answered")?;
    let after = apps.c.state()?["title"].clone();
    if refused.code() != "target_unavailable" || after != before {
        return Err(format!(
            "the write was answered {}, the field went from {before} to {after}",
            refused.code()
        ));
    }
    Ok("the queued write to the window under the dialog was refused target_unavailable".into())
}

/// The stop hotkey pressed while both lanes read a long list: until both commands are
/// answered.
fn stop_step(rig: &mut Rig, apps: &Apps, desk: &Desk) -> Result<String, String> {
    let trials = trials();
    let mut rng = Rng::new();
    let mut measured = Vec::new();
    let mut finished_first = 0;
    // How long one read takes, so that the press lands inside it.
    let whole = {
        let under = rig.background_grant(&apps.ids[2], "session-a")?;
        rig.one(&under, "elements.find", json!({}))?.1
    };
    let span = u64::try_from(whole.as_millis()).unwrap_or(1_000);
    for _ in 0..trials {
        let on_a = rig.background_grant(&apps.ids[2], "session-a")?;
        let on_b = rig.background_grant(&apps.ids[3], "session-b")?;
        let first = rig.element(&on_a, "elements.find", json!({}))?;
        let second = rig.element(&on_b, "elements.find", json!({}))?;
        let wait = Duration::from_millis(rng.between(5, (span * 3 / 4).max(6)));
        let from = Instant::now();
        while from.elapsed() < wait {
            rig.pump()?;
            std::thread::sleep(Duration::from_micros(500));
        }
        let pressed = Instant::now();
        desk.stop_hotkey()?;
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
        // Nothing more runs until the person resumes.
        let after = rig.element(&on_a, "elements.find", json!({}))?;
        let refused = rig.answers(&[&after])?.remove(0);
        if refused.code() == "succeeded" {
            return Err("a command ran after the stop".into());
        }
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

pub fn run() -> ExitCode {
    let mut report = Report::new("Linux X11, element lanes through the broker");
    if let Err(e) = scenario(&mut report) {
        report.check("setup", Err(e));
    }
    report.finish()
}

fn scenario(report: &mut Report) -> Result<(), String> {
    let a = Gtk::open("app", A, (560, 20), true)?;
    let b = Gtk::open("app", B, (900, 20), true)?;
    let _long_a = Gtk::open("big", LONG_A, (200, 420), true)?;
    let _long_b = Gtk::open("big", LONG_B, (580, 420), true)?;
    let c = Gtk::open("app", C, (900, 420), true)?;
    // Opened last, so it has the focus.
    let mut person = Gtk::open("person", PERSON, (20, 40), true)?;
    let desk = Desk::open()?;
    // The pointer rests on the person's window.
    desk.rest_pointer(100, 100)?;
    let ids = {
        // Only to learn the applications' ids: it lets go of the hotkey before the broker
        // registers it.
        let system = X11System::connect(|| {}).map_err(|e| e.to_string())?;
        let id = |title| app_of(&system, title).map(|app| format!("app:{}", app.as_str()));
        [id(A)?, id(B)?, id(LONG_A)?, id(LONG_B)?, id(C)?]
    };
    let mut apps = Apps { a, b, c, ids };
    let mut rig = Rig::start("linux", |setup: ProviderSetup<'_>| {
        let switch = setup.switch.clone();
        let system = X11System::connect(move || switch.trip()).map_err(|e| e.to_string())?;
        if let Some(problem) = system.hotkey_problem() {
            return Err(problem);
        }
        // The fixtures are processes this one started; only for them, none counts as
        // Dewee's own.
        Ok(LinuxProvider::new(system)
            .own_processes(OwnProcesses::new(&[]))
            .interrupt_on(setup.switch.interrupt_lane()))
    })?;
    report.check(
        "declared concurrency",
        match rig.declared_concurrency() {
            Some(2) => Ok("max_concurrent 2".into()),
            other => Err(format!("{other:?}")),
        },
    );
    person.ask(json!({"cmd": "copy", "text": CLIPBOARD}))?;
    std::thread::sleep(Duration::from_secs(4));
    let before = desk.seen()?;
    let typing = Typing::start()?;
    report.check(
        "a hung application does not hold back another",
        hung_step(&mut rig, &mut apps),
    );
    report.check(
        "two sessions on two applications overlap",
        overlap_step(&mut rig, &apps),
    );
    report.check(
        "commands on one application run in order",
        order_step(&mut rig, &mut apps),
    );
    // Stopped by the hotkey, which types over the person's window: their text is compared
    // first.
    let sent = typing.finish();
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut typed = person.state()?;
    while typed["title"].as_str().map_or(0, str::len) < sent && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(200));
        typed = person.state()?;
    }
    let text = typed["title"].as_str().unwrap_or_default();
    report.check(
        "the person kept typing",
        if text == "a".repeat(sent) {
            Ok(format!("all {sent} keys arrived in their window"))
        } else {
            Err(format!("{sent} keys sent, the window holds {text:?}"))
        },
    );
    let after = desk.seen()?;
    let clipboard = person.ask(json!({"cmd": "paste_read"}))?;
    report.check(
        "focus, active window, pointer and clipboard",
        if before == after && clipboard["text"] == CLIPBOARD {
            Ok("unchanged".into())
        } else {
            Err(format!("before {before:?}, after {after:?}, {clipboard}"))
        },
    );
    report.check(
        "a dialog opened over a waiting write",
        dialog_step(&mut rig, &mut apps),
    );
    report.check(
        "stop with two lanes running",
        stop_step(&mut rig, &apps, &desk),
    );
    Ok(())
}
