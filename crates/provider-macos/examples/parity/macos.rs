//! The parity run of the macOS self-test (`DEWEE_SELFTEST_PARITY=1`): every action of the
//! desktop table on windows of two processes this run starts, through the control session,
//! and the stop hotkey pressed during typing and dragging, idle and with every core busy.
//!
//! One child process shows a text view, which the typing and clipboard steps read back.
//! The other shows a pad whose view records the mouse events it receives, and whose app
//! records the key events. Keys and text under a `window:` target are posted to the child's
//! process; pointer events, and everything under the `screen` target, go to the login
//! session. One step lays the text window over the pad and checks that a `window:` target
//! on the pad sends nothing to either.
//!
//! It presses the stop hotkey itself and replaces the clipboard's contents.
//!
//! The background element actions are in `elements.rs`.

// The pad's view is an Objective-C class of this example's own.
#![allow(unsafe_code)]

use crate::common::{
    ms, same_text, trials, AfterStop, Call, Load, Outcome, Report, Rng, StopRun, CJK, EMOJI,
    SAMPLES, VIETNAMESE_NFC, VIETNAMESE_NFD,
};
use crate::macos::{describe, grant, grant_in, policy, Runner, ON};
use crate::picture::Picture;
use crate::revoke::{self, Action, Desk, Rig, Scenario as Revoked};
use dewee_desktop_control::{
    ActionOutput, AppId, AppInfo, Bounds, Clock, ControlSession, DisplayInfo, OsPoint,
    ProviderError, RunError, TakeoverSupport, WindowId, WindowInfo,
};
use dewee_device_broker::{GrantStore, LaneState, StopLane};
use dewee_device_protocol::{FailureCode, Presence, ResourceRef};
use dewee_provider_macos::mac::{permissions, run_until, StopHotkey, System};
use dewee_provider_macos::{
    AxFault, AxInfo, AxNode, AxTree, AxValue, Backend, CaptureRequest, ElementBackend, Focused,
    InputEvent, MacProvider, OsRelease, OwnProcesses, ScreenWindow, StackedWindow, Unanswered,
};
use objc2::rc::Retained;
use objc2::runtime::{NSObject, Sel};
use objc2::{class, define_class, msg_send, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSApplication, NSApplicationActivationPolicy, NSBackingStoreType, NSEvent, NSEventMask,
    NSEventType, NSFloatingWindowLevel, NSNormalWindowLevel, NSResponder, NSTextView, NSView,
    NSWindow, NSWindowStyleMask,
};
use objc2_core_foundation::CGPoint;
use objc2_core_graphics::{CGEvent, CGEventFlags, CGEventTapLocation, CGEventType, CGMouseButton};
use objc2_foundation::{NSDate, NSDefaultRunLoopMode, NSPoint, NSRect, NSSize, NSString};
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[path = "elements.rs"]
mod elements;
#[path = "lanes.rs"]
pub(crate) mod lanes;

/// Where the pad's window is, from the screen's bottom left.
const PAD_ORIGIN: NSPoint = NSPoint::new(60.0, 390.0);

/// Set in a child run that shows one fixture window: `text` or `pad`.
pub(crate) const FIXTURE_ROLE: &str = "DEWEE_SELFTEST_FIXTURE";

const RESOURCE: &str = "desktop:this-mac";
const ANSWER_WITHIN: Duration = Duration::from_secs(20);
const DESK_GRANT: &str = "selftest-desk";
const CLIP_GRANT: &str = "selftest-clip";
const DESK_ACTIONS: &[&str] = &[
    "displays.list",
    "screen.capture",
    "apps.list",
    "windows.list",
    "observe.wait",
    "pointer.move",
    "pointer.click",
    "pointer.drag",
    "pointer.scroll",
    "keyboard.type",
    "keyboard.key",
    "apps.open",
    "apps.focus",
    "windows.focus",
];
const CLIP_ACTIONS: &[&str] = &["clipboard.read", "clipboard.write"];

const TEXT_TITLE: &str = "Dewee selftest: so\u{1ea1}n th\u{1ea3}o";
const PAD_TITLE: &str = "Dewee selftest: b\u{1ea3}ng v\u{1ebd}";

// `NSEventType` values.
const LEFT_DOWN: u64 = 1;
const LEFT_UP: u64 = 2;
const RIGHT_DOWN: u64 = 3;
const RIGHT_UP: u64 = 4;
const MOVED: u64 = 5;
const LEFT_DRAGGED: u64 = 6;
const KEY_DOWN: u64 = 10;
const KEY_UP: u64 = 11;
const SCROLL: u64 = 22;
const OTHER_DOWN: u64 = 25;
const OTHER_UP: u64 = 26;

// Modifier flag bits, the same in `NSEventModifierFlags` and `CGEventFlags`.
const SHIFT: u64 = 0x0002_0000;
const CONTROL: u64 = 0x0004_0000;
const OPTION: u64 = 0x0008_0000;
const COMMAND: u64 = 0x0010_0000;
const MODIFIERS: u64 = SHIFT | CONTROL | OPTION | COMMAND;

// ---------------------------------------------------------------- the fixture processes

/// What the fixture's app and view received, since the last `take`.
static EVENTS: Mutex<Vec<Value>> = Mutex::new(Vec::new());

/// Records `event` as received at `level`: `app` for the event loop, `view` for the pad's
/// view.
fn record(level: &str, event: &NSEvent) {
    let kind = event.r#type();
    let number = kind.0 as u64;
    let at = event.locationInWindow();
    let mut entry = json!({
        "level": level,
        "kind": number,
        "x": at.x,
        "y": at.y,
        "window": event.windowNumber() as i64,
        "flags": event.modifierFlags().0 as u64,
    });
    // Each accessor raises an exception for event types that do not carry its value.
    if matches!(
        number,
        LEFT_DOWN | LEFT_UP | RIGHT_DOWN | RIGHT_UP | OTHER_DOWN | OTHER_UP
    ) {
        entry["clicks"] = json!(event.clickCount() as i64);
        entry["button"] = json!(event.buttonNumber() as i64);
    }
    if kind == NSEventType::KeyDown || kind == NSEventType::KeyUp {
        entry["key"] = json!(event.keyCode());
    }
    if kind == NSEventType::ScrollWheel {
        entry["dx"] = json!(event.scrollingDeltaX());
        entry["dy"] = json!(event.scrollingDeltaY());
    }
    if let Ok(mut events) = EVENTS.lock() {
        events.push(entry);
    }
}

define_class!(
    // SAFETY: NSView has no subclassing requirements, and PadView does not implement Drop.
    #[unsafe(super(NSView, NSResponder, NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "DeweeSelftestPadView"]
    struct PadView;

    impl PadView {
        #[unsafe(method(acceptsFirstResponder))]
        fn accepts_first_responder(&self) -> bool {
            true
        }

        #[unsafe(method(acceptsFirstMouse:))]
        fn accepts_first_mouse(&self, _event: Option<&NSEvent>) -> bool {
            true
        }

        #[unsafe(method(mouseMoved:))]
        fn mouse_moved(&self, event: &NSEvent) {
            record("view", event);
        }

        #[unsafe(method(mouseDown:))]
        fn mouse_down(&self, event: &NSEvent) {
            record("view", event);
        }

        #[unsafe(method(mouseUp:))]
        fn mouse_up(&self, event: &NSEvent) {
            record("view", event);
        }

        #[unsafe(method(mouseDragged:))]
        fn mouse_dragged(&self, event: &NSEvent) {
            record("view", event);
        }

        #[unsafe(method(rightMouseDown:))]
        fn right_mouse_down(&self, event: &NSEvent) {
            record("view", event);
        }

        #[unsafe(method(rightMouseUp:))]
        fn right_mouse_up(&self, event: &NSEvent) {
            record("view", event);
        }

        #[unsafe(method(otherMouseDown:))]
        fn other_mouse_down(&self, event: &NSEvent) {
            record("view", event);
        }

        #[unsafe(method(otherMouseUp:))]
        fn other_mouse_up(&self, event: &NSEvent) {
            record("view", event);
        }

        #[unsafe(method(scrollWheel:))]
        fn scroll_wheel(&self, event: &NSEvent) {
            record("view", event);
        }

        #[unsafe(method(keyDown:))]
        fn key_down(&self, _event: &NSEvent) {}
    }
);

/// Gives the fixture a menu bar, as every real app has one.
fn main_menu(app: &NSApplication) {
    // SAFETY: documented NSMenu and NSMenuItem messages with their declared types, on the
    // main thread (the caller holds the application, which only that thread can).
    unsafe {
        let menu: Retained<NSObject> = msg_send![class!(NSMenu), new];
        let item: Retained<NSObject> = msg_send![class!(NSMenuItem), new];
        let submenu: Retained<NSObject> = msg_send![class!(NSMenu), new];
        let _: Retained<NSObject> = msg_send![
            &*submenu,
            addItemWithTitle: &*NSString::from_str("Quit"),
            action: None::<Sel>,
            keyEquivalent: &*NSString::from_str(""),
        ];
        let () = msg_send![&*item, setSubmenu: &*submenu];
        let () = msg_send![&*menu, addItem: &*item];
        let () = msg_send![app, setMainMenu: &*menu];
    }
}

