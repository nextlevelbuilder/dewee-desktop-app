//! The checks before typing (`DEWEE_SELFTEST_PASSWORD=1`, X11): text, keys and paste sent by
//! the provider to GTK 3 windows of processes of their own, read over the session's real
//! accessibility bus (AT-SPI2). With `DEWEE_SELFTEST_BROWSER`, also to a web page, which
//! shows what reached its fields in its title. It needs `python3-gi` with GTK 3,
//! `at-spi2-core`, a session bus and a window manager. It replaces the clipboard.

use crate::common::{ms, trials, Load, Report, Rng, StopRun};
use crate::elements::{app_of, Desk, Gtk, SETTLE};
use dewee_desktop_control::{
    ActionOutput, AppId, Button, CaptureId, DesktopAction, DesktopProvider, FocusConstraint,
    KeyCombo, OsPoint, PixelPoint, ProviderError, WindowInfo,
};
use dewee_device_broker::{LaneState, StopLane};
use dewee_provider_linux::x11::X11System;
use dewee_provider_linux::{Backend, LinuxProvider, OwnProcesses};
use serde_json::{json, Value};
use std::process::{Child, Command, ExitCode, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const LOGIN_TITLE: &str = "Dewee selftest: sign in";
const SILENT_TITLE: &str = "Dewee selftest: sign in, not published";
/// How long a program is stopped for in the steps where it does not answer.
const HANG: Duration = Duration::from_secs(3);

/// A page that says in its title what its fields hold: the user name, and how long the
/// password is.
const PAGE: &str = r#"<!doctype html><meta charset="utf-8"><title>pw</title>
<input id="u" aria-label="User" autofocus> <input id="p" type="password" aria-label="Password">
<script>
  const show = () => { document.title = `pw u=${u.value} p=${p.value.length} .`; };
  u.oninput = p.oninput = show;
  show();
</script>"#;

type Outcome = Result<ActionOutput, ProviderError>;

struct Typist {
    p: LinuxProvider<X11System>,
    lane: Arc<StopLane>,
    stopped_at: Arc<Mutex<Option<Instant>>>,
}

impl Typist {
    fn open() -> Result<Self, String> {
        let lane = Arc::new(StopLane::new());
        let stopped_at = Arc::new(Mutex::new(None));
        let (hotkey_lane, at) = (Arc::clone(&lane), Arc::clone(&stopped_at));
        let system = X11System::connect(move || {
            if let Ok(mut at) = at.lock() {
                hotkey_lane.stop();
                at.get_or_insert_with(Instant::now);
            }
        })
        .map_err(|e| e.to_string())?;
        if let Some(problem) = system.hotkey_problem() {
            return Err(problem);
        }
        // The fixtures are processes this one started.
        let p = LinuxProvider::new(system)
            .own_processes(OwnProcesses::new(&[]))
            .interrupt_on(Arc::clone(&lane));
        Ok(Self {
            p,
            lane,
            stopped_at,
        })
    }

    fn windows(&self) -> Vec<WindowInfo> {
        self.p.backend().windows()
    }

    fn act(&mut self, app: &AppId, action: &DesktopAction, points: &[OsPoint]) -> Outcome {
        let focus = FocusConstraint::App(app.clone());
        let out = self.p.preflight(action);
        let out = out.and_then(|()| self.p.perform(action, points, &focus));
        std::thread::sleep(SETTLE);
        out
    }

    fn text(&mut self, app: &AppId, text: &str) -> Outcome {
        self.act(app, &DesktopAction::TypeText { text: text.into() }, &[])
    }

    fn key(&mut self, app: &AppId, names: &[&str]) -> Outcome {
        let names: Vec<String> = names.iter().map(|n| (*n).to_owned()).collect();
        let combo = KeyCombo::parse(&names).map_err(|_| ProviderError::UnsupportedAction)?;
        self.act(app, &DesktopAction::KeyPress { combo }, &[])
    }

    fn click(&mut self, app: &AppId, button: Button, at: (f64, f64)) -> Outcome {
        let action = DesktopAction::PointerClick {
            capture: CaptureId::new("selftest").map_err(|_| ProviderError::TargetGone)?,
            at: PixelPoint { x: 0, y: 0 },
            button,
            count: 1,
            modifiers: Vec::new(),
        };
        let at = OsPoint { x: at.0, y: at.1 };
        self.act(app, &action, &[at])
    }
}

fn wanted(out: Outcome, want: Result<(), ProviderError>) -> Result<String, String> {
    match (out, want) {
        (Ok(_), Ok(())) => Ok("sent".into()),
        (Err(e), Err(w)) if e == w => Ok(format!("{w:?}")),
        (out, want) => Err(format!("wanted {want:?}, got {:?}", out.map(drop))),
    }
}

const REFUSED: Result<(), ProviderError> = Err(ProviderError::SecureInput);
const CUT: Result<(), ProviderError> = Err(ProviderError::FailedAfterStart);

/// The login window and what drives it.
struct Login {
    t: Typist,
    gtk: Gtk,
    app: AppId,
}

impl Login {
    /// Empties the fields and gives `on` the focus, by the program itself.
    fn reset(&mut self, on: &str) -> Result<(), String> {
        self.gtk.ask(json!({"cmd": "clear"}))?;
        self.gtk.ask(json!({"cmd": "focus", "on": on}))?;
        // Past the longest wait for an earlier Tab or Enter to show.
        std::thread::sleep(Duration::from_millis(5_100));
        Ok(())
    }

    fn holds(&mut self, user: &str, password: &str, notes: &str) -> Result<(), String> {
        std::thread::sleep(SETTLE);
        let got = self.gtk.ask(json!({"cmd": "login"}))?;
        let want = json!({"user": user, "password": password, "notes": notes});
        (got == want)
            .then_some(())
            .ok_or_else(|| format!("the fields hold {got}, not {want}"))
    }

    fn at(&mut self, field: &str) -> Result<(f64, f64), String> {
        let places: Value = self.gtk.ask(json!({"cmd": "where"}))?;
        let at = |i: usize| places[field][i].as_f64().ok_or("no place");
        Ok((at(0)?, at(1)?))
    }
}

fn steps(report: &mut Report, l: &mut Login) {
    let step = |l: &mut Login| {
        l.reset("user")?;
        let sent = wanted(l.t.text(&l.app, "alice"), Ok(()))?;
        l.holds("alice", "", "")?;
        Ok(sent)
    };
    report.check("a text field takes the text", step(l));

    let step = |l: &mut Login| {
        l.reset("password")?;
        let refused = wanted(l.t.text(&l.app, "secret"), REFUSED)?;
        l.holds("", "", "")?;
        Ok(refused)
    };
    report.check("a focused password field takes no text", step(l));

    let step = |l: &mut Login| {
        l.reset("password")?;
        let clip = DesktopAction::ClipboardWrite {
            text: "pasted".into(),
        };
        wanted(l.t.act(&l.app, &clip, &[]), Ok(()))?;
        for combo in [
            &["a"][..],
            &["space"],
            &["enter"],
            &["ctrl", "v"],
            &["backspace"],
            &["delete"],
            &["ctrl", "a"],
            &["ctrl", "c"],
            &["ctrl", "x"],
            &["left"],
        ] {
            wanted(l.t.key(&l.app, combo), REFUSED).map_err(|e| format!("{combo:?}: {e}"))?;
        }
        l.holds("", "", "")?;
        wanted(l.t.key(&l.app, &["escape"]), Ok(()))?;
        Ok("text, editing and copy keys refused; escape sent".into())
    };
    report.check("keys in a password field", step(l));

    let step = |l: &mut Login| {
        l.reset("user")?;
        let cut = wanted(l.t.text(&l.app, "bob\tsecret"), CUT)?;
        l.holds("bob", "", "")?;
        wanted(l.t.text(&l.app, "secret"), REFUSED)?;
        l.holds("bob", "", "")?;
        wanted(l.t.key(&l.app, &["shift", "tab"]), Ok(()))?;
        wanted(l.t.text(&l.app, "carol"), Ok(()))?;
        l.holds("carol", "", "")?;
        Ok(format!("{cut}; a Tab out and back lets text in again"))
    };
    report.check("Tab within a text into the password field", step(l));

    let step = |l: &mut Login| {
        l.reset("user")?;
        let password = l.at("password")?;
        wanted(l.t.click(&l.app, Button::Left, password), Ok(()))?;
        let refused = wanted(l.t.text(&l.app, "secret"), REFUSED)?;
        l.holds("", "", "")?;
        let user = l.at("user")?;
        wanted(l.t.click(&l.app, Button::Left, user), Ok(()))?;
        wanted(l.t.text(&l.app, "dan"), Ok(()))?;
        l.holds("dan", "", "")?;
        Ok(format!("{refused}; a click elsewhere lets text in again"))
    };
    report.check("text after a click on the password field", step(l));

    let step = |l: &mut Login| {
        l.reset("user")?;
        let password = l.at("password")?;
        wanted(l.t.click(&l.app, Button::Left, password), Ok(()))?;
        // The program puts the focus elsewhere: the click still holds.
        l.gtk.ask(json!({"cmd": "focus", "on": "user"}))?;
        std::thread::sleep(SETTLE);
        let refused = wanted(l.t.text(&l.app, "secret"), REFUSED)?;
        l.holds("", "", "")?;
        // Only a click elsewhere, or the person, ends the hold.
        let user = l.at("user")?;
        wanted(l.t.click(&l.app, Button::Left, user), Ok(()))?;
        Ok(refused)
    };
    report.check("a click holds whatever the program reports", step(l));

    let step = |l: &mut Login| {
        l.reset("user")?;
        let password = l.at("password")?;
        let refused = wanted(l.t.click(&l.app, Button::Middle, password), REFUSED)?;
        l.holds("", "", "")?;
        Ok(refused)
    };
    report.check("a middle click on the password field", step(l));

    let step = |l: &mut Login| {
        l.reset("notes")?;
        let sent = wanted(l.t.text(&l.app, "one\ntwo\n\tthree"), Ok(()))?;
        l.holds("", "", "one\ntwo\n\tthree")?;
        Ok(sent)
    };
    report.check("Enter and Tab in a field of several lines", step(l));

    let step = |l: &mut Login| {
        l.reset("notes")?;
        let long = "checked before every piece. ".repeat(20);
        let started = Instant::now();
        wanted(l.t.text(&l.app, &long), Ok(()))?;
        let took = started.elapsed().saturating_sub(SETTLE);
        l.holds("", "", &long)?;
        Ok(format!(
            "{} characters in {} ms",
            long.len(),
            took.as_millis()
        ))
    };
    report.check("a long text with the checks", step(l));

    let step = |l: &mut Login| {
        l.reset("user")?;
        l.gtk
            .ask(json!({"cmd": "hang", "seconds": HANG.as_secs()}))?;
        std::thread::sleep(Duration::from_millis(100));
        let started = Instant::now();
        let refused = wanted(l.t.text(&l.app, "late"), REFUSED)?;
        let took = started.elapsed().saturating_sub(SETTLE);
        std::thread::sleep(HANG);
        l.holds("", "", "")?;
        Ok(format!("{refused} after {} ms", took.as_millis()))
    };
    report.check("a program that stops answering", step(l));
}

/// A program that publishes nothing on the accessibility bus cannot be asked: what the
/// documentation says remains.
fn unpublished_step() -> Result<String, String> {
    let mut gtk = Gtk::open("login", SILENT_TITLE, (420, 40), false)?;
    let mut t = Typist::open()?;
    let app = app_of(t.p.backend(), SILENT_TITLE)?;
    gtk.ask(json!({"cmd": "focus", "on": "password"}))?;
    std::thread::sleep(Duration::from_secs(1));
    let sent = wanted(t.text(&app, "open"), Ok(()))?;
    let got = gtk.ask(json!({"cmd": "login"}))?;
    if got["password"] != "open" {
        return Err(format!("the fields hold {got}"));
    }
    Ok(format!("{sent}, into its password field"))
}

struct Browser {
    child: Child,
    _profile: tempfile::TempDir,
}

impl Browser {
    fn open(program: &str) -> Result<Self, String> {
        let profile = tempfile::tempdir().map_err(|e| e.to_string())?;
        let page = profile.path().join("page.html");
        std::fs::write(&page, PAGE).map_err(|e| e.to_string())?;
        let mut command = Command::new(program);
        command.arg(format!(
            "--user-data-dir={}",
            profile.path().join("profile").display()
        ));
        // The page is the test's own, and a test machine may not allow the sandbox.
        command.args([
            "--no-sandbox",
            "--no-first-run",
            "--no-default-browser-check",
        ]);
        command.args(["--force-renderer-accessibility", "--disable-gpu"]);
        command.args(["--password-store=basic", "--window-size=600,400"]);
        command.args(["--window-position=500,40"]);
        command.arg(format!("file://{}", page.display()));
        command.stdout(Stdio::null()).stderr(Stdio::null());
        command.envs([("ACCESSIBILITY_ENABLED", "1")]);
        let child = command
            .spawn()
            .map_err(|e| format!("{program} could not start: {e}"))?;
        Ok(Self {
            child,
            _profile: profile,
        })
    }
}

impl Drop for Browser {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        // Its helpers leave a moment later, and then the profile can be removed.
        std::thread::sleep(Duration::from_secs(1));
    }
}

