//! Computer Use in the desktop host: the person's opt-in, the supervised broker process,
//! enrolment and relay keys, the native consent prompt and the stop control.
//!
//! The broker (`dewee-device-broker`, a sidecar) holds the install key, the relay socket,
//! the grants and the desktop provider. The host holds the sign-in and never hands the broker
//! the person's access token: only a short-lived relay key, the Gateway socket and the device
//! id. The WebView sees display state only. It can turn the opt-in on or off, stop, pause, resume and
//! ask to try again, and it cannot answer a consent prompt.
//!
//! On Linux a second supervisor runs the virtual screen (`virtual_screen`), which the person
//! turns on apart from the desktop.
//!
//! When the app ends, the broker's stdin closes with it, and the broker ends on its own.
//! The host also keeps the computer awake when the person chooses that for an agent's
//! access, and unenrols this computer when they turn the opt-in off, sign out or remove it.

mod consent;
mod enrolments;
pub(crate) mod gateway;
mod indicator;
#[cfg(windows)]
mod job_windows;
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
mod virtual_screen;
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
use virtual_screen::{HeldPrompter, Link, TakingTurns};

/// The event the WebView follows for Computer Use changes.
pub const EVENT: &str = "dewee://computer-use";
/// The broker's folder in the app data folder.
const DATA_DIR: &str = "computer-use";

/// The supervisors the commands talk to, and the macOS permission steps.
pub struct ComputerUse(Arc<Link>, MacPermissions);

/// How the session reaches the records of enrolments: a sign-out unenrols from them, and a
/// removal in the app is passed to the supervisor whose installation it is.
struct Record(Vec<(Arc<Enrolments>, Handle)>);

impl ComputerInstallations for Record {
    fn signing_out(&self, account_id: &str) -> Vec<Installation> {
        self.0
            .iter()
            .flat_map(|(enrolments, _)| enrolments.signing_out(account_id))
            .collect()
    }

    fn unenrolled(&self, account_id: &str, device_id: &str) {
        for (enrolments, _) in &self.0 {
            enrolments.unenrolled(account_id, device_id);
        }
    }

    fn removing(&self, device_id: &str) {
        for (enrolments, _) in &self.0 {
            enrolments.removing(device_id);
        }
    }

    fn removal_answered(&self, device_id: &str, removed: bool) {
        // Another device's removal is not this computer's business.
        for (enrolments, handle) in &self.0 {
            if !enrolments.is_removing(device_id) {
                continue;
            }
            let device_id = device_id.to_owned();
            handle.send(if removed {
                Command::DeviceRemoved { device_id }
            } else {
                Command::DeviceKept { device_id }
            });
        }
    }
}

/// Starts the supervisors for this app. `session` is none in a build without sign-in, where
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
    let os = Os::current();
    let file = |name: &str| app_data.as_ref().map(|dir| dir.join(name));
    let gateway = |device_name| {
        session.clone().map(|manager| {
            Arc::new(SessionGateway {
                manager,
                device_name,
            }) as Arc<dyn Gateway>
        })
    };
    let emitter = app.clone();
    let link = Arc::new(Link::new(move |view: &ComputerUseView| {
        let _ = emitter.emit_to("main", EVENT, view);
    }));
    let changed = {
        let link = link.clone();
        Arc::new(move |_: &ComputerUseView| link.changed())
    };
    // A prompt the host never closed still goes after a little longer than the longest
    // timeout, the approval prompt's.
    let prompter: Arc<dyn consent::Prompter> =
        Arc::new(TakingTurns::new(Arc::new(NativePrompter::new(
            app.clone(),
            CONSENT_TIMEOUT.max(APPROVAL_TIMEOUT) + Duration::from_secs(10),
        ))));
    let picker: Arc<dyn consent::FolderPicker> = Arc::new(NativeFolderPicker::new(app.clone()));
    let power = power::native(app.config().identifier.clone());
    let stop_all = {
        let link = link.clone();
        Arc::new(move || link.both(|| Command::Stop))
    };
    let (indicator, screen_indicator) =
        virtual_screen::share_indicator(Arc::new(NativeIndicator::new(app.clone())), stop_all);

    let enrolments = Arc::new(Enrolments::load(file(enrolments::FILE_NAME)));
    let cfg = Config::new(identifier.clone(), file(DATA_DIR), os);
    let deps = Deps {
        launcher: Arc::new(SidecarLauncher {
            program: program.clone(),
            args: Vec::new(),
        }),
        gateway: gateway(None),
        enrolments: enrolments.clone(),
        power: power.clone(),
        prompter: prompter.clone(),
        picker: picker.clone(),
        indicator,
        opt_in: OptInStore::new(file(opt_in::FILE_NAME)),
        notify: changed.clone(),
    };
    // The supervisor's tasks run on the app's async runtime.
    let desktop = tauri::async_runtime::block_on(async move { supervisor::start(cfg, deps) });
    link.set_desktop(desktop.clone());
    let mut records = vec![(enrolments, desktop.clone())];

    // Only Linux has a virtual screen: it needs an X server the broker can start.
    if os == Os::Linux {
        let enrolments = Arc::new(Enrolments::load(file(virtual_screen::ENROLMENTS_FILE)));
        let mut cfg = Config::new(identifier, file(virtual_screen::DATA_DIR), os);
        cfg.screen = consent::Screen::Virtual;
        let deps = Deps {
            launcher: Arc::new(SidecarLauncher {
                program,
                args: vec![virtual_screen::BROKER_FLAG.to_owned()],
            }),
            gateway: gateway(Some(virtual_screen::DEVICE_NAME)),
            enrolments: enrolments.clone(),
            power,
            prompter: Arc::new(HeldPrompter {
                inner: prompter,
                desktop: desktop.clone(),
            }),
            picker,
            indicator: screen_indicator,
            opt_in: OptInStore::new(file(virtual_screen::OPT_IN_FILE)),
            notify: changed,
        };
        let screen = tauri::async_runtime::block_on(async move { supervisor::start(cfg, deps) });
        link.set_screen(screen.clone());
        // The desktop may have changed before there was a screen to tell.
        link.changed();
        records.push((enrolments, screen));
    }
    if let Some(session) = session {
        session.keep_installations(Arc::new(Record(records)));
    }
    ComputerUse(link, permissions)
}

