//! Background element actions on a second application: a copy of this program that runs
//! only a window with classic controls, behind the self-test's own window, and Character Map
//! as an application nobody wrote for the test. After every action the foreground window,
//! the keyboard focus, the pointer and the clipboard are compared with what they were.

use super::*;
use dewee_desktop_control::{DesktopProvider, ElementRole, ElementView};
use dewee_provider_windows::win::{
    background as fixture, control_checked, control_text, desktop_sample, foreground_lock_timeout,
    post, set_foreground_lock_timeout, window_label, DesktopSample,
};
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};

/// The copy of this program that is the background application.
pub(super) const APP: &str = "dewee-bg-fixture.exe";

/// How long the desktop must have stayed the same before it is what a step is judged
/// against.
const AT_REST: Duration = Duration::from_millis(300);

/// The desktop once it has come to rest with `window` in front and the keyboard on one of
/// its controls. A window brought forward hands the keyboard to a control only when its own
/// thread gets to the message, which on a busy runner can be after the call that raised it
/// returned: a sample taken before that would not be the desktop the step leaves alone.
fn at_rest(window: u32) -> Result<DesktopSample, String> {
    let from = Instant::now();
    let mut last = desktop_sample();
    let mut since = Instant::now();
    loop {
        std::thread::sleep(Duration::from_millis(25));
        let now = desktop_sample();
        if now != last {
            (last, since) = (now, Instant::now());
        }
        let held = now.foreground == window && now.focus != 0 && now.focus != window;
        if held && since.elapsed() >= AT_REST {
            return Ok(now);
        }
        if from.elapsed() > Duration::from_secs(10) {
            return Err(format!(
                "the desktop did not come to rest on the person's window {window}: {}",
                shown(now)
            ));
        }
    }
}

/// A sample with its windows named.
fn shown(sample: DesktopSample) -> String {
    format!(
        "{sample:?}, in front {}, keyboard in {}",
        window_label(sample.foreground),
        window_label(sample.focus)
    )
}

/// What a step changed of the desktop it had to leave alone.
fn changed(before: DesktopSample, after: DesktopSample) -> String {
    format!("{} -> {}", shown(before), shown(after))
}

/// The background fixture's process.
pub(super) struct Second {
    child: Child,
    pub(super) window: u32,
    folder: PathBuf,
}

impl Second {
    fn start() -> Result<Self, String> {
        let folder = std::env::temp_dir().join(format!("dewee-bg-{}", std::process::id()));
        let program = folder.join(APP);
        std::fs::create_dir_all(&folder)
            .and_then(|()| std::env::current_exe())
            .and_then(|own| std::fs::copy(own, &program))
            .map_err(|e| format!("could not copy the fixture: {e}"))?;
        let mut command = Command::new(program);
        command.stdin(Stdio::piped()).stdout(Stdio::piped());
        command.env("DEWEE_SELFTEST_FIXTURE", "background");
        let mut child = command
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
            (Some(Ok(_)), Some(window)) => Ok(Self {
                child,
                window,
                folder,
            }),
            _ => {
                let _ = child.kill();
                Err(format!("the fixture named no window: {line:?}"))
            }
        }
    }

    fn text(&self, id: i32) -> String {
        control_text(self.window, id).unwrap_or_default()
    }

    fn status(&self) -> String {
        // Written by a timer of the fixture.
        std::thread::sleep(Duration::from_millis(150));
        self.text(fixture::STATUS)
    }

    fn checked(&self, id: i32) -> Option<bool> {
        control_checked(self.window, id)
    }
}

impl Drop for Second {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

/// The value of `key=` in the fixture's status line.
fn count(status: &str, key: &str) -> Option<u32> {
    status
        .split_whitespace()
        .find_map(|part| part.strip_prefix(key)?.strip_prefix('=')?.parse().ok())
}

fn refused(result: &Result<ActionOutput, RunError>, code: FailureCode) -> bool {
    matches!(result, Err(RunError::Refused(c)) if *c == code)
}

fn outcome(result: Result<ActionOutput, RunError>) -> String {
    match result {
        Ok(_) => "done".into(),
        Err(e) => describe(e),
    }
}

impl Runner {
    pub(super) fn elements(
        &mut self,
        scope: &Scope,
        args: Value,
    ) -> Result<Vec<ElementView>, String> {
        match self.send(scope, "elements.find", args) {
            Ok(ActionOutput::Elements { elements, .. }) => Ok(elements),
            Ok(other) => Err(format!("unexpected {other:?}")),
            Err(e) => Err(describe(e)),
        }
    }

