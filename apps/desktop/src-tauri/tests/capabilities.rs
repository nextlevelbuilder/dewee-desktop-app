//! Every capability the app is built with applies to the main webview and the app's
//! bundled content only, except one: the mini-app view window's webview (`app-view`) may
//! be granted its reply command and nothing else.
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

/// Labels of the windows the app may build in code. Each needs its own reviewed entry here.
/// - `app-view`: the mini-app view window (`src/app_view_window.rs`), a separate WebView2
///   environment behind a deny-all egress proxy, granted only `allow-app-view-reply`
///   (`VIEW_WINDOW_PERMISSIONS`).
const CODE_WINDOW_LABELS: &[&str] = &["app-view"];

/// The mini-app view window's label, and the only permissions a capability may grant it.
const VIEW_WINDOW: &str = "app-view";
const VIEW_WINDOW_PERMISSIONS: &[&str] = &["allow-app-view-reply"];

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
    if webviews == &[json!(VIEW_WINDOW)] {
        // The view window: its reply command and nothing else.
        let permissions = object.get("permissions").and_then(Value::as_array);
        let expected: Vec<Value> = VIEW_WINDOW_PERMISSIONS.iter().map(|p| json!(p)).collect();
        if permissions != Some(&expected) {
            return Err(format!(
                "the {VIEW_WINDOW} webview may be granted {VIEW_WINDOW_PERMISSIONS:?} only"
            ));
        }
    } else if webviews != &[json!(main_label)] {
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
fn every_capability_applies_to_the_main_webview_or_grants_the_view_window_its_reply_only() {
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

/// `text` without whitespace, so spacing and line breaks cannot hide a name.
fn squash(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace()).collect()
}

/// Test-only files under `src/`, each declared `#[cfg(test)] mod <name>;` in its folder's
/// `mod.rs`. Any other file is app code.
const TEST_ONLY_FILES: &[&str] = &[
    "auth/fake_server.rs",
    "auth/pinning_tests.rs",
    "auth/session_tests.rs",
    "auth/tls_server.rs",
];

/// `text` without its `#[cfg(test)] mod <name> { .. }` blocks. Only each block's
/// brace-balanced body is removed; whatever follows it is kept.
fn strip_test_modules(text: &str) -> String {
    const MARK: &str = "#[cfg(test)]";
    let mut out = String::new();
    let mut rest = text;
    while let Some(i) = rest.find(MARK) {
        let after = &rest[i + MARK.len()..];
        let item = after.trim_start();
        let open = item.strip_prefix("mod ").and_then(|m| {
            let name_end = m.find(|c: char| !(c.is_alphanumeric() || c == '_'))?;
            m[name_end..]
                .trim_start()
                .starts_with('{')
                .then(|| rest.len() - item.len() + item[4..].find('{').unwrap() + 4)
        });
        let Some(open) = open else {
            out.push_str(&rest[..i + MARK.len()]);
            rest = after;
            continue;
        };
        let mut depth = 0;
        let close = rest[open..].char_indices().find_map(|(j, c)| {
            depth += match c {
                '{' => 1,
                '}' => -1,
                _ => 0,
            };
            (depth == 0).then_some(open + j + 1)
        });
        out.push_str(&rest[..i]);
        rest = &rest[close.expect("a test module's braces are balanced")..];
    }
    out.push_str(rest);
    out
}

/// The sources the app is built from: `src/` without test modules and test-only files.
fn app_sources() -> Vec<(PathBuf, String)> {
    let src = manifest_dir().join("src");
    let test_only: Vec<PathBuf> = TEST_ONLY_FILES.iter().map(|f| src.join(f)).collect();
    for path in &test_only {
        let module = path.file_stem().unwrap().to_str().unwrap();
        let parent = fs::read_to_string(path.with_file_name("mod.rs")).unwrap();
        assert!(
            squash(&parent).contains(&format!("#[cfg(test)]mod{module};")),
            "{} is declared test-only",
            path.display()
        );
    }
    sources()
        .into_iter()
        .filter(|(path, _)| !test_only.contains(path))
        .map(|(path, text)| (path, strip_test_modules(&text)))
        .collect()
}

#[test]
fn neither_the_app_nor_its_build_adds_a_capability() {
    for (path, text) in sources() {
        let name = path.display();
        let code = squash(&text);
        assert!(!code.contains("add_capability"), "{name} adds a capability");
        assert!(
            !code.contains("generate_contextas"),
            "{name} renames generate_context!"
        );
        for (i, _) in code.match_indices("generate_context!") {
            assert!(
                code[i..].starts_with("generate_context!()"),
                "{name}: generate_context! takes no arguments"
            );
        }
    }
    let build = fs::read_to_string(manifest_dir().join("build.rs")).unwrap();
    let code = squash(&build);
    for word in ["capability", "capabilities_path_pattern", "include!"] {
        assert!(!code.contains(word), "build.rs mentions {word}");
    }
    assert!(
        !build
            .lines()
            .any(|l| l.trim_start().starts_with("mod ") || l.contains(" mod ")),
        "build.rs declares a module"
    );
}

#[test]
fn the_app_builds_no_unlisted_window_in_code() {
    for (path, code) in app_sources() {
        // Lines naming a reviewed label are allowed; the rest is checked as one squashed text.
        let listed = |line: &&str| {
            CODE_WINDOW_LABELS
                .iter()
                .any(|label| line.contains(&format!("\"{label}\"")))
        };
        let rest = squash(&code.lines().filter(|l| !listed(l)).collect::<String>());
        for name in [
            "WebviewWindowBuilder",
            "WindowBuilder",
            "WebviewBuilder",
            "WebviewWindow::builder",
            "Window::builder",
            "Webview::builder",
            "add_child",
        ] {
            assert!(
                !rest.contains(name),
                "{} names {name}; list the window's label in CODE_WINDOW_LABELS after review",
                path.display()
            );
        }
    }
}

/// Ways to make an HTTP client or send without one. Only `build_client` in `auth/api.rs`
/// may use them, so every request goes through the clients that apply an origin's pins.
const CLIENT_BUILDS: &[&str] = &[
    "Client::builder",
    "ClientBuilder",
    "Client::new",
    "Client::default",
    "reqwest::get",
    "reqwest::blocking",
    "tls_backend_preconfigured",
];

/// `code` without the body of `fn build_client`, and that body.
fn split_build_client(code: &str) -> (String, String) {
    let start = code
        .find("fn build_client(")
        .expect("auth/api.rs has fn build_client");
    let len = code[start..].find("\n}\n").expect("fn build_client ends") + 3;
    let body = code[start..start + len].to_string();
    (format!("{}{}", &code[..start], &code[start + len..]), body)
}

#[test]
fn every_http_client_is_built_in_one_place() {
    let mut factory = None;
    for (path, code) in app_sources() {
        let name = path.display().to_string();
        let rest = if path.ends_with("auth/api.rs") {
            let (rest, body) = split_build_client(&code);
            factory = Some(body);
            rest
        } else {
            code
        };
        let rest = squash(&rest);
        for build in CLIENT_BUILDS {
            assert!(
                !rest.contains(build),
                "{name} uses {build} outside build_client"
            );
        }
    }
    let factory = squash(&factory.expect("src/auth/api.rs"));
    assert_eq!(factory.matches("reqwest::Client::builder()").count(), 1);
}

#[test]
fn the_client_guard_sees_a_client_outside_the_factory() {
    let code = "fn build_client(kind: Kind) -> Client {
    reqwest::Client::builder().build()
}
fn other() {
    let c = reqwest::Client::new();
}
";
    let (rest, body) = split_build_client(code);
    assert!(body.contains("Client::builder"));
    assert!(!rest.contains("Client::builder"));
    assert!(
        rest.contains("Client::new"),
        "code after the factory is still checked"
    );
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

    let text = "fn before() {}\n#[cfg(test)]\nmod tests {\n    fn t() { if true { 1 } else { 2 }; }\n}\nfn after() {}\n#[cfg(test)]\nmod helper;\nfn last() {}\n";
    let kept = strip_test_modules(text);
    assert!(!kept.contains("fn t()"), "the test module is removed");
    for item in ["fn before", "fn after", "fn last"] {
        assert!(kept.contains(item), "{item} is still scanned");
    }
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
fn the_view_window_may_hold_its_reply_command_only() {
    let reply = json!({ "identifier": "x", "webviews": ["app-view"], "permissions": ["allow-app-view-reply"] });
    assert_eq!(check_capability(&reply, "main"), Ok(()));
    for permissions in [
        json!([]),
        json!(["allow-app-view-reply", "core:default"]),
        json!(["core:event:allow-listen"]),
        json!(["allow-auth-session"]),
        json!(["allow-app-view-open"]),
    ] {
        let capability =
            json!({ "identifier": "x", "webviews": ["app-view"], "permissions": permissions });
        assert!(
            check_capability(&capability, "main").is_err(),
            "{permissions}"
        );
    }
    let both = json!({ "identifier": "x", "webviews": ["main", "app-view"], "permissions": ["allow-app-view-reply"] });
    assert!(check_capability(&both, "main").is_err());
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
