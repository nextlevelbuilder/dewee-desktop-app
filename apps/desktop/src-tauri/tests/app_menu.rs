//! The macOS app menu and its Quit, checked on every platform.
//!
//! AppKit menus can only be built on the process's main thread, and the standard test
//! harness runs each test on a worker thread. So this target has no harness
//! (`harness = false` in `Cargo.toml`): `main` runs every check itself, on the main thread,
//! whatever arguments `cargo test` passes on.

#[path = "../src/app_menu.rs"]
mod app_menu;

use app_menu::{macos_menu, with_quit_app_menu, QUIT_MENU_ID, SETTINGS_MENU_ID};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::process::ExitCode;
use tauri::menu::{Menu, MenuItemKind, PredefinedMenuItem, Submenu};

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

    // Exactly About, separator, Settings…, separator, Hide, Hide Others, Show All, separator
    // and Quit, with no Services submenu: with Services in this menu, AppKit acted on the
    // first Cmd+Q of each process about 3 s late. Predefined items expose no kind at run time,
    // so each is matched by the label the same constructor gives it here (labels differ by
    // platform, not between these kinds); the constructor check below pins the kind.
    //
    // Settings… (third) is this app's own item: Cmd+, opens the Settings screen.
    let settings = app_items[2]
        .as_menuitem()
        .expect("Settings… is a plain item that opens the app's screen");
    assert_eq!(settings.id().as_ref(), SETTINGS_MENU_ID);
    assert_eq!(settings.text().unwrap(), "Settings…");
    let mut app_items = app_items.clone();
    app_items.remove(2);
    let expected = [
        (
            "About",
            PredefinedMenuItem::about(handle, None, None).unwrap(),
        ),
        ("separator", PredefinedMenuItem::separator(handle).unwrap()),
        ("separator", PredefinedMenuItem::separator(handle).unwrap()),
        ("Hide", PredefinedMenuItem::hide(handle, None).unwrap()),
        (
            "Hide Others",
            PredefinedMenuItem::hide_others(handle, None).unwrap(),
        ),
        // Brings back the apps Hide Others hid.
        (
            "Show All",
            PredefinedMenuItem::show_all(handle, None).unwrap(),
        ),
        ("separator", PredefinedMenuItem::separator(handle).unwrap()),
    ];
    let expected_texts: Vec<String> = expected.iter().map(|(_, p)| p.text().unwrap()).collect();
    let labelled: Vec<&String> = expected_texts.iter().filter(|t| !t.is_empty()).collect();
    assert_eq!(
        labelled.len(),
        4,
        "About, Hide, Hide Others and Show All have labels"
    );
    let mut distinct = labelled.clone();
    distinct.sort_unstable();
    distinct.dedup();
    assert_eq!(
        distinct.len(),
        labelled.len(),
        "About, Hide, Hide Others and Show All are told apart by label: {labelled:?}"
    );
    assert_eq!(
        app_items.len(),
        expected.len() + 1,
        "seven standard items and Quit, besides Settings…"
    );
    for (index, ((what, _), text)) in expected.iter().zip(&expected_texts).enumerate() {
        let item = app_items[index]
            .as_predefined_menuitem()
            .unwrap_or_else(|| panic!("item {index} is the predefined {what}"));
        assert_eq!(&item.text().unwrap(), text, "item {index} is {what}");
    }
    assert!(
        !app_items.iter().any(|item| item
            .as_predefined_menuitem()
            .is_some_and(|p| p.text().is_ok_and(|t| t.contains("Services")))),
        "no Services submenu in the app menu"
    );

    // Every other standard menu (Edit, Window, ...) is kept, in order.
    let others: Vec<String> = submenu_texts(&standard)
        .into_iter()
        .filter(|t| *t != name)
        .collect();
    assert_eq!(submenu_texts(&menu)[1..].to_vec(), others);
    assert!(others.iter().any(|t| t == "Edit") && others.iter().any(|t| t == "Window"));
}