    /// The element of `scope`'s application with exactly this name and role.
    fn element(
        &mut self,
        scope: &Scope,
        name: &str,
        role: ElementRole,
    ) -> Result<ElementView, String> {
        self.elements(scope, json!({ "name": name, "role": role.as_str() }))?
            .into_iter()
            .find(|e| e.name == name)
            .ok_or_else(|| format!("no {} named {name:?}", role.as_str()))
    }

    fn act(
        &mut self,
        scope: &Scope,
        action: &str,
        element: &ElementView,
        value: Option<&str>,
    ) -> Result<ActionOutput, RunError> {
        let mut args = json!({
            "window_id": element.window.as_str(),
            "element_id": element.element_id,
        });
        if let Some(value) = value {
            args["value"] = value.into();
        }
        self.send(scope, action, args)
    }

    /// Acts on an element and requires that it left the foreground, the focus, the pointer
    /// and the clipboard as they were.
    fn quietly(
        &mut self,
        scope: &Scope,
        action: &str,
        element: &ElementView,
        value: Option<&str>,
    ) -> Result<u128, String> {
        let before = at_rest(self.fixture.handle())?;
        let started = Instant::now();
        let result = self.act(scope, action, element, value);
        let took = started.elapsed().as_millis();
        std::thread::sleep(Duration::from_millis(400));
        let after = desktop_sample();
        result.map_err(|e| format!("{action} on {:?}: {}", element.name, describe(e)))?;
        if before != after {
            return Err(format!(
                "{action} on {:?} changed the desktop: {}",
                element.name,
                changed(before, after)
            ));
        }
        Ok(took)
    }

    fn background_find(&mut self, app: &Scope) -> Step {
        let before = at_rest(self.fixture.handle())?;
        let started = Instant::now();
        let elements = self.elements(app, json!({}))?;
        let took = started.elapsed().as_millis();
        for e in &elements {
            println!(
                "selftest: element {} {:?} value {:?} enabled {} press {} set {} secure {}",
                e.role.as_str(),
                e.name,
                e.value,
                e.enabled,
                e.press,
                e.set_value,
                e.secure
            );
        }
        let has = |role: ElementRole, name: &str, f: &dyn Fn(&ElementView) -> bool| {
            elements
                .iter()
                .any(|e| e.role == role && e.name == name && f(e))
        };
        use ElementRole as R;
        let expected = [
            (
                "Name field",
                has(R::TextField, "Name:", &|e| {
                    e.set_value && !e.secure && e.value.as_deref() == Some("Ada")
                }),
            ),
            (
                "password field without a value",
                has(R::TextField, "Password:", &|e| {
                    e.secure && !e.set_value && !e.press && e.value.is_none()
                }),
            ),
            (
                "multi-line field",
                has(R::TextArea, "Notes:", &|e| e.set_value),
            ),
            (
                "Apply button",
                has(R::Button, "Apply", &|e| e.press && e.enabled),
            ),
            (
                "Subscribe box",
                has(R::Checkbox, "Subscribe", &|e| {
                    e.press && e.value.as_deref() == Some("off")
                }),
            ),
            ("Beta radio", has(R::Radio, "Beta", &|e| e.press)),
            ("disabled button", has(R::Button, "Locked", &|e| !e.enabled)),
            (
                "no secret anywhere",
                !elements.iter().any(|e| {
                    e.name.contains("hunter2")
                        || e.value.as_deref().is_some_and(|v| v.contains("hunter2"))
                }),
            ),
        ];
        let missing: Vec<_> = expected.iter().filter(|x| !x.1).map(|x| x.0).collect();
        let after = desktop_sample();
        check(
            missing.is_empty() && after == before,
            format!("{} elements in {took} ms", elements.len()),
            format!(
                "missing or wrong: {missing:?}; desktop around the read: {}",
                changed(before, after)
            ),
        )
    }

