//! The Linux desktop provider for the Dewee control session. It is not linked from the
//! desktop host, and it is reached only through `dewee_desktop_control::ControlSession`,
//! behind its enablement, grants, policy and stop lanes.
//!
//! - [`LinuxProvider`] holds every decision: what each action sends, where its input may
//!   land (the command's `FocusConstraint`, read from the OS before every event), what it
//!   needs first and what it must release. It runs over a [`Backend`], so it is tested on
//!   every OS with an in-memory one.
//! - On X11 the provider sees every window, the focus and the stacking order. A window
//!   whose owner cannot be identified is refused under an `app:` or `window:` constraint.
//! - On Wayland it sees neither windows nor focus: input is allowed only on the whole
//!   computer, through the RemoteDesktop portal session the person approved and on the
//!   screens they shared ([`wayland`]), and listing or focusing windows and apps is
//!   `unsupported_environment`. Captures read the shared screens' PipeWire streams
//!   (the `wayland-capture` feature, on by default).
//! - The background element actions work through the accessibility bus (AT-SPI2), on X11,
//!   Wayland and the virtual screen alike, without the focus, the pointer, the keyboard or
//!   the clipboard (`elements`).
//! - Nothing is typed, and no key but Tab and Escape is pressed, while the accessibility bus
//!   shows a password field with the keyboard focus, on X11, Wayland and the virtual screen.
//!   A program that publishes nothing there is typed into; one that publishes a tree and
//!   does not answer is refused.
//! - Input needs the stop hotkey (Ctrl+Alt+Super+Period; on Wayland bound through the
//!   GlobalShortcuts portal, and active there only while the compositor reports a
//!   trigger for it): without it every input action is refused as
//!   `unsupported_environment`, checked before every event; capture and observing still
//!   work.

pub mod accessibility;
#[cfg(target_os = "linux")]
mod atspi;
mod backend;
mod elements;
mod focused;
#[cfg(target_os = "linux")]
mod identity;
mod ids;
pub mod image;
mod keys;
mod names;
pub mod pipewire_version;
mod provider;

pub mod wayland;
#[cfg(target_os = "linux")]
pub mod x11;

pub use backend::{
    Backend, CaptureRequest, CaptureSource, ElementBackend, GrabOwner, Hit, InputEvent,
    KeyboardFocus, Keysym, MouseButton, OsRect, SessionKind, StackedWindow,
};
pub use backend::{DesktopFacts, FocusBus, FocusedApp};
pub use dewee_provider_shared::OwnProcesses;
pub use elements::ModalWindows;
pub use ids::{
    boot_tag, linux_app_id, process_start_ticks, same_host, window_id, window_owner, window_xid,
    ProcessKey,
};
pub use names::{DesktopEntry, RunningApp};
pub use provider::{LinuxProvider, PROVIDER_NAME};

/// The provider over the X11 backend.
#[cfg(target_os = "linux")]
pub type X11Provider = LinuxProvider<x11::X11System>;
