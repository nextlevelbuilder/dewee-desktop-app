//! The Windows desktop provider for the Dewee control session: GDI and `PrintWindow`
//! captures, `SendInput` mouse and keyboard, window listing and focus, the clipboard,
//! low-level hooks for the person's input and a `RegisterHotKey` stop hotkey. The device
//! broker links it on Windows, and it is reached only through
//! `dewee_desktop_control::ControlSession`, behind its enablement, grants, policy and stop
//! lanes.
//!
//! - Background element actions work on the classic Win32 controls of one application
//!   read through UI Automation, without the foreground, the pointer, the keyboard or the
//!   clipboard. Nothing else is offered to them.
//! - [`WinProvider`] holds every decision: what each action sends, where its input may
//!   land, what is refused (lock screen, secure desktop, permission prompts, elevated
//!   windows, password fields, Dewee Desktop's own windows) and what it must release. It
//!   runs over a [`Backend`], so it is tested on every OS with an in-memory one.
//! - On Windows, `win::System` is the real backend and `win::StopHotkey` the global stop
//!   hotkey. Only the `win` module calls the OS, and only it may use `unsafe`: every block
//!   has a `// SAFETY:` comment and the module exposes safe functions only.
//!
//! The provider never prompts and never drives a UAC or credential prompt, the lock screen
//! or a password field: it refuses with the contract's codes instead. It never runs a
//! process that would need elevation.
//!
//! Limits of this first version:
//!
//! - Windows has no way to post input to one process, so input goes to whatever has focus
//!   or lies under the pointer. A window that takes the focus between the check and the
//!   event receives that event; the check before the next one stops the action.
//! - The password check asks UI Automation and the classic edit style. An app that draws
//!   its own password box and reports it to neither is not recognised.
//! - An app's id is its executable's file name, so two programs with the same file name
//!   share it.
//! - A broker that is killed outright cannot release what it holds. Its guard, a small
//!   process of its own that is told what is held, releases it then. Where the guard is
//!   killed with it ("end process tree"), the key or button stays down until it is pressed
//!   and released again.

mod backend;
mod guard;
mod image;
mod keys;
mod program;
mod provider;
mod state;
mod synth;

#[cfg(windows)]
pub mod win;

pub use backend::{
    Backend, CaptureRequest, Control, ControlDetails, Desktop, HeldInput, InputEvent, MouseButton,
    PersonRecent, Press, Target, Toggled, MAX_CONTROLS, MAX_UNICODE_UNITS,
};
pub use dewee_provider_shared::{CaptureSource, OsRect, OwnProcesses};
pub use guard::{held, releases_at_end, snapshot};
pub use image::Rgb;
pub use program::may_start;
pub use provider::{WinProvider, PROVIDER_NAME};
pub use state::{desktop_state, hook_behind, parse_window_id, webview_host, window_id};
pub use synth::{absolute, synthesize, Synthetic};

/// The provider over the real Windows backend.
#[cfg(windows)]
pub type SystemProvider = WinProvider<win::System>;

pub(crate) struct Slow(pub std::time::Instant, pub &'static str);
impl Drop for Slow {
    fn drop(&mut self) {
        if self.0.elapsed() > std::time::Duration::from_millis(300) {
            eprintln!("diag: provider {} took {:?}", self.1, self.0.elapsed());
        }
    }
}
