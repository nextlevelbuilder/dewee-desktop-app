//! The element actions on a web page in a real browser: what a page blocks with a dialog
//! of its own is not acted on behind it. `DEWEE_SELFTEST_BROWSER` names a Chromium-based
//! browser; without it the steps are noted as not run. The page is a file of the test's own,
//! in a new profile.

use super::{describe, Desk, Session, PERSON_TITLE, SETTLE};
use crate::common::{same_text, Report, VIETNAMESE_NFD};
use dewee_desktop_control::{ActionOutput, ElementView, RunError};
use dewee_device_protocol::FailureCode;
use dewee_provider_linux::Backend;
use serde_json::{json, Value};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const PAGE_TITLE: &str = "Dewee selftest: a web page";
/// The dialogs' own button. A browser's controls have names too, such as a tab's "Close".
const ANSWER: &str = "Answer no";

/// A button and a field, and three ways a page asks something of its own before anything
/// else may be done: a dialog marked modal, the same inside a wrapper placed off screen
/// (where many pages put theirs), and the browser's own modal dialog.
const PAGE: &str = r#"<!doctype html>
<meta charset="utf-8">
<title>Dewee selftest: a web page</title>
<body>
<button onclick="bought.textContent = 'bought ' + ++count">Buy</button>
<input type="text" aria-label="Note">
<p id="bought">bought 0</p>
<button onclick="ask(document.body)">Ask in the page</button>
<button onclick="ask(wrapper)">Ask from a wrapper</button>
<button onclick="native.showModal()">Ask natively</button>
<div id="wrapper" style="position:absolute;left:-9999px;top:-9999px;width:1px;height:1px"></div>
<dialog id="native"><p>Sure?</p><button onclick="native.close()">Answer no</button></dialog>
<script>
let count = 0;
function ask(where) {
  const dialog = document.createElement('div');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', 'Sure?');
  dialog.style = 'position:fixed;top:40%;left:30%;width:240px;height:120px;background:#ddd';
  const close = document.createElement('button');
  close.textContent = 'Answer no';
  close.onclick = () => dialog.remove();
  dialog.append(close);
  where.append(dialog);
}
</script>
"#;

struct Browser {
    child: Child,
    _profile: tempfile::TempDir,
}

impl Browser {
    fn open(program: &str) -> Result<Self, String> {
        let profile = tempfile::tempdir().map_err(|e| e.to_string())?;
        let page = profile.path().join("page.html");
        std::fs::write(&page, PAGE).map_err(|e| e.to_string())?;
        let child = Command::new(program)
            .arg(format!(
                "--user-data-dir={}",
                profile.path().join("profile").display()
            ))
            // The page is the test's own, and a test machine may not allow the sandbox.
            .args([
                "--no-sandbox",
                "--no-first-run",
                "--no-default-browser-check",
            ])
            .args(["--force-renderer-accessibility", "--disable-gpu"])
            .args(["--password-store=basic", "--window-size=700,500"])
            .args(["--window-position=500,40"])
            .arg(format!("file://{}", page.display()))
            .env("ACCESSIBILITY_ENABLED", "1")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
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

struct Page {
    session: Session,
}

impl Page {
    fn find(&mut self) -> Result<Vec<ElementView>, String> {
        match self.session.run(0, "elements.find", json!({})) {
            Ok(ActionOutput::Elements { elements, .. }) => Ok(elements),
            Ok(other) => Err(format!("unexpected {other:?}")),
            Err(e) => Err(format!("elements.find {}", describe(&e))),
        }
    }

    /// The elements once one named `name` is among them: a page takes a moment to tell
    /// what changed.
    fn once_listed(&mut self, name: &str) -> Result<Vec<ElementView>, String> {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let elements = self.find();
            match elements {
                Ok(elements) if elements.iter().any(|e| e.name == name) => return Ok(elements),
                elements if Instant::now() > deadline => {
                    let names = elements.map(|e| e.into_iter().map(|e| e.name).collect::<Vec<_>>());
                    return Err(format!("no element {name:?} among {names:?}"));
                }
                _ => std::thread::sleep(SETTLE),
            }
        }
    }

    fn named(&mut self, name: &str) -> Result<ElementView, String> {
        self.once_listed(name)?
            .into_iter()
            .find(|e| e.name == name)
            .ok_or_else(|| format!("no element {name:?}"))
    }

    fn on(
        &mut self,
        action: &str,
        element: &ElementView,
        value: Option<&str>,
    ) -> Result<ActionOutput, RunError> {
        let mut args: Value = json!({
            "window_id": element.window.as_str(),
            "element_id": element.element_id,
        });
        if let Some(value) = value {
            args["value"] = json!(value);
        }
        let out = self.session.run(0, action, args);
        std::thread::sleep(SETTLE);
        out
    }

    fn press(&mut self, name: &str) -> Result<(), String> {
        let element = self.named(name)?;
        self.on("elements.press", &element, None)
            .map(drop)
            .map_err(|e| format!("press {name:?} {}", describe(&e)))
    }
}

/// A page with nothing over it is acted on.
fn open_page_step(page: &mut Page) -> Result<String, String> {
    page.press("Buy")?;
    page.once_listed("bought 1")?;
    let note = page.named("Note")?;
    if !note.set_value {
        return Ok("pressed; the browser offers no way to set a field's text".into());
    }
    page.on("elements.set_value", &note, Some(VIETNAMESE_NFD))
        .map_err(|e| format!("set_value {}", describe(&e)))?;
    match page.on("elements.read", &note, None) {
        Ok(ActionOutput::Element(read)) => {
            same_text(VIETNAMESE_NFD, read.value.as_deref().unwrap_or_default())?;
        }
        other => return Err(format!("elements.read: {other:?}")),
    }
    Ok("pressed, and a field set and read back".into())
}

/// While the dialog `opener` opens is up, nothing behind it is acted on.
fn dialog_step(page: &mut Page, opener: &str) -> Result<String, String> {
    let buy = page.named("Buy")?;
    let bought = |elements: &[ElementView]| {
        elements
            .iter()
            .find(|e| e.name.starts_with("bought "))
            .map(|e| e.name.clone())
    };
    let before = bought(&page.find()?).ok_or("the count is not listed")?;
    page.press(opener)?;
    let elements = page.once_listed(ANSWER)?;
    let close_enabled = elements.iter().any(|e| e.name == ANSWER && e.enabled);
    let behind = elements.iter().find(|e| e.name == "Buy");
    let behind_shown = match behind {
        Some(e) if e.enabled => return Err("Buy stayed enabled behind the dialog".into()),
        Some(_) => "listed as disabled",
        None => "not listed",
    };
    match page.on("elements.press", &buy, None) {
        Err(RunError::Refused(FailureCode::TargetUnavailable)) => {}
        other => return Err(format!("press behind the dialog: {other:?}")),
    }
    if !close_enabled {
        return Err("the dialog's own button is disabled".into());
    }
    page.press(ANSWER)?;
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let elements = page.once_listed("Buy")?;
        if elements.iter().any(|e| e.name == "Buy" && e.enabled) {
            let after = bought(&elements).ok_or("the count is not listed")?;
            if after != before {
                return Err(format!("the page went from {before:?} to {after:?}"));
            }
            return Ok(format!(
                "behind it Buy was {behind_shown} and its press refused; the dialog's button \
                 closed it"
            ));
        }
        if Instant::now() > deadline {
            return Err("Buy stayed disabled once the dialog closed".into());
        }
        std::thread::sleep(SETTLE);
    }
}