/// The child run: one window of `kind`, answering JSON-line commands on standard input
/// until it closes.
pub(crate) fn fixture(kind: &str) -> ExitCode {
    if kind == elements::COVER_ROLE {
        return elements::cover_fixture();
    }
    if kind == elements::ROLE {
        return elements::fixture();
    }
    let Some(main) = MainThreadMarker::new() else {
        eprintln!("fixture: must start on the main thread");
        return ExitCode::FAILURE;
    };
    let app = NSApplication::sharedApplication(main);
    app.setActivationPolicy(NSApplicationActivationPolicy::Regular);
    main_menu(&app);
    app.finishLaunching();
    // One above the other, without overlap, on a screen as small as 1024 by 768.
    let (title, origin) = if kind == "pad" {
        (PAD_TITLE, PAD_ORIGIN)
    } else {
        (TEXT_TITLE, NSPoint::new(60.0, 40.0))
    };
    let frame = NSRect::new(origin, NSSize::new(600.0, 300.0));
    // SAFETY: a new window on the main thread (the marker proves it), set not to release
    // itself when closed, so the Retained handle stays its only owner.
    let window = unsafe {
        let window = NSWindow::initWithContentRect_styleMask_backing_defer(
            NSWindow::alloc(main),
            frame,
            NSWindowStyleMask::Titled,
            NSBackingStoreType::Buffered,
            false,
        );
        window.setReleasedWhenClosed(false);
        window
    };
    window.setTitle(&NSString::from_str(title));
    let bounds = NSRect::new(NSPoint::new(0.0, 0.0), frame.size);
    let text = if kind == "pad" {
        let view = PadView::alloc(main).set_ivars(());
        // SAFETY: NSView's designated initialiser, on a newly allocated instance.
        let view: Retained<PadView> = unsafe { msg_send![super(view), initWithFrame: bounds] };
        window.setContentView(Some(&view));
        window.makeFirstResponder(Some(&view));
        window.setAcceptsMouseMovedEvents(true);
        None
    } else {
        let text = NSTextView::initWithFrame(NSTextView::alloc(main), bounds);
        // Exact text: no correction, substitution or completion of what is typed.
        text.setContinuousSpellCheckingEnabled(false);
        text.setGrammarCheckingEnabled(false);
        text.setAutomaticSpellingCorrectionEnabled(false);
        text.setAutomaticQuoteSubstitutionEnabled(false);
        text.setAutomaticDashSubstitutionEnabled(false);
        text.setAutomaticTextReplacementEnabled(false);
        text.setAutomaticLinkDetectionEnabled(false);
        text.setAutomaticDataDetectionEnabled(false);
        text.setAutomaticTextCompletionEnabled(false);
        window.setContentView(Some(&text));
        window.makeFirstResponder(Some(&text));
        Some(text)
    };
    window.makeKeyAndOrderFront(None);
    #[allow(deprecated)]
    app.activateIgnoringOtherApps(true);

    let (tx, rx) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    println!(
        "{}",
        json!({ "ready": true, "window": window.windowNumber() as i64 })
    );
    // SAFETY: an immutable Foundation string constant, initialised when Foundation loads.
    let mode = unsafe { NSDefaultRunLoopMode };
    loop {
        let until = NSDate::dateWithTimeIntervalSinceNow(0.01);
        if let Some(event) = app.nextEventMatchingMask_untilDate_inMode_dequeue(
            NSEventMask::Any,
            Some(&until),
            mode,
            true,
        ) {
            let number = event.r#type().0 as u64;
            if matches!(
                number,
                LEFT_DOWN..=LEFT_DRAGGED | KEY_DOWN | KEY_UP | SCROLL
            ) || number == OTHER_DOWN
                || number == OTHER_UP
            {
                record("app", &event);
            }
            app.sendEvent(&event);
        }
        let command = match rx.try_recv() {
            Ok(line) => serde_json::from_str::<Value>(&line).unwrap_or_default(),
            Err(mpsc::TryRecvError::Empty) => continue,
            Err(mpsc::TryRecvError::Disconnected) => return ExitCode::SUCCESS,
        };
        let mut busy = 0;
        let mut answer = match command["cmd"].as_str() {
            Some("text") => json!({ "text": text.as_ref().map(|t| t.string().to_string()) }),
            Some("clear") => {
                if let Some(text) = &text {
                    text.setString(&NSString::from_str(""));
                }
                json!({})
            }
            // Lies over the pad's window, above every ordinary window.
            Some("cover") => {
                window.setLevel(NSFloatingWindowLevel);
                window.setFrameOrigin(PAD_ORIGIN);
                json!({})
            }
            Some("uncover") => {
                window.setLevel(NSNormalWindowLevel);
                window.setFrameOrigin(origin);
                json!({})
            }
            Some("take") => {
                let events = EVENTS
                    .lock()
                    .map(|mut e| std::mem::take(&mut *e))
                    .unwrap_or_default();
                json!({ "events": events })
            }
            // Handles no event for this long, from just after the answer.
            Some("busy") => {
                busy = command["ms"].as_u64().unwrap_or(0);
                json!({})
            }
            _ => json!({ "error": "unknown command" }),
        };
        answer["id"] = command["id"].clone();
        println!("{answer}");
        let _ = std::io::stdout().flush();
        if busy > 0 {
            std::thread::sleep(Duration::from_millis(busy));
        }
    }
}

/// A fixture process, seen from the run.
struct Fixture {
    kind: &'static str,
    child: Child,
    input: ChildStdin,
    lines: mpsc::Receiver<String>,
    /// The window's id, as the provider names it.
    window: String,
    /// The number of the last request. An answer to an earlier one is dropped, so a late
    /// answer is never read as the current state.
    asked: u64,
}

impl Fixture {
    fn start(kind: &'static str) -> Result<Self, String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let mut child = Command::new(exe)
            .env(FIXTURE_ROLE, kind)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        let input = child.stdin.take().ok_or("no child input")?;
        let output = child.stdout.take().ok_or("no child output")?;
        let (tx, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(output).lines() {
                let Ok(line) = line else { break };
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        let mut fixture = Self {
            kind,
            child,
            input,
            lines,
            window: String::new(),
            asked: 0,
        };
        let ready = fixture.answer(Instant::now() + ANSWER_WITHIN)?;
        fixture.window = ready["window"]
            .as_i64()
            .ok_or_else(|| format!("the {kind} fixture did not start: {ready}"))?
            .to_string();
        Ok(fixture)
    }

    fn answer(&mut self, deadline: Instant) -> Result<Value, String> {
        let line = self
            .lines
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|e| format!("no answer: {e}"))?;
        serde_json::from_str(&line).map_err(|e| e.to_string())
    }

    /// Sends `command` and returns its answer. A fixture that does not answer has its
    /// stacks printed and is replaced, so that one hang fails one step and not all the
    /// steps after it.
    fn ask(&mut self, mut command: Value) -> Result<Value, String> {
        self.asked += 1;
        command["id"] = json!(self.asked);
        let deadline = Instant::now() + ANSWER_WITHIN;
        let answered = writeln!(self.input, "{command}")
            .and_then(|()| self.input.flush())
            .map_err(|e| e.to_string())
            .and_then(|()| loop {
                let answer = self.answer(deadline)?;
                if answer["id"] == command["id"] {
                    break Ok(answer);
                }
            });
        answered.map_err(|e| {
            let what = format!("the {} fixture, asked {}: {e}", self.kind, command["cmd"]);
            eprintln!("parity: {what}");
            // Once is enough to see where it hangs.
            static SAMPLED: AtomicBool = AtomicBool::new(false);
            if !SAMPLED.swap(true, Ordering::Relaxed) {
                sample(self.child.id());
            }
            match Self::start(self.kind) {
                Ok(new) => *self = new,
                Err(e) => eprintln!("parity: the fixture did not restart: {e}"),
            }
            // A new app takes a moment to be listed.
            std::thread::sleep(Duration::from_secs(1));
            what
        })
    }

    fn text(&mut self) -> Result<String, String> {
        let answer = self.ask(json!({ "cmd": "text" }))?;
        answer["text"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| format!("no text in {answer}"))
    }

    /// The events received since the last call.
    fn take(&mut self) -> Result<Vec<Ev>, String> {
        let answer = self.ask(json!({ "cmd": "take" }))?;
        Ok(answer["events"]
            .as_array()
            .map(|events| events.iter().map(Ev::read).collect())
            .unwrap_or_default())
    }

    /// The events received once they have had time to arrive.
    fn settled(&mut self) -> Result<Vec<Ev>, String> {
        std::thread::sleep(Duration::from_millis(400));
        self.take()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Debug, Clone)]
struct Ev {
    view: bool,
    kind: u64,
    x: f64,
    y: f64,
    window: i64,
    flags: u64,
    clicks: i64,
    button: i64,
    key: u64,
    dx: f64,
    dy: f64,
}

impl Ev {
    fn read(v: &Value) -> Self {
        Self {
            view: v["level"] == "view",
            kind: v["kind"].as_u64().unwrap_or(0),
            x: v["x"].as_f64().unwrap_or(f64::NAN),
            y: v["y"].as_f64().unwrap_or(f64::NAN),
            window: v["window"].as_i64().unwrap_or(0),
            flags: v["flags"].as_u64().unwrap_or(0),
            clicks: v["clicks"].as_i64().unwrap_or(0),
            button: v["button"].as_i64().unwrap_or(0),
            key: v["key"].as_u64().unwrap_or(u64::MAX),
            dx: v["dx"].as_f64().unwrap_or(0.0),
            dy: v["dy"].as_f64().unwrap_or(0.0),
        }
    }

    fn near(&self, at: (f64, f64)) -> bool {
        (self.x - at.0).abs() <= 3.0 && (self.y - at.1).abs() <= 3.0
    }
}

/// The events, without pointer movement, shortly.
fn summary(events: &[Ev]) -> String {
    let shown: Vec<String> = events
        .iter()
        .filter(|e| e.kind != MOVED && e.kind != LEFT_DRAGGED)
        .take(16)
        .map(|e| {
            format!(
                "{} type {} at ({:.0}, {:.0}) window {} clicks {} flags {:#x}",
                if e.view { "view" } else { "app" },
                e.kind,
                e.x,
                e.y,
                e.window,
                e.clicks,
                e.flags & MODIFIERS
            )
        })
        .collect();
    format!("{} events: [{}]", events.len(), shown.join("; "))
}

/// Prints where the threads of a hung process are, as far as `sample` can tell.
fn sample(pid: u32) {
    let sampled = Command::new("/usr/bin/sample")
        .args([&pid.to_string(), "1", "-mayDie"])
        .output();
    match sampled {
        Ok(out) => {
            let text = String::from_utf8_lossy(&out.stdout);
            let graph = text
                .lines()
                .skip_while(|line| !line.starts_with("Call graph:"))
                .take(90);
            for line in graph {
                eprintln!("sample: {line}");
            }
        }
        Err(e) => eprintln!("parity: sample did not run: {e}"),
    }
}

// ---------------------------------------------------------------- the control session

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Underway {
    Typing,
    Dragging,
}

#[derive(Default)]
struct Log {
    /// When each event that was not a release was posted.
    sent: Vec<Instant>,
    /// Mouse button presses and releases posted.
    presses: usize,
    releases: usize,
    signal: Option<(Underway, mpsc::Sender<()>)>,
    /// Every call into the OS, so that a stop trial can name the one it waited for.
    calls: Vec<Call>,
    /// What the last checks before an event were told, so that typing that ended part way
    /// says which one ended it.
    readings: VecDeque<(Instant, String)>,
}

/// The most [`Log::readings`] kept.
const READINGS: usize = 16;

/// Runs one check into the OS as [`timed`] does, keeping what it was told.
fn checked<T: std::fmt::Debug>(
    log: &Mutex<Log>,
    name: &'static str,
    call: impl FnOnce() -> T,
) -> T {
    let out = timed(log, name, call);
    if let Ok(mut log) = log.lock() {
        let reading = format!("{name} {out:?}");
        log.readings.push_back((Instant::now(), reading));
        if log.readings.len() > READINGS {
            log.readings.pop_front();
        }
    }
    out
}

/// The real backend, noting when input is posted and how long each call takes.
struct Tap {
    inner: System,
    log: Arc<Mutex<Log>>,
}

/// Runs one call into the OS, recording when it ran.
fn timed<T>(log: &Mutex<Log>, name: &'static str, call: impl FnOnce() -> T) -> T {
    let start = Instant::now();
    let out = call();
    let end = Instant::now();
    if let Ok(mut log) = log.lock() {
        log.calls.push(Call { name, start, end });
    }
    out
}

impl Backend for Tap {
    fn screen_recording_granted(&self) -> bool {
        timed(&self.log, "screen_recording_granted", || {
            self.inner.screen_recording_granted()
        })
    }

