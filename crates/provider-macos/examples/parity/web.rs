//! The element actions on a web page in real browsers: what a page blocks with a dialog of
//! its own is not acted on behind it. `DEWEE_SELFTEST_BROWSER` names a Chromium-based
//! browser's program, run with a new profile; `DEWEE_SELFTEST_SAFARI=1` shows the page in
//! Safari as well, when Safari is not already running. The page is a file of the test's own,
//! the one the Linux self-test shows.

use super::super::{Fixture, HotkeySlot, Session};
use super::{on, want, with_value, Elements, Sampler};
use crate::common::{Report, VIETNAMESE_NFD};
use dewee_desktop_control::{ActionOutput, AppId, ElementRole, ElementView};
use dewee_device_protocol::{FailureCode, ResourceRef};
use dewee_provider_macos::mac::System;
use dewee_provider_macos::Backend;
use objc2_core_foundation::CGPoint;
use objc2_core_graphics::CGWarpMouseCursorPosition;
use serde_json::json;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const PAGE: &str = include_str!("../../../provider-linux/examples/parity/page.html");
const PAGE_TITLE: &str = "Dewee selftest: a web page";
/// The dialogs' own button.
const ANSWER: &str = "Answer no";
const SAFARI: &str = "com.apple.Safari";
/// How long a browser has to open, and a page to tell what changed.
const BROWSER_WITHIN: Duration = Duration::from_secs(60);
const SETTLE: Duration = Duration::from_millis(700);

/// A browser showing the page, closed again when dropped.
enum Browser {
    Own(Child),
    /// Safari, which this run started.
    Safari,
}

impl Browser {
    fn chromium(program: &str, dir: &Path, page: &Path) -> Result<Self, String> {
        Command::new(program)
            .arg(format!("--user-data-dir={}", dir.join("profile").display()))
            .args(["--no-first-run", "--no-default-browser-check"])
            // Nothing is asked of the person's keychain.
            .args(["--use-mock-keychain", "--password-store=basic"])
            .args(["--force-renderer-accessibility", "--window-size=700,500"])
            .arg(format!("file://{}", page.display()))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map(Self::Own)
            .map_err(|e| format!("{program} could not start: {e}"))
    }

    fn safari(page: &Path) -> Result<Self, String> {
        let running = Command::new("pgrep")
            .args(["-x", "Safari"])
            .stdout(Stdio::null())
            .status()
            .map_err(|e| e.to_string())?;
        if running.success() {
            return Err("Safari is already running, so it is left alone".into());
        }
        let opened = Command::new("open")
            .args(["-a", "Safari"])
            .arg(page)
            .status()
            .map_err(|e| e.to_string())?;
        want(opened.success(), "Safari could not be opened")?;
        Ok(Self::Safari)
    }
}

impl Drop for Browser {
    fn drop(&mut self) {
        match self {
            Self::Own(child) => {
                let _ = child.kill();
                let _ = child.wait();
            }
            Self::Safari => {
                let _ = Command::new("pkill").args(["-x", "Safari"]).status();
            }
        }
        // Its windows and helpers leave a moment later.
        std::thread::sleep(Duration::from_secs(2));
    }
}

/// What the browser itself says of the dialogs in its windows, for the report: the
/// provider's rule rests on it.
fn dialogs(app: &AppId) -> String {
    let Ok(mut system) = System::new() else {
        return "the system could not be asked".into();
    };
    let Some(ax) = system.accessibility() else {
        return "no accessibility".into();
    };
    let mut stack = Vec::new();
    for pid in ax.pids(app) {
        stack.extend(ax.windows(pid).unwrap_or_default());
    }
    let (mut nodes, mut areas, mut found) = (0, 0, Vec::new());
    while let Some(node) = stack.pop() {
        if nodes == 3_000 {
            break;
        }
        nodes += 1;
        let Ok(info) = ax.info(node) else { continue };
        areas += usize::from(info.role == "AXWebArea");
        if info.modal || info.subrole.contains("Dialog") {
            found.push(format!(
                "{}/{} AXModal={}",
                info.role, info.subrole, info.modal
            ));
        }
        let count = ax.child_count(node).unwrap_or(0).min(500);
        if count > 0 {
            stack.extend(ax.children(node, 0, count).unwrap_or_default());
        }
    }
    format!("{nodes} nodes, {areas} web areas, dialogs: {found:?}")
}

