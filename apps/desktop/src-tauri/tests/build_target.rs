//! Where a build signs in and which app it is are fixed when it is built.
//!
//! The Dewee Cloud target is read only at compile time, and the app's identity and Cloud
//! target never come from the environment at run time. The beta overlay changes the app's
//! identity and nothing else.
//!
//! One exception, pinned below: on Linux, `src/end_session.rs` reads `APPIMAGE`, `HOME`,
//! `XDG_DATA_HOME` and `XDG_DATA_DIRS`, only to pick the app id it sends with the logout
//! inhibit (an integrated AppImage's desktop file). Nothing else may read the environment.
//! clippy.toml refuses `std::env::var`, `var_os`, `vars` and `vars_os` too, however they are
//! imported; only that function lifts it.

use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

const CLOUD_TARGET: &str = "VITE_DEWEE_CLOUD_ISSUER";

/// What the Linux logout inhibit reads to pick its app id, and nothing else.
const LINUX_INHIBIT_READS: [&str; 4] = ["APPIMAGE", "HOME", "XDG_DATA_HOME", "XDG_DATA_DIRS"];

fn manifest_dir() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
}

fn rust_sources(dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            found.extend(rust_sources(&path));
        } else if path.extension() == Some("rs".as_ref()) {
            found.push(path);
        }
    }
    found
}

fn read_json(name: &str) -> Value {
    let text = fs::read_to_string(manifest_dir().join(name)).unwrap();
    serde_json::from_str(&text).unwrap()
}

#[test]
fn the_cloud_target_is_read_only_when_the_app_is_compiled() {
    let sources = rust_sources(&manifest_dir().join("src"));
    assert!(!sources.is_empty());
    let mut reads = 0;
    for path in sources {
        let text: String = fs::read_to_string(&path)
            .unwrap()
            .split_whitespace()
            .collect();
        let name = path.display();
        // No run-time environment read anywhere (`std::env::var`, `var_os` or `vars`),
        // except the logout inhibit's four, in `src/end_session.rs` itself, each read once.
        // Nor a way around the check: `std::env` under another name, `var` imported in a
        // group, or libc's `getenv`.
        assert!(
            !text.contains("getenv"),
            "{name} reads the environment through getenv"
        );
        assert!(
            !text.contains("std::envas") && !text.contains("std::{env"),
            "{name} names std::env otherwise"
        );
        for group in text.split("env::{").skip(1) {
            let group = group.split('}').next().unwrap_or("");
            assert!(
                !group.contains("var"),
                "{name} imports an environment read in a group"
            );
        }
        if path == manifest_dir().join("src").join("end_session.rs") {
            assert_eq!(
                text.matches("env::var").count(),
                1,
                "{name} reads the environment beyond `use std::env::var_os;`"
            );
            assert_eq!(text.matches("usestd::env::var_os;").count(), 1, "{name}");
            assert_eq!(
                text.matches("var_os(").count(),
                LINUX_INHIBIT_READS.len(),
                "{name} reads the environment beyond {LINUX_INHIBIT_READS:?}"
            );
            for variable in LINUX_INHIBIT_READS {
                assert_eq!(
                    text.matches(&format!("var_os(\"{variable}\")")).count(),
                    1,
                    "{name} reads {variable} once"
                );
            }
        } else {
            assert!(!text.contains("env::var"), "{name} reads the environment");
            assert!(!text.contains("var_os("), "{name} reads the environment");
        }
        let named = text.matches(CLOUD_TARGET).count();
        let compiled = text
            .matches("option_env!(\"VITE_DEWEE_CLOUD_ISSUER\")")
            .count();
        assert_eq!(
            named, compiled,
            "{name} names {CLOUD_TARGET} outside option_env!"
        );
        reads += compiled;
    }
    assert!(reads >= 1, "the issuer reads {CLOUD_TARGET}");
}

/// The first layer: clippy (run with -D warnings) refuses every `std::env` read however it is
/// imported, and only the logout inhibit's `app_id` (and the pinned HTTP client builder) may
/// lift that. The source scan above is the second layer.
#[test]
fn clippy_refuses_environment_reads_outside_the_logout_inhibit() {
    let config: String = fs::read_to_string(manifest_dir().join("clippy.toml"))
        .unwrap()
        .split_whitespace()
        .collect();
    for read in ["var", "var_os", "vars", "vars_os"] {
        assert!(
            config.contains(&format!("{{path=\"std::env::{read}\",")),
            "clippy.toml refuses std::env::{read}"
        );
    }
    let mut allowed = Vec::new();
    for path in rust_sources(&manifest_dir().join("src")) {
        let text: String = fs::read_to_string(&path)
            .unwrap()
            .split_whitespace()
            .collect();
        let count = text.matches("clippy::disallowed_methods").count();
        if count > 0 {
            let relative = path.strip_prefix(manifest_dir().join("src")).unwrap();
            allowed.push((relative.to_string_lossy().replace('\\', "/"), count));
        }
        if path == manifest_dir().join("src").join("end_session.rs") {
            assert!(
                text.contains("#[allow(clippy::disallowed_methods)]fnapp_id("),
                "the allow sits on app_id"
            );
        }
    }
    allowed.sort();
    assert_eq!(
        allowed,
        [
            ("auth/api.rs".to_string(), 1),
            ("end_session.rs".to_string(), 1)
        ],
        "only the HTTP client builder and app_id lift clippy's refusals"
    );
}

