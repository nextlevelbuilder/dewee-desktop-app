//! Element lanes: threads that each run one background element command at a time over a
//! provider of their own, while the broker's thread keeps the store, the journal and the
//! stop control. A command on a slow or hung application then holds back only its own lane.
//!
//! A lane asks the broker's thread before the effect and tells it the result afterwards.
//! Both travel in the broker's event queue, so a stop, a revoke or a cancellation that
//! came before the question is handled before it is answered. Stops, pauses and revocations
//! also reach a lane at once, through its provider's interrupt lane and the stop lanes it
//! checks immediately before the effect (see [`ElementJob::still_allowed`]).

use crate::broker::{LaneCommand, StopSwitch};
use crate::host::Event;
use dewee_desktop_control::{
    DesktopProvider, ElementJob, ElementLaneFactory, ElementLanes, ElementOutcome, RunError,
    MAX_ELEMENT_LANES,
};
use dewee_device_broker::{QueueTicket, TargetState};
use dewee_device_protocol::{CommandId, FailureCode};
use std::io;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// How often a lane waiting for the broker's answer looks whether it still may go on.
const GATE_POLL: Duration = Duration::from_millis(20);

/// What a lane asks of the broker's thread, or tells it.
#[derive(Debug)]
pub enum LaneNote {
    /// The lane is about to act: may it?
    Gate {
        /// The lane, counted from 0.
        lane: usize,
        /// The command's target as the lane's provider resolves it.
        target: TargetState,
        /// Where the answer goes.
        reply: SyncSender<Result<(), RunError>>,
    },
    /// The lane's command ended.
    Done {
        /// The lane, counted from 0.
        lane: usize,
        /// What its provider work returned.
        outcome: Result<ElementOutcome, RunError>,
    },
}

/// The command a lane is running.
#[derive(Debug)]
pub(crate) struct Running {
    /// What the broker keeps of it.
    pub(crate) command: LaneCommand,
    /// What the lane runs.
    pub(crate) job: Arc<ElementJob>,
    /// Its application's lock.
    pub(crate) ticket: QueueTicket,
    /// The socket session it came on.
    pub(crate) session: u64,
}

#[derive(Debug)]
struct Lane {
    jobs: Option<Sender<Arc<ElementJob>>>,
    /// Disconnects once the lane's thread has ended.
    ended: Receiver<()>,
    thread: Option<JoinHandle<()>>,
    running: Option<Running>,
}

/// The element lanes of one broker.
#[derive(Debug)]
pub(crate) struct LanePool {
    lanes: Vec<Lane>,
    closing: Arc<AtomicBool>,
}

impl LanePool {
    /// Starts the lanes `offered`, at least one and at most [`MAX_ELEMENT_LANES`], which
    /// ask and answer through `events`. Each makes its provider for its first command.
    pub(crate) fn start(
        offered: ElementLanes,
        events: &Sender<Event>,
        switch: &StopSwitch,
    ) -> io::Result<Self> {
        let closing = Arc::new(AtomicBool::new(false));
        let lanes = (0..offered.count.clamp(1, MAX_ELEMENT_LANES))
            .map(|lane| {
                let (jobs, queue) = mpsc::channel();
                let (running, ended) = mpsc::channel::<()>();
                let worker = Worker {
                    lane,
                    factory: Arc::clone(&offered.factory),
                    switch: switch.clone(),
                    events: events.clone(),
                    closing: Arc::clone(&closing),
                };
                let thread = std::thread::Builder::new()
                    .name(format!("element-lane-{lane}"))
                    .spawn(move || {
                        worker.run(queue);
                        drop(running);
                    })?;
                Ok(Lane {
                    jobs: Some(jobs),
                    ended,
                    thread: Some(thread),
                    running: None,
                })
            })
            .collect::<io::Result<_>>()?;
        Ok(Self { lanes, closing })
    }

    /// How many lanes there are.
    pub(crate) fn len(&self) -> usize {
        self.lanes.len()
    }

    /// True while any lane runs a command.
    pub(crate) fn busy(&self) -> bool {
        self.lanes.iter().any(|l| l.running.is_some())
    }

    /// A lane with no command.
    pub(crate) fn free(&self) -> Option<usize> {
        self.lanes.iter().position(|l| l.running.is_none())
    }

    /// The command `id` came again, on the socket session `session`. When a lane runs it,
    /// it goes on as it is and its result is sent there: true then. On a new socket it has
    /// already been cut short, as the old one ended.
    pub(crate) fn answer_on(&mut self, id: &CommandId, session: u64) -> bool {
        let running = self
            .lanes
            .iter_mut()
            .filter_map(|l| l.running.as_mut())
            .find(|r| &r.command.command().command_id == id);
        running.map(|r| r.session = session).is_some()
    }

