//! Background element actions (`elements.*`) through the control session on a real Mac: on
//! a window of a child process that is never brought to the front, while another child's
//! window stands for the person. Around every action the frontmost application, the focused
//! window, the cursor, the clipboard and the order of the windows are sampled, and any change
//! fails the step.

#[path = "web.rs"]
mod web;

use super::{press_stop, Fixture, HotkeySlot, Session, ANSWER_WITHIN};
use crate::common::{
    ms, trials, AfterStop, Load, Outcome, Report, Rng, StopRun, EMOJI, VIETNAMESE_NFD,
};
use crate::macos::describe;
use crate::picture::Picture;
use dewee_desktop_control::{
    ActionOutput, AppId, DesktopProvider, ElementRole, ElementView, RunError,
};
use dewee_device_broker::LaneState;
use dewee_device_protocol::{FailureCode, Presence, ResourceRef};
use dewee_provider_macos::mac::System;
use dewee_provider_macos::Backend;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::NSObject;
use objc2::{class, define_class, msg_send, sel, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSApplication, NSApplicationActivationPolicy, NSBackingStoreType, NSEventMask, NSPasteboard,
    NSTextView, NSView, NSWindow, NSWindowStyleMask, NSWorkspace,
};
use objc2_core_foundation::CGPoint;
use objc2_core_graphics::{CGEvent, CGEventTapLocation, CGWarpMouseCursorPosition};
use objc2_foundation::{NSDate, NSDefaultRunLoopMode, NSPoint, NSRect, NSSize, NSString};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{BufRead, Write};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The child run that shows the controls.
pub(super) const ROLE: &str = "controls";
/// The child run that covers that window with one colour, as another program would.
pub(super) const COVER_ROLE: &str = "cover";
pub(super) const EL_GRANT: &str = "selftest-elements";
pub(super) const EL_ACTIONS: &[&str] = &[
    "elements.find",
    "elements.read",
    "elements.press",
    "elements.set_value",
    "elements.capture",
];
/// What the fixture's secure field holds. No result may carry it.
const SECRET: &str = "s3cret-never-read-9f2c";
const CLIPBOARD: &str = "dewee selftest: the person's clipboard";
const TITLE: &str = "Dewee selftest: \u{111}i\u{1ec1}u khi\u{1ec3}n";

// The tags of the buttons, by which the fixture counts presses.
pub(super) const PRESS_ME: isize = 1;
const CHECK: isize = 2;
const DOOMED: isize = 3;
const REPLACEMENT: isize = 4;
const SHEET_OK: isize = 5;
const MODAL_OK: isize = 6;
const BULK: isize = 7;
/// Groups of buttons added for the stop trials, and buttons in each.
const GROUPS: usize = 5;
const GROUP_BUTTONS: usize = 300;

// ---------------------------------------------------------------- the fixture process

static PRESSES: Mutex<BTreeMap<isize, u64>> = Mutex::new(BTreeMap::new());

define_class!(
    // SAFETY: NSObject has no subclassing requirements, and Pressed does not implement Drop.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "DeweeSelftestPressed"]
    struct Pressed;

    impl Pressed {
        #[unsafe(method(pressed:))]
        fn pressed(&self, sender: &NSObject) {
            // SAFETY: the senders are controls, which answer `tag` with an NSInteger.
            let tag: isize = unsafe { msg_send![sender, tag] };
            if let Ok(mut presses) = PRESSES.lock() {
                *presses.entry(tag).or_default() += 1;
            }
        }
    }
);

fn ns(text: &str) -> Retained<NSString> {
    NSString::from_str(text)
}

fn rect(x: f64, y: f64, width: f64, height: f64) -> NSRect {
    NSRect::new(NSPoint::new(x, y), NSSize::new(width, height))
}

/// Puts `view` in `parent` at `frame`, under the accessibility label `label` when given one.
fn place(parent: &NSView, view: &NSView, frame: NSRect, label: Option<&str>) {
    view.setFrame(frame);
    if let Some(label) = label {
        // SAFETY: NSView answers the accessibility setters, and this passes an NSString.
        let () = unsafe { msg_send![view, setAccessibilityLabel: &*ns(label)] };
    }
    parent.addSubview(view);
}

fn button(
    parent: &NSView,
    target: &Pressed,
    title: &str,
    tag: isize,
    frame: NSRect,
) -> Retained<NSView> {
    // SAFETY: a documented NSButton factory with its declared argument types; the result is
    // a view, and `setTag:` takes an NSInteger.
    let button: Retained<NSView> = unsafe {
        let button: Retained<NSView> = msg_send![
            class!(NSButton),
            buttonWithTitle: &*ns(title),
            target: target,
            action: sel!(pressed:),
        ];
        let () = msg_send![&*button, setTag: tag];
        button
    };
    place(parent, &button, frame, None);
    button
}

/// A titled window that does not activate this application.
fn window(main: MainThreadMarker, title: &str, frame: NSRect) -> Retained<NSWindow> {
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
    window.setTitle(&ns(title));
    window
}

struct Controls {
    window: Retained<NSWindow>,
    content: Retained<NSView>,
    target: Retained<Pressed>,
    check: Retained<NSView>,
    name: Retained<NSView>,
    secret: Retained<NSView>,
    notes: Retained<NSTextView>,
    doomed: Retained<NSView>,
    bulk: Vec<Retained<NSView>>,
}

