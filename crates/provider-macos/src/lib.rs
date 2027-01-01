//! The macOS desktop provider for the Dewee control session: ScreenCaptureKit captures,
//! CGEvent input from a private event source, AX window focus, NSPasteboard and
//! NSWorkspace. It is not linked from the desktop host, and it is reached only through
//! `dewee_desktop_control::ControlSession`, behind its enablement, grants, policy and stop
//! lanes.
//!
//! - [`MacProvider`] holds every decision: which permission an action needs, what each
//!   action sends, where its input may land (the command's `FocusConstraint`, checked
//!   before every event), and what it must release. It runs over a [`Backend`], so it is
//!   tested on every OS with an in-memory one.
//! - Background element actions read and drive the accessibility elements of one
//!   application (`AXUIElement`) without activating it, moving the pointer, sending a key or
//!   touching the clipboard. A handle names one accessibility object; a secure field's value
//!   is never read; an element behind a sheet or modal window is not acted on; and an
//!   element whose `AXPress` would open a menu, switch space or open another application is
//!   not offered for pressing. Limits: only windows `windows.list` reports (not minimised,
//!   hidden, on another space, or a modal panel above the normal level), and only the tree an
//!   application publishes without being told an assistive technology is active.
//! - On macOS, `mac::System` is the real backend and `mac::StopHotkey` the global stop
//!   hotkey. Only that module calls the OS, and only it may use `unsafe`: every block has a
//!   `// SAFETY:` comment and the module exposes safe functions only.
//!
//! The provider never prompts for a permission and never drives a permission prompt, the
//! lock screen or secure input: it refuses with the contract's codes instead.
//!
//! The host runs the control session, and so this provider, on a thread other than the
//! main thread: the main thread runs the app's event loop, which delivers the stop hotkey.
//! Input and waits on the main thread are refused.
//!
//! Limits of this first version: `windows.list` reports on-screen windows only (minimised
//! ones are left out), and a capture that ScreenCaptureKit fails or does not answer within
//! 10 seconds is `target_unavailable`, never an unknown outcome, as capture has no effect.

mod ax;
mod backend;
mod keys;
mod provider;

#[cfg(target_os = "macos")]
pub mod mac;

pub use ax::{part_of, AxFault, AxInfo, AxNode, AxTree, AxValue, OsRelease, ScreenWindow};
pub use backend::{
    Backend, CaptureRequest, CaptureSource, ElementBackend, Flags, Focused, InputEvent,
    KeyboardFocus, MouseButton, OsRect, StackedWindow, Unanswered, MAX_UNICODE_UNITS,
};
pub use dewee_provider_shared::OwnProcesses;
pub use provider::{
    app_id, is_unbundled, pick_window, unbundled_app_id, CutShort, MacProvider, WindowMatch,
    PROVIDER_NAME,
};

/// The provider over the real macOS backend.
#[cfg(target_os = "macos")]
pub type SystemProvider = MacProvider<mac::System>;
