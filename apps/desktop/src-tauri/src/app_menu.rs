//! The macOS app menu, whose Quit (Cmd+Q) asks the main window to close.
//!
//! Self-contained (only `tauri`), so `tests/app_menu.rs` compiles it into a test binary
//! that runs on the process's main thread: AppKit menus can only be built there.

/// Menu id of the app menu's Quit item (Cmd+Q) on macOS.
pub(crate) const QUIT_MENU_ID: &str = "dewee-quit";
/// Menu id of the app menu's Settings… item (Cmd+,) on macOS.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) const SETTINGS_MENU_ID: &str = "dewee-settings";
/// The standard macOS menu, with the app menu's Quit (Cmd+Q) replaced and no Services
/// submenu (see `with_quit_app_menu`). The predefined Quit sends `terminate:`, which
/// ends the app without asking: tao implements no
/// `applicationShouldTerminate:`, so the runtime reports only the final, non-preventable
/// `RunEvent::Exit`. This Quit closes the main window instead (`on_menu_event`). The
/// Dock's Quit and logging out still send `terminate:` directly and are not covered.
///
/// Only macOS installs it; it builds on every platform so the tests check it.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn macos_menu<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> tauri::Result<tauri::menu::Menu<R>> {
    with_quit_app_menu(app, tauri::menu::Menu::default(app)?)
}

/// `menu` with its app menu (the submenu named after the app) replaced by one whose Quit
/// closes the main window. Split from `macos_menu` because only macOS's default menu has
/// an app menu; tests pass one in to check the replacement on every platform.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn with_quit_app_menu<R: tauri::Runtime>(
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
    // Opens the app's Settings screen (`on_menu_event`), as Cmd+, does in a macOS app.
    let settings = MenuItem::with_id(
        app,
        SETTINGS_MENU_ID,
        "Settings…",
        true,
        Some("CmdOrCtrl+,"),
    )?;
    let quit = MenuItem::with_id(
        app,
        QUIT_MENU_ID,
        format!("Quit {}", pkg.name),
        true,
        Some("CmdOrCtrl+Q"),
    )?;
    // The standard macOS app menu (About, Settings…, Hide, Hide Others, Show All, Quit), with
    // this Quit
    // and without the Services submenu. `Menu::default` has no Show All, so without it Hide
    // Others could not be undone from this menu.
    // With Services in this menu, AppKit took about 3 s to act on the first Cmd+Q of each
    // process on a macOS 15 runner, while a click on Quit acted at once; without it, the first
    // Cmd+Q acted within 0.15 s in every sample. The mechanism inside AppKit is not confirmed.
    let app_menu = Submenu::with_items(
        app,
        pkg.name.clone(),
        true,
        &[
            &PredefinedMenuItem::about(app, None, Some(about))?,
            &PredefinedMenuItem::separator(app)?,
            &settings,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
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