/// The app code outside its tests: each file up to its first `#[cfg(test)]`, without test files.
fn app_code() -> Vec<(PathBuf, String)> {
    rust_sources(&manifest_dir().join("src"))
        .into_iter()
        .filter(|path| !path.to_string_lossy().ends_with("_tests.rs"))
        .map(|path| {
            let text = fs::read_to_string(&path).unwrap().replace("\r\n", "\n");
            let code = text.split("#[cfg(test)]").next().unwrap_or("").to_string();
            (path, code)
        })
        .collect()
}

/// The secure store, the data folder and the rest follow the identifier the build was given.
/// No app code names an identity except the two constants the start check compares, and the
/// store's name comes from the bundled config, never from the stable constant.
#[test]
fn no_app_code_hard_codes_an_identity() {
    let mut defined = 0;
    for (path, code) in app_code() {
        let name = path.display();
        defined += code.matches("\"sh.dewee.desktop\"").count();
        defined += code.matches("\"sh.dewee.desktop.beta\"").count();
        let uses = code.matches("sh.dewee.desktop").count();
        let constants = code.matches("const STABLE_IDENTIFIER").count()
            + code.matches("const BETA_IDENTIFIER").count();
        assert_eq!(
            uses, constants,
            "{name} names an identity outside its constant"
        );
        for constant in ["STABLE_IDENTIFIER", "BETA_IDENTIFIER"] {
            let named = code.matches(constant).count();
            let allowed = code.matches(&format!("const {constant}")).count()
                + code.matches(&format!("{constant} =>")).count();
            assert_eq!(
                named, allowed,
                "{name} uses {constant} beyond the start check"
            );
        }
    }
    assert_eq!(defined, 2, "both identities are defined once");
}

/// The start wires the checked plan through: the session follows `session_service` with this
/// build's target, and the store and the snapshot both use the service it returns.
#[test]
fn the_start_uses_the_checked_service_for_the_store_and_the_snapshot() {
    let path = manifest_dir().join("src").join("auth_commands.rs");
    let text = fs::read_to_string(path).unwrap();
    let code: String = text
        .split("#[cfg(test)]")
        .next()
        .unwrap()
        .split_whitespace()
        .collect();
    for wiring in [
        "letdemo=demo_build(tauri::is_dev(),option_env!(\"VITE_DEWEE_DEMO\"));",
        "session_service(demo,identifier,issuer::CLOUD_ISSUER)?",
        "KeyringStore::new(service)",
        "secure_store_entry:service,",
        // Only the identity check says "a different Dewee Cloud"; other start failures do not.
        "api:Api::new().map_err(StartError::Setup)?,",
    ] {
        assert_eq!(code.matches(wiring).count(), 1, "{wiring}");
    }
    assert_eq!(code.matches("KeyringStore::new(").count(), 1);
}

#[test]
fn the_beta_overlay_changes_only_the_app_identity() {
    let stable = read_json("tauri.conf.json");
    let beta = read_json("tauri.beta.conf.json");
    let mut keys: Vec<&str> = beta
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        ["$schema", "identifier", "mainBinaryName", "productName"]
    );
    assert_eq!(stable["identifier"], "sh.dewee.desktop");
    assert_eq!(stable["productName"], "Dewee");
    // Each value differs from stable's, so beta installs beside stable instead of over it:
    // its own install folder and uninstall entry (product name), binary (main binary name),
    // and data folder, WebView profile, secure-store entries and lock (identifier).
    for key in ["identifier", "productName"] {
        assert!(beta[key].is_string(), "{key}");
        assert_ne!(beta[key], stable[key], "{key}");
    }
    // Stable names no binary, so its binary is the Cargo package's.
    assert!(stable.get("mainBinaryName").is_none());
    let beta_binary = beta["mainBinaryName"].as_str().unwrap();
    assert_ne!(beta_binary, env!("CARGO_PKG_NAME"));
    assert_eq!(beta_binary, "dewee-desktop-beta");
    assert_eq!(beta["identifier"], "sh.dewee.desktop.beta");
}

/// The window's title is the product name, so beta's reads "Dewee Beta" and stable's keeps
/// the title its config gives it.
#[test]
fn the_window_is_titled_with_the_product_name() {
    let stable = read_json("tauri.conf.json");
    assert_eq!(stable["app"]["windows"][0]["title"], stable["productName"]);
    let path = manifest_dir().join("src").join("lib.rs");
    let text = fs::read_to_string(path).unwrap();
    let code: String = text.split_whitespace().collect();
    assert!(code.contains(
        "ifletSome(window)=app.get_webview_window(MAIN_WINDOW){window.set_title(&app.package_info().name)?;}"
    ));
}

/// A build that may not sign in starts with no session, then says why and closes, instead
/// of failing silently in a windowless process.
#[test]
fn a_start_refusal_is_shown_before_the_app_closes() {
    let path = manifest_dir().join("src").join("lib.rs");
    let text = fs::read_to_string(path).unwrap();
    let code: String = text
        .split("#[cfg(test)]")
        .next()
        .unwrap()
        .split_whitespace()
        .collect();
    for wiring in [
        "let(session,refused)=auth_commands::start(auth_commands::create(app.handle()));",
        // The menu knows whether the app started before a refusal hides the window.
        "app.manage(Started(refused.is_none()));app.manage(session);",
        "app.manage(session);ifletSome(error)=refused{refuse_to_start(app.handle(),&error);}",
        ".message(error.message(&name))",
        ".plugin(tauri_plugin_dialog::init())",
        ".kind(MessageDialogKind::Error).show(move|_|handle.exit(1));",
    ] {
        assert_eq!(code.matches(wiring).count(), 1, "{wiring}");
    }
    assert!(!code.contains("auth_commands::create(app.handle())?"));
}
