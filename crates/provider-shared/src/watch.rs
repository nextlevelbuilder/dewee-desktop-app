//! The part of takeover detection that needs no OS call: when the person last used the
//! mouse or keyboard, what a watch that was turned off means, and starting a watch that
//! ended again. macOS feeds the log from an event tap; the keeper also serves X11.

use dewee_desktop_control::TakeoverSupport;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

/// What one watch has seen. Time counts from its start, so whatever happened before it
/// watched, or while it was off, counts as the person's input: it may have been.
#[derive(Debug)]
pub struct InputLog {
    /// The user data of the events this backend posts.
    own_tag: i64,
    origin: Instant,
    /// Nanoseconds from `origin` to the person's last input.
    last_human_ns: AtomicU64,
    watching: AtomicBool,
    events: AtomicU64,
    gaps: AtomicU64,
}

/// What made a watch say the person acted, counted since it started, so that a run with
/// nobody at the computer can tell an event apart from a gap in the watching.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct InputSeen {
    /// Events without the backend's own tag.
    pub events: u64,
    /// Times the system turned the watch off, so that input may have gone unseen.
    pub gaps: u64,
}

impl InputLog {
    /// A log that is not watching yet.
    pub fn new(own_tag: i64) -> Self {
        Self {
            own_tag,
            origin: Instant::now(),
            last_human_ns: AtomicU64::new(0),
            watching: AtomicBool::new(false),
            events: AtomicU64::new(0),
            gaps: AtomicU64::new(0),
        }
    }

    /// Events arrive from now on.
    pub fn started(&self) {
        self.person_may_have_acted();
        self.watching.store(true, Ordering::Release);
    }

    /// No event arrives any more.
    pub fn ended(&self) {
        self.watching.store(false, Ordering::Release);
    }

    /// True while events arrive.
    pub fn is_watching(&self) -> bool {
        self.watching.load(Ordering::Acquire)
    }

    /// An input event with this user data arrived; only one this backend posted has its tag.
    pub fn input(&self, user_data: i64) {
        if user_data != self.own_tag {
            self.events.fetch_add(1, Ordering::Relaxed);
            self.person_may_have_acted();
        }
    }

    /// The system turned the watch off, and `turn_on` turns it on again if it can. Input
    /// went unseen meanwhile, so it counts as the person's. When `turn_on` fails the watch
    /// has ended.
    pub fn turned_off(&self, turn_on: impl FnOnce() -> bool) {
        self.gaps.fetch_add(1, Ordering::Relaxed);
        self.ended();
        if turn_on() {
            self.started();
        }
    }

    /// Seconds since the person last used the mouse or keyboard, at most since the watch
    /// was last turned on; `None` while it does not watch.
    pub fn seconds_since_human_input(&self) -> Option<f64> {
        if !self.is_watching() {
            return None;
        }
        let last = self.last_human_ns.load(Ordering::Acquire);
        Some(self.now_ns().saturating_sub(last) as f64 / 1_000_000_000.0)
    }

    /// See [`InputSeen`].
    pub fn seen(&self) -> InputSeen {
        InputSeen {
            events: self.events.load(Ordering::Relaxed),
            gaps: self.gaps.load(Ordering::Relaxed),
        }
    }

    fn now_ns(&self) -> u64 {
        u64::try_from(self.origin.elapsed().as_nanos()).unwrap_or(u64::MAX)
    }

    fn person_may_have_acted(&self) {
        self.last_human_ns.store(self.now_ns(), Ordering::Release);
    }
}

/// Whether the person takes over while one action runs: what the watch says after the
/// action began, against what had happened before it.
#[derive(Debug, Clone, Copy)]
pub struct ActionWatch {
    since: Instant,
    watched: bool,
}

impl ActionWatch {
    /// Call before the action's first input event, with the seconds since the person's
    /// last input as the watch says them now (`None` while it does not watch).
    pub fn begin(idle_secs: Option<f64>) -> Self {
        Self {
            since: Instant::now(),
            watched: idle_secs.is_some(),
        }
    }

    /// How long the action has run.
    pub fn ran(&self) -> Duration {
        self.since.elapsed()
    }

