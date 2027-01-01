//! Dewee Desktop native host.
//!
//! The host owns credentials, network and OS integration. The WebView reaches only
//! the commands registered here, each with typed and validated input.

use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

mod app_menu;
mod app_view_scheme;
mod app_view_window;
mod auth;
mod auth_commands;
mod browser;
mod computer_use;
mod deep_link;
mod drafts;
mod end_session;
mod server_trust_commands;
mod updater;

use app_menu::{QUIT_MENU_ID, SETTINGS_MENU_ID};

/// Event the host sends the main window for an app menu action the WebView carries out.
/// The payload is a fixed action name (`apps/desktop/src/app-menu.ts`), never a path.
const MENU_EVENT: &str = "dewee://menu";
/// `MENU_EVENT` action: open the app's Settings screen.
const OPEN_SETTINGS: &str = "settings";

/// Only absolute http(s) URLs with a host may leave the app for the system browser.
/// URLs with user info are rejected: `https://dewee.sh@evil.example` looks like a
/// Dewee link but opens another host.
fn validate_external_url(raw: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw).map_err(|_| "invalid url".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("links with user info are not allowed".to_string());
    }
    match parsed.scheme() {
        "https" | "http" if parsed.host_str().is_some() => Ok(parsed),
        _ => Err("only http(s) links can be opened".to_string()),
    }
}

#[tauri::command]
fn open_external(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let parsed = validate_external_url(&url)?;
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|e| e.to_string())
}

/// Label of the main window (`tauri.conf.json`).
const MAIN_WINDOW: &str = "main";

/// Whether the app started. A build that refused to start shows only its message, with the
/// main window hidden (`refuse_to_start`); the app menu must not bring that window back.
struct Started(bool);

/// What a menu item asks for.
#[derive(Debug, PartialEq, Eq)]
enum MenuAction {
    /// Ask the main window to close, as its close button does: the WebView's
    /// unsent-work prompt answers, and the app ends once the last window is gone.
    CloseMainWindow,
    /// No window is left to ask: end the app.
    Exit,
    /// Bring the main window forward and ask it to open the Settings screen.
    OpenSettings,
}

/// `started`: the app started, so its main window may be brought forward. Before that, or
/// once it refused to start, Quit ends the app and Settings… does nothing.
fn menu_action(menu_id: &str, has_main_window: bool, started: bool) -> Option<MenuAction> {
    let window = has_main_window && started;
    match menu_id {
        QUIT_MENU_ID if window => Some(MenuAction::CloseMainWindow),
        QUIT_MENU_ID => Some(MenuAction::Exit),
        // With no main window to show there is no screen to open.
        SETTINGS_MENU_ID if window => Some(MenuAction::OpenSettings),
        _ => None,
    }
}

fn on_menu_event<R: tauri::Runtime>(app: &tauri::AppHandle<R>, menu_id: &str) {
    let window = app.get_webview_window(MAIN_WINDOW);
    let started = app.try_state::<Started>().is_some_and(|state| state.0);
    match menu_action(menu_id, window.is_some(), started) {
        Some(MenuAction::CloseMainWindow) => {
            if let Some(window) = window {
                // A failure is logged; the app stays open and Quit can be chosen again.
                let _ = request_close(&window);
            }
        }
        Some(MenuAction::Exit) => app.exit(0),
        Some(MenuAction::OpenSettings) => {
            if let Some(window) = window {
                open_settings(&window);
            }
        }
        None => {}
    }
}

/// Bring the main window forward, then ask it to open the Settings screen. A navigation
/// there goes through the app's router, so unsent work is asked about first.
fn open_settings(window: &impl MainWindow) {
    bring_forward(window, "Settings");
    if let Err(error) = window.ask_for_settings() {
        eprintln!("Settings: could not ask the main window to open Settings: {error}");
    }
}

