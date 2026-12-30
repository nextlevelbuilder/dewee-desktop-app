//! The virtual screen beside the person's desktop (Linux): a second desktop on an X server
//! of its own, which its broker starts and which an agent can be granted without reaching
//! the person's screen, keyboard, pointer or clipboard.
//!
//! It runs as a supervisor of its own, with its own broker, install key, enrolment and
//! grants, so nothing granted on one covers the other. What ties them together is here:
//! the person turns it on apart from the desktop, off unless they do; it runs only while
//! the desktop's Computer Use runs, which holds the stop hotkey; a stop or pause reaches
//! both; one indicator window tells of both; their prompts take turns; and while one of its
//! prompts is on screen the desktop's broker presses nothing, so an agent there cannot
//! answer it.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use tokio::sync::oneshot;

use super::consent::{Dismiss, Done, Prompt, Prompter};
use super::indicator::{Event, Events, Indicator, Words};
use super::supervisor::{Command, Handle};
use super::view::{ComputerUseView, Status, VirtualScreen};

/// The broker's folder in the app data folder.
pub const DATA_DIR: &str = "computer-use-virtual";
/// The record of its enrolments, apart from the desktop's: an enrolment in one never marks
/// the other's for removal.
pub const ENROLMENTS_FILE: &str = "computer-use-virtual-devices.json";
/// The person's opt-in to it.
pub const OPT_IN_FILE: &str = "computer-use-virtual-opt-in.json";
/// The name it enrols under, so the person can tell it from this computer's desktop.
pub const DEVICE_NAME: &str = "Dewee virtual screen (Linux)";
/// Starts the broker as the keeper of a virtual session.
pub const BROKER_FLAG: &str = "--virtual-session";

#[derive(Default)]
struct Linked {
    gate: Option<bool>,
    desktop_stopped: bool,
}

/// The two supervisors, once started. The desktop's leads: what it does decides whether the
/// virtual screen may run.
pub struct Link {
    desktop: OnceLock<Handle>,
    screen: OnceLock<Handle>,
    linked: Mutex<Linked>,
    emit: Box<dyn Fn(&ComputerUseView) + Send + Sync>,
}

impl Link {
    /// `emit` is told of the whole view on every change of either.
    pub fn new(emit: impl Fn(&ComputerUseView) + Send + Sync + 'static) -> Self {
        Self {
            desktop: OnceLock::new(),
            screen: OnceLock::new(),
            linked: Mutex::default(),
            emit: Box::new(emit),
        }
    }

    pub fn set_desktop(&self, handle: Handle) {
        let _ = self.desktop.set(handle);
    }

    pub fn set_screen(&self, handle: Handle) {
        let _ = self.screen.set(handle);
    }

    pub fn desktop(&self) -> Option<&Handle> {
        self.desktop.get()
    }

    pub fn screen(&self) -> Option<&Handle> {
        self.screen.get()
    }

    /// The desktop's view, with the virtual screen's in it where this system has one.
    pub fn view(&self) -> Option<ComputerUseView> {
        let mut view = self.desktop.get()?.view();
        view.virtual_screen = self.screen.get().map(|s| VirtualScreen::of(&s.view()));
        Some(view)
    }

    /// Sends `command` to both.
    pub fn both(&self, command: impl Fn() -> Command) {
        for handle in [self.desktop.get(), self.screen.get()]
            .into_iter()
            .flatten()
        {
            handle.send(command());
        }
    }

