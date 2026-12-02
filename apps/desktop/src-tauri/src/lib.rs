//! Dewee Desktop native host.
//!
//! The host owns credentials, network and OS integration. The WebView reaches only
//! the commands registered here, each with typed and validated input.

use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

mod auth;
mod auth_commands;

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

/// Menu id of the app menu's Quit item (Cmd+Q) on macOS.
const QUIT_MENU_ID: &str = "dewee-quit";
/// Label of the main window (`tauri.conf.json`).
const MAIN_WINDOW: &str = "main";

/// What a menu item asks for.
#[derive(Debug, PartialEq, Eq)]
enum MenuAction {
    /// Ask the main window to close, as its close button does: the WebView's
    /// unsent-work prompt answers, and the app ends once the last window is gone.
    CloseMainWindow,
    /// No window is left to ask: end the app.
    Exit,
}

fn menu_action(menu_id: &str, has_main_window: bool) -> Option<MenuAction> {
    if menu_id != QUIT_MENU_ID {
        return None;
    }
    Some(if has_main_window {
        MenuAction::CloseMainWindow
    } else {
        MenuAction::Exit
    })
}

fn on_menu_event<R: tauri::Runtime>(app: &tauri::AppHandle<R>, menu_id: &str) {
    let window = app.get_webview_window(MAIN_WINDOW);
    match menu_action(menu_id, window.is_some()) {
        Some(MenuAction::CloseMainWindow) => {
            if let Some(window) = window {
                request_close(&window);
            }
        }
        Some(MenuAction::Exit) => app.exit(0),
        None => {}
    }
}

/// What Quit needs from the main window. A trait so tests can record the order of the
/// calls, which the mock runtime does not keep.
trait QuitWindow {
    fn unminimize(&self) -> tauri::Result<()>;
    fn show(&self) -> tauri::Result<()>;
    fn set_focus(&self) -> tauri::Result<()>;
    fn close(&self) -> tauri::Result<()>;
}

impl<R: tauri::Runtime> QuitWindow for tauri::WebviewWindow<R> {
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
}

/// Ask the window to close, as its close button does, so the WebView's unsent-work prompt
/// answers. The window is restored, shown and focused first: a prompt inside a minimized
/// or hidden window cannot be seen, and Quit would look like it did nothing.
fn request_close(window: &impl QuitWindow) {
    let steps = [
        ("restore", window.unminimize()),
        ("show", window.show()),
        ("focus", window.set_focus()),
    ];
    for (step, result) in steps {
        if let Err(error) = result {
            eprintln!("Quit: could not {step} the main window: {error}");
        }
    }
    // Never end the app behind the prompt's back: if the close request cannot be sent,
    // the app stays open and the user can quit again.
    if let Err(error) = window.close() {
        eprintln!("Quit: could not ask the main window to close: {error}");
    }
}

/// The standard macOS menu, with the app menu's Quit (Cmd+Q) replaced. The predefined
/// Quit sends `terminate:`, which ends the app without asking: tao implements no
/// `applicationShouldTerminate:`, so the runtime reports only the final, non-preventable
/// `RunEvent::Exit`. This Quit closes the main window instead (`on_menu_event`). The
/// Dock's Quit and logging out still send `terminate:` directly and are not covered.
///
/// Only macOS installs it; it builds on every platform so the tests check it.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn macos_menu<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<tauri::menu::Menu<R>> {
    with_quit_app_menu(app, tauri::menu::Menu::default(app)?)
}

/// `menu` with its app menu (the submenu named after the app) replaced by one whose Quit
/// closes the main window. Split from `macos_menu` because only macOS's default menu has
/// an app menu; tests pass one in to check the replacement on every platform.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn with_quit_app_menu<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    menu: tauri::menu::Menu<R>,
) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{AboutMetadata, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu};

    let pkg = app.package_info();
    let config = app.config();
    let about = AboutMetadata {
        name: Some(pkg.name.clone()),
        version: Some(pkg.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config.bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };
    let quit = MenuItem::with_id(
        app,
        QUIT_MENU_ID,
        format!("Quit {}", pkg.name),
        true,
        Some("CmdOrCtrl+Q"),
    )?;
    // The same app menu `Menu::default` builds, but with this Quit.
    let app_menu = Submenu::with_items(
        app,
        pkg.name.clone(),
        true,
        &[
            &PredefinedMenuItem::about(app, None, Some(about))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    // Replace the default app menu, the submenu named after the app (macOS only).
    let default_app_menu = menu.items()?.into_iter().position(|item| match item {
        MenuItemKind::Submenu(submenu) => submenu.text().is_ok_and(|text| text == pkg.name),
        _ => false,
    });
    if let Some(position) = default_app_menu {
        menu.remove_at(position)?;
    }
    menu.prepend(&app_menu)?;
    Ok(menu)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        // First: a second launch hands over to the running app instead of starting
        // another process that would refresh the same stored sign-in.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let session = auth_commands::create(app.handle())?;
            app.manage(session);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_external,
            auth_commands::auth_session,
            auth_commands::auth_discover,
            auth_commands::auth_begin,
            auth_commands::auth_cancel,
            auth_commands::auth_reopen,
            auth_commands::auth_accounts,
            auth_commands::auth_switch,
            auth_commands::auth_sign_out,
            auth_commands::client_workspaces,
            auth_commands::client_agents,
            auth_commands::client_sessions,
            auth_commands::client_history,
            auth_commands::client_abort,
            auth_commands::client_stream,
        ])
        .on_menu_event(|app, event| on_menu_event(app, event.id().as_ref()));
    #[cfg(target_os = "macos")]
    let builder = builder.menu(macos_menu);
    builder
        .run(tauri::generate_context!())
        .expect("error while running Dewee Desktop");
}