    fn background_actions(&mut self, app: &Scope, second: &Second) -> Step {
        use ElementRole as R;
        let apply = self.element(app, "Apply", R::Button)?;
        let subscribe = self.element(app, "Subscribe", R::Checkbox)?;
        let beta = self.element(app, "Beta", R::Radio)?;
        let name = self.element(app, "Name:", R::TextField)?;
        let notes = self.element(app, "Notes:", R::TextArea)?;
        let activations = count(&second.status(), "activations");
        let typed = "Nguyễn Thị Ánh \u{1F389}";
        let took = [
            self.quietly(app, "elements.press", &apply, None)?,
            self.quietly(app, "elements.press", &subscribe, None)?,
            self.quietly(app, "elements.press", &beta, None)?,
            self.quietly(app, "elements.set_value", &name, Some(typed))?,
            self.quietly(app, "elements.set_value", &notes, Some("one\ntwo"))?,
        ];
        let status = second.status();
        let read = match self.act(app, "elements.read", &name, None) {
            Ok(ActionOutput::Element(e)) => e.value,
            other => return Err(format!("read: {}", outcome(other))),
        };
        let got = (
            count(&status, "clicks"),
            second.checked(fixture::SUBSCRIBE),
            second.checked(fixture::BETA),
            second.checked(fixture::ALPHA),
            second.text(fixture::NAME),
            second.text(fixture::NOTES),
        );
        let want = (
            Some(1),
            Some(true),
            Some(true),
            Some(false),
            typed.to_owned(),
            "one\r\ntwo".to_owned(),
        );
        check(
            got == want
                && read.as_deref() == Some(typed)
                && count(&status, "activations") == activations,
            format!(
                "button, check box, radio and both fields took effect; foreground, focus, \
                 pointer and clipboard unchanged after each; the app was never activated; \
                 {took:?} ms"
            ),
            format!("got {got:?}, read {read:?}, status {status:?}"),
        )
    }

