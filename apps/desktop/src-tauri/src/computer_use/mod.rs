//! Computer Use in the desktop host: the person's opt-in, the supervised broker process,
//! enrolment and relay keys, the native consent prompt and the stop control.
//!
//! The broker (`dewee-device-broker`, a sidecar) holds the install key, the relay socket,
//! the grants and the desktop provider. The host holds the sign-in and never hands the broker
//! the person's access token: only a short-lived relay key, the Gateway socket and the device
//! id. The WebView sees display state only. It can turn the opt-in on or off, stop, resume and
//! ask to try again, and it cannot answer a consent prompt.
//!
//! When the app ends, the broker's stdin closes with it, and the broker ends on its own.

mod consent;
pub(crate) mod gateway;
mod native_prompt;
mod opt_in;
mod process;
mod relay_url;
mod supervisor;
#[cfg(test)]
mod supervisor_tests;
mod view;
mod wire;

use std::sync::Arc;
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager, State};

use crate::auth::session::SessionManager;
use consent::Locale;
use gateway::{Gateway, SessionGateway};
use native_prompt::{NativeFolderPicker, NativePrompter};
use opt_in::OptInStore;
use process::{sidecar_path, Os, SidecarLauncher};
use supervisor::{Command, Config, Deps, Handle, APPROVAL_TIMEOUT, CONSENT_TIMEOUT};
pub use view::ComputerUseView;

/// The event the WebView follows for Computer Use changes.
pub const EVENT: &str = "dewee://computer-use";
/// The broker's folder in the app data folder.
const DATA_DIR: &str = "computer-use";

/// The supervisor the commands talk to.
pub struct ComputerUse(Handle);

/// Starts the supervisor for this app. `session` is none in a build without sign-in, where
/// Computer Use shows as not in this build.
pub fn init(app: &AppHandle, session: Option<Arc<SessionManager>>) -> ComputerUse {
    let identifier = app.config().identifier.clone();
    let app_data = app.path().app_data_dir().ok();
    let program = std::env::current_exe()
        .ok()
        .and_then(|exe| sidecar_path(&exe, &identifier))
        .unwrap_or_default();
    let cfg = Config::new(
        identifier,
        app_data.as_ref().map(|dir| dir.join(DATA_DIR)),
        Os::current(),
    );
    let emitter = app.clone();
    let deps = Deps {
        launcher: Arc::new(SidecarLauncher {
            program,
            args: Vec::new(),
        }),
        gateway: session.map(|m| Arc::new(SessionGateway(m)) as Arc<dyn Gateway>),
        // A prompt the host never closed still goes after a little longer than the longest
        // timeout, the approval prompt's.
        prompter: Arc::new(NativePrompter::new(
            app.clone(),
            CONSENT_TIMEOUT.max(APPROVAL_TIMEOUT) + Duration::from_secs(10),
        )),
        picker: Arc::new(NativeFolderPicker::new(app.clone())),
        opt_in: OptInStore::new(app_data.map(|dir| dir.join(opt_in::FILE_NAME))),
        notify: Arc::new(move |view: &ComputerUseView| {
            let _ = emitter.emit_to("main", EVENT, view);
        }),
    };
    // The supervisor's tasks run on the app's async runtime.
    let handle = tauri::async_runtime::block_on(async move { supervisor::start(cfg, deps) });
    ComputerUse(handle)
}

/// A workspace id as the client API takes it in a path.
fn valid_workspace_id(id: &str) -> bool {
    crate::auth::issuer::valid_segment(id)
}

/// What Computer Use shows now.
#[tauri::command]
pub fn computer_use_view(state: State<'_, ComputerUse>) -> ComputerUseView {
    state.0.view()
}

/// The open workspace (none when signed out or none is open) and the app's language. The
/// host reads the workspace's Computer Use switch itself.
#[tauri::command]
pub fn computer_use_sync(
    state: State<'_, ComputerUse>,
    workspace_id: Option<String>,
    locale: Option<String>,
) -> Result<(), String> {
    if workspace_id
        .as_deref()
        .is_some_and(|id| !valid_workspace_id(id))
    {
        return Err("invalid workspace id".into());
    }
    state.0.send(Command::Sync {
        workspace_id,
        locale: Locale::parse(locale.as_deref()),
    });
    Ok(())
}

/// Turns the person's opt-in on this device on or off, and keeps it.
#[tauri::command]
pub async fn computer_use_set_opt_in(
    state: State<'_, ComputerUse>,
    on: bool,
) -> Result<(), String> {
    let (reply, answer) = tokio::sync::oneshot::channel();
    state.0.send(Command::SetOptIn(on, reply));
    match answer.await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) => {
            eprintln!("Computer Use: the opt-in could not be saved: {error}");
            Err("The setting could not be saved.".into())
        }
        Err(_) => Err("The setting could not be saved.".into()),
    }
}

/// The person's stop: everything stops at once; only resume starts it again.
#[tauri::command]
pub fn computer_use_stop(state: State<'_, ComputerUse>) {
    state.0.send(Command::Stop);
}

#[tauri::command]
pub fn computer_use_resume(state: State<'_, ComputerUse>) {
    state.0.send(Command::Resume);
}

/// Try again after Computer Use showed as unavailable.
#[tauri::command]
pub fn computer_use_retry(state: State<'_, ComputerUse>) {
    state.0.send(Command::Retry);
}

/// The person has read that an approval did not take effect.
#[tauri::command]
pub fn computer_use_dismiss_grant_failed(state: State<'_, ComputerUse>) {
    state.0.send(Command::DismissGrantFailed);
}

#[cfg(test)]
mod tests {
    use super::valid_workspace_id;

    #[test]
    fn takes_only_a_plain_workspace_id() {
        assert!(valid_workspace_id("ws_acme"));
        assert!(valid_workspace_id("0b6f3c1e-8d2a"));
        for bad in ["", "../x", "a/b", "a b", "a?b", &"w".repeat(65)] {
            assert!(!valid_workspace_id(bad), "{bad}");
        }
    }
}
