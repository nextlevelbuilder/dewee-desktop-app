//! Every capability file applies to the main webview only.
//!
//! Capabilities name the main webview by its label (`webviews`), the field Tauri
//! recommends for fine-grained access control, and carry no `windows` entry.

use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

fn manifest_dir() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
}

/// The label of the main window in `tauri.conf.json`. Its webview takes the same label.
fn main_label() -> String {
    let path = manifest_dir().join("tauri.conf.json");
    let config: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    let windows = config["app"]["windows"].as_array().expect("app.windows");
    assert_eq!(windows.len(), 1, "one configured window");
    windows[0]["label"]
        .as_str()
        .expect("the main window has a label")
        .to_string()
}

/// Every file under `capabilities/`, as Tauri's build reads them (`capabilities/**/*`).
fn capability_files(dir: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            files.extend(capability_files(&path));
        } else {
            files.push(path);
        }
    }
    files.sort();
    files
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
    Ok(())
}

#[test]
fn every_capability_applies_to_the_main_webview_only() {
    let main = main_label();
    let files = capability_files(&manifest_dir().join("capabilities"));
    let mut checked = 0;
    for path in files {
        let name = path.display();
        // Tauri's build loads `.json`, `.json5` and `.toml` capabilities and skips other files.
        match path.extension().and_then(|e| e.to_str()) {
            Some("json") => {}
            Some("json5" | "toml") => {
                panic!("{name}: capabilities are JSON so this test reads them")
            }
            _ => continue,
        }
        checked += 1;
        let capability: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap())
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        if let Err(reason) = check_capability(&capability, &main) {
            panic!("{name}: {reason}");
        }
    }
    assert!(checked > 0, "the app has capability files");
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