#[cfg(test)]
mod tests {
    use super::{
        macos_menu, menu_action, on_menu_event, request_close, validate_external_url,
        with_quit_app_menu, MenuAction, QuitWindow, MAIN_WINDOW, QUIT_MENU_ID,
    };
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use tauri::menu::{Menu, MenuItemKind, PredefinedMenuItem, Submenu};
    use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

    fn submenu_texts<R: tauri::Runtime>(menu: &Menu<R>) -> Vec<String> {
        menu.items()
            .unwrap()
            .iter()
            .filter_map(|item| item.as_submenu().map(|s| s.text().unwrap()))
            .collect()
    }

    fn ids<R: tauri::Runtime>(submenu: &Submenu<R>) -> Vec<String> {
        submenu
            .items()
            .unwrap()
            .iter()
            .map(|item| item.id().as_ref().to_string())
            .collect()
    }

    #[test]
    fn the_app_menu_quits_through_the_main_window_and_keeps_the_standard_menus() {
        let app = tauri::test::mock_app();
        let handle = app.handle();
        let name = handle.package_info().name.clone();
        let menu = macos_menu(handle).unwrap();
        let standard = Menu::default(handle).unwrap();

        // The app menu comes first, named after the app, and ends with this app's Quit.
        let items = menu.items().unwrap();
        let app_menu = items[0].as_submenu().expect("the app menu");
        assert_eq!(app_menu.text().unwrap(), name);
        let app_items = app_menu.items().unwrap();
        let quit = app_items.last().unwrap();
        assert_eq!(quit.id().as_ref(), QUIT_MENU_ID);
        assert!(
            matches!(quit, MenuItemKind::MenuItem(_)),
            "a plain item, not the predefined terminate: Quit"
        );
        assert_eq!(
            quit.as_menuitem().unwrap().text().unwrap(),
            format!("Quit {name}")
        );
        // Exactly one app menu, so the predefined Quit is gone with the default one.
        assert_eq!(
            submenu_texts(&menu).iter().filter(|t| **t == name).count(),
            1
        );
        assert_eq!(
            ids(app_menu)
                .iter()
                .filter(|id| id.as_str() == QUIT_MENU_ID)
                .count(),
            1
        );

        // Every other standard menu (Edit, Window, ...) is kept, in order.
        let others: Vec<String> = submenu_texts(&standard)
            .into_iter()
            .filter(|t| *t != name)
            .collect();
        assert_eq!(submenu_texts(&menu)[1..].to_vec(), others);
        assert!(others.iter().any(|t| t == "Edit") && others.iter().any(|t| t == "Window"));
    }

    #[test]
    fn the_default_app_menu_and_its_terminating_quit_are_replaced() {
        // macOS's default menu starts with an app menu holding the predefined Quit, which
        // sends terminate:. Other platforms have none, so build one to replace.
        let app = tauri::test::mock_app();
        let handle = app.handle();
        let name = handle.package_info().name.clone();
        let predefined_quit = PredefinedMenuItem::quit(handle, None).unwrap();
        let default_app_menu =
            Submenu::with_items(handle, &name, true, &[&predefined_quit]).unwrap();
        let edit = Submenu::new(handle, "Edit", true).unwrap();
        let base = Menu::with_items(handle, &[&default_app_menu, &edit]).unwrap();

        let menu = with_quit_app_menu(handle, base).unwrap();

        assert_eq!(submenu_texts(&menu), vec![name.clone(), "Edit".to_string()]);
        let app_menu = menu.items().unwrap()[0].as_submenu().unwrap().clone();
        let app_ids = ids(&app_menu);
        assert!(app_ids.iter().any(|id| id == QUIT_MENU_ID));
        assert!(
            !app_ids.iter().any(|id| id == predefined_quit.id().as_ref()),
            "the terminate: Quit is gone with the default app menu"
        );
    }

    #[test]
    fn quit_sends_a_close_request_the_prompt_can_refuse_instead_of_destroying_the_window() {
        let app = tauri::test::mock_app();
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
    /// Records the calls Quit makes on the main window; `fail` makes one of them fail.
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

    impl QuitWindow for Recorder {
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
    }

    #[test]
    fn quit_brings_the_window_forward_before_its_prompt_opens() {
        let window = Recorder::new(None);
        request_close(&window);
        assert_eq!(
            *window.calls.borrow(),
            vec!["unminimize", "show", "set_focus", "close"]
        );
    }

    #[test]
    fn quit_still_asks_to_close_when_the_window_cannot_be_brought_forward() {
        let window = Recorder::new(Some("show"));
        request_close(&window);
        assert_eq!(window.calls.borrow().last(), Some(&"close"));
    }

    #[test]
    fn quit_closes_the_main_window_so_its_prompt_answers() {
        assert_eq!(
            menu_action(QUIT_MENU_ID, true),
            Some(MenuAction::CloseMainWindow)
        );
    }

    #[test]
    fn quit_ends_the_app_when_no_window_is_left_to_ask() {
        assert_eq!(menu_action(QUIT_MENU_ID, false), Some(MenuAction::Exit));
    }

    #[test]
    fn other_menu_items_are_left_to_the_platform() {
        assert_eq!(menu_action("copy", true), None);
        assert_eq!(menu_action("", false), None);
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