impl Controls {
    fn open(main: MainThreadMarker) -> Option<Self> {
        let window = window(main, TITLE, rect(400.0, 370.0, 560.0, 330.0));
        let content = window.contentView()?;
        let target = Pressed::alloc(main).set_ivars(());
        // SAFETY: NSObject's designated initialiser, on a newly allocated instance.
        let target: Retained<Pressed> = unsafe { msg_send![super(target), init] };
        button(
            &content,
            &target,
            "Press me",
            PRESS_ME,
            rect(20.0, 280.0, 160.0, 30.0),
        );
        // SAFETY: documented AppKit factories and initialisers with their declared types.
        let (check, name, secret, popup, label) = unsafe {
            let check: Retained<NSView> = msg_send![
                class!(NSButton),
                checkboxWithTitle: &*ns("Wrap lines"),
                target: &*target,
                action: sel!(pressed:),
            ];
            let () = msg_send![&*check, setTag: CHECK];
            let name: Retained<NSView> =
                msg_send![class!(NSTextField), textFieldWithString: &*ns("before")];
            let secret: Retained<NSView> =
                msg_send![class!(NSSecureTextField), textFieldWithString: &*ns(SECRET)];
            let popup: Allocated<NSView> = msg_send![class!(NSPopUpButton), alloc];
            let popup: Retained<NSView> = msg_send![
                popup,
                initWithFrame: rect(0.0, 0.0, 160.0, 26.0),
                pullsDown: false,
            ];
            let () = msg_send![&*popup, addItemWithTitle: &*ns("Red")];
            let () = msg_send![&*popup, addItemWithTitle: &*ns("Green")];
            let label: Retained<NSView> =
                msg_send![class!(NSTextField), labelWithString: &*ns("Status: ready")];
            (check, name, secret, popup, label)
        };
        place(&content, &check, rect(200.0, 280.0, 160.0, 30.0), None);
        place(
            &content,
            &name,
            rect(20.0, 240.0, 360.0, 24.0),
            Some("Name field"),
        );
        place(
            &content,
            &secret,
            rect(20.0, 205.0, 360.0, 24.0),
            Some("Secret field"),
        );
        place(
            &content,
            &popup,
            rect(20.0, 170.0, 160.0, 26.0),
            Some("Colour"),
        );
        place(&content, &label, rect(200.0, 170.0, 200.0, 22.0), None);
        let notes_frame = rect(20.0, 60.0, 360.0, 90.0);
        let notes = NSTextView::initWithFrame(NSTextView::alloc(main), notes_frame);
        notes.setContinuousSpellCheckingEnabled(false);
        notes.setAutomaticSpellingCorrectionEnabled(false);
        notes.setAutomaticQuoteSubstitutionEnabled(false);
        notes.setAutomaticDashSubstitutionEnabled(false);
        notes.setAutomaticTextReplacementEnabled(false);
        place(&content, &notes, notes_frame, Some("Notes area"));
        let doomed = button(
            &content,
            &target,
            "Doomed",
            DOOMED,
            rect(20.0, 20.0, 160.0, 30.0),
        );
        // Shown without activating: the person's application stays in front.
        window.orderFrontRegardless();
        Some(Self {
            window,
            content,
            target,
            check,
            name,
            secret,
            notes,
            doomed,
            bulk: Vec::new(),
        })
    }

    fn state(&self, active: bool) -> Value {
        let text = |view: &NSView| {
            // SAFETY: a text field answers `stringValue` with an NSString.
            let value: Retained<NSString> = unsafe { msg_send![view, stringValue] };
            value.to_string()
        };
        // SAFETY: a checkbox answers `state` with an NSInteger.
        let checked: isize = unsafe { msg_send![&*self.check, state] };
        let presses: BTreeMap<String, u64> = PRESSES
            .lock()
            .map(|p| p.iter().map(|(k, v)| (k.to_string(), *v)).collect())
            .unwrap_or_default();
        json!({
            "presses": presses,
            "checked": checked == 1,
            "name": text(&self.name),
            "notes": self.notes.string().to_string(),
            "secretKept": text(&self.secret) == SECRET,
            "active": active,
        })
    }

    /// Another button of the same title, at the same place, instead of the doomed one.
    fn replace(&mut self) {
        self.doomed.removeFromSuperview();
        self.doomed = button(
            &self.content,
            &self.target,
            "Doomed",
            REPLACEMENT,
            rect(20.0, 20.0, 160.0, 30.0),
        );
    }

    /// A sheet or a modal window with one button.
    fn dialog(&self, main: MainThreadMarker, name: &str, tag: isize) -> Option<Retained<NSWindow>> {
        let dialog = window(main, name, rect(480.0, 420.0, 280.0, 120.0));
        let content = dialog.contentView()?;
        button(
            &content,
            &self.target,
            name,
            tag,
            rect(40.0, 40.0, 160.0, 30.0),
        );
        Some(dialog)
    }

    /// Many buttons, out of sight, so a search takes long enough to be stopped.
    fn bulk(&mut self, main: MainThreadMarker) {
        for group in 0..GROUPS {
            let view = NSView::initWithFrame(NSView::alloc(main), rect(0.0, -400.0, 100.0, 30.0));
            // SAFETY: NSView answers the accessibility setters with these types.
            unsafe {
                let () = msg_send![&*view, setAccessibilityElement: true];
                let () = msg_send![&*view, setAccessibilityRole: &*ns("AXGroup")];
                let () = msg_send![&*view, setAccessibilityLabel: &*ns("Bulk")];
            }
            for n in 0..GROUP_BUTTONS {
                let title = format!("Bulk {group}-{n}");
                button(
                    &view,
                    &self.target,
                    &title,
                    BULK,
                    rect(0.0, 0.0, 100.0, 30.0),
                );
            }
            self.content.addSubview(&view);
            self.bulk.push(view);
        }
    }
}