    /// True when the person used the mouse or keyboard since [`ActionWatch::begin`], or
    /// may have unseen: the watch that ran then no longer says. Without a watch at the
    /// start there is nothing to tell by, and `idle_secs` is not asked.
    pub fn taken_over(&self, idle_secs: impl FnOnce() -> Option<f64>) -> bool {
        if !self.watched {
            return false;
        }
        // The time the action has run is read first, so input from before it never counts.
        let ran = self.since.elapsed().as_secs_f64();
        idle_secs()
            .filter(|secs| secs.is_finite() && *secs >= 0.0)
            .map_or(true, |idle| idle < ran)
    }
}

/// A running watch for the person's input.
pub trait InputWatch {
    /// True while it sees input.
    fn running(&self) -> bool;
    /// See [`InputLog::seconds_since_human_input`].
    fn seconds_since_human_input(&self) -> Option<f64>;
    /// See [`InputSeen`]; `None` for a watch that does not count.
    fn seen(&self) -> Option<InputSeen> {
        None
    }
}

type Start<W> = Box<dyn Fn() -> Option<W> + Send + Sync>;

/// Keeps a watch running: each question to it first starts a new one when the last ended or
/// never started.
pub struct Keeper<W> {
    watch: Mutex<Option<W>>,
    start: Start<W>,
}

impl<W> std::fmt::Debug for Keeper<W> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Keeper").finish_non_exhaustive()
    }
}

impl<W: InputWatch> Keeper<W> {
    /// Starts the first watch with `start`, which gives `None` when it cannot run now.
    pub fn new(start: impl Fn() -> Option<W> + Send + Sync + 'static) -> Self {
        Self {
            watch: Mutex::new(start()),
            start: Box::new(start),
        }
    }

    /// Reliable only while a watch runs. Without one it is best effort, not none: a later
    /// question may start it.
    pub fn support(&self) -> TakeoverSupport {
        match self.ask(|_| ()) {
            Some(()) => TakeoverSupport::Reliable,
            None => TakeoverSupport::BestEffort,
        }
    }

    /// See [`InputLog::seconds_since_human_input`]; `None` also when no watch can run.
    pub fn seconds_since_human_input(&self) -> Option<f64> {
        self.ask(W::seconds_since_human_input)?
    }

    /// See [`InputSeen`]; `None` without a watch that counts.
    pub fn seen(&self) -> Option<InputSeen> {
        self.ask(W::seen)?
    }

