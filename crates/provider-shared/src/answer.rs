//! Read-only questions to the OS that the caller can stop waiting for.
//!
//! An Accessibility question is answered when the application in front gets to it, and the
//! call cannot be cancelled. On a busy computer that takes hundreds of milliseconds, which a
//! stop must not wait for, so the question is put on a thread of its own and left there.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::time::Duration;

/// How often a waiting caller looks whether to stop waiting.
const LOOK_EVERY: Duration = Duration::from_millis(1);

/// A question was left unanswered: the caller stopped waiting, or asking it failed. Nothing
/// may be decided from it, and what depended on it does not happen.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unanswered;

type Question = Box<dyn FnOnce() + Send>;

/// Asks questions that have no effect, one at a time, on a helper thread.
#[derive(Debug, Default)]
pub struct Asker {
    helper: Option<Sender<Question>>,
}

impl Asker {
    /// The answer to `question`, or [`Unanswered`] once `give_up` says so. A question given
    /// up on is left to finish by itself and its answer is dropped, so it must only read:
    /// it is told (through its argument) so that it can leave out what it had still to ask.
    /// Without a thread to ask on, it is asked here and waited for.
    pub fn ask<T: Send + 'static>(
        &mut self,
        question: impl FnOnce(&AtomicBool) -> T + Send + 'static,
        give_up: &dyn Fn() -> bool,
    ) -> Result<T, Unanswered> {
        if give_up() {
            return Err(Unanswered);
        }
        let left = Arc::new(AtomicBool::new(false));
        if self.helper.is_none() {
            self.helper = helper();
        }
        let Some(helper) = &self.helper else {
            return Ok(question(&left));
        };
        let (answer, answered) = mpsc::sync_channel(1);
        let flag = Arc::clone(&left);
        let job: Question = Box::new(move || {
            let _ = answer.send(question(&flag));
        });
        if helper.send(job).is_err() {
            self.helper = None;
            return Err(Unanswered);
        }
        loop {
            match answered.recv_timeout(LOOK_EVERY) {
                Ok(answer) => return Ok(answer),
                Err(RecvTimeoutError::Timeout) if !give_up() => {}
                Err(_) => {
                    left.store(true, Ordering::SeqCst);
                    // It may be busy for long: the next question gets a thread of its own.
                    self.helper = None;
                    return Err(Unanswered);
                }
            }
        }
    }
}

/// A thread that asks what it is sent, until its sender is dropped.
fn helper() -> Option<Sender<Question>> {
    let (tx, rx) = mpsc::channel::<Question>();
    std::thread::Builder::new()
        .name("dewee-asker".into())
        .spawn(move || rx.into_iter().for_each(|question| question()))
        .ok()
        .map(|_| tx)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::time::Instant;

    const NEVER: &dyn Fn() -> bool = &|| false;

    #[test]
    fn an_answer_is_returned_and_questions_share_one_thread() {
        let mut asker = Asker::default();
        let first = asker.ask(|_| std::thread::current().id(), NEVER).unwrap();
        let second = asker.ask(|_| std::thread::current().id(), NEVER).unwrap();
        assert_eq!(first, second);
        assert_ne!(first, std::thread::current().id());
    }

    #[test]
    fn giving_up_does_not_wait_for_the_question_and_the_next_one_is_answered() {
        let mut asker = Asker::default();
        let (release, held) = mpsc::channel::<()>();
        let (report, told) = mpsc::channel();
        let asked = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&asked);
        let from = Instant::now();
        let r = asker.ask(
            move |left| {
                seen.fetch_add(1, Ordering::SeqCst);
                let _ = held.recv();
                let _ = report.send(left.load(Ordering::SeqCst));
            },
            &move || asked.load(Ordering::SeqCst) == 1,
        );
        assert_eq!(r, Err(Unanswered));
        assert!(from.elapsed() < Duration::from_secs(5));
        // The first question still holds its thread; another is answered meanwhile.
        assert_eq!(asker.ask(|_| 7, NEVER), Ok(7));
        release.send(()).unwrap();
        // It was told that nobody waits for it.
        assert_eq!(told.recv_timeout(Duration::from_secs(5)), Ok(true));
    }

    #[test]
    fn nothing_is_asked_once_there_is_nothing_to_wait_for() {
        let mut asker = Asker::default();
        let r = asker.ask(|_| panic!("asked"), &|| true);
        assert_eq!(r, Err::<(), _>(Unanswered));
    }

    #[test]
    fn a_question_that_fails_is_unanswered_and_the_next_one_is_answered() {
        let mut asker = Asker::default();
        let r = asker.ask(|_| panic!("the question failed"), NEVER);
        assert_eq!(r, Err::<(), _>(Unanswered));
        assert_eq!(asker.ask(|_| 7, NEVER), Ok(7));
    }
}