/// The page's window, once its title starts with `holds`.
fn page(t: &Typist, holds: &str) -> Result<WindowInfo, String> {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let windows = t.windows();
        if let Some(w) = windows.iter().find(|w| w.title.starts_with(holds)) {
            return Ok(w.clone());
        }
        if Instant::now() > deadline {
            let titles: Vec<_> = windows.iter().map(|w| w.title.clone()).collect();
            return Err(format!("no window titled {holds:?} among {titles:?}"));
        }
        std::thread::sleep(SETTLE);
    }
}

fn browser_step(program: &str) -> Result<String, String> {
    let _browser = Browser::open(program)?;
    let mut t = Typist::open()?;
    let window = page(&t, "pw u= p=0 .")?;
    std::thread::sleep(Duration::from_secs(2));
    let front = DesktopAction::FocusWindow {
        window: window.id.clone(),
    };
    wanted(t.act(&window.app, &front, &[]), Ok(()))?;
    let cut = wanted(t.text(&window.app, "carol\tsecret"), CUT)?;
    page(&t, "pw u=carol p=0 .")?;
    wanted(t.text(&window.app, "secret"), REFUSED)?;
    wanted(t.key(&window.app, &["a"]), REFUSED)?;
    page(&t, "pw u=carol p=0 .")?;
    wanted(t.key(&window.app, &["shift", "tab"]), Ok(()))?;
    wanted(t.text(&window.app, "erin"), Ok(()))?;
    page(&t, "pw u=erin p=0 .")?;
    Ok(format!("{cut} at the password field, which stayed empty"))
}