    /// Either supervisor's view changed.
    pub fn changed(&self) {
        // Held while emitting, so an older view never follows a newer one.
        let mut linked = self.linked.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(desktop) = self.desktop.get() else {
            return;
        };
        if let Some(screen) = self.screen.get() {
            let (mine, theirs) = (desktop.view(), screen.view());
            // Off with the desktop's opt-in, whichever way that went off.
            if !mine.opt_in && theirs.opt_in {
                let (reply, _) = oneshot::channel();
                screen.send(Command::SetOptIn(false, reply));
            }
            // A stop by the desktop's global hotkey is a stop of the virtual screen too.
            if mine.stopped && !linked.desktop_stopped {
                screen.send(Command::Stop);
            }
            linked.desktop_stopped = mine.stopped;
            let gate = mine.opt_in && mine.status == Status::Running;
            if linked.gate != Some(gate) {
                linked.gate = Some(gate);
                screen.send(Command::Gate(gate));
            }
        }
        if let Some(view) = self.view() {
            (self.emit)(&view);
        }
    }
}

#[derive(Default)]
struct Turns {
    asked: u64,
    /// The prompt on screen, with what closes it.
    shown: Option<(u64, Option<Dismiss>)>,
    waiting: VecDeque<(u64, Prompt, Done)>,
}

/// One prompt on screen at a time across both supervisors: the next waits its turn, as one
/// that replaced another under the person's pointer could take a click meant for it.
#[derive(Clone)]
pub struct TakingTurns {
    inner: Arc<dyn Prompter>,
    turns: Arc<Mutex<Turns>>,
}