fn the_default_app_menu_and_its_terminating_quit_are_replaced() {
    // macOS's default menu starts with an app menu holding the predefined Quit, which
    // sends terminate:. Other platforms have none, so build one to replace.
    let app = tauri::test::mock_app();
    let handle = app.handle();
    let name = handle.package_info().name.clone();
    let predefined_quit = PredefinedMenuItem::quit(handle, None).unwrap();
    let default_app_menu = Submenu::with_items(handle, &name, true, &[&predefined_quit]).unwrap();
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

/// The code of a Rust source without whitespace or comments (`//` to the end of the line,
/// and `/* */` blocks, which nest), so a comment naming a constructor neither counts nor
/// matches. Comment markers inside a string literal are code.
fn code_of(source: &str) -> String {
    let mut code = String::new();
    let mut chars = source.chars().peekable();
    let (mut in_string, mut escaped) = (false, false);
    while let Some(c) = chars.next() {
        if in_string {
            code.push(c);
            match c {
                _ if escaped => escaped = false,
                '\\' => escaped = true,
                '"' => in_string = false,
                _ => {}
            }
            continue;
        }
        match (c, chars.peek()) {
            ('/', Some('/')) => {
                for c in chars.by_ref() {
                    if c == '\n' {
                        break;
                    }
                }
            }
            ('/', Some('*')) => {
                chars.next();
                let mut depth = 1;
                while depth > 0 {
                    match (chars.next(), chars.peek()) {
                        (Some('/'), Some('*')) => {
                            chars.next();
                            depth += 1;
                        }
                        (Some('*'), Some('/')) => {
                            chars.next();
                            depth -= 1;
                        }
                        (None, _) => break,
                        _ => {}
                    }
                }
            }
            ('"', _) => {
                in_string = true;
                code.push(c);
            }
            _ => code.push(c),
        }
    }
    code.split_whitespace().collect()
}

fn the_source_check_reads_code_not_comments() {
    let source = concat!(
        "    // PredefinedMenuItem::hide(app, None)?,\n",
        "    /// PredefinedMenuItem::quit\n",
        "let x = 1; // PredefinedMenuItem::show_all(app, None)?,\n",
        "let y /* PredefinedMenuItem::about(app, None, None)?, /* nested */ still */ = 2;\n",
        "/*\n  &PredefinedMenuItem::separator(app)?,\n*/\n",
        "let z = \"a // b /* c */ \\\" d\"; // PredefinedMenuItem::quit\n",
    );
    assert_eq!(code_of(source), "letx=1;lety=2;letz=\"a//b/*c*/\\\"d\";");
}

/// Tauri exposes no predefined item's kind (what it does) at run time, and a label can be
/// given to any kind, so the check above cannot tell Show All from, say, Hide labelled
/// "Show All". The app menu's source must build each item with its own predefined
/// constructor and default label, in order, and no other predefined item.
fn the_app_menu_items_come_from_their_predefined_constructors() {
    let code = code_of(include_str!("../src/app_menu.rs"));
    let items = concat!(
        "&[&PredefinedMenuItem::about(app,None,Some(about))?,",
        "&PredefinedMenuItem::separator(app)?,",
        "&settings,",
        "&PredefinedMenuItem::separator(app)?,",
        "&PredefinedMenuItem::hide(app,None)?,",
        "&PredefinedMenuItem::hide_others(app,None)?,",
        "&PredefinedMenuItem::show_all(app,None)?,",
        "&PredefinedMenuItem::separator(app)?,",
        "&quit,],",
    );
    assert_eq!(
        code.matches(items).count(),
        1,
        "the app menu items: {items}"
    );
    assert_eq!(code.matches("PredefinedMenuItem::").count(), 7);
    // Settings… is this app's item, with the standard Cmd+, shortcut.
    let settings = concat!(
        "letsettings=MenuItem::with_id(app,SETTINGS_MENU_ID,\"Settings…\",true,",
        "Some(\"CmdOrCtrl+,\"),)?;",
    );
    assert_eq!(code.matches(settings).count(), 1, "{settings}");
}

fn main() -> ExitCode {
    let checks: [(&str, fn()); 4] = [
        (
            "the_app_menu_quits_through_the_main_window_and_keeps_the_standard_menus",
            the_app_menu_quits_through_the_main_window_and_keeps_the_standard_menus,
        ),
        (
            "the_default_app_menu_and_its_terminating_quit_are_replaced",
            the_default_app_menu_and_its_terminating_quit_are_replaced,
        ),
        (
            "the_app_menu_items_come_from_their_predefined_constructors",
            the_app_menu_items_come_from_their_predefined_constructors,
        ),
        (
            "the_source_check_reads_code_not_comments",
            the_source_check_reads_code_not_comments,
        ),
    ];
    let mut failed = 0;
    for (name, check) in checks {
        // A failed assertion panics; report it and go on to the next check.
        let ok = catch_unwind(AssertUnwindSafe(check)).is_ok();
        println!("test {name} ... {}", if ok { "ok" } else { "FAILED" });
        if !ok {
            failed += 1;
        }
    }
    println!(
        "app_menu: {} passed, {failed} failed",
        checks.len() - failed
    );
    if failed == 0 {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
