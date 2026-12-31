//! What the WebView is shown of Computer Use. Display state only: no key, token, URL or
//! request id, and nothing it sends back can grant anything.

use serde::Serialize;

use super::wire::{ActiveGrant, LiveGrant, Relay};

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
    /// The broker ended before it was ready: the system refused to load it, or it crashed.
    EndedEarly,
    /// The broker did not say it was ready in time.
    NoAnswer,
    /// The broker says this build does not offer Computer Use.
    CapabilityOff,
    /// The desktop could not be reached: screen recording or input is not available (on
    /// Linux, PipeWire older than 1.0 or no desktop portal; on macOS, a permission). Shown
    /// as the broker's `provider_unavailable`.
    #[serde(rename = "provider-unavailable")]
    NoDesktopAccess,
    /// The broker failed in another way before it was ready.
    Failed,
    /// The broker kept ending while it ran, so the host stopped restarting it.
    KeptEnding,
    /// The broker refused the Gateway address the server named, so it is not started again
    /// until the person tries again.
    GatewayAddressRefused,
    /// The virtual screen's X server or bus is not installed or did not start.
    VirtualDisplayMissing,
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
    /// The server refused this device's request for good (it is not tried again until
    /// Computer Use is turned off and on, or the workspace changes).
    ServerRefused,
}

/// An approval the person gave that did not take effect, as the broker reports it. Shown in
/// the host's own words until the person dismisses it or the next consent prompt shows.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum GrantFailed {
    /// The Gateway did not create the grant the person approved (`grant_not_created`): the
    /// agent has to ask again.
    NotCreated,
    /// The grant this device holds is behind the Gateway's (`lease_behind`): access has to
    /// be approved again.
    ApproveAgain,
}

impl GrantFailed {
    /// The broker's code, or none for a code this host does not know.
    pub fn from_code(code: &str) -> Option<Self> {
        match code {
            "grant_not_created" => Some(Self::NotCreated),
            "lease_behind" => Some(Self::ApproveAgain),
            _ => None,
        }
    }
}

/// The system, for the words that differ between them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Platform {
    Macos,
    Linux,
    Windows,
    Other,
}

/// The server's Computer Use switch for the open workspace.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ServerSwitch {
    /// Not read yet, or no workspace is open.
    Unknown,
    /// Reads have failed for a while, so Computer Use cannot be confirmed on and is stopped
    /// until a read answers again.
    Unconfirmed,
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

/// What is wrong with the access indicator while an agent holds access; none when it is on
/// screen with nothing over it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum IndicatorNotice {
    /// It is shown, but this system does not say whether another window is over it.
    MayBeCovered,
    /// It is not on screen, so no agent can do anything.
    NotShown,
}

/// Who paused Computer Use.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum PausedBy {
    Person,
    /// The person used the mouse or keyboard while the agent had it.
    Takeover,
}

/// The person's choice to keep the computer awake while an agent works.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepAwake {
    /// Unix milliseconds: it ends then at the latest.
    pub until_ms: u64,
    /// The system is being held awake now, which is only while an agent holds access.
    pub holding: bool,
}

/// Why keeping awake ended without the person asking. Its own end with the agent's access,
/// a stop or Computer Use turning off says nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum KeepAwakeEnded {
    /// The time the person chose ran out.
    Expired,
    /// The screen was locked.
    Locked,
    /// This system would not keep the computer awake, or does not say when it is locked.
    Unavailable,
}

/// The virtual screen: a second desktop on this computer (Linux) that agents can be granted
/// without reaching the person's own.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VirtualScreen {
    /// The person turned it on, on this device. Off unless they did.
    pub opt_in: bool,
    pub status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<Unavailable>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not_connected: Option<NotConnected>,
    pub stopped: bool,
    pub paused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_grant: Option<ActiveGrant>,
    /// Every live grant, so the person can end one of them.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub grants: Vec<LiveGrant>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_activity: Option<LastActivity>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant_failed: Option<GrantFailed>,
    /// What is wrong with the indicator for its access, which holds its agent too.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub indicator: Option<IndicatorNotice>,
}