/// What the app menu needs from the main window. A trait so tests can record the order of
/// the calls, which the mock runtime does not keep.
trait MainWindow {
    fn unminimize(&self) -> tauri::Result<()>;
    fn show(&self) -> tauri::Result<()>;
    fn set_focus(&self) -> tauri::Result<()>;
    fn close(&self) -> tauri::Result<()>;
    /// Sends the main window, and only it, the Settings menu action.
    fn ask_for_settings(&self) -> tauri::Result<()>;
}

impl<R: tauri::Runtime> MainWindow for tauri::WebviewWindow<R> {
    fn unminimize(&self) -> tauri::Result<()> {
        tauri::WebviewWindow::unminimize(self)
    }
    fn show(&self) -> tauri::Result<()> {
        tauri::WebviewWindow::show(self)
    }
    fn set_focus(&self) -> tauri::Result<()> {
        tauri::WebviewWindow::set_focus(self)
    }
    fn close(&self) -> tauri::Result<()> {
        tauri::WebviewWindow::close(self)
    }
    fn ask_for_settings(&self) -> tauri::Result<()> {
        self.emit_to(MAIN_WINDOW, MENU_EVENT, OPEN_SETTINGS)
    }
}

/// Restore, show and focus the main window, so what the menu item opens in it (Quit's
/// prompt, the Settings screen) can be seen. A step that fails is logged, and the rest
/// still run.
fn bring_forward(window: &impl MainWindow, item: &str) {
    let steps = [
        ("restore", window.unminimize()),
        ("show", window.show()),
        ("focus", window.set_focus()),
    ];
    for (step, result) in steps {
        if let Err(error) = result {
            eprintln!("{item}: could not {step} the main window: {error}");
        }
    }
}

/// Ask the window to close, as its close button does, so the WebView's unsent-work prompt
/// answers. The window is brought forward first: a prompt inside a minimized or hidden
/// window cannot be seen, and Quit would look like it did nothing.
fn request_close(window: &impl MainWindow) -> tauri::Result<()> {
    bring_forward(window, "Quit");
    // Never end the app behind the prompt's back: if the close request cannot be sent,
    // the app stays open and the user can quit again.
    let sent = window.close();
    if let Err(error) = &sent {
        eprintln!("Quit: could not ask the main window to close: {error}");
    }
    sent
}

/// Takes the `dewee://` links the app was started with and those opened while it runs.
fn follow_links(app: &AppHandle) {
    app.manage(deep_link::Pending::default());
    let handle = app.clone();
    app.deep_link()
        .on_open_url(move |event| open_links(&handle, &event.urls()));
    match app.deep_link().get_current() {
        Ok(Some(urls)) => open_links(app, &urls),
        Ok(None) => {}
        Err(error) => eprintln!("Link: the link the app started with could not be read: {error}"),
    }
}

fn open_links(app: &AppHandle, urls: &[url::Url]) {
    let urls: Vec<String> = urls.iter().map(ToString::to_string).collect();
    let started = app.try_state::<Started>().is_some_and(|state| state.0);
    if started && deep_link::receive(app, &urls) {
        if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
            bring_forward(&window, "Link");
        }
    }
}

