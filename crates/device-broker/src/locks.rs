//! Hierarchical resource locks and the bounded, fair queue in front of them: which
//! background commands of one installation may run at the same time, and in what order the
//! rest wait. The broker is the final arbiter; the Gateway's own queue only spares it work.
//! The broker runs as many at once as the provider offers element lanes, one without, and
//! the locks bound which of them may run together.
//!
//! A lock is a path from a root (the desktop) down to what is acted on (an application),
//! taken shared or exclusive. Each step of a path is the set of keys that name one thing:
//! an application goes by its ids and by the processes that run it. Two locks conflict when
//! one path holds the other, or they are equal, and either is exclusive, a step of one
//! being the same as a step of the other when they share any key. So work on two applications runs side by
//! side, while anything exclusive on the whole desktop, such as pointer and keyboard input,
//! waits for both. A command takes all its locks at once or none, so no two can wait for
//! each other.
//!
//! Waiting is first come, first served among commands that conflict: a later one never
//! overtakes an earlier one it conflicts with, so a stream of small requests cannot starve
//! a large one. The queue is bounded in total and per agent session; past a bound a command
//! is refused at once. A queued command keeps its own deadline and can be cancelled. A
//! person's stop or pause is not queued: the host acts on it before the next one starts.

use dewee_device_protocol::ResourceRef;
use std::collections::{BTreeSet, VecDeque};

/// The most commands waiting on one installation.
pub const MAX_QUEUED_COMMANDS: usize = 32;
/// The most commands one agent session may have waiting.
pub const MAX_QUEUED_PER_SESSION: usize = 8;

/// The root of the desktop: everything on screen, and the pointer and keyboard.
const DESKTOP: &str = "desktop";

/// How a lock is held.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockMode {
    /// Beside other shared holders.
    Shared,
    /// Alone.
    Exclusive,
}

/// The lock one command takes while it runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Lock {
    /// From the root down.
    path: Vec<BTreeSet<String>>,
    mode: LockMode,
}

impl Lock {
    /// A lock on `path`, from the root down.
    pub fn new<S: Into<String>>(path: impl IntoIterator<Item = S>, mode: LockMode) -> Self {
        Self {
            path: path
                .into_iter()
                .map(|step| BTreeSet::from([step.into()]))
                .collect(),
            mode,
        }
    }

    /// The lock a background command on the application `resource` (`app:<id>`) takes:
    /// that application under the desktop, so it runs beside work on other applications
    /// but not beside anything exclusive on the whole desktop. Exclusive when `control`,
    /// else shared. Ids compare without regard to case, as the desktops compare them.
    pub fn application(resource: &ResourceRef, control: bool) -> Self {
        let mode = if control {
            LockMode::Exclusive
        } else {
            LockMode::Shared
        };
        Self::new(
            [DESKTOP.to_owned(), resource.as_str().to_ascii_lowercase()],
            mode,
        )
    }

    /// The lock a command takes on the one application that goes by every one of `keys`
    /// (its ids and its processes, as the OS names them), alone: it conflicts with any lock
    /// on an application sharing one of them, and with anything exclusive on the desktop.
    pub fn application_keys(keys: impl IntoIterator<Item = String>) -> Self {
        Self {
            path: vec![
                BTreeSet::from([DESKTOP.to_owned()]),
                keys.into_iter().map(|k| k.to_ascii_lowercase()).collect(),
            ],
            mode: LockMode::Exclusive,
        }
    }

    /// The whole desktop, alone: for work that must not run beside anything, such as a
    /// command whose application cannot be told apart from the others.
    pub fn desktop() -> Self {
        Self::new([DESKTOP], LockMode::Exclusive)
    }

    /// True when the two cannot be held at once.
    pub fn conflicts(&self, other: &Lock) -> bool {
        let overlap = self
            .path
            .iter()
            .zip(&other.path)
            .all(|(a, b)| !a.is_disjoint(b));
        overlap && (self.mode == LockMode::Exclusive || other.mode == LockMode::Exclusive)
    }
}

/// A lock held by a running command; give it back with [`CommandQueue::release`].
#[derive(Debug, PartialEq, Eq)]
pub struct QueueTicket(u64);

