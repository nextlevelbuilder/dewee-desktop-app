//! Conformance with the vendored v1 contract fixtures (see `fixtures/README.md`).

use dewee_device_protocol::{
    canonical_params, params_digest, parse_command, parse_device_message, DeviceMessage,
    FailureCode, Outcome, MAX_CAPTURE_RESULT_BYTES, MAX_MESSAGE_BYTES,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

fn dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/v1")
}

fn read(name: &str) -> Vec<u8> {
    std::fs::read(dir().join(name)).unwrap_or_else(|e| panic!("{name}: {e}"))
}

fn manifest() -> Value {
    serde_json::from_slice(&read("manifest.json")).unwrap()
}

fn files() -> Vec<String> {
    manifest()["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["file"].as_str().unwrap().to_string())
        .collect()
}

/// SHA-256 of `manifest.json` at the vendored upstream commit. A fixture changed together
/// with its manifest line still fails here.
const MANIFEST_SHA256: &str = "17430f454869c126a982fd5c65a91c0a15460b66a7c2d62500ca43936f3cddba";

#[test]
fn every_file_matches_its_manifest_digest() {
    assert_eq!(
        format!("{:x}", Sha256::digest(read("manifest.json"))),
        MANIFEST_SHA256,
        "manifest.json differs from the vendored contract"
    );
    let m = manifest();
    assert_eq!(m["contract"], "dewee-computer-use-device");
    assert_eq!(m["v"], 1);
    let mut listed = Vec::new();
    for f in m["files"].as_array().unwrap() {
        let name = f["file"].as_str().unwrap();
        let want = f["sha256"].as_str().unwrap();
        let got = format!("{:x}", Sha256::digest(read(name)));
        assert_eq!(got, want, "{name} differs from the manifest");
        listed.push(name.to_string());
    }
    // Every fixture on disk is listed; nothing extra is vendored.
    let mut on_disk: Vec<String> = std::fs::read_dir(dir())
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|n| n.ends_with(".json") && n != "manifest.json")
        .collect();
    on_disk.sort();
    listed.sort();
    assert_eq!(on_disk, listed);
}

#[test]
fn every_valid_command_parses() {
    let commands: Vec<String> = files()
        .into_iter()
        .filter(|f| f.starts_with("command."))
        .collect();
    assert_eq!(
        commands.len(),
        17,
        "one fixture per v1 action plus a region capture"
    );
    for name in commands {
        let cmd = parse_command(&read(&name)).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(cmd.v, 1);
        assert!(cmd.window_ms() <= 120_000);
    }
}

/// Parse-time refusals that the action table makes, not the envelope. The action-table
/// crate checks these against their sidecars.
const ACTION_TABLE_REFUSALS: [&str; 3] = [
    "invalid.command.unknown_action.json",
    "invalid.command.pointer_without_capture.json",
    "invalid.command.control_action_under_observe.json",
];

#[test]
fn every_refusal_fixture_has_a_sidecar_and_the_envelope_cases_match_it() {
    let names = files();
    let fixtures: Vec<&String> = names
        .iter()
        .filter(|f| {
            (f.starts_with("invalid.command.") || f.starts_with("refused.command."))
                && !f.ends_with(".expect.json")
        })
        .collect();
    assert_eq!(fixtures.len(), 7);
    let mut envelope_checked = 0;
    for name in fixtures {
        let sidecar = name.replace(".json", ".expect.json");
        let expect: Value = serde_json::from_slice(&read(&sidecar)).unwrap();
        assert_eq!(expect["fixture"], name.as_str(), "{sidecar}");
        let code = expect["code"].as_str().unwrap();
        assert!(
            FailureCode::ALL.iter().any(|c| c.as_str() == code),
            "{sidecar}: unknown code {code}"
        );
        match (
            expect["refused_at"].as_str().unwrap(),
            parse_command(&read(name)),
        ) {
            ("parse", Err(err)) => {
                assert_eq!(err.code.as_str(), code, "{name}");
                envelope_checked += 1;
            }
            ("parse", Ok(_)) => assert!(ACTION_TABLE_REFUSALS.contains(&name.as_str()), "{name}"),
            // Refused only when the broker runs it; the envelope itself is valid.
            ("execute", res) => assert!(res.is_ok(), "{name}"),
            (other, _) => panic!("{sidecar}: unknown refused_at {other}"),
        }
    }
    assert_eq!(
        envelope_checked, 2,
        "unsupported_version and deadline_window_too_long"
    );
}

#[test]
fn every_refusal_fixture_is_covered_by_a_check() {
    // Commands are checked above. Grant-creation requests are refused when the device
    // creates the grant; the broker's contract test checks them.
    let names = files();
    for name in &names {
        let refusal = name.starts_with("invalid.") || name.starts_with("refused.");
        if !refusal || name.ends_with(".expect.json") {
            continue;
        }
        assert!(
            name.starts_with("invalid.command.")
                || name.starts_with("refused.command.")
                || name.starts_with("invalid.request.computer.grant.create."),
            "{name}: no check covers this kind of refusal"
        );
        let sidecar = name.replace(".json", ".expect.json");
        assert!(names.contains(&sidecar), "{name}: no sidecar");
    }
}