/// Say that this build cannot start, then end the app once the message is answered. The
/// window is hidden rather than closed, so the app stays alive while the message is open.
/// The session is already none, so nothing can sign in meanwhile.
fn refuse_to_start(app: &AppHandle, error: &auth_commands::StartError) {
    eprintln!("Dewee cannot start: {}", error.detail());
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        if let Err(error) = window.hide() {
            eprintln!("Start: could not hide the main window: {error}");
        }
    }
    let name = app.package_info().name.clone();
    let handle = app.clone();
    app.dialog()
        .message(error.message(&name))
        .title(name)
        .kind(MessageDialogKind::Error)
        .show(move |_| handle.exit(1));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        // First: a second launch hands over to the running app instead of starting
        // another process that would refresh the same stored sign-in. A link it was
        // started with reaches the deep-link plugin first.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        // Used from Rust only (src/deep_link.rs); the WebView is granted none of its commands.
        .plugin(tauri_plugin_deep_link::init())
        // Used from Rust only, for the start refusal. The plugin also replaces the WebView's
        // `window.alert` and `window.confirm` with calls into its commands, which the
        // capabilities do not grant, so they fail: the WebView must use its own dialogs.
        .plugin(tauri_plugin_dialog::init())
        .plugin(app_view_scheme::guard())
        // Used from Rust only (src/updater.rs); the WebView is granted none of its commands.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            // The title is the product name, so beta's window reads "Dewee Beta" (a config
            // overlay cannot change one window's title without restating the whole list).
            if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
                window.set_title(&app.package_info().name)?;
            }
            // The mini-app view window's egress proxy and mount; nothing starts until a
            // view opens (src/app_view_window.rs).
            app.manage(app_view_window::AppViews::default());
            // Before any page can report unsent work.
            app.manage(end_session::Unsent::default());
            let (session, refused) = auth_commands::start(auth_commands::create(app.handle()));
            // Computer Use runs only under the signed-in session; a build that cannot sign
            // in shows it as unavailable.
            app.manage(computer_use::init(app.handle(), session.manager()));
            // In-app updates: a background check shortly after launch (src/updater.rs).
            app.manage(updater::Updates::default());
            updater::check_after_launch(app.handle());
            app.manage(drafts::for_app(app.handle()));
            app.manage(Started(refused.is_none()));
            app.manage(session);
            if let Some(error) = refused {
                refuse_to_start(app.handle(), &error);
            }
            // After `Started`, which says whether a link may bring the window forward.
            follow_links(app.handle());
            // Ask before the OS ends the app (the macOS Dock's Quit, logging out, shutting
            // down) while unsent work would be lost.
            end_session::guard(app.handle());
            Ok(())
        })
        // A page that starts loading has lost the last one's unsent work, and reports again.
        .on_page_load(|webview, payload| {
            if payload.event() == PageLoadEvent::Started {
                end_session::page_started(webview);
            }
            // A reloaded main page has lost the bridge to its view: close the view.
            if payload.event() == PageLoadEvent::Started && webview.label() == MAIN_WINDOW {
                app_view_window::close_window(webview.app_handle());
            }
        })
        // The view window never outlives the main window, and main hears when it goes.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                match window.label() {
                    MAIN_WINDOW => app_view_window::close_window(window.app_handle()),
                    app_view_window::LABEL => {
                        app_view_window::window_destroyed(window.app_handle())
                    }
                    _ => {}
                }
            }
        })
        .register_uri_scheme_protocol(app_view_scheme::SCHEME, app_view_scheme::serve)
        .register_uri_scheme_protocol(app_view_window::HOST_SCHEME, app_view_scheme::serve_host)
        .invoke_handler(tauri::generate_handler![
            open_external,
            app_view_scheme::app_view_origin,
            app_view_window::app_view_open,
            app_view_window::app_view_post,
            app_view_window::app_view_focus,
            app_view_window::app_view_close,
            app_view_window::app_view_reply,
            auth_commands::auth_session,
            auth_commands::auth_managed_server,
            auth_commands::auth_discover,
            auth_commands::auth_begin,
            auth_commands::auth_cancel,
            auth_commands::auth_reopen,
            auth_commands::auth_accounts,
            auth_commands::auth_switch,
            auth_commands::auth_sign_out,
            auth_commands::auth_open_workspace,
            deep_link::deep_link_take,
            drafts::drafts_load,
            drafts::drafts_apply,
            drafts::drafts_purge,
            auth_commands::client_workspaces,
            auth_commands::client_agents,
            auth_commands::client_capabilities,
            auth_commands::client_sessions,
            auth_commands::client_history,
            auth_commands::client_run_status,
            auth_commands::client_sources_read,
            auth_commands::client_sources_step,
            auth_commands::client_usage,
            auth_commands::client_usage_quota,
            auth_commands::client_usage_caps,
            auth_commands::client_computer_policy,
            auth_commands::client_knowledge_documents,
            auth_commands::client_knowledge_document,
            auth_commands::client_knowledge_entities,
            auth_commands::client_knowledge_search,
            auth_commands::client_workspace_search,
            auth_commands::client_activity,
            auth_commands::client_connectors,
            auth_commands::client_connector,
            auth_commands::client_connector_reconnect,
            auth_commands::client_chat_file_open,
            auth_commands::client_chat_file_image,
            auth_commands::client_installed,
            auth_commands::client_approvals,
            auth_commands::client_approval_decide,
            auth_commands::client_work_tasks,
            auth_commands::client_work_task,
            auth_commands::client_teams,
            auth_commands::client_team_tasks,
            auth_commands::client_team_task,
            auth_commands::client_run_timeline,
            auth_commands::client_interactions,
            auth_commands::client_interaction,
            auth_commands::client_interaction_resolve,
            auth_commands::client_work_task_stop,
            auth_commands::client_team_task_review,
            auth_commands::client_devices,
            auth_commands::client_device_revoke,
            auth_commands::client_device_grants,
            auth_commands::client_device_grant_revoke,
            auth_commands::client_devboxes,
            auth_commands::client_devbox_tasks,
            auth_commands::client_devbox_control,
            auth_commands::client_room,
            auth_commands::client_setup_actions,
            auth_commands::client_setup_action_respond,
            auth_commands::client_agent_change,
            auth_commands::client_knowledge_create,
            auth_commands::client_usage_cap_write,
            auth_commands::client_computer_policy_write,
            auth_commands::client_trace,
            auth_commands::client_cancel,
            auth_commands::client_abort,
            auth_commands::client_live,
            auth_commands::client_stream,
            auth_commands::client_upload,
            end_session::open_page,
            end_session::report_unsent,
            computer_use::computer_use_view,
            computer_use::computer_use_sync,
            computer_use::computer_use_set_opt_in,
            computer_use::computer_use_set_virtual_screen,
            computer_use::computer_use_stop,
            computer_use::computer_use_stop_grant,
            computer_use::computer_use_pause,
            computer_use::computer_use_resume,
            computer_use::computer_use_retry,
            computer_use::computer_use_dismiss_grant_failed,
            computer_use::computer_use_keep_awake,
            computer_use::computer_use_permissions,
            computer_use::computer_use_request_permission,
            computer_use::computer_use_restart_app,
            updater::update_view,
            updater::update_check,
            updater::update_install,
            server_trust_commands::server_trust_list,
            server_trust_commands::server_trust_review,
            server_trust_commands::server_trust_remove,
        ])
        .on_menu_event(|app, event| on_menu_event(app, event.id().as_ref()));
    #[cfg(target_os = "macos")]
    let builder = builder.menu(app_menu::macos_menu);
    builder
        .run(tauri::generate_context!())
        .expect("error while running Dewee Desktop");
}