#[derive(Debug)]
struct Waiting<T> {
    session: String,
    lock: Lock,
    item: T,
}

/// The commands waiting on one installation, and the locks of those running.
#[derive(Debug)]
pub struct CommandQueue<T> {
    waiting: VecDeque<Waiting<T>>,
    held: Vec<(u64, Lock)>,
    next: u64,
}

impl<T> Default for CommandQueue<T> {
    fn default() -> Self {
        Self {
            waiting: VecDeque::new(),
            held: Vec::new(),
            next: 0,
        }
    }
}

impl<T> CommandQueue<T> {
    /// Queues `item` of agent session `session`, which needs `lock`. Gives it back when the
    /// queue, or that session's share of it, is full.
    pub fn push(&mut self, session: &str, lock: Lock, item: T) -> Result<(), T> {
        let own = self.waiting.iter().filter(|w| w.session == session).count();
        if self.waiting.len() >= MAX_QUEUED_COMMANDS || own >= MAX_QUEUED_PER_SESSION {
            return Err(item);
        }
        self.waiting.push_back(Waiting {
            session: session.to_owned(),
            lock,
            item,
        });
        Ok(())
    }

    /// The oldest waiting item that can run now, its lock taken: no running command and no
    /// earlier waiting one conflicts with it.
    pub fn take_next(&mut self) -> Option<(QueueTicket, T)> {
        let index = self.next_index()?;
        let waiting = self.waiting.remove(index)?;
        self.next += 1;
        self.held.push((self.next, waiting.lock));
        Some((QueueTicket(self.next), waiting.item))
    }

    /// Takes each waiting item's lock anew from `lock`, for what a lock names can change
    /// while its command waits: an application may have started another process.
    pub fn relock(&mut self, mut lock: impl FnMut(&T) -> Lock) {
        for waiting in &mut self.waiting {
            waiting.lock = lock(&waiting.item);
        }
    }

    /// True when [`Self::take_next`] would return an item.
    pub fn ready(&self) -> bool {
        self.next_index().is_some()
    }

    fn next_index(&self) -> Option<usize> {
        (0..self.waiting.len()).find(|&i| {
            let lock = &self.waiting[i].lock;
            !self.held.iter().any(|(_, held)| held.conflicts(lock))
                && !self
                    .waiting
                    .iter()
                    .take(i)
                    .any(|earlier| earlier.lock.conflicts(lock))
        })
    }

    /// Gives back the lock of a command that finished.
    pub fn release(&mut self, ticket: QueueTicket) {
        self.held.retain(|(id, _)| *id != ticket.0);
    }

    /// True when a waiting item matches.
    pub fn waits(&self, matches: impl Fn(&T) -> bool) -> bool {
        self.waiting.iter().any(|w| matches(&w.item))
    }

    /// Drops every waiting item. Running ones keep their locks.
    pub fn clear(&mut self) {
        self.waiting.clear();
    }

    /// How many items wait.
    pub fn len(&self) -> usize {
        self.waiting.len()
    }

