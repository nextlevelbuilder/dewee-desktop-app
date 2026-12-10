//! In-app updates (`tauri-plugin-updater`).
//!
//! Each release build bakes in one channel's manifest (`tauri.updater.<channel>.conf.json`,
//! docs/RELEASE-CHANNELS.md); a build without one (development, a local `tauri build`) shows
//! updates as not configured. The host checks shortly after launch and when the person asks,
//! downloads a newer build in the background and verifies its signature against the public
//! key in `tauri.conf.json`. It installs only when the person presses Restart to update, and
//! never while the page reports unsent work. The WebView gets display state and these three
//! commands; it is granted none of the plugin's own commands.

use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_updater::{Error as UpdaterError, Update, UpdaterExt};

use crate::end_session::Unsent;

/// Event the host sends the main window whenever the update view changes.
pub(crate) const EVENT: &str = "dewee://update";

/// `update_install`'s refusal while unsent work would be lost (`apps/desktop/src/updater.ts`).
const UNSENT_WORK: &str = "unsent-work";

/// How long after launch the first check waits, so it never competes with sign-in.
const LAUNCH_DELAY: Duration = Duration::from_secs(20);

/// Where the update stands.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "phase", rename_all = "kebab-case")]
pub(crate) enum Phase {
    /// Not checked yet.
    Idle,
    Checking,
    UpToDate,
    /// A newer version is downloading in the background.
    Downloading {
        version: String,
    },
    /// A newer version is downloaded and verified; Restart to update installs it.
    Ready {
        version: String,
    },
    Failed {
        reason: Failure,
    },
    Unavailable {
        reason: Unavailable,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Failure {
    /// The manifest could not be read (offline, or no release on this channel yet).
    Check,
    /// The new version could not be downloaded, or its signature did not verify.
    Download,
    Install,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Unavailable {
    /// This build has no update channel (a development or local build).
    NotConfigured,
    /// Linux packages (deb, rpm) update through the system's package manager; only the
    /// AppImage updates itself.
    ManualInstall,
}

/// What the WebView shows.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct View {
    current_version: String,
    #[serde(flatten)]
    phase: Phase,
}

#[derive(Default)]
struct Inner {
    phase: Option<Phase>,
    /// The downloaded, verified update, kept until it is installed.
    pending: Option<(Update, Vec<u8>)>,
    /// A check or download is running; another request waits for its result.
    busy: bool,
}

#[derive(Default)]
pub(crate) struct Updates(Mutex<Inner>);

impl Updates {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Whether this install updates itself. On Linux only the AppImage does, and the AppImage
/// runtime sets `APPIMAGE` to its path, which Tauri reads at start (`AppHandle::env`).
fn self_updating(os: &str, appimage: Option<std::ffi::OsString>) -> bool {
    os != "linux" || appimage.is_some_and(|path| !path.is_empty())
}

fn initial_phase<R: Runtime>(app: &AppHandle<R>) -> Phase {
    #[cfg(target_os = "linux")]
    let appimage = app.env().appimage;
    #[cfg(not(target_os = "linux"))]
    let appimage = {
        let _ = app;
        None
    };
    if self_updating(std::env::consts::OS, appimage) {
        Phase::Idle
    } else {
        Phase::Unavailable {
            reason: Unavailable::ManualInstall,
        }
    }
}

fn view<R: Runtime>(app: &AppHandle<R>) -> View {
    let state = app.state::<Updates>();
    let phase = state
        .lock()
        .phase
        .clone()
        .unwrap_or_else(|| initial_phase(app));
    View {
        current_version: app.package_info().version.to_string(),
        phase,
    }
}

fn set<R: Runtime>(app: &AppHandle<R>, phase: Phase) {
    app.state::<Updates>().lock().phase = Some(phase);
    let _ = app.emit_to("main", EVENT, view(app));
}

/// Checks the channel's manifest and, when a newer version is announced, downloads it.
/// Once a version is downloaded, later checks keep it rather than downloading again.
async fn check_and_download<R: Runtime>(app: AppHandle<R>) {
    {
        let state = app.state::<Updates>();
        let mut inner = state.lock();
        let current = inner.phase.clone().unwrap_or_else(|| initial_phase(&app));
        let settled = matches!(
            current,
            Phase::Ready { .. }
                | Phase::Unavailable {
                    reason: Unavailable::ManualInstall
                }
        );
        if inner.busy || settled {
            return;
        }
        inner.busy = true;
    }
    let phase = match app.updater() {
        Err(UpdaterError::EmptyEndpoints) => Phase::Unavailable {
            reason: Unavailable::NotConfigured,
        },
        Err(_) => Phase::Failed {
            reason: Failure::Check,
        },
        Ok(updater) => {
            set(&app, Phase::Checking);
            match updater.check().await {
                Ok(None) => Phase::UpToDate,
                Err(_) => Phase::Failed {
                    reason: Failure::Check,
                },
                Ok(Some(update)) => {
                    let version = update.version.clone();
                    set(
                        &app,
                        Phase::Downloading {
                            version: version.clone(),
                        },
                    );
                    // `download` verifies the signature before it returns the bytes.
                    match update.download(|_, _| {}, || {}).await {
                        Ok(bytes) => {
                            app.state::<Updates>().lock().pending = Some((update, bytes));
                            Phase::Ready { version }
                        }
                        Err(_) => Phase::Failed {
                            reason: Failure::Download,
                        },
                    }
                }
            }
        }
    };
    app.state::<Updates>().lock().busy = false;
    set(&app, phase);
}

/// Starts the background check shortly after launch.
pub(crate) fn check_after_launch<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(LAUNCH_DELAY).await;
        check_and_download(app).await;
    });
}