#[cfg(test)]
mod tests {
    use super::{
        menu_action, on_menu_event, open_settings, request_close, validate_external_url,
        MainWindow, MenuAction, Started, MAIN_WINDOW, MENU_EVENT, OPEN_SETTINGS, QUIT_MENU_ID,
        SETTINGS_MENU_ID,
    };
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use tauri::{Listener, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

    #[test]
    fn quit_sends_a_close_request_the_prompt_can_refuse_instead_of_destroying_the_window() {
        let app = tauri::test::mock_app();
        app.manage(Started(true));
        WebviewWindowBuilder::new(&app, MAIN_WINDOW, WebviewUrl::default())
            .build()
            .unwrap();
        let log: Arc<Mutex<Vec<&'static str>>> = Arc::default();
        let turns = Arc::new(AtomicUsize::new(0));
        let (seen, turn) = (log.clone(), turns.clone());

        // The mock runtime handles one window message per turn of its loop, then reports
        // `MainEventsCleared`. It reports a close request to the run callback, and `destroy()`
        // removes the window without one. Quit's close request is answered in the first turn;
        // the user discards only after a second, quiet turn, so anything Quit sent with or
        // after its request (a `destroy()`, say) ends the app while the prompt is still open.
        app.run_return(move |handle, event| match event {
            RunEvent::Ready => on_menu_event(handle, QUIT_MENU_ID),
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::CloseRequested { api, .. },
                ..
            } if label == MAIN_WINDOW => {
                seen.lock().unwrap().push("close requested");
                // As the WebView's unsent-work prompt does until the user answers.
                api.prevent_close();
            }
            RunEvent::MainEventsCleared => {
                if turn.fetch_add(1, Ordering::SeqCst) + 1 == 2 {
                    // The user discards: the WebView destroys the window and the app ends.
                    seen.lock().unwrap().push("discarded");
                    if let Some(window) = handle.get_webview_window(MAIN_WINDOW) {
                        window.destroy().unwrap();
                    }
                }
            }
            RunEvent::ExitRequested { .. } => seen.lock().unwrap().push("exit requested"),
            _ => {}
        });

        assert_eq!(
            *log.lock().unwrap(),
            vec!["close requested", "discarded", "exit requested"],
            "one close request, and the app stays until the prompt is answered"
        );
    }
    /// Records the calls the app menu makes on the main window; `fail` makes one fail.
    struct Recorder {
        calls: RefCell<Vec<&'static str>>,
        fail: Option<&'static str>,
    }

