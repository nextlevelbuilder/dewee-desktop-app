//! Every capability the app is built with applies to the main webview and the app's
//! bundled content only.
//!
//! Capabilities name the main webview by its label (`webviews`), the field Tauri
//! recommends for fine-grained access control, and carry no `windows` or `remote` entry.
//! They live only in `capabilities/`: no config defines one inline, and neither the build
//! script, the context macro nor the app adds one, so this test reads every capability
//! there is. The main label comes from `tauri.conf.json`, the only place windows are
//! declared unless a label is listed in `CODE_WINDOW_LABELS`.

use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

/// The mini-app view scheme (`app_view_scheme::SCHEME`); no capability may name it.
const VIEW_SCHEME: &str = "dewee-app";

/// Labels of the windows the app may build in code. None today: the only window is the
/// one in `tauri.conf.json`. Each window built in code, the lane-4 window included, needs
/// its own reviewed entry here.
const CODE_WINDOW_LABELS: &[&str] = &[];

fn manifest_dir() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
}

fn read_json(path: &Path) -> Value {
    let text = fs::read_to_string(path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

/// The label of the main window in `tauri.conf.json`. Its webview takes the same label.
fn main_label() -> String {
    let config = read_json(&manifest_dir().join("tauri.conf.json"));
    let windows = config["app"]["windows"].as_array().expect("app.windows");
    assert_eq!(windows.len(), 1, "one configured window");
    windows[0]["label"]
        .as_str()
        .expect("the main window has a label")
        .to_string()
}

/// Every file under `dir`, at any depth.
fn files_under(dir: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            files.extend(files_under(&path));
        } else {
            files.push(path);
        }
    }
    files.sort();
    files
}

/// The Tauri config files next to the manifest (`tauri.conf.json`, the platform overlays
/// such as `tauri.windows.conf.json`, and their JSON5 and TOML forms).
fn config_files() -> Vec<PathBuf> {
    let mut configs: Vec<PathBuf> = fs::read_dir(manifest_dir())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            path.is_file()
                && name.starts_with("tauri")
                && (name.ends_with(".conf.json")
                    || name.ends_with(".conf.json5")
                    || name.ends_with(".toml"))
        })
        .collect();
    configs.sort();
    configs
}

/// Why a capability does not apply to exactly the webview labelled `main_label` and the
/// app's bundled content, if it does not.
fn check_capability(capability: &Value, main_label: &str) -> Result<(), String> {
    let object = capability
        .as_object()
        .ok_or("one capability object per file")?;
    if object.contains_key("capabilities") {
        return Err("one capability object per file".into());
    }
    // Any `remote` entry, whatever its shape or URL list, is refused.
    if object.contains_key("remote") {
        return Err("has a `remote` entry; capabilities apply to bundled content only".into());
    }
    if object.contains_key("windows") {
        return Err("has a `windows` entry; name the webview instead".into());
    }
    let webviews = object
        .get("webviews")
        .and_then(Value::as_array)
        .ok_or("no `webviews` entry")?;
    if let Some(pattern) = webviews
        .iter()
        .filter_map(Value::as_str)
        .find(|label| label.contains(['*', '?', '[']))
    {
        return Err(format!("`webviews` uses the wildcard {pattern:?}"));
    }
    if webviews != &[json!(main_label)] {
        return Err(format!("`webviews` is {webviews:?}, not [{main_label:?}]"));
    }
    if capability
        .to_string()
        .to_ascii_lowercase()
        .contains(VIEW_SCHEME)
    {
        return Err(format!("names the `{VIEW_SCHEME}` scheme"));
    }
    Ok(())
}

#[test]
fn every_capability_applies_to_the_main_webview_only() {
    let main = main_label();
    let dir = manifest_dir().join("capabilities");
    let mut checked = 0;
    for path in files_under(&dir) {
        let name = path.display();
        // Tauri's build skips files in a `schemas` folder.
        if path.parent().and_then(Path::file_name) == Some("schemas".as_ref()) {
            continue;
        }
        // Tauri's build loads `.json` and `.toml` capabilities (and `.json5` with its
        // `config-json5` feature) and skips other files.
        match path.extension().and_then(|e| e.to_str()) {
            Some("json") => {}
            Some("json5" | "toml") => {
                panic!("{name}: capabilities are JSON so this test reads them")
            }
            _ => continue,
        }
        checked += 1;
        if let Err(reason) = check_capability(&read_json(&path), &main) {
            panic!("{name}: {reason}");
        }
    }
    assert!(
        checked >= 2,
        "capability files were not found in {}",
        dir.display()
    );
}

#[test]
fn no_config_defines_a_capability_or_another_window() {
    let configs = config_files();
    assert!(
        configs.len() >= 2,
        "config files were not found in {}",
        manifest_dir().display()
    );
    for path in configs {
        let name = path.display();
        assert_eq!(
            path.extension().and_then(|e| e.to_str()),
            Some("json"),
            "{name}: configs are JSON so this test reads them"
        );
        let config = read_json(&path);
        // A config may enable capability files by identifier, never define one inline.
        match &config["app"]["security"]["capabilities"] {
            Value::Null => {}
            Value::Array(entries) => assert!(
                entries.iter().all(Value::is_string),
                "{name} defines a capability inline"
            ),
            other => panic!("{name}: unexpected capabilities {other}"),
        }
        // Only the base config declares windows, so the main label comes from there.
        if path.file_name() != Some("tauri.conf.json".as_ref()) {
            assert!(
                config["app"]["windows"].is_null(),
                "{name} declares windows"
            );
        }
    }
}