/// The hotkey pressed while the check waits on a program that does not answer: how long
/// until the action returns, with nothing sent.
fn stop_run(gtk: &mut Gtk, load: &str) -> Result<StopRun, String> {
    let trials = trials();
    let mut run = StopRun {
        scenario: "asking a program that does not answer".into(),
        load: load.to_owned(),
        trials,
        ..StopRun::default()
    };
    let mut rng = Rng::new();
    let desk = Arc::new(Desk::open()?);
    for _ in 0..trials {
        let mut t = Typist::open()?;
        let app = app_of(t.p.backend(), LOGIN_TITLE)?;
        gtk.ask(json!({"cmd": "clear"}))?;
        gtk.ask(json!({"cmd": "focus", "on": "user"}))?;
        gtk.ask(json!({"cmd": "hang", "seconds": 2}))?;
        std::thread::sleep(Duration::from_millis(50));
        let wait = Duration::from_millis(rng.between(5, 800));
        let presser = Arc::clone(&desk);
        let pressed = std::thread::spawn(move || {
            std::thread::sleep(wait);
            let at = Instant::now();
            presser.stop_hotkey().map(|()| at)
        });
        let action = DesktopAction::TypeText {
            text: "never".into(),
        };
        let out = t.p.perform(&action, &[], &FocusConstraint::App(app));
        let returned = Instant::now();
        let at = pressed.join().map_err(|_| "the press failed")??;
        std::thread::sleep(Duration::from_millis(100));
        let stopped = t.stopped_at.lock().ok().and_then(|at| *at);
        match (stopped, out) {
            (None, _) => run.missed.push("the press did not stop the lane".into()),
            // It had refused before the press: not measured.
            (Some(_), _) if returned < at => run.finished_first += 1,
            (Some(_), Ok(_)) => run.missed.push("text was sent".into()),
            (Some(stopped), Err(_)) => {
                run.to_lane.push(ms(at, stopped));
                run.to_return.push(ms(at, returned));
                run.to_last_input.push(0.0);
            }
        }
        if t.lane.state() == LaneState::Running {
            run.missed.push("the lane kept running".into());
        }
        drop(t);
        std::thread::sleep(Duration::from_secs(2));
        let got = gtk.ask(json!({"cmd": "login"}))?;
        if got["user"] != "" {
            run.missed.push(format!("something arrived: {got}"));
        }
    }
    Ok(run)
}