    /// The person types into the window in front while the agent works behind it.
    fn background_while_typing(&mut self, app: &Scope, second: &Second) -> Step {
        let apply = self.element(app, "Apply", ElementRole::Button)?;
        let clicks = count(&second.status(), "clicks").unwrap_or(0);
        self.fixture.set_text("");
        let text = "the person keeps typing here";
        let person = std::thread::spawn(move || {
            for c in text.chars() {
                act_as_person(&InputEvent::Unicode {
                    text: c.to_string(),
                })
                .map_err(|e| format!("{e:?}"))?;
                std::thread::sleep(Duration::from_millis(40));
            }
            Ok::<_, String>(())
        });
        std::thread::sleep(Duration::from_millis(200));
        let mut pressed = 0;
        let mut failures = Vec::new();
        for _ in 0..5 {
            match self.act(app, "elements.press", &apply, None) {
                Ok(_) => pressed += 1,
                Err(e) => failures.push(describe(e)),
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        person.join().map_err(|_| "the person thread failed")??;
        Self::settle();
        let window = self.fixture;
        eventually(|| window.text() == text);
        let now = count(&second.status(), "clicks").unwrap_or(0);
        check(
            pressed == 5 && now == clicks + 5 && window.text() == text,
            "5 presses took effect behind while the person's whole sentence arrived in front",
            format!(
                "{pressed} presses ({failures:?}), clicks {clicks} -> {now}, the person's field \
                 holds {:?}",
                window.text()
            ),
        )
    }

    fn background_password(&mut self, app: &Scope, second: &Second) -> Step {
        let password = self.element(app, "Password:", ElementRole::TextField)?;
        let read = match self.act(app, "elements.read", &password, None) {
            Ok(ActionOutput::Element(e)) => e,
            other => return Err(format!("read: {}", outcome(other))),
        };
        let set = self.act(app, "elements.set_value", &password, Some("secret"));
        let status = second.status();
        check(
            read.secure
                && read.value.is_none()
                && refused(&set, FailureCode::SecureInput)
                && count(&status, "password") == Some(7),
            "read without a value, a new value refused as secure_input, the field unchanged",
            format!(
                "read value {:?}, set {}, status {status:?}",
                read.value,
                outcome(set)
            ),
        )
    }

    fn background_modal(&mut self, app: &Scope, second: &Second) -> Step {
        use ElementRole as R;
        let apply = self.element(app, "Apply", R::Button)?;
        let name = self.element(app, "Name:", R::TextField)?;
        let clicks = count(&second.status(), "clicks");
        let value = second.text(fixture::NAME);
        post(second.window, fixture::ASK);
        std::thread::sleep(Duration::from_millis(700));
        // The dialog may have come forward as it opened; the person goes back.
        self.focus()?;
        Self::settle();
        let behind = self.element(app, "Apply", R::Button)?;
        let press = self.act(app, "elements.press", &apply, None);
        let set = self.act(app, "elements.set_value", &name, Some("behind a dialog"));
        let untouched =
            count(&second.status(), "clicks") == clicks && second.text(fixture::NAME) == value;
        let ok = self.element(app, "OK", R::Button)?;
        let answered = self.quietly(app, "elements.press", &ok, None);
        let after = self.element(app, "Apply", R::Button)?;
        check(
            !behind.enabled
                && refused(&press, FailureCode::TargetUnavailable)
                && refused(&set, FailureCode::TargetUnavailable)
                && untouched
                && ok.enabled
                && answered.is_ok()
                && after.enabled,
            "behind a modal dialog the button and field were reported disabled and refused; \
             the dialog's own button worked and then they did again",
            format!(
                "behind enabled {}, press {}, set {}, untouched {untouched}, OK enabled {} \
                 {answered:?}, after enabled {}",
                behind.enabled,
                outcome(press),
                outcome(set),
                ok.enabled,
                after.enabled
            ),
        )
    }

    fn background_stale(&mut self, app: &Scope, second: &Second) -> Step {
        let old = self.element(app, "Name:", ElementRole::TextField)?;
        post(second.window, fixture::REBUILD);
        std::thread::sleep(Duration::from_millis(500));
        let read = self.act(app, "elements.read", &old, None);
        let set = self.act(app, "elements.set_value", &old, Some("stale"));
        let untouched = second.text(fixture::NAME).is_empty();
        // The new field is where the old one was, and is another element.
        let new = self
            .elements(app, json!({ "role": ElementRole::TextField.as_str() }))?
            .into_iter()
            .find(|e| !e.secure && e.value.as_deref() == Some(""))
            .ok_or("no new field")?;
        let works = self.quietly(app, "elements.set_value", &new, Some("new"));
        check(
            refused(&read, FailureCode::TargetUnavailable)
                && refused(&set, FailureCode::TargetUnavailable)
                && untouched
                && new.element_id != old.element_id
                && works.is_ok()
                && second.text(fixture::NAME) == "new",
            "the old element was refused as target_unavailable and the field in its place \
             got a new id",
            format!(
                "read {}, set {}, untouched {untouched}, {works:?}",
                outcome(read),
                outcome(set)
            ),
        )
    }

    fn background_person_first(&mut self, app: &Scope, second: &Second) -> Step {
        let apply = self.element(app, "Apply", ElementRole::Button)?;
        post(second.window, fixture::COME_FORWARD);
        let in_front = desktop_sample().foreground;
        eventually(|| desktop_sample().foreground != in_front);
        Self::settle();
        let clicks = count(&second.status(), "clicks");
        let front = self.act(app, "elements.press", &apply, None);
        let untouched = count(&second.status(), "clicks") == clicks;
        self.focus()?;
        Self::settle();
        let behind = self.quietly(app, "elements.press", &apply, None);
        check(
            refused(&front, FailureCode::Busy) && untouched && behind.is_ok(),
            "refused as busy while the app was in front, done once it was behind again",
            format!(
                "in front {}, untouched {untouched}, behind {behind:?}",
                outcome(front)
            ),
        )
    }

    /// A control whose own code brings its window forward.
    fn background_takes_front(&mut self, app: &Scope) -> Step {
        let front = self.element(app, "Front", ElementRole::Button)?;
        let before = desktop_sample();
        let result = self.act(app, "elements.press", &front, None);
        std::thread::sleep(Duration::from_millis(400));
        let after = desktop_sample();
        let taken = after.foreground != before.foreground;
        let offered = self.element(app, "Front", ElementRole::Button)?.press;
        self.focus()?;
        Self::settle();
        let told = if taken {
            matches!(result, Err(RunError::OutcomeUnknown)) && !offered
        } else {
            result.is_ok() && offered
        };
        check(
            told,
            if taken {
                "the app came forward: the press was reported as an unknown outcome and the \
                 button is no longer offered"
            } else {
                "Windows kept the app behind: the press was done and nothing moved"
            },
            format!(
                "foreground taken {taken}, result {}, still offered {offered}",
                outcome(result)
            ),
        )
    }

    /// A browser is not a classic Win32 application.
    pub(super) fn browser_is_unsupported(&mut self, _page: &Scope) -> Step {
        let app = scope_of("selftest-edge", "msedge.exe")?;
        let result = self.send(&app, "elements.find", json!({}));
        check(
            refused(&result, FailureCode::UnsupportedEnvironment),
            "elements.find on Edge was refused as unsupported_environment",
            format!("result {}", outcome(result)),
        )
    }

    fn character_map(&mut self) -> Outcome {
        let program = std::env::var_os("SystemRoot")
            .map(|root| PathBuf::from(root).join("System32/charmap.exe"))
            .filter(|p| p.is_file());
        let Some(program) = program else {
            return Outcome::Skip("Character Map is not installed here".into());
        };
        let mut charmap = match Command::new(program).spawn() {
            Ok(child) => child,
            Err(e) => return Outcome::Fail(format!("Character Map did not start: {e}")),
        };
        let step = self.on_character_map();
        let _ = charmap.kill();
        let _ = charmap.wait();
        to_outcome(step)
    }

    fn on_character_map(&mut self) -> Step {
        let app = scope_of("selftest-charmap", "charmap.exe")?;
        let session = &self.session;
        let open = || {
            session
                .provider()
                .backend()
                .windows()
                .iter()
                .any(|w| w.app.as_str() == "charmap.exe")
        };
        if !eventually(open) {
            return Err("its window did not appear within 10 seconds".into());
        }
        std::thread::sleep(Duration::from_secs(1));
        self.focus()?;
        Self::settle();
        let elements = self.elements(&app, json!({}))?;
        let check_box = elements
            .iter()
            .find(|e| e.role == ElementRole::Checkbox && e.press)
            .ok_or_else(|| format!("no check box among {} elements", elements.len()))?
            .clone();
        let value = |r: &mut Self| -> Result<Option<String>, String> {
            match r.act(&app, "elements.read", &check_box, None) {
                Ok(ActionOutput::Element(e)) => Ok(e.value),
                other => Err(format!("read: {}", outcome(other))),
            }
        };
        let first = value(self)?;
        self.quietly(&app, "elements.press", &check_box, None)?;
        let toggled = value(self)?;
        // It keeps this setting, so it is put back.
        self.quietly(&app, "elements.press", &check_box, None)?;
        let back = value(self)?;
        check(
            first != toggled && first == back,
            format!(
                "{} elements; {:?} went {first:?} -> {toggled:?} -> {back:?} behind the person's \
                 window",
                elements.len(),
                check_box.name
            ),
            format!("{:?}: {first:?} -> {toggled:?} -> {back:?}", check_box.name),
        )
    }

    /// Every background step, with any program allowed to take the foreground at any time,
    /// so that an action that activated its application would show.
    pub(super) fn background(&mut self, record: &mut dyn FnMut(&'static str, Outcome)) {
        let support = self.session.provider().background_support();
        record(
            "background support",
            to_outcome(check(
                support.actions.len() == 5,
                format!(
                    "{:?}, Windows {:?} build {:?}",
                    support.actions, support.os_version, support.os_build
                ),
                format!("{support:?}"),
            )),
        );
        // The person's input of the earlier steps counts for a few seconds.
        std::thread::sleep(Duration::from_millis(3_500));
        let second = match Second::start() {
            Ok(second) => second,
            Err(e) => return record("background fixture", Outcome::Fail(e)),
        };
        std::thread::sleep(Duration::from_secs(1));
        if let Err(e) = self.focus() {
            return record("background fixture", Outcome::Fail(e));
        }
        let app = match scope_of("selftest-background", APP) {
            Ok(app) => app,
            Err(e) => return record("background fixture", Outcome::Fail(e)),
        };
        let timeout = foreground_lock_timeout();
        let unlocked = set_foreground_lock_timeout(0);
        println!(
            "selftest: foreground lock timeout was {timeout:?} ms, now {:?} (set: {unlocked})",
            foreground_lock_timeout()
        );
        let step = self.background_find(&app);
        record("background elements.find", to_outcome(step));
        let step = self.background_actions(&app, &second);
        record("background press and set value", to_outcome(step));
        let step = self.background_while_typing(&app, &second);
        record("background while the person types", to_outcome(step));
        // Their typing counts for a few seconds too, and as a takeover for the next
        // foreground command, so they hand control back.
        std::thread::sleep(Duration::from_millis(3_500));
        self.resume();
        self.pictures(&app, &second, record);
        let step = self.background_password(&app, &second);
        record("background password field", to_outcome(step));
        let step = self.background_modal(&app, &second);
        record("background modal dialog", to_outcome(step));
        let step = self.background_stale(&app, &second);
        record("background stale element", to_outcome(step));
        let step = self.background_person_first(&app, &second);
        record("background person comes first", to_outcome(step));
        let outcome = self.character_map();
        record("background Character Map", outcome);
        // Last: it may leave a button that is no longer offered.
        let step = self.background_takes_front(&app);
        record(
            "background press that takes the foreground",
            to_outcome(step),
        );
        drop(second);
        if let Some(ms) = timeout {
            set_foreground_lock_timeout(ms);
        }
    }
}
