//! Hierarchical resource locks and the bounded, fair queue in front of them: which
//! background commands of one installation may run at the same time, and in what order the
//! rest wait. The broker is the final arbiter; the Gateway's own queue only spares it work.
//! The broker runs as many at once as the provider offers element lanes, one without, and
//! the locks bound which of them may run together.
//!
//! A lock is a path from the desktop down to the deepest thing its command names (an
//! application, a window of it, a tab of that window), taken shared or exclusive, and the
//! document it writes when that is known. Each step of a path is the set of keys that name
//! one thing: an application goes by its ids and by the processes that run it. Two locks
//! conflict when either is exclusive and one path holds the other, or they are equal, a
//! step of one being the same as a step of the other when they share any key; or when they
//! name the same document. So work on two applications runs side by side, while anything
//! exclusive on the whole desktop, such as pointer and keyboard input, waits for both.
//!
//! Windows and tabs of one application are not isolated from each other: a change in one
//! may open a dialog over another, or change what another shows. So an exclusive lock below
//! an application holds the whole application. A document can be open in two applications,
//! so it is held beside the path. A command takes all of its lock at once or none of it, so
//! no two can wait for each other.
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
/// How many steps of a path name an application: the desktop and the application.
const APPLICATION: usize = 2;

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
    /// The document held beside the path.
    document: Option<String>,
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
            document: None,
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
            document: None,
            mode: LockMode::Exclusive,
        }
    }

    /// The whole desktop, alone: for work that must not run beside anything, such as a
    /// command whose application cannot be told apart from the others.
    pub fn desktop() -> Self {
        Self::new([DESKTOP], LockMode::Exclusive)
    }

    /// Names the window `id` of the application this lock is on. Changes nothing on a lock
    /// that is on no application.
    pub fn window(mut self, id: &str) -> Self {
        if self.path.len() == APPLICATION {
            self.path.push(BTreeSet::from([format!("window:{id}")]));
        }
        self
    }

    /// Names the tab `id` of the window this lock is on. Changes nothing on a lock that is
    /// on no window. A tab is a key only: no command or grant is bounded by one.
    pub fn tab(mut self, id: &str) -> Self {
        if self.path.len() == APPLICATION + 1 {
            self.path.push(BTreeSet::from([format!("tab:{id}")]));
        }
        self
    }

    /// Also holds the document `key`, however it is reached: the same key for an element
    /// write in any application and for a file write. Keys compare without regard to case,
    /// which only ever makes more of them one.
    pub fn document(mut self, key: &str) -> Self {
        self.document = Some(key.to_lowercase());
        self
    }

    /// The steps held: an exclusive lock below an application holds the application.
    fn held(&self) -> &[BTreeSet<String>] {
        match self.mode {
            LockMode::Exclusive => &self.path[..self.path.len().min(APPLICATION)],
            LockMode::Shared => &self.path,
        }
    }

    /// True when the two cannot be held at once.
    pub fn conflicts(&self, other: &Lock) -> bool {
        if self.mode == LockMode::Shared && other.mode == LockMode::Shared {
            return false;
        }
        let overlap = self
            .held()
            .iter()
            .zip(other.held())
            .all(|(a, b)| !a.is_disjoint(b));
        overlap || (self.document.is_some() && self.document == other.document)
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

    /// A lock on the application `name`, as an element lane takes it.
    fn on(name: &str) -> Lock {
        Lock::application_keys([format!("app:{name}")])
    }

    #[test]
    fn a_window_or_tab_lock_is_held_by_what_holds_its_application() {
        let read = |name: &str| {
            Lock::application(&ResourceRef::new(format!("app:{name}")).unwrap(), false)
        };
        let window = read("a").window("1");
        let tab = window.clone().tab("t");
        for exclusive in [Lock::desktop(), on("a")] {
            assert!(exclusive.conflicts(&window) && window.conflicts(&exclusive));
            assert!(exclusive.conflicts(&tab) && tab.conflicts(&exclusive));
        }
        assert!(!on("b").conflicts(&window) && !on("b").conflicts(&tab));
        // Shared holders never wait for each other, at any depth.
        for other in [read("a"), read("a").window("2"), tab.clone()] {
            assert!(!window.conflicts(&other) && !other.conflicts(&window));
        }
        // A tab below nothing, or a window below no application, names nothing.
        assert_eq!(Lock::desktop().window("1").tab("t"), Lock::desktop());
        assert_eq!(on("a").tab("t"), on("a"));
    }

    #[test]
    fn an_exclusive_lock_below_an_application_holds_the_whole_application() {
        let first = on("a").window("1");
        let second = on("a").window("2");
        assert!(first.conflicts(&second) && second.conflicts(&first));
        assert!(on("a")
            .window("1")
            .tab("x")
            .conflicts(&on("a").window("1").tab("y")));
        let read_second = Lock::application(&ResourceRef::new("app:a").unwrap(), false).window("2");
        assert!(first.conflicts(&read_second) && read_second.conflicts(&first));
        assert!(!first.conflicts(&on("b").window("1")));
    }

    #[test]
    fn a_document_is_held_across_applications_and_by_a_file_write() {
        let in_a = on("a").window("1").document("/home/u/Report.txt");
        let in_b = on("b").window("7").document("/home/u/report.txt");
        let elsewhere = on("b").window("7").document("/home/u/notes.txt");
        // A file write holds the document and no application.
        let file =
            Lock::new(["files", "/home/u/report.txt"], Exclusive).document("/home/u/report.txt");
        assert!(in_a.conflicts(&in_b) && in_b.conflicts(&in_a));
        assert!(in_a.conflicts(&file) && file.conflicts(&in_b));
        assert!(!in_a.conflicts(&elsewhere) && !file.conflicts(&elsewhere));
        assert!(!in_a.conflicts(&on("b")));
    }

    #[test]
    fn a_command_takes_all_of_its_lock_or_none_and_none_overtakes_it() {
        let mut q = CommandQueue::default();
        q.push("s", on("a").document("x"), "a writes x").unwrap();
        q.push("s", on("b").document("x"), "b writes x").unwrap();
        q.push("s", on("b").document("y"), "b writes y").unwrap();
        q.push("s", on("c").document("y"), "c writes y").unwrap();
        q.push("s", on("d"), "d").unwrap();
        let (first, _) = q.take_next().unwrap();
        // B is free but x is not: it takes neither. Behind it, B and then y are spoken
        // for, so only the command that shares nothing starts.
        let (_, next) = q.take_next().unwrap();
        assert_eq!(next, "d");
        assert!(q.take_next().is_none());
        q.release(first);
        assert_eq!(q.take_next().map(|(_, item)| item), Some("b writes x"));
        assert!(q.take_next().is_none());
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
