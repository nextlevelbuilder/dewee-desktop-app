//! The vendored v1 contract fixtures, run through the full parse of a desktop command:
//! envelope, action table and mode check. Execute-time refusals are checked in the broker
//! crate.

use dewee_desktop_control::{parse_desktop_command, DesktopAction};
use dewee_device_protocol::{parse_command, FailureCode};
use serde_json::Value;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

fn dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../protocol/fixtures/v1")
}

fn read(name: &str) -> Vec<u8> {
    std::fs::read(dir().join(name)).unwrap_or_else(|e| panic!("{name}: {e}"))
}

fn names(prefix: &str, suffix: &str) -> Vec<String> {
    let mut out: Vec<String> = std::fs::read_dir(dir())
        .expect("fixture directory")
        .map(|e| e.expect("fixture entry").file_name().into_string().unwrap())
        .filter(|n| n.starts_with(prefix) && n.ends_with(suffix))
        .collect();
    out.sort();
    out
}

#[test]
fn every_command_fixture_parses_into_its_action() {
    let files = names("command.", ".json");
    assert_eq!(files.len(), 17, "{files:?}");
    let mut seen = BTreeSet::new();
    for name in &files {
        let raw: Value = serde_json::from_slice(&read(name)).unwrap();
        let (cmd, action) =
            parse_desktop_command(&read(name)).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(action.name(), cmd.action.as_str(), "{name}");
        assert_eq!(raw["action"], action.name(), "{name}");
        seen.insert(action.name());
    }
    let all: BTreeSet<&str> = DesktopAction::NAMES.iter().copied().collect();
    assert_eq!(seen, all, "the fixtures cover every action of the table");
}

#[test]
fn every_parse_refusal_fixture_is_refused_with_its_code() {
    let sidecars = names("invalid.command.", ".expect.json");
    assert!(!sidecars.is_empty());
    let mut through_the_table = 0;
    for sidecar in &sidecars {
        let expect: Value = serde_json::from_slice(&read(sidecar)).unwrap();
        if expect["refused_at"] != "parse" {
            continue;
        }
        let fixture = expect["fixture"].as_str().expect("fixture name");
        let want: FailureCode =
            serde_json::from_value(expect["code"].clone()).expect("contract code");
        let bytes = read(fixture);
        if parse_command(&bytes).is_ok() {
            through_the_table += 1;
        }
        assert_eq!(
            parse_desktop_command(&bytes).map(|_| ()),
            Err(want),
            "{fixture}"
        );
    }
    // Unknown action, pointer without a capture, control action under observe.
    assert_eq!(through_the_table, 3);
}
