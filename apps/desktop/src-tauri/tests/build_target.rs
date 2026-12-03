//! Where a build signs in and which app it is are fixed when it is built.
//!
//! The Dewee Cloud target is read only at compile time, and nothing in the app reads the
//! environment at run time. The beta overlay changes the app's identity and nothing else.

use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

const CLOUD_TARGET: &str = "VITE_DEWEE_CLOUD_ISSUER";

include!("../build_origin.rs");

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
        // No run-time environment read anywhere: `std::env::var`, `var_os` or `vars`.
        assert!(!text.contains("env::var"), "{name} reads the environment");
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
    for key in ["identifier", "mainBinaryName", "productName"] {
        assert!(beta[key].is_string(), "{key}");
        assert_ne!(beta[key], stable[key], "{key}");
    }
    assert_eq!(beta["identifier"], "sh.dewee.desktop.beta");
}

/// `build.rs` takes a target only in the form the issuer compares, so a cloud account is
/// never labelled self-hosted for a trailing slash or a capital letter.
#[test]
fn a_build_takes_only_a_plain_lowercase_https_origin() {
    assert!(is_plain_origin("https://staging.example"));
    assert!(is_plain_origin("https://app-1.staging.example"));
    for bad in [
        "",
        "https://",
        "http://staging.example",
        "https://staging.example/",
        "https://Staging.example",
        "https://staging.example:8443",
        "https://staging.example/path",
        "https://user@staging.example",
        "https://staging..example",
        " https://staging.example",
    ] {
        assert!(!is_plain_origin(bad), "{bad:?}");
    }
}