/// The update view.
#[tauri::command]
pub(crate) fn update_view(app: AppHandle) -> View {
    view(&app)
}

/// Checks now (Check for updates). Returns at once; the result arrives as `EVENT`.
#[tauri::command]
pub(crate) fn update_check(app: AppHandle) {
    tauri::async_runtime::spawn(check_and_download(app));
}

/// Installs the downloaded version and reopens Dewee (Restart to update). Refused while
/// the page reports unsent work, so an update never ends the app over it.
#[tauri::command]
pub(crate) fn update_install(app: AppHandle) -> Result<(), String> {
    // The downloaded update stays ready; the WebView asks the person to send or discard.
    if app.state::<Unsent>().has_unsent() {
        return Err(UNSENT_WORK.into());
    }
    let pending = app.state::<Updates>().lock().pending.take();
    let Some((update, bytes)) = pending else {
        return Err("No update is ready.".into());
    };
    let version = update.version.clone();
    // On Windows the installer takes over and ends this process; elsewhere the new version
    // starts on restart.
    if update.install(&bytes).is_err() {
        set(
            &app,
            Phase::Failed {
                reason: Failure::Install,
            },
        );
        return Err("The update could not be installed.".into());
    }
    set(&app, Phase::Ready { version });
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_linux_appimage_updates_itself() {
        assert!(self_updating("macos", None));
        assert!(self_updating("windows", None));
        assert!(self_updating(
            "linux",
            Some("/home/a/Dewee.AppImage".into())
        ));
        assert!(!self_updating("linux", None));
        assert!(!self_updating("linux", Some("".into())));
    }

    #[test]
    fn the_view_is_flat_and_names_the_phase() {
        let ready = View {
            current_version: "1.2.0".into(),
            phase: Phase::Ready {
                version: "1.3.0".into(),
            },
        };
        assert_eq!(
            serde_json::to_value(&ready).unwrap(),
            serde_json::json!({"currentVersion": "1.2.0", "phase": "ready", "version": "1.3.0"})
        );
        let failed = View {
            current_version: "1.2.0".into(),
            phase: Phase::Failed {
                reason: Failure::Download,
            },
        };
        assert_eq!(
            serde_json::to_value(&failed).unwrap(),
            serde_json::json!({"currentVersion": "1.2.0", "phase": "failed", "reason": "download"})
        );
        let unconfigured = View {
            current_version: "0.1.0".into(),
            phase: Phase::Unavailable {
                reason: Unavailable::NotConfigured,
            },
        };
        assert_eq!(
            serde_json::to_value(&unconfigured).unwrap(),
            serde_json::json!({"currentVersion": "0.1.0", "phase": "unavailable", "reason": "not-configured"})
        );
    }
}
