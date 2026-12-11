//! The two macOS privacy permissions Computer Use needs, read and requested from the broker's
//! own binary. macOS keeps the grant for the process that checks it, so asking from this
//! same binary, started the same way as the broker, asks for the grant the broker uses.
//!
//! [`status`] only reads and never shows anything. The `request_*` functions show the system's
//! own prompt and are called only when the person asked for it.

use objc2_application_services::{
    kAXTrustedCheckOptionPrompt, AXIsProcessTrusted, AXIsProcessTrustedWithOptions,
};
use objc2_core_foundation::{CFBoolean, CFDictionary, CFString};
use objc2_core_graphics::{CGPreflightScreenCaptureAccess, CGRequestScreenCaptureAccess};

/// Whether each permission is on for this binary now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PermissionStatus {
    /// Privacy & Security > Accessibility: sending clicks and keys.
    pub accessibility: bool,
    /// Privacy & Security > Screen & System Audio Recording: seeing the screen.
    pub screen_recording: bool,
}

/// Reads both permissions. Never prompts.
pub fn status() -> PermissionStatus {
    PermissionStatus {
        // SAFETY: a query with no arguments and no precondition; it never prompts.
        accessibility: unsafe { AXIsProcessTrusted() },
        screen_recording: CGPreflightScreenCaptureAccess(),
    }
}

/// Shows macOS's Accessibility prompt, which offers to open the right settings pane, when the
/// permission is off. Returns whether it is on.
pub fn request_accessibility() -> bool {
    // SAFETY: a static the framework defines, read once it is loaded (this crate links it).
    let key: &CFString = unsafe { kAXTrustedCheckOptionPrompt };
    let dict = CFDictionary::<CFString, CFBoolean>::from_slices(&[key], &[CFBoolean::new(true)]);
    // SAFETY: the options dictionary has CFString keys and CFBoolean values, as documented.
    unsafe { AXIsProcessTrustedWithOptions(Some(dict.as_opaque())) }
}

/// Shows macOS's Screen Recording prompt. macOS shows it once per app; later calls only
/// answer. Returns whether it is on for this process.
pub fn request_screen_recording() -> bool {
    CGRequestScreenCaptureAccess()
}
