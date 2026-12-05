//! The vendored v1 contract fixtures, run through the full parse of a desktop command:
//! envelope, action table and mode check. Execute-time refusals are checked in the broker
//! crate.

use dewee_desktop_control::{
    parse_desktop_command, parse_grant_create, parse_grant_request, CaptureRegistry,
    CaptureTransform, DesktopAction,
};
use dewee_device_protocol::{parse_command, FailureCode, ResourceRef};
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
    // One per action, plus a region capture and a scroll at its bounds.
    assert_eq!(files.len(), 18, "{files:?}");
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
    // Unknown action, pointer without a capture, control action under observe, a
    // malformed region, malformed drag points, a fractional or out-of-range coordinate,
    // a scroll out of range, a fractional count, a control character in typed text, a
    // zero scroll, a negative zero, a max_width out of range, a key combo with two keys or
    // a repeated key, a click modifier that is not one or is repeated, a control character
    // on the clipboard, a capture or focus whose args name another target, an optional
    // argument given as null, a wait of zero or too long, a count out of range, a region
    // coordinate out of range, an unknown button, format or key, a display_id without a
    // display target, typed text too long, too many keys and a malformed capture_id.
    assert_eq!(through_the_table, 33);
}

#[test]
fn every_grant_request_fixture_parses_or_is_refused_with_its_code() {
    let valid = names("request.computer.grant.create", ".json");
    assert_eq!(valid.len(), 2, "{valid:?}");
    for name in &valid {
        let g = parse_grant_create(&read(name)).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert!(!g.consent_id.is_empty(), "{name}");
    }
    let sidecars = names("invalid.request.computer.grant.create.", ".expect.json");
    assert_eq!(sidecars.len(), 4, "{sidecars:?}");
    for sidecar in &sidecars {
        let expect: Value = serde_json::from_slice(&read(sidecar)).unwrap();
        assert_eq!(expect["refused_at"], "parse", "{sidecar}");
        let fixture = expect["fixture"].as_str().expect("fixture name");
        let want: FailureCode =
            serde_json::from_value(expect["code"].clone()).expect("contract code");
        assert_eq!(
            parse_grant_create(&read(fixture)).map(|_| ()),
            Err(want),
            "{fixture}"
        );
    }
}

#[test]
fn every_grant_request_event_fixture_parses_or_is_refused_with_its_code() {
    let r = parse_grant_request(&read("event.computer.grant.request.json")).unwrap();
    assert_eq!(r.agent_name, "Research assistant");
    assert_eq!(
        r.reason.as_deref(),
        Some("Fill in the expense form you asked about")
    );
    let sidecars = names("invalid.event.computer.grant.request.", ".expect.json");
    assert_eq!(sidecars.len(), 3, "{sidecars:?}");
    for sidecar in &sidecars {
        let expect: Value = serde_json::from_slice(&read(sidecar)).unwrap();
        assert_eq!(expect["refused_at"], "parse", "{sidecar}");
        let fixture = expect["fixture"].as_str().expect("fixture name");
        let want: FailureCode =
            serde_json::from_value(expect["code"].clone()).expect("contract code");
        assert_eq!(
            parse_grant_request(&read(fixture)).map(|_| ()),
            Err(want),
            "{fixture}"
        );
    }
}

/// A pointer action's capture must have been taken inside the resource the command acts
/// on: a live capture taken under another app is refused with the sidecar's code.
#[test]
fn a_capture_taken_under_another_app_is_refused_with_its_code() {
    let name = "refused.command.capture_outside_resource.json";
    let expect: Value =
        serde_json::from_slice(&read(&name.replace(".json", ".expect.json"))).unwrap();
    assert_eq!(expect["refused_at"], "execute");
    let (cmd, action) = parse_desktop_command(&read(name)).unwrap();
    let (_, points) = action.capture_points().expect("a pointer action");
    let captured_app = expect["given"]["captures"][0]["app_id"].as_str().unwrap();
    let mut captures = CaptureRegistry::new();
    let transform = CaptureTransform {
        display: None,
        origin_x: 0.0,
        origin_y: 0.0,
        scale: 1.0,
        width: 1000,
        height: 1000,
    };
    let now = cmd.issued_at_ms;
    let other = ResourceRef::new(format!("app:{captured_app}")).unwrap();
    let id = captures.record(other, transform.clone(), now, 0).unwrap();
    let err = captures
        .map(&id, &cmd.resource, &points, now, 0)
        .unwrap_err();
    assert_eq!(err.code().as_str(), expect["code"]);
    // The same capture taken under the command's own resource maps.
    let own = captures
        .record(cmd.resource.clone(), transform, now, 0)
        .unwrap();
    assert!(captures.map(&own, &cmd.resource, &points, now, 0).is_ok());
}