    /// True when nothing waits.
    pub fn is_empty(&self) -> bool {
        self.waiting.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use LockMode::{Exclusive, Shared};

    fn lock(path: &[&str], mode: LockMode) -> Lock {
        Lock::new(path.iter().copied(), mode)
    }

    #[test]
    fn a_lock_conflicts_with_what_it_holds_or_is_held_by_unless_both_share() {
        let desktop = lock(&["desktop"], Exclusive);
        let app_a = lock(&["desktop", "app:a"], Exclusive);
        let app_b = lock(&["desktop", "app:b"], Exclusive);
        let read_a = lock(&["desktop", "app:a"], Shared);
        let look = lock(&["desktop"], Shared);
        let clipboard = lock(&["clipboard"], Exclusive);
        assert!(desktop.conflicts(&app_a) && app_a.conflicts(&desktop));
        assert!(app_a.conflicts(&app_a.clone()));
        assert!(app_a.conflicts(&read_a) && app_a.conflicts(&look));
        assert!(!app_a.conflicts(&app_b));
        assert!(!read_a.conflicts(&read_a.clone()) && !read_a.conflicts(&look));
        assert!(!clipboard.conflicts(&desktop) && !clipboard.conflicts(&app_a));
    }

    #[test]
    fn an_application_lock_sits_under_the_desktop_whatever_its_case() {
        let app = |id: &str, control| Lock::application(&ResourceRef::new(id).unwrap(), control);
        assert!(app("app:Org.Editor", true).conflicts(&app("app:org.editor", false)));
        assert!(!app("app:org.editor", false).conflicts(&app("app:org.editor", false)));
        assert!(!app("app:org.editor", true).conflicts(&app("app:org.mail", true)));
        assert!(app("app:org.editor", false).conflicts(&lock(&["desktop"], Exclusive)));
    }

    #[test]
    fn applications_that_share_an_id_or_a_process_are_one() {
        let keys = |k: &[&str]| Lock::application_keys(k.iter().map(|k| (*k).to_owned()));
        let editor = keys(&["app:Org.Editor", "pid:40"]);
        assert!(editor.conflicts(&keys(&["app:org.editor", "pid:41"])));
        assert!(editor.conflicts(&keys(&["app:another.name", "pid:40"])));
        assert!(!editor.conflicts(&keys(&["app:org.mail", "pid:41"])));
        assert!(editor.conflicts(&Lock::desktop()) && Lock::desktop().conflicts(&editor));
    }

    #[test]
    fn a_waiting_command_is_judged_by_its_lock_as_it_is_now() {
        let keys = |k: &[&str]| Lock::application_keys(k.iter().map(|k| (*k).to_owned()));
        let mut q = CommandQueue::default();
        q.push("s", keys(&["app:a", "pid:1"]), "a").unwrap();
        q.push("s", keys(&["app:b", "pid:2"]), "b").unwrap();
        let (first, _) = q.take_next().unwrap();
        assert!(q.ready());
        // The second application turns out to run in the first one's process.
        q.relock(|_| keys(&["app:b", "pid:1"]));
        assert!(!q.ready());
        q.release(first);
        assert_eq!(q.take_next().map(|(_, item)| item), Some("b"));
    }

    #[test]
    fn distinct_applications_run_together_and_nothing_overtakes_a_conflicting_waiter() {
        let mut q = CommandQueue::default();
        let a = lock(&["desktop", "app:a"], Exclusive);
        let b = lock(&["desktop", "app:b"], Exclusive);
        let input = lock(&["desktop"], Exclusive);
        for (name, l) in [("a1", &a), ("input", &input), ("b1", &b), ("a2", &a)] {
            q.push("s", l.clone(), name).unwrap();
        }
        let (t1, first) = q.take_next().unwrap();
        assert_eq!(first, "a1");
        // The input waits for a1; b1 is free of a1 but must not overtake the input.
        assert!(!q.ready() && !q.is_empty());
        assert!(q.take_next().is_none());
        q.release(t1);
        let (t2, second) = q.take_next().unwrap();
        assert_eq!(second, "input");
        assert!(q.take_next().is_none());
        q.release(t2);
        let (t3, third) = q.take_next().unwrap();
        let (t4, fourth) = q.take_next().unwrap();
        assert_eq!((third, fourth), ("b1", "a2"));
        q.release(t3);
        q.release(t4);
        assert!(q.is_empty());
    }

    #[test]
    fn the_queue_is_bounded_in_total_and_per_session() {
        let mut q = CommandQueue::default();
        let l = lock(&["desktop"], Exclusive);
        for i in 0..MAX_QUEUED_PER_SESSION {
            q.push("one", l.clone(), i).unwrap();
        }
        assert_eq!(q.push("one", l.clone(), 99), Err(99));
        for i in MAX_QUEUED_PER_SESSION..MAX_QUEUED_COMMANDS {
            q.push(&format!("s{i}"), l.clone(), i).unwrap();
        }
        assert_eq!(q.push("fresh", l.clone(), 100), Err(100));
        assert!(q.waits(|i| *i == 0));
        q.clear();
        assert_eq!(q.len(), 0);
    }
}
