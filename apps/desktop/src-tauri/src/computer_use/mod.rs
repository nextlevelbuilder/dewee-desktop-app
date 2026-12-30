//! Computer Use in the desktop host: the person's opt-in, the supervised broker process,
//! enrolment and relay keys, the native consent prompt and the stop control.
//!
//! The broker (`dewee-device-broker`, a sidecar) holds the install key, the relay socket,
//! the grants and the desktop provider. The host holds the sign-in and never hands the broker
//! the person's access token: only a short-lived relay key, the Gateway socket and the device
//! id. The WebView sees display state only. It can turn the opt-in on or off, stop, pause, resume and
//! ask to try again, and it cannot answer a consent prompt.
//!
//! When the app ends, the broker's stdin closes with it, and the broker ends on its own.
//! The host also keeps the computer awake when the person chooses that for an agent's
//! access, and unenrols this computer when they turn the opt-in off, sign out or remove it.

mod consent;
mod enrolments;
pub(crate) mod gateway;
mod indicator;
mod keep_awake;
mod native_indicator;
mod native_prompt;
mod opt_in;
mod permissions;
mod power;
mod process;
mod relay_url;
mod supervisor;
#[cfg(test)]
mod supervisor_tests;
mod view;
mod wire;

use std::sync::Arc;
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use crate::auth::session::{ComputerInstallations, Installation, SessionManager};
use crate::end_session::Unsent;
use consent::Locale;
use enrolments::Enrolments;
use gateway::{Gateway, SessionGateway};
use native_indicator::NativeIndicator;
use native_prompt::{NativeFolderPicker, NativePrompter};
use opt_in::OptInStore;
use permissions::{MacPermissions, Permission, PermissionsView};
use process::{sidecar_path, Os, SidecarLauncher};
use supervisor::{Command, Config, Deps, Handle, APPROVAL_TIMEOUT, CONSENT_TIMEOUT};
use tauri_plugin_opener::OpenerExt;
pub use view::ComputerUseView;

/// The event the WebView follows for Computer Use changes.
pub const EVENT: &str = "dewee://computer-use";
/// The broker's folder in the app data folder.
const DATA_DIR: &str = "computer-use";

/// The supervisor the commands talk to, and the macOS permission steps.
pub struct ComputerUse(Handle, MacPermissions);

/// How the session reaches the record of enrolments: a sign-out unenrols from it, and a
/// removal in the app is passed to the supervisor.
struct Record {
    enrolments: Arc<Enrolments>,
    handle: Handle,
}

impl ComputerInstallations for Record {
    fn signing_out(&self, account_id: &str) -> Vec<Installation> {
        self.enrolments.signing_out(account_id)
    }

    fn unenrolled(&self, account_id: &str, device_id: &str) {
        self.enrolments.unenrolled(account_id, device_id);
    }

    fn removing(&self, device_id: &str) {
        self.enrolments.removing(device_id);
    }

    fn removal_answered(&self, device_id: &str, removed: bool) {
        // Another device's removal is not this computer's business.
        if !self.enrolments.is_removing(device_id) {
            return;
        }
        let device_id = device_id.to_owned();
        self.handle.send(if removed {
            Command::DeviceRemoved { device_id }
        } else {
            Command::DeviceKept { device_id }
        });
    }
}