/// The child run: the controls, answering JSON-line commands on standard input until it
/// closes. It never activates itself.
pub(super) fn fixture() -> ExitCode {
    let Some(main) = MainThreadMarker::new() else {
        eprintln!("fixture: must start on the main thread");
        return ExitCode::FAILURE;
    };
    let app = NSApplication::sharedApplication(main);
    app.setActivationPolicy(NSApplicationActivationPolicy::Regular);
    app.finishLaunching();
    let Some(mut controls) = Controls::open(main) else {
        eprintln!("fixture: the window has no content view");
        return ExitCode::FAILURE;
    };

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
        json!({ "ready": true, "window": controls.window.windowNumber() as i64 })
    );
    // SAFETY: an immutable Foundation string constant, initialised when Foundation loads.
    let mode = unsafe { NSDefaultRunLoopMode };
    let mut sheet: Option<Retained<NSWindow>> = None;
    let mut modal = None;
    // How long to run no events once the command that asked for it is answered.
    let mut hang = Duration::ZERO;
    loop {
        let until = NSDate::dateWithTimeIntervalSinceNow(0.01);
        if let Some(event) = app.nextEventMatchingMask_untilDate_inMode_dequeue(
            NSEventMask::Any,
            Some(&until),
            mode,
            true,
        ) {
            app.sendEvent(&event);
        }
        if let Some((session, _)) = &modal {
            // SAFETY: the session began on this thread and has not ended.
            let _ = unsafe { app.runModalSession(*session) };
        }
        let command = match rx.try_recv() {
            Ok(line) => serde_json::from_str::<Value>(&line).unwrap_or_default(),
            Err(mpsc::TryRecvError::Empty) => continue,
            Err(mpsc::TryRecvError::Disconnected) => return ExitCode::SUCCESS,
        };
        let mut answer = match command["cmd"].as_str() {
            Some("state") => controls.state(app.isActive()),
            Some("replace") => {
                controls.replace();
                json!({})
            }
            Some("sheet") => {
                sheet = controls.dialog(main, "Sheet OK", SHEET_OK);
                if let Some(sheet) = &sheet {
                    controls.window.beginSheet_completionHandler(sheet, None);
                }
                json!({})
            }
            Some("endsheet") => {
                if let Some(sheet) = sheet.take() {
                    controls.window.endSheet(&sheet);
                }
                json!({})
            }
            Some("minimise") => {
                controls
                    .window
                    .setStyleMask(NSWindowStyleMask::Titled | NSWindowStyleMask::Miniaturizable);
                controls.window.miniaturize(None);
                json!({})
            }
            Some("restore") => {
                controls.window.deminiaturize(None);
                json!({})
            }
            Some("modal") => {
                modal = controls
                    .dialog(main, "Modal OK", MODAL_OK)
                    .map(|w| (app.beginModalSessionForWindow(&w), w));
                json!({})
            }
            Some("endmodal") => {
                if let Some((session, window)) = modal.take() {
                    // SAFETY: the session began on this thread and ends once.
                    unsafe { app.endModalSession(session) };
                    window.orderOut(None);
                }
                json!({})
            }
            Some("bulk") => {
                controls.bulk(main);
                json!({})
            }
            Some("hang") => {
                hang = Duration::from_secs(command["seconds"].as_u64().unwrap_or(0));
                json!({})
            }
            _ => json!({ "error": "unknown command" }),
        };
        answer["id"] = command["id"].clone();
        println!("{answer}");
        let _ = std::io::stdout().flush();
        std::thread::sleep(std::mem::take(&mut hang));
    }
}

/// The child run: a window of one colour, over the controls window and above ordinary
/// windows, that takes neither the focus nor the pointer. It ends when its input closes.
pub(super) fn cover_fixture() -> ExitCode {
    let Some(main) = MainThreadMarker::new() else {
        eprintln!("fixture: must start on the main thread");
        return ExitCode::FAILURE;
    };
    let app = NSApplication::sharedApplication(main);
    app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
    app.finishLaunching();
    let cover = window(
        main,
        "Dewee selftest: cover",
        rect(380.0, 350.0, 600.0, 400.0),
    );
    // SAFETY: documented AppKit setters with their declared argument types; 3 is
    // NSFloatingWindowLevel, and the colour factory returns an NSColor.
    unsafe {
        let orange: Retained<NSObject> = msg_send![
            class!(NSColor),
            colorWithSRGBRed: 1.0_f64,
            green: 0.55_f64,
            blue: 0.0_f64,
            alpha: 1.0_f64,
        ];
        let () = msg_send![&*cover, setStyleMask: 0_usize];
        let () = msg_send![&*cover, setBackgroundColor: &*orange];
        let () = msg_send![&*cover, setLevel: 3_isize];
        let () = msg_send![&*cover, setIgnoresMouseEvents: true];
    }
    cover.orderFrontRegardless();
    let (tx, rx) = mpsc::channel::<()>();
    std::thread::spawn(move || {
        for _ in std::io::stdin().lock().lines() {}
        let _ = tx.send(());
    });
    println!(
        "{}",
        json!({ "ready": true, "window": cover.windowNumber() as i64 })
    );
    let _ = std::io::stdout().flush();
    // SAFETY: an immutable Foundation string constant, initialised when Foundation loads.
    let mode = unsafe { NSDefaultRunLoopMode };
    while matches!(rx.try_recv(), Err(mpsc::TryRecvError::Empty)) {
        let until = NSDate::dateWithTimeIntervalSinceNow(0.05);
        if let Some(event) = app.nextEventMatchingMask_untilDate_inMode_dequeue(
            NSEventMask::Any,
            Some(&until),
            mode,
            true,
        ) {
            app.sendEvent(&event);
        }
    }
    ExitCode::SUCCESS
}

