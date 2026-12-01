//! Dewee Desktop native host.
//!
//! The host owns credentials, network and OS integration. The WebView reaches only
//! the commands registered here, each with typed and validated input.

use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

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
                // Never end the app behind the prompt's back: if the close request
                // cannot be sent, the app stays open and the user can quit again.
                if let Err(error) = window.close() {
                    eprintln!("Quit: could not ask the main window to close: {error}");
                }
            }
        }
        Some(MenuAction::Exit) => app.exit(0),
        None => {}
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
    use tauri::menu::{AboutMetadata, Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu};

    let menu = Menu::default(app)?;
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
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![open_external])
        .on_menu_event(|app, event| on_menu_event(app, event.id().as_ref()));
    #[cfg(target_os = "macos")]
    let builder = builder.menu(macos_menu);
    builder
        .run(tauri::generate_context!())
        .expect("error while running Dewee Desktop");
}

#[cfg(test)]
mod tests {
    use super::{macos_menu, menu_action, validate_external_url, MenuAction, QUIT_MENU_ID};
    use tauri::menu::{Menu, MenuItemKind, Submenu};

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
