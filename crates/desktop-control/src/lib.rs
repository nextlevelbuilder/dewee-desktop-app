//! PROPOSAL: provider-neutral desktop control for the Dewee Device Broker (#18, ADR 0007).
//!
//! - [`DesktopAction`]: the action table of the parity list (capture, pointer, keyboard,
//!   apps and windows, clipboard, wait), parsed and bounded before anything else sees it.
//! - [`DesktopProvider`]: what an OS provider implements, on public, consented OS APIs.
//! - [`ControlSession`]: the only path from a command to a provider. It applies
//!   enablement (a beta against a non-production issuer, the `computer_use` server switch,
//!   and on-device consent), local policy, takeover, the provider's preflight, and the
//!   stop lanes and grant recheck immediately before every effect.
//!
//! This crate contains no OS code. Providers live in their own crates and are reachable
//! only through [`ControlSession`]. With the `fake` feature (and in tests), [`FakeProvider`]
//! is an in-memory provider that never touches a real display or input device.

mod action;
mod provider;
mod session;

#[cfg(any(test, feature = "fake"))]
mod fake;

pub use action::{
    combine_risk, ActionError, AppId, Button, CaptureScope, DesktopAction, DisplayId, Key,
    KeyCombo, Modifier, NamedKey, Point, Rect, WindowId, MAX_COORD, MAX_KEYS, MAX_REF_LEN,
    MAX_SCROLL, MAX_TEXT_CHARS, MAX_WAIT_MS,
};
#[cfg(any(test, feature = "fake"))]
pub use fake::{FakeProvider, Held};
pub use provider::{
    ActionOutput, AppInfo, DesktopProvider, DisplayInfo, Frame, Permission, ProviderError,
    ProviderInfo, TakeoverSupport, WindowInfo,
};
pub use session::{ControlSession, Enablement, Lanes, Request, RunError};

#[cfg(test)]
mod session_tests;