// ---------------------------------------------------------------- sampling the person

/// What is the person's and must not change.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Seen {
    front: Option<i32>,
    focus: Option<String>,
    cursor: Option<(f64, f64)>,
    clipboard: isize,
    /// The two fixtures' windows, frontmost first.
    order: Vec<String>,
}

pub(super) fn look(system: &System, apps: &[AppId]) -> Seen {
    Seen {
        front: NSWorkspace::sharedWorkspace()
            .frontmostApplication()
            .map(|a| a.processIdentifier()),
        focus: system
            .keyboard_focus()
            .map(|f| format!("{} {:?}", f.to.app, f.to.window)),
        cursor: system.cursor().map(|c| (c.x, c.y)),
        clipboard: NSPasteboard::generalPasteboard().changeCount(),
        order: system
            .window_stack()
            .unwrap_or_default()
            .into_iter()
            .filter(|w| w.app.as_ref().is_some_and(|a| apps.contains(a)))
            .map(|w| w.id.to_string())
            .collect(),
    }
}

enum Ask {
    Start,
    Stop,
}

/// One thread, with one [`System`] for the whole run: a `System` installs an event tap, and
/// installing and removing taps while the person types would itself disturb their keys.
/// Between a start and a stop it samples every few milliseconds, keeping what differs from
/// the start.
struct Sampler {
    ask: mpsc::Sender<Ask>,
    answer: mpsc::Receiver<(usize, Option<String>)>,
}

