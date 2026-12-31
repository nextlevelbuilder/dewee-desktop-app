//! The vendored v1 contract fixtures, run through the full parse of a desktop command:
//! envelope, action table and mode check. Execute-time refusals are checked in the broker
//! crate.

use dewee_desktop_control::{
    is_elements_command, is_files_command, parse_approval_cancelled, parse_approval_request,
    parse_desktop_command, parse_elements_command, parse_files_command, parse_grant_create,
    parse_grant_request, ApprovalPreview, CaptureRegistry, CaptureTransform, DesktopAction,
    ElementAction, FilesAction, RequiredBy,
};
use dewee_device_protocol::{params_digest, parse_command, FailureCode, ResourceRef};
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

/// A command parsed as the control session routes it: an element command through the
/// element table, a folder command through the folder table, any other through the desktop
/// table. Returns the parsed action's name.
fn parse_any_command(bytes: &[u8]) -> Result<&'static str, FailureCode> {
    match parse_command(bytes) {
        Ok(cmd) if is_elements_command(&cmd) => {
            parse_elements_command(bytes).map(|(_, a)| a.name())
        }
        Ok(cmd) if is_files_command(&cmd) => parse_files_command(bytes).map(|(_, a)| a.name()),
        _ => parse_desktop_command(bytes).map(|(_, a)| a.name()),
    }
}

#[test]
fn every_command_fixture_parses_into_its_action() {
    let files = names("command.", ".json");
    let mut seen = BTreeSet::new();
    for name in &files {
        let raw: Value = serde_json::from_slice(&read(name)).unwrap();
        let action = parse_any_command(&read(name)).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(raw["action"], action, "{name}");
        seen.insert(action);
    }
    let all: BTreeSet<&str> = DesktopAction::NAMES
        .iter()
        .chain(FilesAction::NAMES)
        .chain(ElementAction::NAMES)
        .copied()
        .collect();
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
            parse_any_command(&bytes).map(|_| ()),
            Err(want),
            "{fixture}"
        );
    }
    // Every count comes from the vendored files, so a re-vendor needs no edit here. Some
    // refusals must come from the action table, not the envelope.
    assert!(through_the_table > 0);
}