    fn ask<T>(&self, question: impl FnOnce(&W) -> T) -> Option<T> {
        let mut watch = self.watch.lock().unwrap_or_else(PoisonError::into_inner);
        if !watch.as_ref().is_some_and(W::running) {
            // The old one is torn down before the new one starts.
            *watch = None;
            *watch = (self.start)();
        }
        watch.as_ref().filter(|w| w.running()).map(question)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Arc;
    use std::time::Duration;

    const OWN: i64 = 7;
    const PAUSE: Duration = Duration::from_millis(60);

    fn idle(log: &InputLog) -> Duration {
        Duration::from_secs_f64(log.seconds_since_human_input().expect("watching"))
    }

    #[test]
    fn only_input_without_the_own_tag_counts_as_the_persons() {
        let log = InputLog::new(OWN);
        log.started();
        std::thread::sleep(PAUSE);
        log.input(OWN);
        assert!(idle(&log) >= PAUSE);
        log.input(0);
        assert!(idle(&log) < PAUSE);
    }

    #[test]
    fn a_log_says_nothing_until_it_watches_and_after_it_ends() {
        let log = InputLog::new(OWN);
        assert_eq!(log.seconds_since_human_input(), None);
        log.started();
        assert!(log.seconds_since_human_input().is_some());
        log.ended();
        assert_eq!(log.seconds_since_human_input(), None);
    }

    #[test]
    fn a_log_counts_what_made_it_say_the_person_acted() {
        let log = InputLog::new(OWN);
        log.started();
        log.input(OWN);
        assert_eq!(log.seen(), InputSeen::default());
        log.input(0);
        log.turned_off(|| true);
        assert_eq!(log.seen(), InputSeen { events: 1, gaps: 1 });
    }

    #[test]
    fn a_watch_turned_on_again_counts_the_gap_as_the_persons_input() {
        let log = InputLog::new(OWN);
        log.started();
        std::thread::sleep(PAUSE);
        log.turned_off(|| {
            assert!(!log.is_watching());
            true
        });
        assert!(log.is_watching());
        assert!(idle(&log) < PAUSE);
    }

    #[test]
    fn a_watch_that_cannot_be_turned_on_again_has_ended() {
        let log = InputLog::new(OWN);
        log.started();
        log.turned_off(|| false);
        assert!(!log.is_watching());
    }

    struct FakeWatch(Arc<InputLog>);

    impl InputWatch for FakeWatch {
        fn running(&self) -> bool {
            self.0.is_watching()
        }
        fn seconds_since_human_input(&self) -> Option<f64> {
            self.0.seconds_since_human_input()
        }
    }

    /// A keeper whose watches start only while `allowed`, the log of the newest one, and
    /// how many started.
    struct Kept {
        keeper: Keeper<FakeWatch>,
        allowed: Arc<AtomicBool>,
        newest: Arc<Mutex<Option<Arc<InputLog>>>>,
        starts: Arc<AtomicUsize>,
    }

    impl Kept {
        fn new(allowed: bool) -> Self {
            let allowed = Arc::new(AtomicBool::new(allowed));
            let newest = Arc::new(Mutex::new(None));
            let starts = Arc::new(AtomicUsize::new(0));
            let (may, log_of, count) = (allowed.clone(), newest.clone(), starts.clone());
            let keeper = Keeper::new(move || {
                if !may.load(Ordering::SeqCst) {
                    return None;
                }
                count.fetch_add(1, Ordering::SeqCst);
                let log = Arc::new(InputLog::new(OWN));
                log.started();
                *log_of.lock().unwrap() = Some(log.clone());
                Some(FakeWatch(log))
            });
            Self {
                keeper,
                allowed,
                newest,
                starts,
            }
        }

        fn end_watch(&self) {
            self.newest.lock().unwrap().as_ref().unwrap().ended();
        }
    }

    #[test]
    fn takeover_is_reliable_only_while_a_watch_runs() {
        let k = Kept::new(false);
        assert_eq!(k.keeper.support(), TakeoverSupport::BestEffort);
        assert_eq!(k.keeper.seconds_since_human_input(), None);
        // Accessibility was granted meanwhile.
        k.allowed.store(true, Ordering::SeqCst);
        assert_eq!(k.keeper.support(), TakeoverSupport::Reliable);
        // It ended, and no other can start.
        k.allowed.store(false, Ordering::SeqCst);
        k.end_watch();
        assert_eq!(k.keeper.support(), TakeoverSupport::BestEffort);
        assert_eq!(k.keeper.seconds_since_human_input(), None);
    }

    #[test]
    fn a_watch_that_ended_is_replaced_once_and_its_gap_counts_as_the_persons_input() {
        let k = Kept::new(true);
        assert_eq!(k.keeper.support(), TakeoverSupport::Reliable);
        assert_eq!(k.starts.load(Ordering::SeqCst), 1);
        std::thread::sleep(PAUSE);
        k.end_watch();
        let idle = k.keeper.seconds_since_human_input().expect("a new watch");
        assert!(idle < PAUSE.as_secs_f64());
        assert_eq!(k.keeper.support(), TakeoverSupport::Reliable);
        assert_eq!(k.starts.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn only_input_after_an_action_began_takes_it_over() {
        let action = ActionWatch::begin(Some(5.0));
        std::thread::sleep(PAUSE);
        assert!(!action.taken_over(|| Some(5.0)));
        assert!(!action.taken_over(|| Some(PAUSE.as_secs_f64() * 4.0)));
        assert!(action.taken_over(|| Some(0.0)));
        // The watch ended, or says nothing usable: the person may be acting unseen.
        assert!(action.taken_over(|| None));
        assert!(action.taken_over(|| Some(f64::NAN)));
    }

    #[test]
    fn an_action_without_a_watch_is_not_taken_over() {
        let action = ActionWatch::begin(None);
        assert!(!action.taken_over(|| panic!("not asked")));
    }

    #[test]
    fn a_watch_that_started_without_seeing_input_is_not_reliable() {
        let keeper = Keeper::new(|| Some(FakeWatch(Arc::new(InputLog::new(OWN)))));
        assert_eq!(keeper.support(), TakeoverSupport::BestEffort);
        assert_eq!(keeper.seconds_since_human_input(), None);
    }
}