impl Sampler {
    fn new(apps: Vec<AppId>) -> Self {
        let (ask, asked) = mpsc::channel();
        let (answered, answer) = mpsc::channel();
        std::thread::spawn(move || {
            let system = System::new();
            while let Ok(Ask::Start) = asked.recv() {
                let Ok(system) = &system else {
                    break;
                };
                let before = look(system, &apps);
                let _ = answered.send((0, None));
                let (mut samples, mut changed) = (0, None);
                loop {
                    let last = !matches!(asked.try_recv(), Err(mpsc::TryRecvError::Empty));
                    let now = look(system, &apps);
                    samples += 1;
                    if now != before && changed.is_none() {
                        changed = Some(format!("was {before:?}, became {now:?}"));
                    }
                    if last {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                let _ = answered.send((samples, changed));
            }
        });
        Self { ask, answer }
    }

    fn start(&self) -> Result<(), String> {
        self.ask.send(Ask::Start).map_err(|e| e.to_string())?;
        self.answer
            .recv_timeout(ANSWER_WITHIN)
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    fn finish(&self) -> Result<usize, String> {
        // What an action sets off may arrive a moment after it answers.
        std::thread::sleep(Duration::from_millis(300));
        self.ask.send(Ask::Stop).map_err(|e| e.to_string())?;
        let (samples, changed) = self
            .answer
            .recv_timeout(ANSWER_WITHIN)
            .map_err(|e| e.to_string())?;
        match changed {
            None => Ok(samples),
            Some(changed) => Err(format!("the person's desktop changed: {changed}")),
        }
    }
}

// ---------------------------------------------------------------- the steps

struct Elements {
    s: Session,
    controls: Fixture,
    resource: ResourceRef,
    /// Watches the controls' and the person's applications.
    sampler: Sampler,
    samples: usize,
}

impl Elements {
    /// One element command, under the application grant in the background.
    fn run(&mut self, action: &str, args: Value) -> Result<ActionOutput, RunError> {
        let target = args["window_id"].as_str().map_or_else(
            || self.resource.as_str().to_owned(),
            |w| format!("window:{w}"),
        );
        let run = &mut self.s.run;
        let was = (run.resource.clone(), run.grant, run.presence);
        (run.resource, run.grant, run.presence) =
            (self.resource.clone(), EL_GRANT, Presence::Background);
        run.target = target;
        let out = run.run(action, args);
        (run.resource, run.grant, run.presence) = was;
        out
    }

    /// Runs `action` while sampling the person's desktop.
    fn quietly(&mut self, action: &str, args: Value) -> Result<ActionOutput, String> {
        self.sampler.start()?;
        let out = self.run(action, args);
        self.samples += self.sampler.finish()?;
        out.map_err(|e| format!("{action} {}", describe(e)))
    }

    /// `action` refused as `code`, with the person's desktop unchanged.
    fn refused(&mut self, action: &str, args: Value, code: FailureCode) -> Result<(), String> {
        self.sampler.start()?;
        let out = self.run(action, args);
        self.samples += self.sampler.finish()?;
        match out {
            Err(RunError::Refused(got)) if got == code => Ok(()),
            other => Err(format!(
                "{action} should be refused {}, gave {:?}",
                code.as_str(),
                other.map_err(describe)
            )),
        }
    }

    fn find(&mut self) -> Result<Vec<ElementView>, String> {
        match self.quietly("elements.find", json!({}))? {
            ActionOutput::Elements { elements, .. } => Ok(elements),
            other => Err(format!("unexpected {other:?}")),
        }
    }

    fn named(&mut self, name: &str) -> Result<ElementView, String> {
        let found = self.find()?;
        pick(&found, name)
    }

    fn state(&mut self) -> Result<Value, String> {
        self.controls.ask(json!({ "cmd": "state" }))
    }

    fn presses(&mut self, tag: isize) -> Result<u64, String> {
        Ok(self.state()?["presses"][tag.to_string()]
            .as_u64()
            .unwrap_or(0))
    }

    /// Tells the fixture to change, and lets AppKit finish.
    fn tell(&mut self, cmd: &str) -> Result<(), String> {
        self.controls.ask(json!({ "cmd": cmd }))?;
        std::thread::sleep(Duration::from_secs(1));
        Ok(())
    }
}

/// The picture of `window` under the application's grant, with the person's desktop
/// sampled around it.
fn picture(e: &mut Elements, window: &str) -> Result<Picture, String> {
    let args = json!({ "window_id": window, "format": "png" });
    match e.quietly("elements.capture", args)? {
        ActionOutput::WindowPicture { picture, .. } => Picture::decode(&picture.data),
        other => Err(format!("unexpected {other:?}")),
    }
}

/// The colour of the cover, however the display's colour space renders it.
fn of_the_cover([red, green, blue]: [u8; 3]) -> bool {
    red > 200 && (90..200).contains(&green) && blue < 90
}

/// Another program covers the window: its picture is the one taken with nothing over it,
/// with no pixel of the cover.
fn covered_picture(e: &mut Elements) -> Result<String, String> {
    let window = e.controls.window.clone();
    let open = picture(e, &window)?;
    let cover = Fixture::start(COVER_ROLE)?;
    std::thread::sleep(Duration::from_secs(1));
    let system = System::new().map_err(|e| e.to_string())?;
    let stack: Vec<String> = system
        .window_stack()
        .ok_or("the window list cannot be read")?
        .into_iter()
        .map(|w| w.id.to_string())
        .collect();
    let at = |id: &str| stack.iter().position(|w| w == id);
    want(
        matches!((at(&cover.window), at(&window)), (Some(over), Some(under)) if over < under),
        "the cover is not above the window",
    )?;
    let covered = picture(e, &window)?;
    drop(cover);
    std::thread::sleep(Duration::from_secs(1));
    let (before, after) = (open.count(of_the_cover), covered.count(of_the_cover));
    want(
        before == 0 && after == 0,
        format!("{before} and {after} pixels of the cover's colour"),
    )?;
    want(
        (covered.width, covered.height) == (open.width, open.height),
        "the two pictures differ in size",
    )?;
    let same = covered.holds(&open, 0, 0)?;
    Ok(format!(
        "no pixel of the other program's colour; covered: {same}"
    ))
}

/// Another application's window and a minimised one are refused.
fn refused_pictures(e: &mut Elements, person: &str) -> Result<String, String> {
    e.refused(
        "elements.capture",
        json!({ "window_id": person }),
        FailureCode::TargetUnavailable,
    )?;
    let window = e.controls.window.clone();
    e.tell("minimise")?;
    let minimised = e.refused(
        "elements.capture",
        json!({ "window_id": window }),
        FailureCode::TargetUnavailable,
    );
    e.tell("restore")?;
    minimised?;
    Ok("the person's window and the minimised window: target_unavailable".into())
}

fn pick(found: &[ElementView], name: &str) -> Result<ElementView, String> {
    found
        .iter()
        .find(|e| e.name == name)
        .cloned()
        .ok_or_else(|| format!("no element named {name} among {}", listing(found)))
}

/// The elements as role, name and what may be done with each.
fn listing(found: &[ElementView]) -> String {
    let shown: Vec<String> = found
        .iter()
        .map(|e| {
            let mut can = String::new();
            for (flag, word) in [
                (e.press, " press"),
                (e.set_value, " set"),
                (e.secure, " secure"),
                (!e.enabled, " disabled"),
            ] {
                if flag {
                    can.push_str(word);
                }
            }
            format!("{} {:?}{can}", e.role.as_str(), e.name)
        })
        .collect();
    format!("[{}]", shown.join("; "))
}

fn on(element: &ElementView) -> Value {
    json!({ "window_id": element.window.as_str(), "element_id": element.element_id })
}

fn with_value(element: &ElementView, value: &str) -> Value {
    let mut args = on(element);
    args["value"] = json!(value);
    args
}

fn want(truth: bool, what: impl Into<String>) -> Result<(), String> {
    truth.then_some(()).ok_or_else(|| what.into())
}

fn listed(e: &mut Elements) -> Result<String, String> {
    let found = e.find()?;
    let expect = |name: &str, role: ElementRole, press: bool, set: bool| {
        let element = pick(&found, name)?;
        want(
            element.role == role
                && element.press == press
                && element.set_value == set
                && element.enabled,
            format!(
                "{name} is not {} press {press} set {set}: {}",
                role.as_str(),
                listing(&found)
            ),
        )
    };
    expect("Press me", ElementRole::Button, true, false)?;
    expect("Wrap lines", ElementRole::Checkbox, true, false)?;
    expect("Name field", ElementRole::TextField, false, true)?;
    expect("Notes area", ElementRole::TextArea, false, true)?;
    // A pop-up's menu would take the keyboard and pointer.
    expect("Colour", ElementRole::Combobox, false, false)?;
    want(
        pick(&found, "Name field")?.value.as_deref() == Some("before"),
        "the name field's value is not \"before\"",
    )?;
    want(
        found
            .iter()
            .any(|x| x.value.as_deref() == Some("Status: ready")),
        "the label is not listed with its text",
    )?;
    let secret = pick(&found, "Secret field")?;
    want(
        secret.secure && secret.value.is_none() && !secret.press && !secret.set_value,
        "the secure field is not marked, or has a value",
    )?;
    want(
        !found
            .iter()
            .any(|x| x.value.iter().chain([&x.name]).any(|v| v.contains(SECRET))),
        "a result carries the secret",
    )?;
    Ok(format!("{} elements: {}", found.len(), listing(&found)))
}

fn pressed(e: &mut Elements) -> Result<String, String> {
    let button = e.named("Press me")?;
    let before = e.presses(PRESS_ME)?;
    e.quietly("elements.press", on(&button))?;
    let after = e.presses(PRESS_ME)?;
    want(
        after == before + 1,
        format!("pressed {before} then {after} times"),
    )?;
    let check = e.named("Wrap lines")?;
    e.quietly("elements.press", on(&check))?;
    want(e.state()?["checked"] == true, "the checkbox is not checked")?;
    match e.quietly("elements.read", on(&check))? {
        ActionOutput::Element(read) => want(
            read.value.as_deref() == Some("1"),
            format!("the checkbox reads {:?}", read.value),
        )?,
        other => return Err(format!("unexpected {other:?}")),
    }
    Ok("the fixture counted one press, and the checkbox turned on and reads 1".into())
}

fn set(e: &mut Elements) -> Result<String, String> {
    let name = format!("{VIETNAMESE_NFD} {EMOJI}");
    let notes = "line one\nline two\tafter a tab";
    for (field, key, value) in [
        ("Name field", "name", name.as_str()),
        ("Notes area", "notes", notes),
    ] {
        let element = e.named(field)?;
        e.quietly("elements.set_value", with_value(&element, value))?;
        let state = e.state()?;
        want(
            state[key].as_str() == Some(value),
            format!("{field} holds {:?}, expected {value:?}", state[key]),
        )?;
        match e.quietly("elements.read", on(&element))? {
            ActionOutput::Element(read) => want(
                read.value.as_deref() == Some(value),
                format!("{field} reads {:?}", read.value),
            )?,
            other => return Err(format!("unexpected {other:?}")),
        }
    }
    Ok("the fixture holds exactly the new values (Vietnamese NFD, emoji, a line break)".into())
}

fn secure(e: &mut Elements) -> Result<String, String> {
    let secret = e.named("Secret field")?;
    match e.quietly("elements.read", on(&secret))? {
        ActionOutput::Element(read) => want(read.value.is_none(), "a secure value was read")?,
        other => return Err(format!("unexpected {other:?}")),
    }
    e.refused(
        "elements.set_value",
        with_value(&secret, "overwritten"),
        FailureCode::SecureInput,
    )?;
    e.refused("elements.press", on(&secret), FailureCode::SecureInput)?;
    want(e.state()?["secretKept"] == true, "the secure field changed")?;
    Ok("listed without a value; set and press refused secure_input; unchanged".into())
}

fn popup(e: &mut Elements) -> Result<String, String> {
    let popup = e.named("Colour")?;
    e.refused("elements.press", on(&popup), FailureCode::TargetUnavailable)?;
    Ok("press refused: no menu opened".into())
}

fn replaced(e: &mut Elements) -> Result<String, String> {
    let old = e.named("Doomed")?;
    e.tell("replace")?;
    e.refused("elements.read", on(&old), FailureCode::TargetUnavailable)?;
    e.refused("elements.press", on(&old), FailureCode::TargetUnavailable)?;
    want(
        e.presses(REPLACEMENT)? == 0,
        "the replacement button was pressed",
    )?;
    let new = e.named("Doomed")?;
    want(
        new.element_id != old.element_id,
        "the id was handed to the replacement",
    )?;
    e.quietly("elements.press", on(&new))?;
    want(
        e.presses(REPLACEMENT)? == 1,
        "the replacement was not pressed",
    )?;
    Ok("the old id is gone; the button in its place has a new id".into())
}

/// A sheet, then an app-modal window: nothing behind either is acted on.
fn behind(e: &mut Elements, open: &str, close: &str) -> Result<String, String> {
    let button = e.named("Press me")?;
    let name = e.named("Name field")?;
    let before = e.presses(PRESS_ME)?;
    let held = e.state()?["name"].clone();
    e.tell(open)?;
    let result: Result<&str, String> = (|| {
        let found = e.find()?;
        want(
            !pick(&found, "Press me")?.enabled,
            format!("still enabled behind it: {}", listing(&found)),
        )?;
        e.refused(
            "elements.press",
            on(&button),
            FailureCode::TargetUnavailable,
        )?;
        e.refused(
            "elements.set_value",
            with_value(&name, "behind a dialog"),
            FailureCode::TargetUnavailable,
        )?;
        want(e.presses(PRESS_ME)? == before, "pressed behind it")?;
        want(e.state()?["name"] == held, "set behind it")?;
        let in_it = if open == "sheet" {
            let ok = pick(&found, "Sheet OK")?;
            e.quietly("elements.press", on(&ok))?;
            want(
                e.presses(SHEET_OK)? == 1,
                "the sheet's button was not pressed",
            )?;
            "the sheet's own button pressed"
        } else if found.iter().any(|x| x.name == "Modal OK") {
            "its own button listed"
        } else {
            "its own button not listed: a modal panel is above the normal window level"
        };
        Ok(in_it)
    })();
    e.tell(close)?;
    let detail = format!("press and set_value behind it refused; {}", result?);
    e.quietly("elements.press", on(&button))?;
    want(
        e.presses(PRESS_ME)? == before + 1,
        "not pressed once it closed",
    )?;
    Ok(format!("{detail}; pressed again once it closed"))
}

/// Types `text` as the person would: key events that are not this provider's.
pub(super) fn type_as_the_person(text: &str) -> Result<(), String> {
    for unit in text.encode_utf16() {
        for down in [true, false] {
            let event = CGEvent::new_keyboard_event(None, 0, down).ok_or("no keyboard event")?;
            // SAFETY: one UTF-16 unit, valid for the call.
            unsafe { CGEvent::keyboard_set_unicode_string(Some(&event), 1, &unit) };
            CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&event));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    Ok(())
}

fn while_typing(e: &mut Elements, person: &mut Fixture) -> Result<String, String> {
    const TEXT: &str = "the person keeps typing in their own window while the agent works. ";
    let button = e.named("Press me")?;
    let name = e.named("Name field")?;
    let before = e.presses(PRESS_ME)?;
    let text = TEXT.repeat(4);
    // First with no agent at work, so a key lost by how the test types is told apart.
    person.ask(json!({ "cmd": "clear" }))?;
    type_as_the_person(&text)?;
    std::thread::sleep(Duration::from_millis(500));
    crate::common::same_text(&text, &person.text()?)
        .map_err(|e| format!("with no agent at work, the person's own typing {e}"))?;
    person.ask(json!({ "cmd": "clear" }))?;
    let typed = text.clone();
    let done = Arc::new(AtomicBool::new(false));
    let finished = Arc::clone(&done);
    let typing = std::thread::spawn(move || {
        let result = type_as_the_person(&typed);
        finished.store(true, Ordering::SeqCst);
        result
    });
    let (mut actions, mut failure) = (0_u64, None);
    while !done.load(Ordering::SeqCst) && actions < 40 {
        let acted = e.quietly("elements.press", on(&button)).and_then(|_| {
            let value = format!("agent {actions}");
            e.quietly("elements.set_value", with_value(&name, &value))
        });
        if let Err(err) = acted {
            failure = Some(err);
            break;
        }
        actions += 1;
    }
    typing.join().map_err(|_| "typing panicked")??;
    if let Some(failure) = failure {
        return Err(failure);
    }
    std::thread::sleep(Duration::from_millis(500));
    let got = person.text()?;
    crate::common::same_text(&text, &got)?;
    want(e.presses(PRESS_ME)? == before + actions, "a press was lost")?;
    want(actions > 1, format!("only {actions} rounds ran"))?;
    Ok(format!(
        "{} presses and {actions} new values while {} characters were typed; all of them are in \
         the person's window, as in the same typing with no agent at work",
        actions,
        text.chars().count()
    ))
}

fn in_use(e: &mut Elements, person: &str) -> Result<String, String> {
    let button = e.named("Press me")?;
    let name = e.named("Name field")?;
    let before = e.presses(PRESS_ME)?;
    // The focus step is the agent's foreground input, which waits for the person to be still.
    std::thread::sleep(Duration::from_millis(1_100));
    let controls = e.controls.window.clone();
    e.s.focus(&controls)?;
    let busy = |e: &mut Elements| -> Result<(), String> {
        for (action, args) in [
            ("elements.press", on(&button)),
            ("elements.set_value", with_value(&name, "while in use")),
        ] {
            let out = e.run(action, args);
            want(
                matches!(out, Err(RunError::Refused(FailureCode::Busy))),
                format!("{action} gave {:?}", out.map_err(describe)),
            )?;
        }
        Ok(())
    };
    busy(e)?;
    want(
        matches!(
            e.run("elements.read", on(&button)),
            Ok(ActionOutput::Element(_))
        ),
        "reading is not allowed while the person uses it",
    )?;
    e.s.focus(person)?;
    // Just left.
    busy(e)?;
    want(e.presses(PRESS_ME)? == before, "pressed while in use")?;
    std::thread::sleep(Duration::from_millis(2_500));
    e.quietly("elements.press", on(&button))?;
    want(e.presses(PRESS_ME)? == before + 1, "not pressed afterwards")?;
    Ok("press and set_value busy while in front and just after; read allowed; then pressed".into())
}

/// The stop hotkey pressed at a random moment of a long search.
fn stop_trials(report: &mut Report, e: &mut Elements, slot: &HotkeySlot) -> Result<(), String> {
    e.tell("bulk")?;
    // An application busy laying its new buttons out does not answer, and the search says
    // so. Wait for it.
    let asked = Instant::now();
    loop {
        match e.run(
            "elements.find",
            json!({ "role": ElementRole::TextArea.as_str() }),
        ) {
            Ok(_) => break,
            Err(RunError::Refused(FailureCode::TargetUnavailable))
                if asked.elapsed() < Duration::from_secs(30) =>
            {
                std::thread::sleep(Duration::from_millis(500));
            }
            Err(err) => return Err(format!("elements.find {}", describe(err))),
        }
    }
    report.note(format!(
        "the application answered {:.1} s after it was given the buttons",
        asked.elapsed().as_secs_f64()
    ));
    let started = Instant::now();
    let (found, truncated) = match e.quietly(
        "elements.find",
        json!({ "role": ElementRole::TextArea.as_str() }),
    )? {
        ActionOutput::Elements {
            elements,
            truncated,
        } => (elements.len(), truncated),
        other => return Err(format!("unexpected {other:?}")),
    };
    let whole = started.elapsed();
    report.note(format!(
        "a search of a window with {} more buttons took {:.0} ms (sampling included), found {found}, truncated {truncated}",
        GROUPS * GROUP_BUTTONS,
        whole.as_secs_f64() * 1000.0
    ));
    let mut rng = Rng::new();
    for loaded in [false, true] {
        let load = loaded.then(Load::start).transpose()?;
        let load_name = load.as_ref().map_or_else(
            || "idle".to_owned(),
            |l| format!("{} CPU burners", l.processes()),
        );
        let mut run = StopRun {
            scenario: "searching elements".into(),
            load: load_name,
            ..Default::default()
        };
        for _ in 0..trials() {
            e.s = Session::open_with(slot, Some(&e.resource))?;
            let delay = rng.between(5, 200);
            let presser = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(delay));
                let at = Instant::now();
                press_stop().map(|()| at)
            });
            // A role nothing has, so the search visits everything.
            let result = e.run(
                "elements.find",
                json!({ "role": ElementRole::Tab.as_str() }),
            );
            let returned = Instant::now();
            let pressed = presser.join().map_err(|_| "the presser panicked")??;
            let deadline = Instant::now() + Duration::from_secs(2);
            while e.s.lane.state() != LaneState::Stopped && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(1));
            }
            run.trials += 1;
            if e.s.lane.state() != LaneState::Stopped {
                run.missed.push(format!("{:?}", result.map_err(describe)));
                continue;
            }
            if returned <= pressed {
                run.finished_first += 1;
                continue;
            }
            let next = e.run("elements.find", json!({}));
            want(
                matches!(next, Err(RunError::Refused(FailureCode::Stopped))),
                format!("the next command gave {:?}", next.map_err(describe)),
            )?;
            let stopped =
                e.s.stopped_at
                    .lock()
                    .ok()
                    .and_then(|at| *at)
                    .ok_or("the lane stopped without the hotkey")?;
            let calls =
                e.s.log
                    .lock()
                    .map(|l| l.calls.clone())
                    .map_err(|e| e.to_string())?;
            run.after_stop
                .push(AfterStop::new(&calls, pressed, stopped, returned));
            run.to_lane.push(ms(pressed, stopped));
            run.to_return.push(ms(pressed, returned));
            run.to_last_input.push(0.0);
        }
        report.stop_run(run);
    }
    Ok(())
}

