//! The end of a grant's time while its command runs.
//!
//! The broker's thread is busy in the provider then, so a thread of its own watches the
//! broker's clock and ends the action between two input events, as a stop does.

use dewee_desktop_control::Clock;
use std::io;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::thread::JoinHandle;
use std::time::Duration;

/// The longest the watch waits before it reads the clock again: the broker's clock moves
/// on while the computer sleeps or its clock is set, and a wait does not. It bounds how
/// late an expiry is seen, well inside the 250 ms a revoke is held to.
const CLOCK_POLL_MS: u64 = 50;

/// Watches one running command's grant. Dropping it ends the watch and waits for it, so
/// it never reaches a later command.
#[derive(Debug)]
pub(crate) struct ExpiryWatch {
    done: Option<Sender<()>>,
    thread: Option<JoinHandle<()>>,
}

impl ExpiryWatch {
    /// Calls `expired` once `clock` reaches `at_ms`, unless the watch is dropped first.
    pub(crate) fn start(
        clock: Clock,
        at_ms: u64,
        expired: impl FnOnce() + Send + 'static,
    ) -> io::Result<Self> {
        let (done, ended) = mpsc::channel::<()>();
        let thread = std::thread::Builder::new()
            .name("grant-expiry".into())
            .spawn(move || loop {
                let left = at_ms.saturating_sub(clock.now_ms());
                if left == 0 {
                    return expired();
                }
                let wait = Duration::from_millis(left.min(CLOCK_POLL_MS));
                if ended.recv_timeout(wait) != Err(RecvTimeoutError::Timeout) {
                    return;
                }
            })?;
        Ok(Self {
            done: Some(done),
            thread: Some(thread),
        })
    }
}

impl Drop for ExpiryWatch {
    fn drop(&mut self) {
        self.done = None;
        if let Some(thread) = self.thread.take() {
            // A panic in the watch has nothing to hand on.
            let _ = thread.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::Arc;
    use std::time::Instant;

    fn watched(now: &Arc<AtomicU64>, at_ms: u64) -> (ExpiryWatch, Arc<AtomicBool>) {
        let read = Arc::clone(now);
        let clock = Clock::new(move || read.load(Ordering::SeqCst));
        let fired = Arc::new(AtomicBool::new(false));
        let set = Arc::clone(&fired);
        let watch = ExpiryWatch::start(clock, at_ms, move || set.store(true, Ordering::SeqCst));
        (watch.expect("a thread"), fired)
    }

    #[test]
    fn it_fires_when_the_clock_reaches_the_expiry_however_it_got_there() {
        let now = Arc::new(AtomicU64::new(1_000));
        // An hour away: only the clock jumping, as after a sleep, ends it soon.
        let (_watch, fired) = watched(&now, 3_601_000);
        std::thread::sleep(Duration::from_millis(3 * CLOCK_POLL_MS));
        assert!(!fired.load(Ordering::SeqCst));
        now.store(3_601_000, Ordering::SeqCst);
        let until = Instant::now() + Duration::from_secs(5);
        while !fired.load(Ordering::SeqCst) {
            assert!(Instant::now() < until, "never fired");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn a_dropped_watch_never_fires() {
        let now = Arc::new(AtomicU64::new(1_000));
        let (watch, fired) = watched(&now, 2_000);
        drop(watch);
        now.store(9_000, Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(3 * CLOCK_POLL_MS));
        assert!(!fired.load(Ordering::SeqCst));
    }
}