    fn accessibility_granted(&self) -> bool {
        timed(&self.log, "accessibility_granted", || {
            self.inner.accessibility_granted()
        })
    }

    fn screen_locked(&self) -> bool {
        checked(&self.log, "screen_locked", || self.inner.screen_locked())
    }

    fn secure_input(&self) -> bool {
        checked(&self.log, "secure_input", || self.inner.secure_input())
    }

    fn permission_prompt_on_screen(&self) -> bool {
        checked(&self.log, "permission_prompt_on_screen", || {
            self.inner.permission_prompt_on_screen()
        })
    }

    fn displays(&self) -> Vec<DisplayInfo> {
        timed(&self.log, "displays", || self.inner.displays())
    }

    fn windows(&self) -> Vec<WindowInfo> {
        timed(&self.log, "windows", || self.inner.windows())
    }

    fn drawn_apps(&self) -> Option<Vec<AppId>> {
        timed(&self.log, "drawn_apps", || self.inner.drawn_apps())
    }

    fn window_stack(&self) -> Option<Vec<StackedWindow>> {
        timed(&self.log, "window_stack", || self.inner.window_stack())
    }

    fn window_app(&self, window: &str) -> Option<AppId> {
        timed(&self.log, "window_app", || self.inner.window_app(window))
    }

    fn app_keys(&self, app: &AppId) -> Option<Vec<String>> {
        timed(&self.log, "app_keys", || self.inner.app_keys(app))
    }

    fn element_backend(&self) -> Option<ElementBackend<Self>> {
        let lane = self.inner.element_backend()?;
        let log = Arc::clone(&self.log);
        Some(Box::new(move || {
            Some(Tap {
                inner: lane()?,
                log: Arc::clone(&log),
            })
        }))
    }

    fn window_at(&self, at: OsPoint) -> Option<StackedWindow> {
        timed(&self.log, "window_at", || self.inner.window_at(at))
    }

    fn keyboard_focus(&self) -> Option<Focused> {
        checked(&self.log, "keyboard_focus", || self.inner.keyboard_focus())
    }

    fn keyboard_focus_unless(
        &mut self,
        give_up: &dyn Fn() -> bool,
    ) -> Result<Option<Focused>, Unanswered> {
        let inner = &mut self.inner;
        checked(&self.log, "keyboard_focus", || {
            inner.keyboard_focus_unless(give_up)
        })
    }

    fn on_main_thread(&self) -> bool {
        self.inner.on_main_thread()
    }

    fn apps(&self) -> Vec<AppInfo> {
        timed(&self.log, "apps", || self.inner.apps())
    }

    fn cursor(&self) -> Option<OsPoint> {
        timed(&self.log, "cursor", || self.inner.cursor())
    }

    fn takeover_support(&self) -> TakeoverSupport {
        self.inner.takeover_support()
    }

    fn seconds_since_human_input(&self) -> Option<f64> {
        checked(&self.log, "seconds_since_human_input", || {
            self.inner.seconds_since_human_input()
        })
    }

    fn capture(&mut self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError> {
        timed(&self.log, "capture", || self.inner.capture(request))
    }

    fn pictures_windows(&self) -> bool {
        self.inner.pictures_windows()
    }

    fn process_start(&self, pid: i32) -> Option<u64> {
        self.inner.process_start(pid)
    }

    fn picture_window(&mut self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError> {
        timed(&self.log, "picture_window", || {
            self.inner.picture_window(request)
        })
    }

    fn app_pid(&self, app: &AppId) -> Option<i32> {
        timed(&self.log, "app_pid", || self.inner.app_pid(app))
    }

    fn window_pid(&self, window: &WindowId) -> Option<i32> {
        timed(&self.log, "window_pid", || self.inner.window_pid(window))
    }

    fn os_release(&self) -> Option<OsRelease> {
        self.inner.os_release()
    }

    fn accessibility(&mut self) -> Option<&mut dyn AxTree> {
        Some(self)
    }

    fn post(&mut self, event: &InputEvent, to: Option<i32>) -> Result<(), ProviderError> {
        let posted = checked(&self.log, "post", || self.inner.post(event, to));
        let release = matches!(event, InputEvent::MouseUp { .. } | InputEvent::KeyUp { .. });
        if let (Ok(()), Ok(mut log)) = (&posted, self.log.lock()) {
            log.presses += usize::from(matches!(event, InputEvent::MouseDown { .. }));
            log.releases += usize::from(matches!(event, InputEvent::MouseUp { .. }));
        }
        if let (Ok(()), false, Ok(mut log)) = (&posted, release, self.log.lock()) {
            log.sent.push(Instant::now());
            let underway = match event {
                InputEvent::Unicode { .. } => Some(Underway::Typing),
                InputEvent::MouseDown { .. } => Some(Underway::Dragging),
                _ => None,
            };
            if log.signal.as_ref().map(|(u, _)| *u) == underway && underway.is_some() {
                if let Some((_, tx)) = log.signal.take() {
                    let _ = tx.send(());
                }
            }
        }
        posted
    }

    fn clipboard_text(&self) -> Result<Option<String>, ProviderError> {
        timed(&self.log, "clipboard_text", || self.inner.clipboard_text())
    }

    fn set_clipboard_text(&mut self, text: &str) -> Result<(), ProviderError> {
        timed(&self.log, "set_clipboard_text", || {
            self.inner.set_clipboard_text(text)
        })
    }

    fn open_app(&mut self, app: &AppId) -> Result<(), ProviderError> {
        timed(&self.log, "open_app", || self.inner.open_app(app))
    }

    fn activate_app(&mut self, app: &AppId) -> Result<(), ProviderError> {
        timed(&self.log, "activate_app", || self.inner.activate_app(app))
    }

    fn raise_window(&mut self, window: &WindowInfo) -> Result<(), ProviderError> {
        timed(&self.log, "raise_window", || {
            self.inner.raise_window(window)
        })
    }

    fn sleep_ms(&mut self, ms: u64) {
        timed(&self.log, "sleep_ms", || self.inner.sleep_ms(ms));
    }
}

/// The Accessibility calls of the real backend, timed as its other calls are.
impl AxTree for Tap {
    fn pids(&self, app: &AppId) -> Vec<i32> {
        timed(&self.log, "ax pids", || AxTree::pids(&self.inner, app))
    }

    fn front_pids(&self) -> Vec<i32> {
        timed(&self.log, "ax front_pids", || {
            AxTree::front_pids(&self.inner)
        })
    }

    fn front_within(&self, pid: i32, within: Duration) -> bool {
        timed(&self.log, "ax front_within", || {
            AxTree::front_within(&self.inner, pid, within)
        })
    }

    fn screen_windows(&self, pid: i32) -> Option<Vec<ScreenWindow>> {
        timed(&self.log, "ax screen_windows", || {
            AxTree::screen_windows(&self.inner, pid)
        })
    }

    fn windows(&mut self, pid: i32) -> Result<Vec<AxNode>, AxFault> {
        timed(&self.log, "ax windows", || {
            AxTree::windows(&mut self.inner, pid)
        })
    }

    fn foreign(&mut self, node: AxNode, pid: i32) -> bool {
        timed(&self.log, "ax foreign", || {
            AxTree::foreign(&mut self.inner, node, pid)
        })
    }

    fn info(&mut self, node: AxNode) -> Result<AxInfo, AxFault> {
        timed(&self.log, "ax info", || AxTree::info(&mut self.inner, node))
    }

    fn value(&mut self, node: AxNode) -> Option<AxValue> {
        timed(&self.log, "ax value", || {
            AxTree::value(&mut self.inner, node)
        })
    }

    fn child_count(&mut self, node: AxNode) -> Result<usize, AxFault> {
        timed(&self.log, "ax child_count", || {
            AxTree::child_count(&mut self.inner, node)
        })
    }

    fn children(
        &mut self,
        node: AxNode,
        from: usize,
        count: usize,
    ) -> Result<Vec<AxNode>, AxFault> {
        timed(&self.log, "ax children", || {
            AxTree::children(&mut self.inner, node, from, count)
        })
    }

    fn parent(&mut self, node: AxNode) -> Result<Option<AxNode>, AxFault> {
        timed(&self.log, "ax parent", || {
            AxTree::parent(&mut self.inner, node)
        })
    }

    fn can_press(&mut self, node: AxNode) -> bool {
        timed(&self.log, "ax can_press", || {
            AxTree::can_press(&mut self.inner, node)
        })
    }

    fn can_set_value(&mut self, node: AxNode) -> bool {
        timed(&self.log, "ax can_set_value", || {
            AxTree::can_set_value(&mut self.inner, node)
        })
    }

    fn press(&mut self, node: AxNode) -> Result<(), AxFault> {
        timed(&self.log, "ax press", || {
            AxTree::press(&mut self.inner, node)
        })
    }

    fn set_value(&mut self, node: AxNode, value: &str) -> Result<(), AxFault> {
        timed(&self.log, "ax set_value", || {
            AxTree::set_value(&mut self.inner, node, value)
        })
    }

    fn retain(&mut self, pids: &[i32], keep: &HashSet<AxNode>) {
        timed(&self.log, "ax retain", || {
            AxTree::retain(&mut self.inner, pids, keep)
        })
    }
}

/// The lane the stop hotkey stops now, and when it did.
type HotkeySlot = Arc<Mutex<Option<(Arc<StopLane>, Arc<Mutex<Option<Instant>>>)>>>;

/// A capture's id and how its pixels map to global points.
struct Shot {
    id: String,
    origin: (f64, f64),
    scale: f64,
}

impl Shot {
    fn pixel(&self, global: (f64, f64)) -> (i64, i64) {
        (
            ((global.0 - self.origin.0) * self.scale).round() as i64,
            ((global.1 - self.origin.1) * self.scale).round() as i64,
        )
    }
}

/// Where pointer and key commands aim.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Aim {
    /// The `window:` target: input is checked against that window.
    Window,
    /// The `screen` target: events are posted to the login session.
    Screen,
}

struct Session {
    run: Runner<Tap>,
    lane: Arc<StopLane>,
    log: Arc<Mutex<Log>>,
    stopped_at: Arc<Mutex<Option<Instant>>>,
}

impl Session {
    /// What the checks before each event were told since `since`, last ones only.
    fn readings_since(&self, since: Instant) -> String {
        let Ok(log) = self.log.lock() else {
            return "unreadable".to_owned();
        };
        let kept = log.readings.iter().filter(|(at, _)| *at >= since);
        kept.map(|(at, reading)| format!("+{} ms {reading}", at.duration_since(since).as_millis()))
            .collect::<Vec<_>>()
            .join(", ")
    }

