//! Which control commands are in flight on one installation. A foreground one (pointer,
//! keyboard, clipboard, a window brought forward, a file write) runs alone. Background ones
//! run beside each other, one per element lane, and never beside a foreground one. Observe
//! commands take no place here.

use dewee_device_protocol::{CommandId, FailureCode};
use std::sync::{Arc, Mutex, MutexGuard};

#[derive(Debug, Default)]
struct Holders {
    foreground: Option<CommandId>,
    background: Vec<CommandId>,
}

/// The installation's control slot. A control command holds it from the moment it is taken
/// until its [`ControlTicket`] is dropped, after the effect.
#[derive(Debug, Default)]
pub struct ControlSlot {
    holders: Arc<Mutex<Holders>>,
}

fn lock(holders: &Mutex<Holders>) -> MutexGuard<'_, Holders> {
    // Each change pushes, removes or replaces one whole id, so a panic while the lock was
    // held cannot leave the value half-written.
    holders.lock().unwrap_or_else(|e| e.into_inner())
}

impl ControlSlot {
    /// Takes the slot for foreground control command `command`. Fails with
    /// [`FailureCode::Busy`], which is retryable and means nothing happened, while any
    /// control command is in flight.
    pub fn begin(&self, command: &CommandId) -> Result<ControlTicket, FailureCode> {
        let mut held = lock(&self.holders);
        if held.foreground.is_some() || !held.background.is_empty() {
            return Err(FailureCode::Busy);
        }
        held.foreground = Some(command.clone());
        Ok(self.ticket(command))
    }

    /// Takes a place for background control command `command`, beside other background
    /// ones. [`FailureCode::Busy`] while a foreground control command is in flight, or this
    /// same command is. Which applications may run beside each other, and how many, is the
    /// queue's to decide.
    pub fn begin_background(&self, command: &CommandId) -> Result<ControlTicket, FailureCode> {
        let mut held = lock(&self.holders);
        if held.foreground.is_some() || held.background.contains(command) {
            return Err(FailureCode::Busy);
        }
        held.background.push(command.clone());
        Ok(self.ticket(command))
    }

    fn ticket(&self, command: &CommandId) -> ControlTicket {
        ControlTicket {
            holders: Arc::clone(&self.holders),
            command: command.clone(),
        }
    }

    /// A control command in flight, if any: the foreground one, else a background one.
    pub fn holder(&self) -> Option<CommandId> {
        let held = lock(&self.holders);
        held.foreground
            .clone()
            .or_else(|| held.background.first().cloned())
    }
}

/// Holds a place in the control slot; dropping it frees the place. It may be dropped on
/// another thread than it was taken on.
#[derive(Debug)]
#[must_use = "the slot is freed as soon as the ticket is dropped"]
pub struct ControlTicket {
    holders: Arc<Mutex<Holders>>,
    command: CommandId,
}

impl Drop for ControlTicket {
    fn drop(&mut self) {
        let mut held = lock(&self.holders);
        if held.foreground.as_ref() == Some(&self.command) {
            held.foreground = None;
        } else {
            held.background.retain(|c| *c != self.command);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(s: &str) -> CommandId {
        CommandId::new(s).unwrap()
    }

    #[test]
    fn one_foreground_control_command_at_a_time() {
        let slot = ControlSlot::default();
        let first = slot.begin(&id("c-1")).unwrap();
        assert_eq!(slot.holder(), Some(id("c-1")));
        let busy = slot.begin(&id("c-2")).unwrap_err();
        assert_eq!(busy, FailureCode::Busy);
        assert!(busy.is_retryable());
        drop(first);
        assert_eq!(slot.holder(), None);
        assert!(slot.begin(&id("c-2")).is_ok());
    }

    #[test]
    fn background_commands_run_together_and_never_beside_a_foreground_one() {
        let slot = ControlSlot::default();
        let a = slot.begin_background(&id("a")).unwrap();
        let b = slot.begin_background(&id("b")).unwrap();
        assert_eq!(
            slot.begin_background(&id("a")).unwrap_err(),
            FailureCode::Busy
        );
        assert_eq!(slot.begin(&id("f")).unwrap_err(), FailureCode::Busy);
        drop(a);
        assert_eq!(slot.begin(&id("f")).unwrap_err(), FailureCode::Busy);
        drop(b);
        let foreground = slot.begin(&id("f")).unwrap();
        assert_eq!(
            slot.begin_background(&id("a")).unwrap_err(),
            FailureCode::Busy
        );
        drop(foreground);
        assert_eq!(slot.holder(), None);
    }
}