#[test]
fn every_device_message_parses_as_its_kind() {
    let expect = [
        ("device.ack.json", "ack"),
        ("device.outcome_unknown.json", "outcome_unknown"),
        ("device.result.displays.list.json", "succeeded"),
        ("device.result.screen.capture.json", "succeeded"),
        (
            "device.result.failed.os_permission_missing.json",
            "os_permission_missing",
        ),
        ("device.result.failed.secure_input.json", "secure_input"),
        ("device.result.failed.wrong_resource.json", "wrong_resource"),
        (
            "device.result.failed.approval_mismatch.json",
            "approval_mismatch",
        ),
    ];
    let listed: Vec<String> = files()
        .into_iter()
        .filter(|f| f.starts_with("device."))
        .collect();
    assert_eq!(listed.len(), expect.len());
    for (name, kind) in expect {
        let msg = parse_device_message(&read(name)).unwrap_or_else(|e| panic!("{name}: {e}"));
        let got = match &msg {
            DeviceMessage::Ack(_) => "ack".to_string(),
            DeviceMessage::OutcomeUnknown(_) => "outcome_unknown".to_string(),
            DeviceMessage::Result(r) => match &r.outcome {
                Outcome::Succeeded { .. } => "succeeded".to_string(),
                Outcome::Failed { code } => code.as_str().to_string(),
            },
        };
        assert_eq!(got, kind, "{name}");
    }
}

/// The digest vectors pin the canonical bytes and digest of real command fixtures; this
/// crate must reproduce both exactly.
#[test]
fn the_parameters_digest_matches_every_vector() {
    let vectors: Vec<String> = files()
        .into_iter()
        .filter(|f| f.starts_with("digest.params."))
        .collect();
    assert_eq!(vectors.len(), 2);
    for name in vectors {
        let v: Value = serde_json::from_slice(&read(&name)).unwrap();
        assert_eq!(v["v"], 1, "{name}");
        let cmd = parse_command(&read(v["fixture"].as_str().unwrap())).unwrap();
        assert_eq!(canonical_params(&cmd.args), v["canonical"], "{name}");
        assert_eq!(params_digest(&cmd.args), v["params_digest"], "{name}");
    }
}

/// The approval fixture carries a digest of other args: it parses, and the check at the
/// effect refuses it with its sidecar's code. The same command approved for its own args
/// passes, and so does one without an approval.
#[test]
fn an_approval_for_other_args_is_refused_at_the_effect() {
    let name = "refused.command.approval_mismatch.json";
    let expect: Value =
        serde_json::from_slice(&read("refused.command.approval_mismatch.expect.json")).unwrap();
    let mut cmd = parse_command(&read(name)).unwrap();
    let code = cmd.verify_approval().unwrap_err();
    assert_eq!(code.as_str(), expect["code"]);
    assert_eq!(expect["refused_at"], "execute");
    assert_eq!(
        params_digest(&cmd.args),
        expect["given"]["computed_params_digest"]
    );
    let approved: serde_json::Map<String, Value> =
        serde_json::from_value(expect["given"]["approved_args"].clone()).unwrap();
    assert_eq!(
        params_digest(&approved),
        expect["given"]["approved_params_digest"]
    );
    cmd.approval.as_mut().unwrap().params_digest = params_digest(&cmd.args);
    assert_eq!(cmd.verify_approval(), Ok(()));
    cmd.approval = None;
    assert_eq!(cmd.verify_approval(), Ok(()));
}

#[test]
fn an_approval_with_a_malformed_id_or_digest_is_refused_at_parse() {
    let base: Value =
        serde_json::from_slice(&read("refused.command.approval_mismatch.json")).unwrap();
    for (id, digest) in [
        ("", "0".repeat(64)),
        ("apr 1", "0".repeat(64)),
        ("apr-1", "ABC".to_string()),
        ("apr-1", "A".repeat(64)),
        ("apr-1", "0".repeat(63)),
    ] {
        let mut cmd = base.clone();
        cmd["approval"] = serde_json::json!({ "approval_id": id, "params_digest": digest });
        let err = parse_command(&serde_json::to_vec(&cmd).unwrap()).unwrap_err();
        assert_eq!(err.code, FailureCode::InvalidCommand, "{id} {digest}");
    }
}

#[test]
fn failure_codes_match_the_contract_list() {
    let list: Value = serde_json::from_slice(&read("failure-codes.json")).unwrap();
    let mut want: Vec<&str> = Vec::new();
    for key in ["from_dewee_desktop_218", "added_by_adr_038"] {
        want.extend(
            list[key]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap()),
        );
    }
    let got: Vec<&str> = FailureCode::ALL.iter().map(|c| c.as_str()).collect();
    assert_eq!(got, want);
}

#[test]
fn a_large_capture_result_is_accepted_and_other_large_messages_are_not() {
    let mut capture: Value =
        serde_json::from_slice(&read("device.result.screen.capture.json")).unwrap();
    let big = "A".repeat(MAX_MESSAGE_BYTES * 4);
    capture["outcome"]["output"]["image"]["data_base64"] = Value::String(big.clone());
    let bytes = serde_json::to_vec(&capture).unwrap();
    assert!(bytes.len() > MAX_MESSAGE_BYTES && bytes.len() < MAX_CAPTURE_RESULT_BYTES);
    assert!(parse_device_message(&bytes).is_ok());

    // The same size without a capture is refused.
    let mut other: Value =
        serde_json::from_slice(&read("device.result.displays.list.json")).unwrap();
    other["outcome"]["output"]["padding"] = Value::String(big);
    let err = parse_device_message(&serde_json::to_vec(&other).unwrap()).unwrap_err();
    assert_eq!(err.code, FailureCode::InvalidCommand);

    // An image over 4 MiB is refused even inside a capture result.
    capture["outcome"]["output"]["image"]["data_base64"] = Value::String("A".repeat(5_600_000));
    let err = parse_device_message(&serde_json::to_vec(&capture).unwrap()).unwrap_err();
    assert_eq!(err.code, FailureCode::InvalidCommand);
}