/// The elements named `name`, or with this role.
fn matching(e: &mut Elements, args: serde_json::Value) -> Result<Vec<ElementView>, String> {
    match e.quietly("elements.find", args)? {
        ActionOutput::Elements { elements, .. } => Ok(elements),
        other => Err(format!("unexpected {other:?}")),
    }
}

/// The element named `name`, once the page has one.
fn once_listed(e: &mut Elements, name: &str) -> Result<ElementView, String> {
    let deadline = Instant::now() + BROWSER_WITHIN;
    loop {
        let found = matching(e, json!({ "name": name }));
        let found = found.map(|f| f.into_iter().find(|x| x.name == name));
        match found {
            Ok(Some(element)) => return Ok(element),
            other if Instant::now() > deadline => {
                return Err(format!("no element {name:?}: {other:?}"));
            }
            _ => std::thread::sleep(SETTLE),
        }
    }
}

fn press(e: &mut Elements, name: &str) -> Result<(), String> {
    let element = once_listed(e, name)?;
    e.quietly("elements.press", on(&element))?;
    std::thread::sleep(SETTLE);
    Ok(())
}

/// The page's count of presses on "Buy", as its text says it.
fn bought(e: &mut Elements) -> Result<String, String> {
    let labels = matching(e, json!({ "role": ElementRole::Label.as_str() }))?;
    let count = labels
        .iter()
        .flat_map(|l| l.value.iter().chain([&l.name]))
        .find(|text| text.starts_with("bought "));
    count
        .cloned()
        .ok_or_else(|| "the count is not listed".into())
}

/// A page with nothing over it is acted on.
fn nothing_over_it(e: &mut Elements) -> Result<String, String> {
    press(e, "Buy")?;
    let count = bought(e)?;
    want(count == "bought 1", format!("the page says {count:?}"))?;
    let note = once_listed(e, "Note")?;
    if !note.set_value {
        return Ok("pressed; the browser offers no way to set a field's text".into());
    }
    if let Err(why) = e.quietly("elements.set_value", with_value(&note, VIETNAMESE_NFD)) {
        // Told as not seen to have happened, which is what the provider answers for a
        // field that does not then read as it was set.
        want(why.ends_with("OutcomeUnknown"), why.clone())?;
        let held = match e.quietly("elements.read", on(&note))? {
            ActionOutput::Element(read) => read.value,
            other => return Err(format!("unexpected {other:?}")),
        };
        return Ok(format!(
            "pressed; a new field value was answered as an unknown outcome, the field then \
             reading {held:?} ({} characters sent)",
            VIETNAMESE_NFD.chars().count()
        ));
    }
    match e.quietly("elements.read", on(&note))? {
        ActionOutput::Element(read) => want(
            read.value.as_deref() == Some(VIETNAMESE_NFD),
            format!("the field reads {:?}", read.value),
        )?,
        other => return Err(format!("unexpected {other:?}")),
    }
    Ok("pressed, and a field set and read back".into())
}

/// While the dialog `opener` opens is up, nothing behind it is acted on.
fn behind_dialog(e: &mut Elements, app: &AppId, opener: &str) -> Result<String, String> {
    let buy = once_listed(e, "Buy")?;
    let before = bought(e)?;
    press(e, opener)?;
    let answer = once_listed(e, ANSWER)?;
    let tree = dialogs(app);
    let behind = matching(e, json!({ "name": "Buy" }))?;
    let behind = behind.iter().find(|x| x.name == "Buy");
    let shown = match behind {
        Some(x) if x.enabled => {
            return Err(format!("Buy stayed enabled behind the dialog ({tree})"));
        }
        Some(_) => "listed as disabled",
        None => "not listed",
    };
    e.refused("elements.press", on(&buy), FailureCode::TargetUnavailable)
        .map_err(|why| format!("{why} ({tree})"))?;
    want(
        answer.enabled,
        format!("the dialog's own button is disabled ({tree})"),
    )?;
    e.quietly("elements.press", on(&answer))?;
    let deadline = Instant::now() + BROWSER_WITHIN;
    loop {
        std::thread::sleep(SETTLE);
        if once_listed(e, "Buy")?.enabled {
            let after = bought(e).unwrap_or_else(|why| why);
            want(
                after == before,
                format!("the page went from {before:?} to {after:?}"),
            )?;
            return Ok(format!(
                "behind it Buy was {shown} and its press refused; the dialog's button closed \
                 it. The browser says: {tree}"
            ));
        }
        want(
            Instant::now() <= deadline,
            "Buy stayed disabled once the dialog closed",
        )?;
    }
}