pub fn run() -> ExitCode {
    let mut report = Report::new("Linux X11, password fields and typed input over AT-SPI");
    if let Err(e) = scenario(&mut report) {
        report.check("setup", Err(e));
    }
    report.finish()
}

fn scenario(report: &mut Report) -> Result<(), String> {
    report.note(format!(
        "X display {}; GTK 3 windows in processes of their own, read over the session's \
         accessibility bus",
        std::env::var("DISPLAY").unwrap_or_default()
    ));
    report.check(
        "a program that publishes nothing is typed into",
        unpublished_step(),
    );
    let gtk = Gtk::open("login", LOGIN_TITLE, (20, 40), true)?;
    let t = Typist::open()?;
    let app = app_of(t.p.backend(), LOGIN_TITLE)?;
    let mut login = Login { t, gtk, app };
    steps(report, &mut login);
    // The session holds the hotkey's grab; each trial takes its own.
    let Login { t, mut gtk, .. } = login;
    drop(t);
    report.stop_run(stop_run(&mut gtk, "idle")?);
    let load = Load::start()?;
    let name = format!("{} CPU burners", load.processes());
    report.stop_run(stop_run(&mut gtk, &name)?);
    drop(load);
    drop(gtk);
    match std::env::var("DEWEE_SELFTEST_BROWSER") {
        Ok(program) => report.check("a web page's password field", browser_step(&program)),
        Err(_) => report.note("no DEWEE_SELFTEST_BROWSER: the web page step did not run"),
    }
    Ok(())
}