    /// Hands `running` to the free lane `lane`. Gives it back when that lane's thread is
    /// gone.
    pub(crate) fn give(&mut self, lane: usize, running: Running) -> Result<(), Box<Running>> {
        let Some(slot) = self.lanes.get_mut(lane) else {
            return Err(Box::new(running));
        };
        let job = Arc::clone(&running.job);
        if !slot.jobs.as_ref().is_some_and(|j| j.send(job).is_ok()) {
            return Err(Box::new(running));
        }
        slot.running = Some(running);
        Ok(())
    }

    /// The command lane `lane` runs.
    pub(crate) fn running(&self, lane: usize) -> Option<&Running> {
        self.lanes.get(lane)?.running.as_ref()
    }

    /// Takes the command lane `lane` ran, leaving the lane free.
    pub(crate) fn take(&mut self, lane: usize) -> Option<Running> {
        self.lanes.get_mut(lane)?.running.take()
    }

    /// Ends the lanes, each once its command has, waiting at most `within` for all of
    /// them. A lane still in a call into an application after that is left to end with the
    /// process.
    pub(crate) fn close(&mut self, within: Duration) {
        self.closing.store(true, Ordering::SeqCst);
        for lane in &mut self.lanes {
            lane.jobs = None;
        }
        let until = Instant::now() + within;
        for lane in &mut self.lanes {
            let left = until.saturating_duration_since(Instant::now());
            if lane.ended.recv_timeout(left) == Err(RecvTimeoutError::Disconnected) {
                if let Some(thread) = lane.thread.take() {
                    let _ = thread.join();
                }
            } else {
                eprintln!("dewee-device-broker: an element lane did not end in time");
            }
        }
    }
}

/// What one lane's thread works with.
struct Worker {
    lane: usize,
    factory: Arc<ElementLaneFactory>,
    switch: StopSwitch,
    events: Sender<Event>,
    closing: Arc<AtomicBool>,
}

impl Worker {
    fn run(self, jobs: Receiver<Arc<ElementJob>>) {
        let mut provider: Option<Box<dyn DesktopProvider>> = None;
        for job in jobs {
            let control = job.is_control();
            // Set once the broker allowed the effect: what fails after that may have acted.
            let mut allowed = false;
            let outcome = catch_unwind(AssertUnwindSafe(|| {
                let provider = match &mut provider {
                    Some(provider) => provider,
                    none => none.insert(
                        (self.factory)(self.switch.lane_interrupt(self.lane))
                            .map_err(|e| RunError::Refused(e.code()))?,
                    ),
                };
                let outcome = job.run(provider.as_mut(), &mut |target| {
                    self.ask(&job, target)?;
                    allowed = true;
                    Ok(())
                });
                if matches!(
                    outcome,
                    Err(RunError::OutcomeUnknown
                        | RunError::Refused(
                            FailureCode::Stopped | FailureCode::Paused | FailureCode::TakenOver
                        ))
                ) {
                    provider.release_all();
                }
                outcome
            }));
            let outcome = outcome.unwrap_or_else(|_| {
                // A provider that panicked is not used again.
                provider = None;
                Err(if allowed && control {
                    RunError::OutcomeUnknown
                } else {
                    RunError::Refused(FailureCode::ProviderFailed)
                })
            });
            // Before the broker hears the command ended: the job holds its place in the
            // control slot, which the broker's thread gives up with its own copy.
            drop(job);
            let done = LaneNote::Done {
                lane: self.lane,
                outcome,
            };
            if self.events.send(Event::Lane(done)).is_err() {
                break;
            }
        }
        if let Some(provider) = &mut provider {
            provider.release_all();
        }
    }

    /// Asks the broker's thread whether `job` may act on `target`, waiting no longer than
    /// the command may still run.
    fn ask(&self, job: &ElementJob, target: TargetState) -> Result<(), RunError> {
        let (reply, answer) = mpsc::sync_channel(1);
        let gate = LaneNote::Gate {
            lane: self.lane,
            target,
            reply,
        };
        let gone = RunError::Refused(FailureCode::Stopped);
        self.events.send(Event::Lane(gate)).map_err(|_| gone)?;
        loop {
            match answer.recv_timeout(GATE_POLL) {
                Ok(answer) => return answer,
                Err(RecvTimeoutError::Disconnected) => return Err(gone),
                Err(RecvTimeoutError::Timeout) => {
                    job.still_allowed()?;
                    if self.closing.load(Ordering::SeqCst) {
                        return Err(gone);
                    }
                }
            }
        }
    }
}
