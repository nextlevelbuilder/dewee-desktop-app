//! What the WebView is shown of Computer Use. Display state only: no key, token, URL or
//! request id, and nothing it sends back can grant anything.

use serde::Serialize;

use super::wire::{ActiveGrant, Relay};

/// Why Computer Use cannot run on this device now. Each is shown as unavailable while the
/// rest of the app keeps working.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Unavailable {
    /// This build keeps no sign-in, so it cannot enrol a device.
    NotInThisBuild,
    /// This operating system has no Computer Use (Windows today).
    UnsupportedPlatform,
    /// macOS is older than 12.3.
    MacosTooOld,
    /// The broker is not part of this build.
    Missing,
    /// The broker could not be started.
    CouldNotStart,
    /// The broker ended before it was ready: the system refused to load it (on Linux, a
    /// glibc older than 2.39), or it crashed.
    EndedEarly,
    /// The broker did not say it was ready in time.
    NoAnswer,
    /// The broker says this build does not offer Computer Use.
    CapabilityOff,
    /// The desktop could not be reached: screen recording or input is not available (on
    /// Linux, a desktop portal or PipeWire 1.0 is missing; on macOS, a permission). Shown
    /// as the broker's `provider_unavailable`.
    #[serde(rename = "provider-unavailable")]
    NoDesktopAccess,
    /// The broker failed in another way before it was ready.
    Failed,
    /// The broker kept ending while it ran, so the host stopped restarting it.
    KeptEnding,
}

/// Why the device is not connected to the Gateway while the broker runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum NotConnected {
    /// The Gateway has no public URL configured, so the ticket named no socket.
    NoSocketConfigured,
    /// The ticket named a socket that is not secure.
    InsecureSocket,
    /// This install key is enrolled elsewhere, or the installation limit was reached.
    EnrolmentRefused,
    /// The secure store could not give the install key.
    SecureStore,
    /// The sign-in does not include Computer Use: sign in again to use it.
    SignInAgain,
    /// The server could not be reached, or refused for now; the host tries again.
    ServerUnavailable,
}

/// The server's Computer Use switch for the open workspace.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ServerSwitch {
    /// Not read yet, or no workspace is open.
    Unknown,
    On,
    Off,
}

/// Where the broker stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Status {
    /// Not running: a switch is off.
    Off,
    /// Starting, or waiting to start again after it ended.
    Starting,
    /// Ready.
    Running,
    /// Cannot run; `unavailable` says why.
    Unavailable,
}

/// The last command that ran.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastActivity {
    pub action: String,
    pub at_ms: u64,
}

/// The whole view, sent on every change.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseView {
    pub opt_in: bool,
    pub server_switch: ServerSwitch,
    pub status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<Unavailable>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relay: Option<Relay>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not_connected: Option<NotConnected>,
    pub stopped: bool,
    pub paused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_grant: Option<ActiveGrant>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_activity: Option<LastActivity>,
}

impl ComputerUseView {
    pub fn off(opt_in: bool) -> Self {
        Self {
            opt_in,
            server_switch: ServerSwitch::Unknown,
            status: Status::Off,
            unavailable: None,
            relay: None,
            not_connected: None,
            stopped: false,
            paused: false,
            active_grant: None,
            last_activity: None,
        }
    }

    /// Clears everything a running broker reported.
    pub fn clear_broker(&mut self) {
        self.relay = None;
        self.not_connected = None;
        self.stopped = false;
        self.paused = false;
        self.active_grant = None;
        self.last_activity = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_webview_sees_display_state_only() {
        let mut view = ComputerUseView::off(true);
        view.status = Status::Unavailable;
        view.unavailable = Some(Unavailable::MacosTooOld);
        assert_eq!(
            serde_json::to_value(&view).unwrap(),
            json!({ "optIn": true, "serverSwitch": "unknown", "status": "unavailable",
                "unavailable": "macos-too-old", "stopped": false, "paused": false })
        );
    }
}
