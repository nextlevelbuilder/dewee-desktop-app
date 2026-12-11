//! At most one control command in flight per installation; observe commands may overlap.

use dewee_device_protocol::{CommandId, FailureCode};
use std::sync::{Mutex, MutexGuard};

/// The installation's single control slot. A control command holds it from the moment it
/// is taken until its [`ControlTicket`] is dropped, after the effect.
#[derive(Debug, Default)]
pub struct ControlSlot {
    holder: Mutex<Option<CommandId>>,
}

impl ControlSlot {
    fn lock(&self) -> MutexGuard<'_, Option<CommandId>> {
        // The guarded value is only ever replaced whole, so a panic while it was held
        // cannot leave it half-written.
        self.holder.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Takes the slot for control command `command`. Fails with [`FailureCode::Busy`],
    /// which is retryable and means nothing happened, while another control command holds
    /// it.
    pub fn begin(&self, command: &CommandId) -> Result<ControlTicket<'_>, FailureCode> {
        let mut holder = self.lock();
        if holder.is_some() {
            return Err(FailureCode::Busy);
        }
        *holder = Some(command.clone());
        Ok(ControlTicket { slot: self })
    }

    /// The control command in flight, if any.
    pub fn holder(&self) -> Option<CommandId> {
        self.lock().clone()
    }
}

/// Holds the control slot; dropping it frees the slot.
#[derive(Debug)]
#[must_use = "the slot is freed as soon as the ticket is dropped"]
pub struct ControlTicket<'a> {
    slot: &'a ControlSlot,
}

impl Drop for ControlTicket<'_> {
    fn drop(&mut self) {
        *self.slot.lock() = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(s: &str) -> CommandId {
        CommandId::new(s).unwrap()
    }

    #[test]
    fn one_control_command_at_a_time() {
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
}
