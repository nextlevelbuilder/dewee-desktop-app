//! Relay reads the app can stop waiting for.
//!
//! The WebView names a read with a request id and, when it stops waiting (a time limit,
//! the person left the screen, Try again), cancels it by that id. The read's request is
//! then dropped, which ends it (its connection closes over HTTP/1.1; over HTTP/2 its stream
//! is reset), so repeated Try again presses on a server that never answers do not pile up
//! open requests. Side effects never get an id: a sent chat turn, stop or approval cannot
//! be withdrawn.
//!
//! The cancel and the read are separate host commands, and nothing orders them, so a
//! cancel can arrive before its read starts. It is kept, and that read's request is
//! never sent. Such early cancels are bounded, because one may also arrive after its read
//! already ended and is then never claimed.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};

use tokio::sync::Notify;

/// The most cancels kept for reads that have not started; the oldest is dropped first.
const MAX_EARLY_CANCELS: usize = 64;

/// The longest request id the WebView may send.
const MAX_ID_LEN: usize = 64;

#[derive(Default)]
pub struct Reads {
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    running: HashMap<String, Arc<Notify>>,
    early: VecDeque<String>,
}

/// A started read. Dropping it, however the read ends, forgets its id.
pub struct Running<'a> {
    reads: &'a Reads,
    id: String,
    cancel: Arc<Notify>,
}

impl Running<'_> {
    /// Resolves once the read is cancelled, at once when the cancel came first.
    pub async fn cancelled(&self) {
        self.cancel.notified().await;
    }
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.reads.lock().running.remove(&self.id);
    }
}

/// A request id is short and plain, so a bad value from the WebView is refused before
/// it is kept anywhere.
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_ID_LEN
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

impl Reads {
    /// Lock the table, ignoring poisoning: it stays valid if a holder panicked.
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Start a read under `id`. Fails for an invalid id or one already running.
    pub fn start(&self, id: &str) -> Result<Running<'_>, &'static str> {
        if !valid_id(id) {
            return Err("invalid request id");
        }
        let mut inner = self.lock();
        if inner.running.contains_key(id) {
            return Err("request id already in use");
        }
        let cancel = Arc::new(Notify::new());
        if let Some(at) = inner.early.iter().position(|early| early == id) {
            inner.early.remove(at);
            // The stored permit makes `cancelled` resolve at once.
            cancel.notify_one();
        }
        inner.running.insert(id.to_string(), cancel.clone());
        Ok(Running {
            reads: self,
            id: id.to_string(),
            cancel,
        })
    }

    /// Cancel the read `id`, or the read that starts under it next. An invalid id is
    /// ignored.
    pub fn cancel(&self, id: &str) {
        if !valid_id(id) {
            return;
        }
        let mut inner = self.lock();
        if let Some(cancel) = inner.running.get(id) {
            cancel.notify_one();
            return;
        }
        if inner.early.iter().any(|early| early == id) {
            return;
        }
        if inner.early.len() == MAX_EARLY_CANCELS {
            inner.early.pop_front();
        }
        inner.early.push_back(id.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::{Reads, MAX_EARLY_CANCELS};
    use std::time::Duration;
    use tokio::time::timeout;

    const SHORT: Duration = Duration::from_millis(50);

    async fn is_cancelled(read: &super::Running<'_>) -> bool {
        timeout(SHORT, read.cancelled()).await.is_ok()
    }

    #[tokio::test]
    async fn a_cancel_ends_the_running_read_with_that_id_only() {
        let reads = Reads::default();
        let (one, two) = (reads.start("one").unwrap(), reads.start("two").unwrap());
        reads.cancel("one");
        assert!(is_cancelled(&one).await);
        assert!(!is_cancelled(&two).await);
    }

    #[tokio::test]
    async fn a_cancel_that_arrives_before_its_read_still_ends_it() {
        let reads = Reads::default();
        reads.cancel("early");
        assert!(is_cancelled(&reads.start("early").unwrap()).await);
        // The early cancel is used up: a later read under the same id runs.
        assert!(!is_cancelled(&reads.start("early").unwrap()).await);
    }

    #[tokio::test]
    async fn a_repeated_early_cancel_still_ends_only_one_read() {
        let reads = Reads::default();
        reads.cancel("twice");
        reads.cancel("twice");
        assert!(is_cancelled(&reads.start("twice").unwrap()).await);
        assert!(!is_cancelled(&reads.start("twice").unwrap()).await);
    }

    #[test]
    fn an_ended_read_is_forgotten() {
        let reads = Reads::default();
        drop(reads.start("done").unwrap());
        assert!(reads.lock().running.is_empty());
        assert!(reads.start("done").is_ok(), "its id is free again");
    }

    #[tokio::test]
    async fn early_cancels_are_bounded_and_the_oldest_goes_first() {
        let reads = Reads::default();
        for n in 0..=MAX_EARLY_CANCELS {
            reads.cancel(&format!("r{n}"));
        }
        reads.cancel("r1");
        assert_eq!(reads.lock().early.len(), MAX_EARLY_CANCELS);
        assert!(!is_cancelled(&reads.start("r0").unwrap()).await);
        assert!(is_cancelled(&reads.start("r1").unwrap()).await);
    }

    #[test]
    fn refuses_bad_and_duplicate_ids() {
        let reads = Reads::default();
        let long = "a".repeat(65);
        for bad in ["", "a b", "../x", long.as_str()] {
            assert!(reads.start(bad).is_err(), "{bad:?}");
            reads.cancel(bad);
        }
        assert!(reads.lock().early.is_empty(), "a bad cancel is not kept");
        let _running = reads.start(&"a".repeat(64)).unwrap();
        assert!(reads.start(&"a".repeat(64)).is_err());
    }
}