    /// Why the action that began at `since` ended early: what the provider says, where the
    /// lane stands, what the input watch has counted and what the checks were told.
    fn why_cut_short(&self, since: Instant) -> String {
        let provider = self.run.session.provider();
        format!(
            "cut short by {:?}; lane {:?}; input watch {:?}; last checks: {}",
            provider.cut_short(),
            self.lane.state(),
            provider.backend().inner.input_seen(),
            self.readings_since(since)
        )
    }

    /// A new grant store, lane and provider: a stopped lane never runs again.
    fn open(slot: &HotkeySlot) -> Result<Self, String> {
        Self::open_with(slot, None)
    }

    /// As [`Session::open`], also granting the background element actions on `app`.
    fn open_with(slot: &HotkeySlot, app: Option<&ResourceRef>) -> Result<Self, String> {
        let mut store = GrantStore::new();
        let lane = Arc::clone(store.device_lane());
        let stopped_at = Arc::new(Mutex::new(None));
        if let Ok(mut slot) = slot.lock() {
            *slot = Some((Arc::clone(&lane), Arc::clone(&stopped_at)));
        }
        let system = System::new().map_err(|e| e.to_string())?;
        let log = Arc::new(Mutex::new(Log::default()));
        let tap = Tap {
            inner: system,
            log: Arc::clone(&log),
        };
        let provider = MacProvider::new(tap)
            .own_processes(OwnProcesses::new(&[]))
            .interrupt_on(Arc::clone(&lane));
        let clock = Clock::system();
        let resource = ResourceRef::new(RESOURCE).map_err(|e| format!("{e:?}"))?;
        let consents = store.consent_window().ok_or("no consent window")?;
        for (id, actions) in [(DESK_GRANT, DESK_ACTIONS), (CLIP_GRANT, CLIP_ACTIONS)] {
            grant(
                &mut store,
                &consents,
                id,
                actions,
                &resource,
                clock.now_ms(),
            )?;
        }
        if let Some(app) = app {
            grant_in(
                Presence::Background,
                &mut store,
                &consents,
                elements::EL_GRANT,
                elements::EL_ACTIONS,
                app,
                clock.now_ms(),
            )?;
        }
        let run = Runner {
            session: ControlSession::new(provider, ON),
            store,
            policy: policy(),
            clock,
            resource,
            target: "screen".into(),
            grant: DESK_GRANT,
            presence: Presence::Foreground,
            sent: 0,
        };
        // The start of the input watch counts as the person's input, and the first input
        // is refused `busy` until they have been still for a second.
        std::thread::sleep(Duration::from_millis(1_100));
        Ok(Self {
            run,
            lane,
            log,
            stopped_at,
        })
    }

    fn on(&mut self, target: &str) -> &mut Runner<Tap> {
        self.run.target = target.to_owned();
        &mut self.run
    }

    fn act(&mut self, target: &str, action: &str, args: Value) -> Result<ActionOutput, String> {
        self.on(target)
            .run(action, args)
            .map_err(|e| format!("{action} {}", describe(e)))
    }

    fn clip(&mut self, action: &str, args: Value) -> Result<ActionOutput, String> {
        self.run.grant = CLIP_GRANT;
        let out = self.act("screen", action, args);
        self.run.grant = DESK_GRANT;
        out
    }

    fn windows(&mut self) -> Result<Vec<WindowInfo>, String> {
        match self.act("screen", "windows.list", json!({}))? {
            ActionOutput::Windows(w) => Ok(w),
            other => Err(format!("unexpected {other:?}")),
        }
    }

    /// The listed window with `id`.
    fn window(&mut self, id: &str) -> Result<WindowInfo, String> {
        let windows = self.windows()?;
        let found = windows.iter().find(|w| w.id.as_str() == id).cloned();
        found.ok_or_else(|| format!("window {id} is not listed among {windows:?}"))
    }

    fn focus(&mut self, id: &str) -> Result<(), String> {
        self.act(
            &format!("window:{id}"),
            "windows.focus",
            json!({ "window_id": id }),
        )?;
        std::thread::sleep(Duration::from_millis(300));
        Ok(())
    }

    /// A new PNG capture as `args` ask: where its pixels are, and the pixels.
    fn picture(&mut self, target: &str, mut args: Value) -> Result<(Shot, Picture), String> {
        args["format"] = json!("png");
        match self.act(target, "screen.capture", args)? {
            ActionOutput::Capture { capture_id, frame } => Ok((
                Shot {
                    id: capture_id.as_str().to_owned(),
                    origin: (frame.transform.origin_x, frame.transform.origin_y),
                    scale: frame.transform.scale,
                },
                Picture::decode(&frame.data)?,
            )),
            other => Err(format!("unexpected {other:?}")),
        }
    }