    impl Recorder {
        fn new(fail: Option<&'static str>) -> Self {
            Self {
                calls: RefCell::new(Vec::new()),
                fail,
            }
        }
        fn record(&self, call: &'static str) -> tauri::Result<()> {
            self.calls.borrow_mut().push(call);
            if self.fail == Some(call) {
                Err(tauri::Error::WindowNotFound)
            } else {
                Ok(())
            }
        }
    }

    impl MainWindow for Recorder {
        fn unminimize(&self) -> tauri::Result<()> {
            self.record("unminimize")
        }
        fn show(&self) -> tauri::Result<()> {
            self.record("show")
        }
        fn set_focus(&self) -> tauri::Result<()> {
            self.record("set_focus")
        }
        fn close(&self) -> tauri::Result<()> {
            self.record("close")
        }
        fn ask_for_settings(&self) -> tauri::Result<()> {
            self.record("settings")
        }
    }

    #[test]
    fn settings_brings_the_window_forward_before_it_asks_for_the_screen() {
        let window = Recorder::new(None);
        open_settings(&window);
        assert_eq!(
            *window.calls.borrow(),
            vec!["unminimize", "show", "set_focus", "settings"]
        );
        let window = Recorder::new(Some("show"));
        open_settings(&window);
        assert_eq!(window.calls.borrow().last(), Some(&"settings"));
    }

    #[test]
    fn quit_brings_the_window_forward_before_its_prompt_opens() {
        let window = Recorder::new(None);
        request_close(&window).unwrap();
        assert_eq!(
            *window.calls.borrow(),
            vec!["unminimize", "show", "set_focus", "close"]
        );
    }

    #[test]
    fn quit_still_asks_to_close_when_the_window_cannot_be_brought_forward() {
        let window = Recorder::new(Some("show"));
        request_close(&window).unwrap();
        assert_eq!(window.calls.borrow().last(), Some(&"close"));
    }

    #[test]
    fn quit_reports_a_close_request_that_could_not_be_sent() {
        let window = Recorder::new(Some("close"));
        assert!(request_close(&window).is_err());
    }

    #[test]
    fn quit_closes_the_main_window_so_its_prompt_answers() {
        assert_eq!(
            menu_action(QUIT_MENU_ID, true, true),
            Some(MenuAction::CloseMainWindow)
        );
    }

    #[test]
    fn quit_ends_the_app_when_no_window_is_left_to_ask() {
        assert_eq!(
            menu_action(QUIT_MENU_ID, false, true),
            Some(MenuAction::Exit)
        );
    }