/// The Rust sources under `src/`, with line endings normalised.
fn sources() -> Vec<(PathBuf, String)> {
    files_under(&manifest_dir().join("src"))
        .into_iter()
        .filter(|path| path.extension() == Some("rs".as_ref()))
        .map(|path| {
            let text = fs::read_to_string(&path).unwrap().replace("\r\n", "\n");
            (path, text)
        })
        .collect()
}

/// The sources the app is built from: `src/` without its `#[cfg(test)] mod tests { .. }`
/// blocks (written last in each file) and without test-only modules (`#[cfg(test)] mod x;`).
fn app_sources() -> Vec<(PathBuf, String)> {
    let all = sources();
    let mut test_only = Vec::new();
    for (path, text) in &all {
        let dir = path.parent().unwrap();
        for (i, _) in text.match_indices("#[cfg(test)]\n") {
            let next = text[i..].lines().nth(1).unwrap_or_default().trim();
            if let Some(name) = next.strip_prefix("mod ").and_then(|n| n.strip_suffix(';')) {
                test_only.push(dir.join(format!("{name}.rs")));
            }
        }
    }
    all.into_iter()
        .filter(|(path, _)| !test_only.contains(path))
        .map(|(path, text)| {
            let end = text.find("\n#[cfg(test)]\nmod ").unwrap_or(text.len());
            (path, text[..end].to_string())
        })
        .collect()
}

#[test]
fn neither_the_app_nor_its_build_adds_a_capability() {
    for (path, text) in sources() {
        let name = path.display();
        assert!(!text.contains("add_capability"), "{name} adds a capability");
        for (i, _) in text.match_indices("generate_context!(") {
            let call = &text[i..];
            let args = &call[..call.find(')').unwrap_or(call.len())];
            assert!(
                !args.contains("capabilities"),
                "{name} passes capabilities to generate_context!"
            );
        }
    }
    let build = fs::read_to_string(manifest_dir().join("build.rs")).unwrap();
    for call in [".capability(", "capabilities_path_pattern"] {
        assert!(!build.contains(call), "build.rs uses {call}");
    }
}

#[test]
fn the_app_builds_no_unlisted_window_in_code() {
    for (path, code) in app_sources() {
        for needle in [
            "WindowBuilder::new",
            "WindowBuilder::from_config",
            "add_child",
        ] {
            for (i, _) in code.match_indices(needle) {
                let call = &code[i..];
                let call = &call[..call.find(')').map_or(call.len(), |end| end + 1)];
                assert!(
                    CODE_WINDOW_LABELS
                        .iter()
                        .any(|label| call.contains(&format!("\"{label}\""))),
                    "{} builds a window in code (`{call}`); list its label in CODE_WINDOW_LABELS after review",
                    path.display()
                );
            }
        }
    }
}

#[test]
fn app_sources_leave_out_tests() {
    let lib = app_sources()
        .into_iter()
        .find(|(path, _)| path.ends_with("lib.rs"))
        .map(|(_, code)| code)
        .expect("src/lib.rs");
    assert!(lib.contains("generate_context!("), "the app code is kept");
    assert!(!lib.contains("mod tests"), "the test module is left out");
    assert!(!app_sources()
        .iter()
        .any(|(path, _)| path.ends_with("session_tests.rs")));
}

#[test]
fn the_view_scheme_name_is_current() {
    let source = fs::read_to_string(manifest_dir().join("src/app_view_scheme.rs")).unwrap();
    assert!(
        source.contains(&format!("pub const SCHEME: &str = \"{VIEW_SCHEME}\";")),
        "VIEW_SCHEME matches app_view_scheme::SCHEME"
    );
}

#[test]
fn a_capability_naming_a_window_is_rejected() {
    let by_window = json!({ "identifier": "x", "windows": ["main"], "permissions": [] });
    assert!(check_capability(&by_window, "main").is_err());
    let both =
        json!({ "identifier": "x", "windows": ["main"], "webviews": ["main"], "permissions": [] });
    assert!(check_capability(&both, "main").is_err());
}

#[test]
fn a_capability_must_name_only_the_main_webview() {
    let ok = json!({ "identifier": "x", "webviews": ["main"], "permissions": [] });
    assert_eq!(check_capability(&ok, "main"), Ok(()));
    for webviews in [
        json!([]),
        json!(["*"]),
        json!(["ma?n"]),
        json!(["main", "other"]),
        json!(["other"]),
    ] {
        let capability = json!({ "identifier": "x", "webviews": webviews, "permissions": [] });
        assert!(check_capability(&capability, "main").is_err(), "{webviews}");
    }
    let wrapped = json!({ "capabilities": [ok] });
    assert!(check_capability(&wrapped, "main").is_err());
    assert!(check_capability(&json!([ok]), "main").is_err());
}

#[test]
fn a_capability_with_a_remote_entry_is_rejected() {
    for remote in [
        json!({ "urls": ["https://dewee.sh"] }),
        json!({ "urls": [] }),
        json!({}),
        json!(null),
        json!("https://dewee.sh"),
    ] {
        let capability =
            json!({ "identifier": "x", "webviews": ["main"], "remote": remote, "permissions": [] });
        assert!(check_capability(&capability, "main").is_err(), "{remote}");
    }
}

#[test]
fn a_capability_naming_the_view_scheme_is_rejected() {
    let capability = json!({
        "identifier": "x",
        "description": "Dewee-App views",
        "webviews": ["main"],
        "permissions": []
    });
    assert!(check_capability(&capability, "main").is_err());
}