#[test]
fn every_grant_request_fixture_parses_or_is_refused_with_its_code() {
    let valid = names("request.computer.grant.create", ".json");
    assert!(!valid.is_empty());
    for name in &valid {
        let g = parse_grant_create(&read(name)).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert!(!g.consent_id.is_empty(), "{name}");
    }
    let sidecars = names("invalid.request.computer.grant.create.", ".expect.json");
    assert!(!sidecars.is_empty());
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
    assert!(!sidecars.is_empty());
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

/// Runs every `invalid.<prefix>*` sidecar through `parse`, which must refuse it with the
/// sidecar's code at parse.
fn refusals_match(prefix: &str, parse: fn(&[u8]) -> Result<(), FailureCode>) {
    let sidecars = names(prefix, ".expect.json");
    assert!(!sidecars.is_empty(), "{prefix}");
    for sidecar in &sidecars {
        let expect: Value = serde_json::from_slice(&read(sidecar)).unwrap();
        assert_eq!(expect["refused_at"], "parse", "{sidecar}");
        let fixture = expect["fixture"].as_str().expect("fixture name");
        let want: FailureCode =
            serde_json::from_value(expect["code"].clone()).expect("contract code");
        assert_eq!(parse(&read(fixture)), Err(want), "{fixture}");
    }
}

#[test]
fn every_approval_request_fixture_parses_or_is_refused_with_its_code() {
    for name in names("event.computer.approval.request", ".json") {
        let r = parse_approval_request(&read(&name)).unwrap_or_else(|e| panic!("{name}: {e:?}"));
        // The policy's approvals carry `required_by`; a high-risk action's do not.
        match r.required_by {
            Some(RequiredBy::Policy) => assert!(name.contains(".policy."), "{name}"),
            None => assert_eq!(r.action.as_str(), "files.write", "{name}"),
        }
    }
    // Each policy approval names the digest of its command fixture's own arguments, and its
    // preview is what this device rebuilds from them.
    for action in [
        "pointer.click",
        "keyboard.type",
        "elements.press",
        "elements.set_value",
    ] {
        let short = match action {
            "elements.press" => "element_press",
            "elements.set_value" => "element_set_value",
            _ => action.rsplit('.').next().unwrap(),
        };
        let request = parse_approval_request(&read(&format!(
            "event.computer.approval.request.policy.{short}.json"
        )))
        .unwrap();
        let command = parse_command(&read(&format!("command.{action}.json"))).unwrap();
        assert_eq!(
            request.params_digest,
            params_digest(&command.args),
            "{action}"
        );
        assert_eq!(
            ApprovalPreview::of_command(&command.into_envelope()),
            Some(request.preview),
            "{action}"
        );
    }
    let binary =
        parse_approval_request(&read("event.computer.approval.request.binary.json")).unwrap();
    assert!(binary.preview.binary && binary.preview.content_head.is_none());
    refusals_match("invalid.event.computer.approval.request.", |b| {
        parse_approval_request(b).map(|_| ())
    });
}

#[test]
fn every_approval_cancellation_fixture_parses_or_is_refused_with_its_code() {
    parse_approval_cancelled(&read("event.computer.approval.cancelled.json")).unwrap();
    refusals_match("invalid.event.computer.approval.cancelled.", |b| {
        parse_approval_cancelled(b).map(|_| ())
    });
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

/// Every path to a JSON object in `v`, outside `skip`, the opaque members whose content
/// the contract does not shape.
fn object_paths(v: &Value, path: &mut Vec<String>, skip: &[&str], out: &mut Vec<Vec<String>>) {
    match v {
        Value::Object(map) => {
            out.push(path.clone());
            for (k, child) in map {
                if skip.contains(&k.as_str()) {
                    continue;
                }
                path.push(k.clone());
                object_paths(child, path, skip, out);
                path.pop();
            }
        }
        Value::Array(items) => {
            for (i, child) in items.iter().enumerate() {
                path.push(i.to_string());
                object_paths(child, path, skip, out);
                path.pop();
            }
        }
        _ => {}
    }
}

/// `v` with the object at `path` replaced by the array of its values, in order: the form
/// serde's derived structs would otherwise accept.
fn as_array_at(v: &Value, path: &[String]) -> Value {
    let mut out = v.clone();
    let mut node = &mut out;
    for key in path {
        node = match node {
            Value::Object(map) => map.get_mut(key).unwrap(),
            Value::Array(items) => &mut items[key.parse::<usize>().unwrap()],
            _ => unreachable!(),
        };
    }
    let values: Vec<Value> = node.as_object().unwrap().values().cloned().collect();
    *node = Value::Array(values);
    out
}

#[test]
fn every_struct_in_every_input_refuses_the_array_form() {
    type Parse = fn(&[u8]) -> bool;
    let kinds: [(&str, &[&str], Parse); 6] = [
        ("command.", &[], |b| parse_any_command(b).is_ok()),
        // A result's output is opaque beyond the checks on it; its shape is the action's.
        ("device.", &["output"], |b| {
            dewee_device_protocol::parse_device_message(b).is_ok()
        }),
        ("request.computer.grant.create", &[], |b| {
            parse_grant_create(b).is_ok()
        }),
        ("event.computer.grant.request", &[], |b| {
            parse_grant_request(b).is_ok()
        }),
        ("event.computer.approval.request", &[], |b| {
            parse_approval_request(b).is_ok()
        }),
        ("event.computer.approval.cancelled", &[], |b| {
            parse_approval_cancelled(b).is_ok()
        }),
    ];
    let mut checked = 0;
    for (prefix, skip, parses) in kinds {
        for name in names(prefix, ".json") {
            let bytes = read(&name);
            assert!(parses(&bytes), "{name} parses as it is");
            let v: Value = serde_json::from_slice(&bytes).unwrap();
            let mut paths = Vec::new();
            object_paths(&v, &mut Vec::new(), skip, &mut paths);
            for path in paths {
                let bad = serde_json::to_vec(&as_array_at(&v, &path)).unwrap();
                assert!(!parses(&bad), "{name}: {path:?} as an array");
                checked += 1;
            }
        }
    }
    // The envelope, its mode and approval, args with a region or drag points, results,
    // grant creations and grant requests.
    assert!(checked > 0);
}