/// Every background element step. `person` is the text fixture, brought to the front to
/// stand for the person's application.
pub(super) fn steps(
    report: &mut Report,
    slot: &HotkeySlot,
    person: &mut Fixture,
) -> Result<(), String> {
    let controls = Fixture::start(ROLE)?;
    std::thread::sleep(Duration::from_secs(1));
    let mut s = Session::open(slot)?;
    s.focus(&person.window)?;
    let mine = s.window(&person.window)?;
    let theirs = s.window(&controls.window)?;
    let resource = ResourceRef::new(format!("app:{}", theirs.app)).map_err(|e| format!("{e:?}"))?;
    let s = Session::open_with(slot, Some(&resource))?;
    let mut e = Elements {
        s,
        controls,
        resource,
        sampler: Sampler::new(vec![theirs.app.clone(), mine.app.clone()]),
        samples: 0,
    };

    // The person's pointer rests on their own window, and their clipboard holds something.
    let middle = CGPoint::new(
        (mine.bounds.x + i64::from(mine.bounds.width) / 2) as f64,
        (mine.bounds.y + i64::from(mine.bounds.height) / 2) as f64,
    );
    let _ = CGWarpMouseCursorPosition(middle);
    System::new()
        .and_then(|mut system| system.set_clipboard_text(CLIPBOARD))
        .map_err(|e| e.to_string())?;
    std::thread::sleep(Duration::from_millis(2_500));
    let front = NSWorkspace::sharedWorkspace()
        .frontmostApplication()
        .map(|a| a.processIdentifier());
    want(
        front == i32::try_from(person.child.id()).ok(),
        "the person's application is not in front",
    )?;

    let support = e.s.run.session.provider().background_support();
    report.check(
        "elements: background support",
        want(
            support.actions.len() == EL_ACTIONS.len(),
            format!("{support:?}"),
        )
        .map(|()| {
            format!(
                "{} on macOS {} ({})",
                support.actions.join(", "),
                support.os_version.as_deref().unwrap_or("?"),
                support.os_build.as_deref().unwrap_or("?")
            )
        }),
    );
    let checked = listed(&mut e);
    report.check("elements.find on a window behind", checked);
    let checked = pressed(&mut e);
    report.check("elements.press", checked);
    let checked = set(&mut e);
    report.check("elements.set_value", checked);
    let checked = secure(&mut e);
    report.check("elements: secure field", checked);
    let checked = popup(&mut e);
    report.check("elements: pop-up button", checked);
    let checked = replaced(&mut e);
    report.check("elements: replaced element", checked);
    let checked = behind(&mut e, "sheet", "endsheet");
    report.check("elements: behind a sheet", checked);
    let checked = behind(&mut e, "modal", "endmodal");
    report.check("elements: behind a modal window", checked);
    let checked = while_typing(&mut e, person);
    report.check("elements: while the person types elsewhere", checked);
    let checked = in_use(&mut e, &person.window);
    report.check("elements: application in use", checked);
    if System::new().is_ok_and(|s| s.screen_recording_granted()) {
        let checked = covered_picture(&mut e);
        report.check("elements.capture: a covered window", checked);
        let checked = refused_pictures(&mut e, &person.window);
        report.check("elements.capture: refusals", checked);
    } else {
        report.step(
            "elements.capture: a covered window",
            Outcome::Skip("Screen Recording is not granted".into()),
        );
    }

    let clipboard = System::new()
        .and_then(|system| system.clipboard_text())
        .map_err(|e| e.to_string());
    let state = e.state();
    let samples = e.samples;
    report.check(
        "elements: the person's desktop",
        clipboard.and_then(|clipboard| {
            want(
                clipboard.as_deref() == Some(CLIPBOARD),
                format!("the clipboard holds {clipboard:?}"),
            )?;
            want(
                state?["active"] == false,
                "the controls application is active",
            )?;
            Ok(format!(
                "frontmost application, focused window, cursor, clipboard and window order \
                 unchanged in {samples} samples around the element actions; the controls \
                 application never became active"
            ))
        }),
    );

    if let Err(err) = stop_trials(report, &mut e, slot) {
        report.step("elements: stop while searching", Outcome::Fail(err));
    }
    web::steps(report, slot, &mut e, person);
    Ok(())
}