impl TakingTurns {
    pub fn new(inner: Arc<dyn Prompter>) -> Self {
        Self {
            inner,
            turns: Arc::default(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Turns> {
        self.turns.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Shows the next waiting prompt, if none is on screen.
    fn advance(&self) {
        let (id, prompt, done) = {
            let mut turns = self.lock();
            if turns.shown.is_some() {
                return;
            }
            let Some(next) = turns.waiting.pop_front() else {
                return;
            };
            turns.shown = Some((next.0, None));
            next
        };
        let this = self.clone();
        let dismiss = self.inner.ask(
            prompt,
            Box::new(move |allowed| {
                done(allowed);
                this.close(id);
            }),
        );
        let mut turns = self.lock();
        match turns.shown.as_mut() {
            Some((shown, close)) if *shown == id => *close = Some(dismiss),
            // Answered or closed while it was being shown.
            _ => {
                drop(turns);
                drop(dismiss);
            }
        }
    }

    /// Ends prompt `id`, waiting or on screen.
    fn close(&self, id: u64) {
        let closed = {
            let mut turns = self.lock();
            turns.waiting.retain(|(waiting, ..)| *waiting != id);
            match turns.shown {
                Some((shown, _)) if shown == id => turns.shown.take(),
                _ => None,
            }
        };
        // Outside the lock: closing it may call back.
        drop(closed);
        self.advance();
    }
}

impl Prompter for TakingTurns {
    fn ask(&self, prompt: Prompt, done: Done) -> Dismiss {
        let id = {
            let mut turns = self.lock();
            turns.asked += 1;
            let id = turns.asked;
            turns.waiting.push_back((id, prompt, done));
            id
        };
        self.advance();
        let this = self.clone();
        Dismiss::new(move || this.close(id))
    }
}

/// The virtual screen's prompts, shown only once the desktop's broker presses nothing.
pub struct HeldPrompter {
    pub inner: Arc<dyn Prompter>,
    pub desktop: Handle,
}

#[derive(Default)]
struct Held {
    closed: bool,
    prompt: Option<Dismiss>,
}

impl Prompter for HeldPrompter {
    fn ask(&self, prompt: Prompt, done: Done) -> Dismiss {
        let (applied, wait) = oneshot::channel();
        self.desktop.send(Command::Hold {
            on: true,
            applied: Some(applied),
        });
        let held = Arc::new(Mutex::new(Held::default()));
        let (inner, shown) = (self.inner.clone(), held.clone());
        tokio::spawn(async move {
            // Dropped unanswered only when this prompt was closed or another replaced it;
            // a prompt never shown is refused by the supervisor's own timeout.
            if wait.await.is_err() {
                return;
            }
            let mut held = shown.lock().unwrap_or_else(PoisonError::into_inner);
            if !held.closed {
                held.prompt = Some(inner.ask(prompt, done));
            }
        });
        let desktop = self.desktop.clone();
        Dismiss::new(move || {
            let prompt = {
                let mut held = held.lock().unwrap_or_else(PoisonError::into_inner);
                held.closed = true;
                held.prompt.take()
            };
            drop(prompt);
            desktop.send(Command::Hold {
                on: false,
                applied: None,
            });
        })
    }
}

type Shown = Option<(Words, Events)>;

/// One indicator window told by two supervisors.
struct SharedWindow {
    window: Arc<dyn Indicator>,
    /// The window's Stop stops both.
    stop_all: Arc<dyn Fn() + Send + Sync>,
    slots: Mutex<[Shown; 2]>,
}

impl SharedWindow {
    fn set(&self, slot: usize, shown: Shown) {
        let mut slots = self.slots.lock().unwrap_or_else(PoisonError::into_inner);
        slots[slot] = shown;
        let [desktop, screen] = &*slots;
        let words = match (desktop, screen) {
            (None, None) => return self.window.hide(),
            (Some((only, _)), None) | (None, Some((only, _))) => only.clone(),
            (Some((desktop, _)), Some((screen, _))) => combined(desktop, screen),
        };
        let sinks: Vec<Events> = slots.iter().flatten().map(|(_, e)| e.clone()).collect();
        let stop_all = self.stop_all.clone();
        self.window.show(
            words,
            Arc::new(move |event| match event {
                Event::Stop => stop_all(),
                seen => sinks.iter().for_each(|sink| sink(seen)),
            }),
        );
    }
}

/// Both in one window: the one Stop can still act on leads, the other follows.
fn combined(desktop: &Words, screen: &Words) -> Words {
    let (first, second) = if !desktop.can_stop && screen.can_stop {
        (screen, desktop)
    } else {
        (desktop, screen)
    };
    let mut words = first.clone();
    words.note = [first.note.as_str(), second.line.as_str()]
        .into_iter()
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    words
}

struct Slot(Arc<SharedWindow>, usize);

impl Indicator for Slot {
    fn show(&self, words: Words, events: Events) {
        self.0.set(self.1, Some((words, events)));
    }

    fn check(&self) {
        self.0.window.check();
    }

    fn hide(&self) {
        self.0.set(self.1, None);
    }
}

/// The indicator as the desktop's supervisor and as the virtual screen's see it: one
/// window, in that order.
pub fn share_indicator(
    window: Arc<dyn Indicator>,
    stop_all: Arc<dyn Fn() + Send + Sync>,
) -> (Arc<dyn Indicator>, Arc<dyn Indicator>) {
    let shared = Arc::new(SharedWindow {
        window,
        stop_all,
        slots: Mutex::new([None, None]),
    });
    (Arc::new(Slot(shared.clone(), 0)), Arc::new(Slot(shared, 1)))
}

#[cfg(test)]
mod tests {
    use super::super::indicator::Seen;
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Default)]
    struct Window {
        now: Mutex<Option<(Words, Events)>>,
    }

    impl Window {
        fn words(&self) -> Option<Words> {
            self.now.lock().unwrap().as_ref().map(|(w, _)| w.clone())
        }

        fn say(&self, event: Event) {
            let events = self.now.lock().unwrap().as_ref().unwrap().1.clone();
            events(event);
        }
    }

    impl Indicator for Window {
        fn show(&self, words: Words, events: Events) {
            *self.now.lock().unwrap() = Some((words, events));
        }
        fn check(&self) {}
        fn hide(&self) {
            *self.now.lock().unwrap() = None;
        }
    }

    fn words(line: &str, note: &str, can_stop: bool) -> Words {
        Words {
            title: "t",
            line: line.into(),
            note: note.into(),
            stop: "Stop",
            stop_name: "Stop all",
            can_stop,
        }
    }

    fn counting() -> (Events, Arc<AtomicUsize>) {
        let seen = Arc::new(AtomicUsize::new(0));
        let count = seen.clone();
        (
            Arc::new(move |_| {
                count.fetch_add(1, Ordering::SeqCst);
            }),
            seen,
        )
    }

    /// Records what reached the screen, and keeps each prompt's answer.
    #[derive(Default)]
    struct Screen {
        events: Arc<Mutex<Vec<String>>>,
        answers: Mutex<Vec<Option<Done>>>,
    }

    impl Prompter for Screen {
        fn ask(&self, prompt: Prompt, done: Done) -> Dismiss {
            self.events
                .lock()
                .unwrap()
                .push(format!("show {}", prompt.title));
            self.answers.lock().unwrap().push(Some(done));
            let events = self.events.clone();
            Dismiss::new(move || {
                events
                    .lock()
                    .unwrap()
                    .push(format!("close {}", prompt.title))
            })
        }
    }

    fn prompt(title: &str) -> Prompt {
        Prompt {
            title: title.into(),
            message: String::new(),
            allow: String::new(),
            deny: String::new(),
        }
    }

    #[test]
    fn prompts_take_turns_and_none_replaces_the_one_on_screen() {
        let screen = Arc::new(Screen::default());
        let turns = TakingTurns::new(screen.clone());
        let answered = Arc::new(Mutex::new(Vec::new()));
        let ask = |title: &'static str| {
            let answered = answered.clone();
            turns.ask(
                prompt(title),
                Box::new(move |allowed| answered.lock().unwrap().push((title, allowed))),
            )
        };
        let first = ask("first");
        let second = ask("second");
        let third = ask("third");
        assert_eq!(*screen.events.lock().unwrap(), ["show first"]);

        // One closed while waiting never shows.
        drop(second);
        let done = screen.answers.lock().unwrap()[0].take().unwrap();
        done(true);
        assert_eq!(*answered.lock().unwrap(), [("first", true)]);
        assert_eq!(
            *screen.events.lock().unwrap(),
            ["show first", "close first", "show third"]
        );

        // The answered one's dismissal leaves the one now on screen.
        drop(first);
        drop(third);
        assert_eq!(
            screen.events.lock().unwrap().last().map(String::as_str),
            Some("close third")
        );
    }

    #[test]
    fn one_window_tells_of_both_and_its_stop_stops_both() {
        let window = Arc::new(Window::default());
        let stops = Arc::new(AtomicUsize::new(0));
        let pressed = stops.clone();
        let (desktop, screen) = share_indicator(
            window.clone(),
            Arc::new(move || {
                pressed.fetch_add(1, Ordering::SeqCst);
            }),
        );
        let (desktop_events, desktop_seen) = counting();
        let (screen_events, screen_seen) = counting();

        screen.show(words("virtual", "keys", true), screen_events);
        assert_eq!(window.words(), Some(words("virtual", "keys", true)));
        desktop.show(words("desktop", "keys", true), desktop_events.clone());
        assert_eq!(
            window.words(),
            Some(words("desktop", "keys\n\nvirtual", true))
        );
        window.say(Event::Seen(Seen::Yes));
        assert_eq!(
            (
                desktop_seen.load(Ordering::SeqCst),
                screen_seen.load(Ordering::SeqCst)
            ),
            (1, 1)
        );
        window.say(Event::Stop);
        assert_eq!(stops.load(Ordering::SeqCst), 1);

        // The one that can still be stopped leads.
        desktop.show(words("ended", "", false), desktop_events);
        assert_eq!(
            window.words(),
            Some(words("virtual", "keys\n\nended", true))
        );
        screen.hide();
        assert_eq!(window.words(), Some(words("ended", "", false)));
        desktop.hide();
        assert_eq!(window.words(), None);
    }
}