/// The browser's window, once it is open.
fn browser_app(session: &Session) -> Option<dewee_desktop_control::AppId> {
    session
        .session
        .provider()
        .backend()
        .windows()
        .into_iter()
        .find(|w| w.title.starts_with(PAGE_TITLE))
        .map(|w| w.app)
}

fn run_page(report: &mut Report, program: &str) -> Result<(), String> {
    let _browser = Browser::open(program)?;
    // A session of its own to find the window; the hotkey is held by one at a time.
    let app = {
        let session = Session::open(&[], &[])?;
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            if let Some(app) = browser_app(&session) {
                break app;
            }
            if Instant::now() > deadline {
                return Err("the browser opened no window".into());
            }
            std::thread::sleep(SETTLE);
        }
    };
    let session = Session::open(&[], &[app.as_str()])?;
    // The browser took the focus; the person goes back to their own window.
    let person = session
        .session
        .provider()
        .backend()
        .windows()
        .into_iter()
        .find(|w| w.title == PERSON_TITLE)
        .and_then(|w| dewee_provider_linux::window_xid(&w.id))
        .ok_or("the person's window is not listed")?;
    let desk = Desk::open()?;
    desk.focus(person)?;
    // The start of the input watch counts as the person's input.
    std::thread::sleep(Duration::from_secs(4));
    let mut page = Page { session };
    let before = desk.seen()?;
    report.check("web page: nothing over it", open_page_step(&mut page));
    for (name, opener) in [
        ("web page: a dialog in the page", "Ask in the page"),
        (
            "web page: a dialog in a wrapper off screen",
            "Ask from a wrapper",
        ),
        ("web page: the browser's modal dialog", "Ask natively"),
    ] {
        report.check(name, dialog_step(&mut page, opener));
    }
    let after = desk.seen()?;
    report.check(
        "web page: focus, active window, pointer and clipboard owner",
        if before == after {
            Ok("as they were".into())
        } else {
            Err(format!("before {before:?}, after {after:?}"))
        },
    );
    Ok(())
}

pub fn steps(report: &mut Report) {
    let Ok(program) = std::env::var("DEWEE_SELFTEST_BROWSER") else {
        report.note("web pages: not run, DEWEE_SELFTEST_BROWSER names no browser".to_owned());
        return;
    };
    if let Err(e) = run_page(report, &program) {
        report.check("web page: setup", Err(e));
    }
}