    #[test]
    fn settings_opens_the_settings_screen_in_the_main_window() {
        assert_eq!(
            menu_action(SETTINGS_MENU_ID, true, true),
            Some(MenuAction::OpenSettings)
        );
        assert_eq!(menu_action(SETTINGS_MENU_ID, false, true), None);
    }

    /// A build that refused to start keeps its window hidden behind the message: the menu
    /// never shows it again. Quit ends the app; Settings… does nothing.
    #[test]
    fn the_menu_never_brings_back_the_window_of_a_refused_start() {
        assert_eq!(
            menu_action(QUIT_MENU_ID, true, false),
            Some(MenuAction::Exit)
        );
        assert_eq!(menu_action(SETTINGS_MENU_ID, true, false), None);
    }

    /// The payloads one window heard.
    type Heard = Arc<Mutex<Vec<String>>>;

    /// Listens for the menu event in the main window and in another webview window.
    fn listening_windows(
        started: Option<bool>,
    ) -> (tauri::App<tauri::test::MockRuntime>, Heard, Heard) {
        let app = tauri::test::mock_app();
        if let Some(started) = started {
            app.manage(Started(started));
        }
        let heard = |label: &str| {
            let window = WebviewWindowBuilder::new(&app, label, WebviewUrl::default())
                .build()
                .unwrap();
            let heard = Arc::new(Mutex::new(Vec::new()));
            let seen = heard.clone();
            window.listen(MENU_EVENT, move |event| {
                seen.lock().unwrap().push(event.payload().to_string());
            });
            heard
        };
        let main = heard(MAIN_WINDOW);
        let other = heard("other");
        (app, main, other)
    }

    #[test]
    fn settings_asks_only_the_main_window_for_the_settings_screen() {
        let (app, main, other) = listening_windows(Some(true));
        on_menu_event(app.handle(), SETTINGS_MENU_ID);
        // The WebView follows only the actions it knows (`apps/desktop/src/app-menu.ts`).
        assert_eq!(*main.lock().unwrap(), ["\"settings\""]);
        assert!(
            other.lock().unwrap().is_empty(),
            "sent to the main window only"
        );
        // Another menu item's id never asks for Settings.
        on_menu_event(app.handle(), "copy");
        assert_eq!(main.lock().unwrap().len(), 1);
    }

    #[test]
    fn settings_does_nothing_unless_the_app_started() {
        for started in [Some(false), None] {
            let (app, main, other) = listening_windows(started);
            on_menu_event(app.handle(), SETTINGS_MENU_ID);
            assert!(main.lock().unwrap().is_empty(), "{started:?}");
            assert!(other.lock().unwrap().is_empty(), "{started:?}");
        }
    }

    /// The event and action the host sends are the ones the WebView follows.
    #[test]
    fn the_menu_event_matches_what_the_webview_follows() {
        let webview = include_str!("../../src/app-menu.ts");
        assert_eq!(MENU_EVENT, "dewee://menu");
        assert!(webview.contains(&format!("MENU_EVENT = \"{MENU_EVENT}\";")));
        assert!(webview.contains(&format!("{{ {OPEN_SETTINGS}: \"/settings\" }}")));
    }

    #[test]
    fn other_menu_items_are_left_to_the_platform() {
        assert_eq!(menu_action("copy", true, true), None);
        assert_eq!(menu_action("", false, false), None);
    }

    #[test]
    fn allows_only_http_links() {
        assert!(validate_external_url("https://dewee.sh/sso").is_ok());
        assert!(validate_external_url("http://localhost:8080").is_ok());
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("not a url").is_err());
    }

    #[test]
    fn rejects_user_info() {
        assert!(validate_external_url("https://dewee.sh@evil.example/").is_err());
        assert!(validate_external_url("https://user:pass@dewee.sh/").is_err());
        assert!(validate_external_url("https://:pass@dewee.sh/").is_err());
    }
}