    fn shot(&mut self, aim: Aim, window: &str) -> Result<Shot, String> {
        let (target, args) = match aim {
            Aim::Window => (
                format!("window:{window}"),
                json!({ "target": "window", "window_id": window }),
            ),
            Aim::Screen => ("screen".to_owned(), json!({ "target": "screen" })),
        };
        match self.act(&target, "screen.capture", args)? {
            ActionOutput::Capture { capture_id, frame } => Ok(Shot {
                id: capture_id.as_str().to_owned(),
                origin: (frame.transform.origin_x, frame.transform.origin_y),
                scale: frame.transform.scale,
            }),
            other => Err(format!("unexpected {other:?}")),
        }
    }
}

fn aimed(aim: Aim, window: &str) -> String {
    match aim {
        Aim::Window => format!("window:{window}"),
        Aim::Screen => "screen".to_owned(),
    }
}

/// The global point of `(x, y)` in the window's own coordinates (from its bottom left), and
/// the capture pixel of it.
fn pixel(shot: &Shot, bounds: Bounds, at: (f64, f64)) -> (i64, i64) {
    shot.pixel((
        bounds.x as f64 + at.0,
        bounds.y as f64 + f64::from(bounds.height) - at.1,
    ))
}

// ---------------------------------------------------------------- the parity steps

/// Sends one pointer action built by `args` from a fresh capture, and returns what the pad
/// received.
fn pointer(
    s: &mut Session,
    pad: &mut Fixture,
    aim: Aim,
    action: &str,
    args: impl FnOnce(&Shot, Bounds) -> Value,
) -> Result<Vec<Ev>, String> {
    let id = pad.window.clone();
    s.focus(&id)?;
    let bounds = s.window(&id)?.bounds;
    let shot = s.shot(aim, &id)?;
    let args = args(&shot, bounds);
    pad.take()?;
    s.act(&aimed(aim, &id), action, args)?;
    pad.settled().map_err(|e| format!("after the action: {e}"))
}

fn click_args(shot: &Shot, bounds: Bounds, at: (f64, f64), button: &str, count: u8) -> Value {
    let (x, y) = pixel(shot, bounds, at);
    json!({ "capture_id": shot.id, "x": x, "y": y, "button": button, "count": count,
            "modifiers": [] })
}

fn pointer_steps(report: &mut Report, s: &mut Session, pad: &mut Fixture, aim: Aim) {
    let how = match aim {
        Aim::Window => "window target",
        Aim::Screen => "screen target",
    };
    let at = (80.0, 200.0);
    let view = |events: &[Ev], kind: u64| -> Vec<Ev> {
        events
            .iter()
            .filter(|e| e.view && e.kind == kind)
            .cloned()
            .collect()
    };

    let moved = pointer(s, pad, aim, "pointer.move", |shot, b| {
        let (x, y) = pixel(shot, b, (140.0, 160.0));
        json!({ "capture_id": shot.id, "x": x, "y": y })
    })
    .and_then(|got| {
        view(&got, MOVED)
            .iter()
            .any(|e| e.near((140.0, 160.0)))
            .then(|| "the view saw the pointer move there".to_owned())
            .ok_or_else(|| format!("no movement in the view; {}", summary(&got)))
    });
    report.check(format!("pointer.move ({how})"), moved);

    for (name, button, down, up) in [
        ("left", "left", LEFT_DOWN, LEFT_UP),
        ("right", "right", RIGHT_DOWN, RIGHT_UP),
        ("middle", "middle", OTHER_DOWN, OTHER_UP),
    ] {
        let result = pointer(s, pad, aim, "pointer.click", |shot, b| {
            click_args(shot, b, at, button, 1)
        })
        .and_then(|got| {
            let (presses, releases) = (view(&got, down), view(&got, up));
            match (presses.as_slice(), releases.len()) {
                ([p], 1) if p.near(at) && p.clicks == 1 && (name != "middle" || p.button == 2) => {
                    Ok("pressed and released where aimed, in the view".to_owned())
                }
                _ => Err(format!("wanted at {at:?}; {}", summary(&got))),
            }
        });
        report.check(format!("pointer.click {name} ({how})"), result);
    }

    let double = pointer(s, pad, aim, "pointer.click", |shot, b| {
        click_args(shot, b, at, "left", 2)
    })
    .and_then(|got| {
        let clicks: Vec<i64> = view(&got, LEFT_DOWN).iter().map(|e| e.clicks).collect();
        (clicks == [1, 2] && view(&got, LEFT_UP).len() == 2)
            .then(|| "the view saw a press with click count 1, then 2".to_owned())
            .ok_or_else(|| format!("click counts {clicks:?}; {}", summary(&got)))
    });
    report.check(format!("pointer.click double ({how})"), double);

    let shifted = pointer(s, pad, aim, "pointer.click", |shot, b| {
        let (x, y) = pixel(shot, b, at);
        json!({ "capture_id": shot.id, "x": x, "y": y, "button": "left", "count": 1,
                "modifiers": ["shift"] })
    })
    .and_then(|got| {
        view(&got, LEFT_DOWN)
            .iter()
            .any(|e| e.flags & SHIFT != 0)
            .then(|| "the press arrived with Shift held".to_owned())
            .ok_or_else(|| summary(&got))
    });
    report.check(format!("pointer.click with shift ({how})"), shifted);

    let (from, to) = ((40.0, 60.0), (400.0, 260.0));
    let drag = pointer(s, pad, aim, "pointer.drag", |shot, b| {
        let (a, b_) = (pixel(shot, b, from), pixel(shot, b, to));
        json!({ "capture_id": shot.id, "from": { "x": a.0, "y": a.1 },
                "to": { "x": b_.0, "y": b_.1 }, "button": "left" })
    })
    .and_then(|got| {
        let (presses, releases) = (view(&got, LEFT_DOWN), view(&got, LEFT_UP));
        let held = view(&got, LEFT_DRAGGED).len();
        match (presses.as_slice(), releases.as_slice()) {
            ([p], [r]) if p.near(from) && r.near(to) && held >= 5 => Ok(format!(
                "pressed, dragged in {held} steps and released where aimed"
            )),
            _ => Err(format!("{held} dragged events; {}", summary(&got))),
        }
    });
    report.check(format!("pointer.drag ({how})"), drag);

    // AppKit's deltas are positive up and left; the contract's are positive down and right.
    for (name, dx, dy) in [
        ("down", 0, 3),
        ("up", 0, -2),
        ("right", 2, 0),
        ("left", -1, 0),
    ] {
        let result = pointer(s, pad, aim, "pointer.scroll", |shot, b| {
            let (x, y) = pixel(shot, b, at);
            json!({ "capture_id": shot.id, "x": x, "y": y, "dx": dx, "dy": dy })
        })
        .and_then(|got| {
            let scrolls = view(&got, SCROLL);
            let (sx, sy) = scrolls
                .iter()
                .fold((0.0, 0.0), |(x, y), e| (x + e.dx, y + e.dy));
            let right_way = |sent: i32, seen: f64| match sent.signum() {
                0 => seen == 0.0,
                sign => seen * f64::from(sign) < 0.0,
            };
            (!scrolls.is_empty() && right_way(dx, sx) && right_way(dy, sy))
                .then(|| format!("the view scrolled by ({sx}, {sy}) AppKit units"))
                .ok_or_else(|| format!("deltas ({sx}, {sy}); {}", summary(&got)))
        });
        report.check(format!("pointer.scroll {name} ({how})"), result);
    }
}

fn key_steps(report: &mut Report, s: &mut Session, pad: &mut Fixture, aim: Aim) {
    let how = match aim {
        Aim::Window => "window target",
        Aim::Screen => "screen target",
    };
    let combos: [(&[&str], u64, u64); 10] = [
        (&["cmd", "k"], 0x28, COMMAND),
        (&["ctrl", "a"], 0x00, CONTROL),
        (&["ctrl", "shift", "t"], 0x11, CONTROL | SHIFT),
        (&["alt", "right"], 0x7C, OPTION),
        (&["shift", "tab"], 0x30, SHIFT),
        (&["enter"], 0x24, 0),
        (&["escape"], 0x35, 0),
        (&["pagedown"], 0x79, 0),
        (&["delete"], 0x75, 0),
        (&["f5"], 0x60, 0),
    ];
    let id = pad.window.clone();
    let mut failed = Vec::new();
    for (keys, code, flags) in combos {
        let got = s
            .focus(&id)
            .and_then(|()| pad.take())
            .and_then(|_| s.act(&aimed(aim, &id), "keyboard.key", json!({ "keys": keys })))
            .and_then(|_| pad.settled());
        match got {
            Ok(got) => {
                let downs: Vec<&Ev> = got.iter().filter(|e| e.kind == KEY_DOWN).collect();
                let hit = downs
                    .iter()
                    .any(|e| e.key == code && e.flags & MODIFIERS == flags);
                let ups = got.iter().filter(|e| e.kind == KEY_UP).count();
                if !hit || ups != downs.len() {
                    let seen: Vec<String> = downs
                        .iter()
                        .map(|e| format!("{:#x}/{:#x}", e.key, e.flags & MODIFIERS))
                        .collect();
                    failed.push(format!(
                        "{keys:?}: key downs {seen:?} (key/flags), {ups} releases"
                    ));
                }
            }
            Err(e) => failed.push(format!("{keys:?}: {e}")),
        }
    }
    report.check(
        format!("keyboard.key combinations ({how})"),
        if failed.is_empty() {
            Ok("10 combinations arrived with their modifiers and were released".into())
        } else {
            Err(failed.join("; "))
        },
    );
}

/// With another app's window over the pad, every pointer action aimed at the pad's window
/// is refused, and neither app receives a mouse event.
fn covered_steps(report: &mut Report, s: &mut Session, text: &mut Fixture, pad: &mut Fixture) {
    let id = pad.window.clone();
    let target = format!("window:{id}");
    let refused = s.focus(&id).and_then(|()| {
        let bounds = s.window(&id)?.bounds;
        let shot = s.shot(Aim::Window, &id)?;
        let (x, y) = pixel(&shot, bounds, (80.0, 200.0));
        let (to_x, to_y) = pixel(&shot, bounds, (400.0, 260.0));
        text.ask(json!({ "cmd": "cover" }))?;
        std::thread::sleep(Duration::from_millis(500));
        pad.take()?;
        text.take()?;
        let mut wrong = Vec::new();
        for (action, args) in [
            (
                "pointer.move",
                json!({ "capture_id": shot.id, "x": x, "y": y }),
            ),
            (
                "pointer.click",
                json!({ "capture_id": shot.id, "x": x, "y": y, "button": "left", "count": 1,
                        "modifiers": [] }),
            ),
            (
                "pointer.scroll",
                json!({ "capture_id": shot.id, "x": x, "y": y, "dx": 0, "dy": 3 }),
            ),
            (
                "pointer.drag",
                json!({ "capture_id": shot.id, "from": { "x": x, "y": y },
                        "to": { "x": to_x, "y": to_y }, "button": "left" }),
            ),
        ] {
            match s.on(&target).run(action, args) {
                Err(RunError::Refused(FailureCode::TargetUnavailable)) => {}
                other => wrong.push(format!("{action} gave {:?}", other.map_err(describe))),
            }
        }
        for (name, got) in [("pad", pad.settled()?), ("text", text.take()?)] {
            if !got.is_empty() {
                wrong.push(format!("the {name} fixture received {}", summary(&got)));
            }
        }
        if wrong.is_empty() {
            Ok(
                "move, click, scroll and drag refused as target_unavailable; no event sent"
                    .to_owned(),
            )
        } else {
            Err(wrong.join("; "))
        }
    });
    let uncovered = text.ask(json!({ "cmd": "uncover" }));
    report.check(
        "pointer actions on a covered window (window target)",
        refused.and_then(|detail| uncovered.map(|_| detail)),
    );
}

/// Types `text` into the text fixture and reads back what it holds. With `busy_ms`, the
/// fixture handles no event for that long from just before the typing starts.
fn type_into(
    s: &mut Session,
    text: &mut Fixture,
    aim: Aim,
    typed: &str,
    busy_ms: u64,
) -> Result<String, String> {
    let id = text.window.clone();
    text.ask(json!({ "cmd": "clear" }))?;
    s.focus(&id)?;
    if busy_ms > 0 {
        text.ask(json!({ "cmd": "busy", "ms": busy_ms }))?;
        std::thread::sleep(Duration::from_millis(50));
    }
    let started = Instant::now();
    s.act(&aimed(aim, &id), "keyboard.type", json!({ "text": typed }))
        .map_err(|e| format!("{e}; {}", s.why_cut_short(started)))?;
    let took = started.elapsed().as_millis();
    std::thread::sleep(Duration::from_millis(busy_ms));
    // Read until the text is right or has stopped changing, so that slow delivery is told
    // apart from lost characters.
    let from = Instant::now();
    let mut got = String::new();
    let mut changed = from;
    loop {
        let now = text.text()?;
        if now != got {
            (got, changed) = (now, Instant::now());
        }
        if got == typed || changed.elapsed().as_secs() >= 2 || from.elapsed().as_secs() >= 15 {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    same_text(typed, &got)?;
    Ok(format!(
        "{} characters exactly, typed in {took} ms, all there {} ms later",
        typed.chars().count(),
        from.elapsed().as_millis()
    ))
}

fn typing_steps(report: &mut Report, s: &mut Session, text: &mut Fixture) {
    let mixed = format!(
        "ASCII ~!@#$%^&*()_+ {{}}|:\"<>?\n\t{VIETNAMESE_NFC}\n{VIETNAMESE_NFD}\n{EMOJI} {CJK}"
    );
    for (name, typed) in SAMPLES
        .into_iter()
        .chain([("mixed, three lines", mixed.as_str())])
    {
        let result = type_into(s, text, Aim::Window, typed, 0);
        report.check(format!("keyboard.type: {name}"), result);
    }
    let result = type_into(s, text, Aim::Screen, &mixed, 0);
    report.check("keyboard.type: mixed (screen target)", result);
    let result = type_into(s, text, Aim::Window, VIETNAMESE_NFC, 2_500);
    report.check("keyboard.type into a busy app: Vietnamese NFC", result);
    let typed = format!("{VIETNAMESE_NFD} {EMOJI}");
    let loaded = Load::start().and_then(|load| {
        let mut wrong = Vec::new();
        for n in 1..=3 {
            if let Err(e) = type_into(s, text, Aim::Window, &typed, 0) {
                wrong.push(format!("run {n}: {e}"));
            }
        }
        if wrong.is_empty() {
            Ok(format!(
                "3 runs exactly, with {} processes burning CPU",
                load.processes()
            ))
        } else {
            Err(wrong.join("; "))
        }
    });
    report.check("keyboard.type under load: NFD and emoji", loaded);
}

/// Runs `pbpaste`, or `pbcopy` with `input`, in a UTF-8 locale.
fn pasteboard(program: &str, input: Option<&str>) -> Result<String, String> {
    let mut command = Command::new(program);
    command
        .env("LANG", "en_US.UTF-8")
        .env("LC_ALL", "en_US.UTF-8")
        .stdout(Stdio::piped());
    if input.is_some() {
        command.stdin(Stdio::piped());
    }
    let mut child = command.spawn().map_err(|e| format!("{program}: {e}"))?;
    if let (Some(input), Some(mut stdin)) = (input, child.stdin.take()) {
        stdin
            .write_all(input.as_bytes())
            .map_err(|e| format!("{program}: {e}"))?;
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("{program}: {e}"))?;
    if !out.status.success() {
        return Err(format!("{program} exited with {}", out.status));
    }
    String::from_utf8(out.stdout).map_err(|e| format!("{program}: {e}"))
}

fn clipboard_steps(report: &mut Report, s: &mut Session) {
    let text = format!("{VIETNAMESE_NFC}\n{VIETNAMESE_NFD}\n{EMOJI}\t{CJK}");
    let read = |s: &mut Session| match s.clip("clipboard.read", json!({}))? {
        ActionOutput::Text(t) => Ok(t),
        other => Err(format!("unexpected {other:?}")),
    };

    let own = s
        .clip("clipboard.write", json!({ "text": text }))
        .and_then(|_| read(s))
        .and_then(|got| same_text(&text, &got))
        .map(|()| "written and read back exactly".to_owned());
    report.check("clipboard.write then read", own);

    let theirs = pasteboard("pbpaste", None)
        .and_then(|got| same_text(&text, &got))
        .map(|()| "pbpaste read exactly what was written".to_owned());
    report.check("clipboard.write read by another process", theirs);

    let copied = format!("t\u{1eeb} \u{1ee9}ng d\u{1ee5}ng kh\u{e1}c {VIETNAMESE_NFD} {EMOJI}");
    let other = pasteboard("pbcopy", Some(&copied))
        .and_then(|_| read(s))
        .and_then(|got| same_text(&copied, &got))
        .map(|()| "read exactly what pbcopy copied".to_owned());
    report.check("clipboard.read from another process", other);

    // The contract's limit, 16,384 characters.
    let long: String = "\u{1ec7}\u{1f600}ab".chars().cycle().take(16_384).collect();
    let big = s
        .clip("clipboard.write", json!({ "text": long }))
        .and_then(|_| pasteboard("pbpaste", None))
        .and_then(|got| same_text(&long, &got))
        .and_then(|()| read(s))
        .and_then(|got| same_text(&long, &got))
        .map(|()| "16,384 characters written and read back".to_owned());
    report.check("clipboard at the size limit", big);
}

fn app_steps(
    report: &mut Report,
    s: &mut Session,
    text: &Fixture,
    pad: &Fixture,
    allowed: permissions::PermissionStatus,
) {
    let listed = s
        .window(&text.window)
        .and_then(|a| Ok((a, s.window(&pad.window)?)));
    let (a, b) = match listed {
        Ok(pair) => pair,
        Err(e) => {
            report.step("windows.list", Outcome::Fail(e));
            return;
        }
    };
    let titles = if allowed.screen_recording {
        if a.title == TEXT_TITLE && b.title == PAD_TITLE {
            Ok("both fixture windows, with their Vietnamese titles".to_owned())
        } else {
            Err(format!("titles {:?} and {:?}", a.title, b.title))
        }
    } else {
        Ok("both fixture windows (titles need Screen Recording)".to_owned())
    };
    report.check("windows.list", titles);

    let apps = s
        .act("screen", "apps.list", json!({}))
        .and_then(|out| match out {
            ActionOutput::Apps(apps) => {
                if [&a.app, &b.app]
                    .iter()
                    .all(|id| apps.iter().any(|x| x.id == **id))
                {
                    Ok(format!("both fixture apps among {}", apps.len()))
                } else {
                    Err(format!("fixture apps missing from {apps:?}"))
                }
            }
            other => Err(format!("unexpected {other:?}")),
        });
    report.check("apps.list", apps);

    if !allowed.accessibility {
        for step in ["windows.focus", "apps.focus"] {
            report.step(step, Outcome::Skip("Accessibility is not granted".into()));
        }
    } else {
        let focused = s.focus(&text.window).and_then(|()| {
            let w = s.window(&text.window)?;
            w.focused
                .then(|| "the text window has focus".to_owned())
                .ok_or_else(|| "the raised window is not focused".to_owned())
        });
        report.check("windows.focus", focused);
        let switched = s
            .act("screen", "apps.focus", json!({ "app_id": b.app.as_str() }))
            .and_then(|_| {
                std::thread::sleep(Duration::from_millis(500));
                let w = s.window(&pad.window)?;
                w.focused
                    .then(|| "the pad's app came to the front".to_owned())
                    .ok_or_else(|| "the pad is not focused after apps.focus".to_owned())
            });
        report.check("apps.focus", switched);
    }

    let Ok(bundle) = std::env::var("DEWEE_SELFTEST_OPEN_APP") else {
        report.step(
            "apps.open",
            Outcome::Skip("DEWEE_SELFTEST_OPEN_APP names no app".into()),
        );
        return;
    };
    let opened = s
        .act("screen", "apps.open", json!({ "app_id": bundle }))
        .and_then(|_| {
            std::thread::sleep(Duration::from_secs(2));
            match s.act("screen", "apps.list", json!({}))? {
                ActionOutput::Apps(apps) if apps.iter().any(|x| x.id.as_str() == bundle) => {
                    Ok(format!("{bundle} is running"))
                }
                other => Err(format!("{bundle} is not listed: {other:?}")),
            }
        });
    report.check("apps.open", opened);
}

fn capture_steps(report: &mut Report, s: &mut Session, window: &str) {
    for (name, aim) in [("window", Aim::Window), ("screen", Aim::Screen)] {
        let result = s.shot(aim, window).map(|shot| {
            format!(
                "captured at {} pixels per point, origin ({}, {})",
                shot.scale, shot.origin.0, shot.origin.1
            )
        });
        report.check(format!("screen.capture {name}"), result);
    }
}

/// `Ok` when `got` is `want`.
fn same<T: PartialEq + std::fmt::Debug>(what: &str, got: T, want: T) -> Result<(), String> {
    (got == want)
        .then_some(())
        .ok_or_else(|| format!("{what}: {got:?}, expected {want:?}"))
}

/// A capture cropped to a region shows that part of the whole, and, with `click`, its
/// pixels act where they show.
fn region_steps(
    report: &mut Report,
    s: &mut Session,
    text: &mut Fixture,
    pad: &mut Fixture,
    click: bool,
) {
    // Across the recording window's corner, so the part has more than one colour.
    let id = pad.window.clone();
    let across = s.focus(&id).and_then(|()| {
        let bounds = s.window(&id)?.bounds;
        let (screen, whole) = s.picture("screen", json!({ "target": "screen" }))?;
        let (x, y) = screen.pixel(((bounds.x - 20) as f64, (bounds.y - 20) as f64));
        let region = json!({ "x": x, "y": y, "width": 120, "height": 80 });
        let (_, part) = s.picture("screen", json!({ "target": "screen", "region": region }))?;
        same("size", (part.width, part.height), (120, 80))?;
        let at = |v: i64| u32::try_from(v).map_err(|e| e.to_string());
        whole.holds(&part, at(x)?, at(y)?)
    });
    report.check("screen.capture: a region of the screen", across);

    let id = text.window.clone();
    let target = aimed(Aim::Window, &id);
    let of_window = json!({ "target": "window", "window_id": id });
    let within = s.focus(&id).and_then(|()| {
        let (shot, whole) = s.picture(&target, of_window.clone())?;
        let mut args = of_window.clone();
        // The title bar, with its buttons.
        args["region"] = json!({ "x": 0, "y": 0, "width": 240, "height": 80 });
        let (cropped, part) = s.picture(&target, args)?;
        same("size", (part.width, part.height), (240, 80))?;
        same("origin", cropped.origin, shot.origin)?;
        whole.holds(&part, 0, 0)
    });
    report.check("screen.capture: a region of a window", within);

    if !click {
        return;
    }
    let id = pad.window.clone();
    let target = aimed(Aim::Window, &id);
    let clicked = s.focus(&id).and_then(|()| {
        let bounds = s.window(&id)?.bounds;
        let region = json!({ "x": 60, "y": 100, "width": 200, "height": 100 });
        let args = json!({ "target": "window", "window_id": id, "region": region });
        let (shot, _) = s.picture(&target, args)?;
        // Where pixel (5, 6) of the region is, in the window from its bottom left.
        let at = (
            65.0 / shot.scale,
            f64::from(bounds.height) - 106.0 / shot.scale,
        );
        pad.take()?;
        s.act(
            &target,
            "pointer.click",
            json!({ "capture_id": shot.id, "x": 5, "y": 6, "button": "left", "count": 1,
                    "modifiers": [] }),
        )?;
        let got = pad.settled()?;
        got.iter()
            .any(|e| e.view && e.kind == LEFT_DOWN && e.near(at))
            .then(|| format!("(5, 6) of the region pressed at {at:?} of the window"))
            .ok_or_else(|| format!("no press at {at:?}; {}", summary(&got)))
    });
    report.check("pointer.click in a region capture", clicked);
}

// ---------------------------------------------------------------- takeover

/// The person's mouse, moved as their own hardware would: an event without the tag of the
/// backend's own, which is all the takeover watch tells theirs by.
fn person_moves() -> Result<(), String> {
    let now = CGEvent::new(None).ok_or("the pointer's place could not be read")?;
    let at = CGEvent::location(Some(&now));
    let moved = CGEvent::new_mouse_event(
        None,
        CGEventType::MouseMoved,
        CGPoint::new(at.x + 5.0, at.y + 5.0),
        CGMouseButton::Left,
    )
    .ok_or("no mouse event")?;
    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&moved));
    Ok(())
}

/// Typing `text` into `target` is refused as `code`.
fn typing_refused(
    s: &mut Session,
    target: &str,
    text: &str,
    code: FailureCode,
) -> Result<(), String> {
    match s.on(target).run("keyboard.type", json!({ "text": text })) {
        Err(RunError::Refused(got)) if got == code => Ok(()),
        other => Err(format!(
            "typing should be refused {}, gave {:?}",
            code.as_str(),
            other.map_err(describe)
        )),
    }
}

/// The person hands control back, as they would in Dewee.
fn hand_back(s: &mut Session) {
    s.lane.resume();
    s.run.session.hand_over();
    std::thread::sleep(Duration::from_millis(1_100));
}

/// The person moves between two actions: the next is refused, and so is all after it until
/// they hand control back.
fn takeover_between(s: &mut Session, text: &mut Fixture) -> Result<String, String> {
    type_into(s, text, Aim::Window, "before ", 0)?;
    let target = aimed(Aim::Window, &text.window);
    person_moves()?;
    std::thread::sleep(Duration::from_millis(100));
    typing_refused(s, &target, "after", FailureCode::TakenOver)?;
    std::thread::sleep(Duration::from_millis(1_500));
    typing_refused(s, &target, "later", FailureCode::Paused)?;
    same_text("before ", &text.text()?)?;
    hand_back(s);
    s.act(&target, "keyboard.type", json!({ "text": "again" }))?;
    std::thread::sleep(Duration::from_millis(500));
    same_text("before again", &text.text()?)?;
    Ok("refused taken_over, then paused; typed again only once handed back".into())
}

/// The person moves while a long text is typed: it ends there.
fn takeover_while_typing(s: &mut Session, text: &mut Fixture) -> Result<String, String> {
    let id = text.window.clone();
    text.ask(json!({ "cmd": "clear" }))?;
    s.focus(&id)?;
    let long = "abcdefghi ".repeat(300);
    let person = std::thread::spawn(|| {
        std::thread::sleep(Duration::from_millis(600));
        let at = Instant::now();
        person_moves().map(|()| at)
    });
    let result = s
        .on(&aimed(Aim::Window, &id))
        .run("keyboard.type", json!({ "text": long }));
    let returned = Instant::now();
    let moved = person.join().map_err(|_| "the person thread failed")??;
    std::thread::sleep(Duration::from_secs(1));
    let typed = text.text()?.chars().count();
    std::thread::sleep(Duration::from_secs(1));
    same(
        "characters a second later",
        text.text()?.chars().count(),
        typed,
    )?;
    hand_back(s);
    if !matches!(result, Err(RunError::OutcomeUnknown)) || typed == 0 || typed >= long.len() {
        return Err(format!(
            "{:?} with {typed} of {} characters typed",
            result.map_err(describe),
            long.len()
        ));
    }
    Ok(format!(
        "stopped after {typed} of {} characters, returned {:.0} ms after the person moved, as \
         an unknown outcome",
        long.len(),
        ms(moved, returned)
    ))
}

fn takeover_steps(report: &mut Report, slot: &HotkeySlot, text: &mut Fixture) {
    let between = Session::open(slot).and_then(|mut s| takeover_between(&mut s, text));
    report.check("takeover: the person moves between actions", between);
    let during = Session::open(slot).and_then(|mut s| takeover_while_typing(&mut s, text));
    report.check("takeover: the person moves while text is typed", during);
}

// ---------------------------------------------------------------- stop latency

/// Presses the stop hotkey as synthetic hardware events.
fn press_stop() -> Result<(), String> {
    // Control, Option, Command, then Period, and back up.
    let chord: [(u16, u64); 4] = [
        (0x3B, CONTROL),
        (0x3A, CONTROL | OPTION),
        (0x37, CONTROL | OPTION | COMMAND),
        (0x2F, CONTROL | OPTION | COMMAND),
    ];
    let post = |code: u16, down: bool, flags: u64| {
        let event =
            CGEvent::new_keyboard_event(None, code, down).ok_or("no keyboard event".to_owned())?;
        CGEvent::set_flags(Some(&event), CGEventFlags(flags));
        CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
        Ok::<(), String>(())
    };
    for (code, flags) in chord {
        post(code, true, flags)?;
    }
    for (i, (code, _)) in chord.iter().enumerate().rev() {
        post(*code, false, if i == 0 { 0 } else { chord[i - 1].1 })?;
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Scenario {
    TypingAscii,
    TypingVietnamese,
    Dragging,
}

impl Scenario {
    fn name(self) -> &'static str {
        match self {
            Self::TypingAscii => "typing ASCII",
            Self::TypingVietnamese => "typing Vietnamese NFD",
            Self::Dragging => "dragging",
        }
    }
}

/// One trial: a new session, the action started, the hotkey pressed at a random moment
/// while it runs. Adds to `run`, or says what was wrong.
fn stop_trial(
    slot: &HotkeySlot,
    scenario: Scenario,
    text: &mut Fixture,
    pad: &mut Fixture,
    rng: &mut Rng,
    run: &mut StopRun,
) -> Result<(), String> {
    let mut s = Session::open(slot)?;
    let (window, action, args, underway, delay) = match scenario {
        Scenario::TypingAscii => (
            text.window.clone(),
            "keyboard.type",
            json!({ "text": "dewee stop ".repeat(900) }),
            Underway::Typing,
            rng.between(5, 300),
        ),
        Scenario::TypingVietnamese => (
            text.window.clone(),
            "keyboard.type",
            json!({ "text": format!("{VIETNAMESE_NFD} ").repeat(120) }),
            Underway::Typing,
            rng.between(5, 300),
        ),
        Scenario::Dragging => (
            pad.window.clone(),
            "pointer.drag",
            Value::Null,
            Underway::Dragging,
            rng.between(0, 40),
        ),
    };
    s.focus(&window)?;
    let args = if scenario == Scenario::Dragging {
        let bounds = s.window(&window)?.bounds;
        let shot = s.shot(Aim::Window, &window)?;
        let (a, b) = (
            pixel(&shot, bounds, (40.0, 60.0)),
            pixel(&shot, bounds, (400.0, 260.0)),
        );
        json!({ "capture_id": shot.id, "from": { "x": a.0, "y": a.1 },
                "to": { "x": b.0, "y": b.1 }, "button": "left" })
    } else {
        text.ask(json!({ "cmd": "clear" }))?;
        args
    };
    pad.take()?;
    text.take()?;

    let (tx, rx) = mpsc::channel();
    if let Ok(mut log) = s.log.lock() {
        log.signal = Some((underway, tx));
    }
    let pressing = std::thread::spawn(move || -> Result<Instant, String> {
        rx.recv_timeout(Duration::from_secs(10))
            .map_err(|e| format!("the action never started: {e}"))?;
        std::thread::sleep(Duration::from_millis(delay));
        let at = Instant::now();
        press_stop()?;
        Ok(at)
    });
    let result = s.on(&format!("window:{window}")).run(action, args);
    let returned = Instant::now();
    // Drops the sender of an action that ended without ever starting.
    if let Ok(mut log) = s.log.lock() {
        log.signal = None;
    }
    let pressed = pressing
        .join()
        .map_err(|_| "the presser panicked".to_owned())?;
    let pressed = match (pressed, &result) {
        (Ok(at), _) => at,
        (Err(e), r) => {
            return Err(format!(
                "{e}; the action gave {:?}",
                r.as_ref().map_err(|e| describe(*e))
            ))
        }
    };
    // The watch for the person's input can pause the lane on the hotkey's own keys before
    // the hotkey's stop lands, so wait for the stop itself.
    let deadline = Instant::now() + Duration::from_secs(2);
    while s.lane.state() != LaneState::Stopped && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(1));
    }
    run.trials += 1;
    if s.lane.state() != LaneState::Stopped {
        run.missed.push(format!(
            "[the action ended {:.0} ms after the press with {}]",
            ms(pressed, returned),
            result
                .as_ref()
                .map_or_else(|e| describe(*e), |_| "success".into())
        ));
        return Ok(());
    }
    if scenario == Scenario::Dragging {
        let events = pad.settled()?;
        let count = |kind| events.iter().filter(|e| !e.view && e.kind == kind).count();
        let (presses, releases) = s
            .log
            .lock()
            .map(|log| (log.presses, log.releases))
            .map_err(|e| e.to_string())?;
        let heard = (count(LEFT_DOWN), count(LEFT_UP));
        if presses != releases || heard != (presses, releases) {
            return Err(format!(
                "button not released: posted {presses} presses and {releases} releases, the pad \
                 heard {heard:?}; {}",
                summary(&events)
            ));
        }
    }
    match result {
        Ok(_) => run.finished_first += 1,
        Err(RunError::Refused(FailureCode::Stopped) | RunError::OutcomeUnknown) => {
            let next = s
                .on(&format!("window:{window}"))
                .run("keyboard.key", json!({ "keys": ["a"] }));
            if !matches!(next, Err(RunError::Refused(FailureCode::Stopped))) {
                return Err(format!(
                    "the next command was not refused as stopped: {:?}",
                    next.map_err(describe)
                ));
            }
            let stopped = s
                .stopped_at
                .lock()
                .ok()
                .and_then(|at| *at)
                .ok_or("the lane stopped without the hotkey")?;
            let (last, calls) = s
                .log
                .lock()
                .map(|l| (l.sent.iter().max().copied(), l.calls.clone()))
                .map_err(|e| e.to_string())?;
            run.after_stop
                .push(AfterStop::new(&calls, pressed, stopped, returned));
            run.to_lane.push(ms(pressed, stopped));
            run.to_return.push(ms(pressed, returned));
            run.to_last_input
                .push(last.map_or(0.0, |last| ms(pressed, last)));
        }
        Err(e) => return Err(format!("ended with {}", describe(e))),
    }
    Ok(())
}

fn stop_steps(report: &mut Report, slot: &HotkeySlot, text: &mut Fixture, pad: &mut Fixture) {
    let mut rng = Rng::new();
    for loaded in [false, true] {
        let load = match loaded.then(Load::start).transpose() {
            Ok(load) => load,
            Err(e) => {
                report.step("CPU load", Outcome::Fail(e));
                return;
            }
        };
        let load_name = load.as_ref().map_or_else(
            || "idle".to_owned(),
            |l| format!("{} CPU burners", l.processes()),
        );
        for scenario in [
            Scenario::TypingAscii,
            Scenario::TypingVietnamese,
            Scenario::Dragging,
        ] {
            let mut run = StopRun {
                scenario: scenario.name().to_owned(),
                load: load_name.clone(),
                ..Default::default()
            };
            for n in 1..=trials() {
                if let Err(e) = stop_trial(slot, scenario, text, pad, &mut rng, &mut run) {
                    report.step(
                        format!("stop while {} ({load_name}), trial {n}", scenario.name()),
                        Outcome::Fail(e),
                    );
                    break;
                }
            }
            report.stop_run(run);
        }
    }
}

// ---------------------------------------------------------------- the run

/// The steps, on a worker thread while the main thread delivers the hotkey.
fn steps(report: &mut Report, slot: &HotkeySlot) -> Result<(), String> {
    let allowed = permissions::status();
    report.note(format!(
        "TCC permissions of this process: Accessibility {}, Screen Recording {}",
        if allowed.accessibility {
            "granted"
        } else {
            "NOT granted"
        },
        if allowed.screen_recording {
            "granted"
        } else {
            "NOT granted"
        }
    ));
    report.note("the stop hotkey is pressed as synthetic events at the HID tap, not by a keyboard");
    let mut text = Fixture::start("text")?;
    let mut pad = Fixture::start("pad")?;
    std::thread::sleep(Duration::from_millis(500));
    let mut s = Session::open(slot)?;
    report.note(format!(
        "takeover detection: {:?}",
        s.run.session.provider().backend().takeover_support()
    ));

    let displays = s
        .act("screen", "displays.list", json!({}))
        .and_then(|out| match out {
            ActionOutput::Displays(d) if !d.is_empty() => Ok(d
                .iter()
                .map(|d| {
                    format!(
                        "{}x{} at scale {}",
                        d.bounds.width, d.bounds.height, d.scale_factor
                    )
                })
                .collect::<Vec<_>>()
                .join(", ")),
            other => Err(format!("unexpected {other:?}")),
        });
    report.check("displays.list", displays);
    app_steps(report, &mut s, &text, &pad, allowed);
    clipboard_steps(report, &mut s);

    if allowed.screen_recording {
        capture_steps(report, &mut s, &pad.window);
        let click = allowed.accessibility;
        region_steps(
            report,
            &mut Session::open(slot)?,
            &mut text,
            &mut pad,
            click,
        );
    } else {
        report.step(
            "screen.capture",
            Outcome::Skip("Screen Recording is not granted".into()),
        );
    }
    if allowed.accessibility && allowed.screen_recording {
        // A new session, and so a new grant, for each group: a grant lasts ten minutes.
        for aim in [Aim::Window, Aim::Screen] {
            match Session::open(slot) {
                Ok(mut s) => pointer_steps(report, &mut s, &mut pad, aim),
                Err(e) => report.step("pointer actions", Outcome::Fail(e)),
            }
        }
        match Session::open(slot) {
            Ok(mut s) => covered_steps(report, &mut s, &mut text, &mut pad),
            Err(e) => report.step("pointer actions on a covered window", Outcome::Fail(e)),
        }
    } else {
        report.step(
            "pointer actions",
            Outcome::Skip("they need Accessibility, and Screen Recording for a capture".into()),
        );
    }
    if allowed.accessibility {
        for aim in [Aim::Window, Aim::Screen] {
            key_steps(report, &mut Session::open(slot)?, &mut pad, aim);
        }
        typing_steps(report, &mut Session::open(slot)?, &mut text);
        takeover_steps(report, slot, &mut text);
        drop(s);
        if let Err(e) = elements::steps(report, slot, &mut text) {
            report.step("background element actions", Outcome::Fail(e));
        }
        stop_steps(report, slot, &mut text, &mut pad);
    } else {
        for step in ["keyboard.key", "keyboard.type", "stop hotkey", "elements.*"] {
            report.step(step, Outcome::Skip("Accessibility is not granted".into()));
        }
    }
    Ok(())
}

/// Registers the stop hotkey, then runs the steps on a worker thread.
pub(crate) fn run(main: MainThreadMarker) -> ExitCode {
    let app = NSApplication::sharedApplication(main);
    app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
    app.finishLaunching();
    let slot: HotkeySlot = Arc::default();
    let pressed = Arc::clone(&slot);
    let hotkey = match StopHotkey::register(main, move || {
        if let Ok(slot) = pressed.lock() {
            if let Some((lane, at)) = slot.as_ref() {
                // The time is locked before the lane stops: a reader that sees the lane
                // stopped waits here for the time instead of finding none.
                if let Ok(mut at) = at.lock() {
                    lane.stop();
                    at.get_or_insert_with(Instant::now);
                }
            }
        }
    }) {
        Ok(h) => h,
        Err(e) => {
            eprintln!("parity: {e}");
            return ExitCode::FAILURE;
        }
    };
    let worker = std::thread::spawn(move || {
        let mut report = Report::new("macOS");
        if let Err(e) = steps(&mut report, &slot) {
            report.step("parity run", Outcome::Fail(e));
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

// ---------------------------------------------------------------- revoke under load

/// The two fixtures and the tapped provider's log, as the revoke run uses them.
struct RevokeDesk {
    text: Fixture,
    pad: Fixture,
    log: Arc<Mutex<Log>>,
}

impl Desk for RevokeDesk {
    fn prepare(&mut self, rig: &mut Rig, scenario: Revoked) -> Result<Action, String> {
        let dragging = scenario == Revoked::Dragging;
        let window = if dragging {
            self.pad.window.clone()
        } else {
            self.text.window.clone()
        };
        let target = format!("window:{window}");
        rig.run(&target, "windows.focus", json!({ "window_id": window }))?;
        std::thread::sleep(Duration::from_millis(300));
        let (name, args, within_ms) = if dragging {
            let capture = rig.run(
                &target,
                "screen.capture",
                json!({ "target": "window", "window_id": window }),
            )?;
            // A window's capture starts at the window, so only its scale applies.
            let scale = capture["scale_factor"]
                .as_f64()
                .ok_or_else(|| "a capture without a scale".to_owned())?;
            let at = |x: f64, y: f64| json!({ "x": (x * scale).round() as i64, "y": (y * scale).round() as i64 });
            (
                "pointer.drag",
                json!({ "capture_id": capture["capture_id"], "from": at(40.0, 60.0),
                        "to": at(400.0, 260.0), "button": "left" }),
                40,
            )
        } else {
            self.text.ask(json!({ "cmd": "clear" }))?;
            ("keyboard.type", json!({ "text": scenario.text() }), 300)
        };
        self.pad.take()?;
        self.text.take()?;
        Ok(Action {
            target,
            name,
            args,
            within_ms,
        })
    }

    fn arm(&mut self, scenario: Revoked) -> mpsc::Receiver<()> {
        let underway = match scenario {
            Revoked::Dragging => Underway::Dragging,
            _ => Underway::Typing,
        };
        let (tx, rx) = mpsc::channel();
        if let Ok(mut log) = self.log.lock() {
            log.sent.clear();
            log.presses = 0;
            log.releases = 0;
            log.signal = Some((underway, tx));
        }
        rx
    }

    fn last_sent(&self) -> Option<Instant> {
        self.log
            .lock()
            .ok()
            .and_then(|l| l.sent.iter().max().copied())
    }

    fn released(&mut self, scenario: Revoked) -> Result<(), String> {
        let (presses, releases) = self
            .log
            .lock()
            .map(|log| (log.presses, log.releases))
            .map_err(|e| e.to_string())?;
        if scenario != Revoked::Dragging {
            return Ok(());
        }
        let events = self.pad.settled()?;
        let count = |kind| events.iter().filter(|e| !e.view && e.kind == kind).count();
        let heard = (count(LEFT_DOWN), count(LEFT_UP));
        if presses != releases || heard != (presses, releases) {
            return Err(format!(
                "button not released: posted {presses} presses and {releases} releases, the \
                 pad heard {heard:?}; {}",
                summary(&events)
            ));
        }
        Ok(())
    }
}

/// The revoke steps, on a worker thread while the main thread runs the event loop.
fn revoke_steps(report: &mut Report) -> Result<(), String> {
    let allowed = permissions::status();
    if !allowed.accessibility || !allowed.screen_recording {
        report.step(
            "revoke latency",
            Outcome::Skip("it needs Accessibility and Screen Recording".into()),
        );
        return Ok(());
    }
    let mut desk = RevokeDesk {
        text: Fixture::start("text")?,
        pad: Fixture::start("pad")?,
        log: Arc::default(),
    };
    std::thread::sleep(Duration::from_millis(500));
    let log = Arc::clone(&desk.log);
    let mut rig = Rig::start("macos", move |setup| {
        let system = System::new().map_err(|e| e.to_string())?;
        let tap = Tap { inner: system, log };
        Ok(MacProvider::new(tap)
            .own_processes(OwnProcesses::new(&[]))
            .interrupt_on(setup.switch.interrupt_lane()))
    })?;
    rig.new_grant()?;
    revoke::steps(report, &mut rig, &mut desk);
    Ok(())
}

pub(crate) fn run_revoke(main: MainThreadMarker) -> ExitCode {
    let app = NSApplication::sharedApplication(main);
    app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
    app.finishLaunching();
    let worker = std::thread::spawn(move || {
        let mut report = Report::new("macOS, revoke latency through the broker");
        report.note(format!(
            "{} cores; {} trials per step",
            std::thread::available_parallelism().map_or(0, |n| n.get()),
            trials()
        ));
        if let Err(e) = revoke_steps(&mut report) {
            report.step("revoke latency", Outcome::Fail(e));
        }
        report
    });
    run_until(main, || worker.is_finished());
    match worker.join() {
        Ok(report) => report.finish(),
        Err(_) => {
            eprintln!("parity: the worker panicked");
            ExitCode::FAILURE
        }
    }
}