/// The page's steps in the browser `app` that `browser` shows.
fn page_steps(
    report: &mut Report,
    slot: &HotkeySlot,
    e: &mut Elements,
    person: &mut Fixture,
    name: &str,
    _browser: Browser,
) -> Result<(), String> {
    // Which application shows the page.
    let mut s = Session::open(slot)?;
    let deadline = Instant::now() + BROWSER_WITHIN;
    let window = loop {
        let windows = s.windows()?;
        if let Some(w) = windows.iter().find(|w| w.title.starts_with(PAGE_TITLE)) {
            break w.clone();
        }
        want(
            Instant::now() <= deadline,
            format!("no window shows the page among {windows:?}"),
        )?;
        std::thread::sleep(SETTLE);
    };
    // The browser came to the front; the person goes back to their own window.
    std::thread::sleep(Duration::from_secs(2));
    s.focus(&person.window)?;
    let mine = s.window(&person.window)?;
    let _ = CGWarpMouseCursorPosition(CGPoint::new(
        (mine.bounds.x + i64::from(mine.bounds.width) / 2) as f64,
        (mine.bounds.y + i64::from(mine.bounds.height) / 2) as f64,
    ));
    let resource = ResourceRef::new(format!("app:{}", window.app)).map_err(|e| format!("{e:?}"))?;
    drop(s);
    e.s = Session::open_with(slot, Some(&resource))?;
    e.resource = resource;
    e.sampler = Sampler::new(vec![window.app.clone(), mine.app.clone()]);
    std::thread::sleep(Duration::from_millis(2_500));

    let checked = nothing_over_it(e).map_err(|why| format!("{why} ({})", dialogs(&window.app)));
    report.check(format!("web page in {name}: nothing over it"), checked);
    for (what, opener) in [
        ("a dialog in the page", "Ask in the page"),
        ("a dialog in a wrapper off screen", "Ask from a wrapper"),
        ("the browser's modal dialog", "Ask natively"),
    ] {
        let checked = behind_dialog(e, &window.app, opener);
        let failed = checked.is_err();
        report.check(format!("web page in {name}: {what}"), checked);
        // A dialog left open would fail every step after it.
        if failed {
            break;
        }
    }
    Ok(())
}

pub(super) fn steps(
    report: &mut Report,
    slot: &HotkeySlot,
    e: &mut Elements,
    person: &mut Fixture,
) {
    let chromium = std::env::var("DEWEE_SELFTEST_BROWSER").ok();
    let safari = std::env::var("DEWEE_SELFTEST_SAFARI").as_deref() == Ok("1");
    if chromium.is_none() && !safari {
        report.note("web pages: not run, no browser was named".to_owned());
        return;
    }
    let dir = match tempfile::tempdir() {
        Ok(dir) => dir,
        Err(why) => return report.check("web page: setup", Err(why.to_string())),
    };
    let page = dir.path().join("page.html");
    if let Err(why) = std::fs::write(&page, PAGE) {
        return report.check("web page: setup", Err(why.to_string()));
    }
    if let Some(program) = chromium {
        let shown = Browser::chromium(&program, dir.path(), &page)
            .and_then(|browser| page_steps(report, slot, e, person, "Chrome", browser));
        if let Err(why) = shown {
            report.check("web page in Chrome: setup", Err(why));
        }
    }
    if safari {
        let shown = Browser::safari(&page)
            .and_then(|browser| page_steps(report, slot, e, person, SAFARI, browser));
        if let Err(why) = shown {
            report.check("web page in Safari: setup", Err(why));
        }
    }
}
