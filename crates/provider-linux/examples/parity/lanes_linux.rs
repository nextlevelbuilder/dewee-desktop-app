//! The element lanes' run of the Linux self-test (`DEWEE_SELFTEST_LANES=1`, X11). It needs
//! what the element actions' run needs: `python3-gi` with GTK 3, `at-spi2-core` and a
//! session bus. The applications are GTK 3 processes of their own, and a further window
//! has the keyboard focus and is typed into, standing for the person: the focus, the
//! active window, the pointer and the clipboard must stay theirs.

use crate::common::Report;
use crate::elements::{app_of, Desk, Gtk, Typing};
use crate::revoke::lanes::{self, Apps, HANG};
use crate::revoke::Rig;
use dewee_device_host::host::ProviderSetup;
use dewee_provider_linux::x11::X11System;
use dewee_provider_linux::{LinuxProvider, OwnProcesses};
use serde_json::json;
use std::process::ExitCode;
use std::time::{Duration, Instant};

const A: &str = "Dewee selftest: application A";
const B: &str = "Dewee selftest: application B";
const LONG_A: &str = "Dewee selftest: a long list A";
const LONG_B: &str = "Dewee selftest: a long list B";
const C: &str = "Dewee selftest: application C";
const PERSON: &str = "Dewee selftest: the person";
const CLIPBOARD: &str = "the person's own clipboard";

/// The fixtures and the applications their windows run as.
struct Fixtures {
    a: Gtk,
    b: Gtk,
    c: Gtk,
    /// A, B, the two long lists, and C.
    ids: [String; 5],
    desk: Desk,
}

impl Apps for Fixtures {
    fn id(&self, n: usize) -> &str {
        &self.ids[n]
    }

    fn button(&self) -> &'static str {
        "Save"
    }

    fn pressed(&mut self, n: usize) -> Result<u64, String> {
        let app = if n == 0 { &mut self.a } else { &mut self.b };
        let state = app.state()?;
        state["saved"]
            .as_u64()
            .ok_or_else(|| format!("no count in {state}"))
    }

    fn hang(&mut self) -> Result<(), String> {
        self.a
            .ask(json!({"cmd": "hang", "seconds": HANG.as_secs()}))
            .map(|_| ())
    }

    fn field(&self) -> &'static str {
        "Title"
    }

    fn written(&mut self) -> Result<String, String> {
        let state = self.c.state()?;
        state["title"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| format!("no field in {state}"))
    }

    fn open_dialog(&mut self) -> Result<(), String> {
        self.c.ask(json!({"cmd": "dialog"})).map(|_| ())
    }

    fn stop_hotkey(&mut self) -> Result<(), String> {
        self.desk.stop_hotkey()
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
    let mut apps = Fixtures { a, b, c, ids, desk };
    let mut rig = Rig::start("linux", |setup: ProviderSetup<'_>| {
        let switch = setup.switch.clone();
        let system = X11System::connect(move || lanes::trip(&switch)).map_err(|e| e.to_string())?;
        if let Some(problem) = system.hotkey_problem() {
            return Err(problem);
        }
        // The fixtures are processes this one started; only for them, none counts as
        // Dewee's own.
        Ok(LinuxProvider::new(system)
            .own_processes(OwnProcesses::new(&[]))
            .interrupt_on(setup.switch.interrupt_lane()))
    })?;
    report.check("declared concurrency", lanes::declared(&mut rig));
    person.ask(json!({"cmd": "copy", "text": CLIPBOARD}))?;
    std::thread::sleep(Duration::from_secs(4));
    let before = apps.desk.seen()?;
    let typing = Typing::start()?;
    lanes::steps(report, &mut rig, &mut apps);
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
    let after = apps.desk.seen()?;
    let clipboard = person.ask(json!({"cmd": "paste_read"}))?;
    report.check(
        "focus, active window, pointer and clipboard",
        if before == after && clipboard["text"] == CLIPBOARD {
            Ok("unchanged".into())
        } else {
            Err(format!("before {before:?}, after {after:?}, {clipboard}"))
        },
    );
    lanes::dialog(report, &mut rig, &mut apps);
    lanes::stop(report, &mut rig, &mut apps);
    Ok(())
}