/// Starts the supervisor for this app. `session` is none in a build without sign-in, where
/// Computer Use shows as not in this build.
pub fn init(app: &AppHandle, session: Option<Arc<SessionManager>>) -> ComputerUse {
    let identifier = app.config().identifier.clone();
    // The opt-in, the enrolments and the broker's grant journal belong to this computer:
    // on Windows the roaming folder would carry consent given here to another one.
    let app_data = app.path().app_local_data_dir().ok();
    let program = std::env::current_exe()
        .ok()
        .and_then(|exe| sidecar_path(&exe, &identifier))
        .unwrap_or_default();
    let permissions = MacPermissions::new(Some(program.clone()));
    let cfg = Config::new(
        identifier,
        app_data.as_ref().map(|dir| dir.join(DATA_DIR)),
        Os::current(),
    );
    let emitter = app.clone();
    let enrolments = Arc::new(Enrolments::load(
        app_data.as_ref().map(|dir| dir.join(enrolments::FILE_NAME)),
    ));
    let deps = Deps {
        launcher: Arc::new(SidecarLauncher {
            program,
            args: Vec::new(),
        }),
        gateway: session
            .clone()
            .map(|m| Arc::new(SessionGateway(m)) as Arc<dyn Gateway>),
        enrolments: enrolments.clone(),
        power: power::native(app.config().identifier.clone()),
        // A prompt the host never closed still goes after a little longer than the longest
        // timeout, the approval prompt's.
        prompter: Arc::new(NativePrompter::new(
            app.clone(),
            CONSENT_TIMEOUT.max(APPROVAL_TIMEOUT) + Duration::from_secs(10),
        )),
        picker: Arc::new(NativeFolderPicker::new(app.clone())),
        indicator: Arc::new(NativeIndicator::new(app.clone())),
        opt_in: OptInStore::new(app_data.map(|dir| dir.join(opt_in::FILE_NAME))),
        notify: Arc::new(move |view: &ComputerUseView| {
            let _ = emitter.emit_to("main", EVENT, view);
        }),
    };
    // The supervisor's tasks run on the app's async runtime.
    let handle = tauri::async_runtime::block_on(async move { supervisor::start(cfg, deps) });
    if let Some(session) = session {
        session.keep_installations(Arc::new(Record {
            enrolments,
            handle: handle.clone(),
        }));
    }
    ComputerUse(handle, permissions)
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

/// The person's pause: the agent's running action ends and no other starts until resume.
#[tauri::command]
pub fn computer_use_pause(state: State<'_, ComputerUse>) {
    state.0.send(Command::Pause);
}

#[tauri::command]
pub fn computer_use_resume(state: State<'_, ComputerUse>) {
    state.0.send(Command::Resume);
}

/// The person keeps the computer awake for this many minutes while an agent holds access,
/// or turns that off with none. Nothing is kept on disk.
#[tauri::command]
pub fn computer_use_keep_awake(
    state: State<'_, ComputerUse>,
    minutes: Option<u32>,
) -> Result<(), String> {
    if minutes.is_some_and(|m| !keep_awake::CHOICES_MIN.contains(&m)) {
        return Err("invalid time".into());
    }
    state.0.send(Command::KeepAwake(minutes));
    Ok(())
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

/// Where each macOS permission Computer Use needs stands; none where there is nothing to
/// show (not macOS, or no broker in this build). Never prompts.
#[tauri::command]
pub async fn computer_use_permissions(
    state: State<'_, ComputerUse>,
) -> Result<Option<PermissionsView>, ()> {
    Ok(state.1.view().await)
}

/// The person pressed a permission step's button: macOS's own prompt the first time, then
/// that permission's System Settings pane.
#[tauri::command]
pub async fn computer_use_request_permission(
    app: AppHandle,
    state: State<'_, ComputerUse>,
    permission: Permission,
) -> Result<(), String> {
    if let Some(url) = state.1.press(permission).await {
        app.opener()
            .open_url(url, None::<&str>)
            .map_err(|_| "System Settings could not be opened.".to_string())?;
    }
    Ok(())
}

/// Quits and reopens Dewee, which macOS needs before a new Screen Recording grant applies.
/// Refused while the page reports unsent work, as an update's restart is.
#[tauri::command]
pub fn computer_use_restart_app<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    app.state::<Unsent>().allow_restart()?;
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::{computer_use_restart_app, valid_workspace_id};
    use crate::end_session::{Unsent, UNSENT_WORK};
    use crate::MAIN_WINDOW;
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

    /// Called as the WebView calls it. Only the refusal: an allowed restart ends the process.
    #[test]
    fn a_restart_is_refused_while_work_is_unsent() {
        let app = tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![
                crate::end_session::open_page,
                crate::end_session::report_unsent,
                computer_use_restart_app
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        app.manage(Unsent::default());
        let webview = WebviewWindowBuilder::new(&app, MAIN_WINDOW, WebviewUrl::default())
            .build()
            .unwrap();
        let call = |cmd: &str, body: serde_json::Value| {
            tauri::test::get_ipc_response(
                &webview,
                tauri::webview::InvokeRequest {
                    cmd: cmd.into(),
                    callback: tauri::ipc::CallbackFn(0),
                    error: tauri::ipc::CallbackFn(1),
                    url: webview.url().unwrap(),
                    body: tauri::ipc::InvokeBody::Json(body),
                    headers: Default::default(),
                    invoke_key: tauri::test::INVOKE_KEY.to_string(),
                },
            )
        };
        let page = call("open_page", serde_json::json!({}))
            .unwrap()
            .deserialize::<u64>()
            .unwrap();
        call(
            "report_unsent",
            serde_json::json!({ "page": page, "seq": 1, "reason": "Dewee has 1 draft." }),
        )
        .unwrap();
        assert_eq!(
            call("computer_use_restart_app", serde_json::json!({})).unwrap_err(),
            serde_json::json!(UNSENT_WORK)
        );
    }

    #[test]
    fn takes_only_a_plain_workspace_id() {
        assert!(valid_workspace_id("ws_acme"));
        assert!(valid_workspace_id("0b6f3c1e-8d2a"));
        for bad in ["", "../x", "a/b", "a b", "a?b", &"w".repeat(65)] {
            assert!(!valid_workspace_id(bad), "{bad}");
        }
    }
}
