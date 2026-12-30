//! Keeping the computer awake while an agent holds access (ADR 0007): the person's choice
//! for one session of access, never kept on disk, off until they turn it on, and never
//! longer than the time they chose. It only holds back the system's own idle sleep, screen
//! blanking and auto-lock. A manual lock still locks, and ends it.
//!
//! The supervisor decides when to hold; `power` does it for each system.

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use super::consent::Locale;

/// The times the person may choose, in minutes.
pub const CHOICES_MIN: [u32; 4] = [30, 60, 120, 240];

/// A future the supervisor can run on its own task.
pub type Pending<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;

/// The system would not keep the computer awake.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Refused;

/// A hold on the system's idle sleep and auto-lock, released when dropped.
pub struct Hold(Option<Box<dyn FnOnce() + Send>>);

impl Hold {
    // Systems this app cannot keep awake take no hold, so only the tests make one there.
    #[cfg_attr(
        not(any(target_os = "linux", target_os = "macos", windows)),
        allow(dead_code)
    )]
    pub fn new(release: impl FnOnce() + Send + 'static) -> Self {
        Self(Some(Box::new(release)))
    }
}

impl Drop for Hold {
    fn drop(&mut self) {
        if let Some(release) = self.0.take() {
            release();
        }
    }
}

/// What the system offers.
pub trait Power: Send + Sync {
    /// Keeps the computer and its screen from idling into sleep or lock until the hold is
    /// dropped. `reason` is what the system may show, and `limit` the longest it may last,
    /// which the system enforces too where it can.
    fn hold(&self, reason: &'static str, limit: Duration) -> Pending<Result<Hold, Refused>>;
    /// Whether the screen is locked now; none when the system does not say, and then
    /// nothing is held, since a lock could not be noticed.
    fn locked(&self) -> Pending<Option<bool>>;
}

/// What the system may show for the hold.
pub fn reason(locale: Locale) -> &'static str {
    match locale {
        Locale::En => "An agent is working on this computer",
        Locale::Vi => "Một agent đang làm việc trên máy này",
    }
}