/// A workspace id as the client API takes it in a path.
fn valid_workspace_id(id: &str) -> bool {
    crate::auth::issuer::valid_segment(id)
}

/// What Computer Use shows now.
#[tauri::command]
pub fn computer_use_view(state: State<'_, ComputerUse>) -> Result<ComputerUseView, String> {
    state
        .0
        .view()
        .ok_or_else(|| "Computer Use is starting.".into())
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
    let locale = Locale::parse(locale.as_deref());
    state.0.both(|| Command::Sync {
        workspace_id: workspace_id.clone(),
        locale,
    });
    Ok(())
}

/// Sends the person's opt-in to one supervisor and waits until it is kept.
async fn set_opt_in(link: &Link, screen: bool, on: bool) -> Result<(), String> {
    let (reply, answer) = tokio::sync::oneshot::channel();
    let not_saved = || "The setting could not be saved.".to_string();
    if screen {
        let handle = link.screen().ok_or_else(not_saved)?;
        handle.send(Command::SetOptIn(on, reply));
    } else {
        link.desktop()
            .ok_or_else(not_saved)?
            .send(Command::SetOptIn(on, reply));
    }
    match answer.await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) => {
            eprintln!("Computer Use: the opt-in could not be saved: {error}");
            Err(not_saved())
        }
        Err(_) => Err(not_saved()),
    }
}

/// Turns the person's opt-in on this device on or off, and keeps it. Off turns the virtual
/// screen off too.
#[tauri::command]
pub async fn computer_use_set_opt_in(
    state: State<'_, ComputerUse>,
    on: bool,
) -> Result<(), String> {
    set_opt_in(&state.0, false, on).await
}

/// Turns the virtual screen on or off, and keeps it. It is off unless the person turns it
/// on, and can be on only while Computer Use itself is.
#[tauri::command]
pub async fn computer_use_set_virtual_screen(
    state: State<'_, ComputerUse>,
    on: bool,
) -> Result<(), String> {
    if on && !state.0.view().is_some_and(|view| view.opt_in) {
        return Err("Turn on Computer Use first.".into());
    }
    set_opt_in(&state.0, true, on).await
}

/// The person's stop: everything stops at once; only resume starts it again.
#[tauri::command]
pub fn computer_use_stop(state: State<'_, ComputerUse>) {
    state.0.both(|| Command::Stop);
}

/// The person ends one grant from the stop bar. It can only take access away: the broker that
/// holds it ends it, and an id no broker holds does nothing.
#[tauri::command]
pub fn computer_use_stop_grant(state: State<'_, ComputerUse>, grant_id: String) {
    state.0.both(|| Command::StopGrant(grant_id.clone()));
}

/// The person's pause: the agent's running action ends and no other starts until resume.
#[tauri::command]
pub fn computer_use_pause(state: State<'_, ComputerUse>) {
    state.0.both(|| Command::Pause);
}

#[tauri::command]
pub fn computer_use_resume(state: State<'_, ComputerUse>) {
    state.0.both(|| Command::Resume);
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
    // Only the desktop's access keeps the computer awake, never the virtual screen's.
    if let Some(desktop) = state.0.desktop() {
        desktop.send(Command::KeepAwake(minutes));
    }
    Ok(())
}

/// Try again after Computer Use showed as unavailable.
#[tauri::command]
pub fn computer_use_retry(state: State<'_, ComputerUse>) {
    state.0.both(|| Command::Retry);
}

/// The person has read that an approval did not take effect.
#[tauri::command]
pub fn computer_use_dismiss_grant_failed(state: State<'_, ComputerUse>) {
    state.0.both(|| Command::DismissGrantFailed);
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