impl VirtualScreen {
    /// What the virtual screen's supervisor shows, as part of the whole view.
    pub fn of(view: &ComputerUseView) -> Self {
        Self {
            opt_in: view.opt_in,
            status: view.status,
            unavailable: view.unavailable,
            not_connected: view.not_connected,
            stopped: view.stopped,
            paused: view.paused,
            active_grant: view.active_grant.clone(),
            grants: view.grants.clone(),
            last_activity: view.last_activity.clone(),
            grant_failed: view.grant_failed,
            indicator: view.indicator,
        }
    }
}

/// The whole view, sent on every change.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseView {
    pub platform: Platform,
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
    /// Who paused it, when the broker knows.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paused_by: Option<PausedBy>,
    /// The server's certificate did not match its pins, so the device is not connected.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub certificate_refused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_grant: Option<ActiveGrant>,
    /// Every live grant, so the person can end one of them.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub grants: Vec<LiveGrant>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_activity: Option<LastActivity>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant_failed: Option<GrantFailed>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub indicator: Option<IndicatorNotice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keep_awake: Option<KeepAwake>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keep_awake_ended: Option<KeepAwakeEnded>,
    /// The person removed this computer in the app, which turned the opt-in off.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub removed_here: bool,
    /// Only where this system can have one (Linux).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub virtual_screen: Option<VirtualScreen>,
}

impl ComputerUseView {
    pub fn off(platform: Platform, opt_in: bool) -> Self {
        Self {
            platform,
            opt_in,
            server_switch: ServerSwitch::Unknown,
            status: Status::Off,
            unavailable: None,
            relay: None,
            not_connected: None,
            stopped: false,
            paused: false,
            paused_by: None,
            certificate_refused: false,
            active_grant: None,
            grants: Vec::new(),
            last_activity: None,
            grant_failed: None,
            indicator: None,
            keep_awake: None,
            keep_awake_ended: None,
            removed_here: false,
            virtual_screen: None,
        }
    }

    /// Clears everything a running broker reported.
    pub fn clear_broker(&mut self) {
        self.relay = None;
        self.not_connected = None;
        self.stopped = false;
        self.paused = false;
        self.paused_by = None;
        self.certificate_refused = false;
        self.active_grant = None;
        self.grants.clear();
        self.last_activity = None;
        self.grant_failed = None;
        self.indicator = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_webview_sees_display_state_only() {
        let mut view = ComputerUseView::off(Platform::Macos, true);
        view.status = Status::Unavailable;
        view.unavailable = Some(Unavailable::MacosTooOld);
        assert_eq!(
            serde_json::to_value(&view).unwrap(),
            json!({ "platform": "macos", "optIn": true, "serverSwitch": "unknown", "status": "unavailable",
                "unavailable": "macos-too-old", "stopped": false, "paused": false })
        );
    }

    #[test]
    fn reads_only_the_grant_failure_codes_of_the_contract() {
        assert_eq!(
            GrantFailed::from_code("grant_not_created"),
            Some(GrantFailed::NotCreated)
        );
        assert_eq!(
            GrantFailed::from_code("lease_behind"),
            Some(GrantFailed::ApproveAgain)
        );
        assert_eq!(GrantFailed::from_code("lease_ahead"), None);
        assert_eq!(GrantFailed::from_code(""), None);
        let mut view = ComputerUseView::off(Platform::Linux, true);
        view.grant_failed = Some(GrantFailed::ApproveAgain);
        assert_eq!(
            serde_json::to_value(&view).unwrap()["grantFailed"],
            "approve-again"
        );
        view.indicator = Some(IndicatorNotice::NotShown);
        assert_eq!(
            serde_json::to_value(&view).unwrap()["indicator"],
            "not-shown"
        );
        view.clear_broker();
        assert_eq!((view.grant_failed, view.indicator), (None, None));
    }

    #[test]
    fn names_keep_awake_and_a_removal_for_the_webview() {
        let mut view = ComputerUseView::off(Platform::Linux, false);
        view.keep_awake = Some(KeepAwake {
            until_ms: 5,
            holding: true,
        });
        view.keep_awake_ended = Some(KeepAwakeEnded::Locked);
        view.removed_here = true;
        let shown = serde_json::to_value(&view).unwrap();
        assert_eq!(shown["keepAwake"], json!({"untilMs": 5, "holding": true}));
        assert_eq!(shown["keepAwakeEnded"], "locked");
        assert_eq!(shown["removedHere"], true);
    }
}
