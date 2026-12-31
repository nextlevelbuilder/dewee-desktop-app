//! Conformance with the vendored v1 contract fixtures (see `fixtures/README.md`).

use dewee_device_protocol::{
    canonical_params, params_digest, parse_command, parse_device_message, validate_output,
    DeviceMessage, FailureCode, Outcome, OutgoingMessage, ParsedCommand, MAX_CAPTURE_RESULT_BYTES,
    MAX_MESSAGE_BYTES,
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
const MANIFEST_SHA256: &str = "c746d5697d3816077619c6319c3ac4c9c21c699bde96eff64a739f1f1a673049";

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
        26,
        "one fixture per v1 action, plus a region capture, a scroll at its bounds and an \
         elements.find in one window"
    );
    for name in commands {
        let cmd = parse_command(&read(&name)).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(cmd.v, 1);
        assert!(cmd.window_ms() <= 120_000);
    }
}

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
    // Counts come from the vendored files, so a re-vendor needs no edit here.
    assert!(!fixtures.is_empty());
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
            // A valid envelope the action table refuses; the action-table crate checks
            // every parse refusal against its sidecar.
            ("parse", Ok(_)) => {}
            // Refused only when the broker runs it; the envelope itself is valid.
            ("execute", res) => assert!(res.is_ok(), "{name}"),
            (other, _) => panic!("{sidecar}: unknown refused_at {other}"),
        }
    }
    // Some refusals come from the envelope itself: the version, the deadline window,
    // repeated or case-variant members, an unpaired surrogate.
    assert!(envelope_checked > 0);
}

#[test]
fn every_refusal_fixture_is_covered_by_a_check() {
    // Commands are checked above. Grant-creation requests are refused when the device
    // creates the grant; the broker's contract test checks them. Display updates are
    // sent, never read, by the device; the relay's tests check it never sends one of these.
    // Approval requests and cancellations are checked by the action-table crate; approval
    // answers are sent, never read, by the device, and the relay's tests check its answers
    // against the valid ones. The device policy and its rules are read, and grant denials are
    // sent, by the relay; its tests check all of them. Capability declarations are sent,
    // never read, by the device, and the relay's tests check it never sends one of these.
    let names = files();
    for name in &names {
        let refusal = name.starts_with("invalid.") || name.starts_with("refused.");
        if !refusal || name.ends_with(".expect.json") {
            continue;
        }
        assert!(
            name.starts_with("invalid.command.")
                || name.starts_with("refused.command.")
                || name.starts_with("invalid.request.computer.grant.create.")
                || name.starts_with("invalid.request.computer.device.displays.")
                || name.starts_with("invalid.request.computer.device.capabilities.")
                || name.starts_with("invalid.event.computer.grant.request.")
                || name.starts_with("invalid.event.computer.approval.request.")
                || name.starts_with("invalid.event.computer.approval.cancelled.")
                || name.starts_with("invalid.request.computer.approval.resolve.")
                || name.starts_with("invalid.response.computer.device.policy.")
                || name.starts_with("invalid.response.computer.device.rules.")
                || name.starts_with("invalid.request.computer.grant.deny.")
                || name.starts_with("invalid.device.result."),
            "{name}: no check covers this kind of refusal"
        );
        let sidecar = name.replace(".json", ".expect.json");
        assert!(names.contains(&sidecar), "{name}: no sidecar");
    }
}

/// The action of each command fixture, by `command_id`: a result names only its command.
fn action_by_command_id() -> std::collections::BTreeMap<String, String> {
    files()
        .into_iter()
        .filter(|f| f.starts_with("command."))
        .map(|name| {
            let cmd: Value = serde_json::from_slice(&read(&name)).unwrap();
            (
                cmd["command_id"].as_str().unwrap().to_string(),
                cmd["action"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

#[test]
fn every_device_message_parses_as_its_kind() {
    // The kind comes from the name: device.ack, device.outcome_unknown,
    // device.result.failed.<code>, and any other device.result.* succeeded.
    let actions = action_by_command_id();
    let listed: Vec<String> = files()
        .into_iter()
        .filter(|f| f.starts_with("device."))
        .collect();
    assert!(!listed.is_empty());
    for name in &listed {
        let msg = parse_device_message(&read(name)).unwrap_or_else(|e| panic!("{name}: {e}"));
        let kind = name.trim_end_matches(".json");
        match &msg {
            DeviceMessage::Ack(_) => assert_eq!(kind, "device.ack"),
            DeviceMessage::OutcomeUnknown(_) => assert_eq!(kind, "device.outcome_unknown"),
            DeviceMessage::Result(r) => match &r.outcome {
                Outcome::Failed { code } => {
                    assert_eq!(kind, format!("device.result.failed.{}", code.as_str()))
                }
                Outcome::Succeeded { output } => {
                    assert!(!kind.starts_with("device.result.failed."), "{name}");
                    let action = actions
                        .get(r.command_id.as_str())
                        .unwrap_or_else(|| panic!("{name}: no command fixture"));
                    assert!(
                        kind.starts_with(&format!("device.result.{action}")),
                        "{name}"
                    );
                    validate_output(action, output).unwrap_or_else(|e| panic!("{name}: {e}"));
                }
            },
        }
    }
}

#[test]
fn every_invalid_device_result_is_refused_with_its_code() {
    let actions = action_by_command_id();
    let sidecars: Vec<String> = files()
        .into_iter()
        .filter(|f| f.starts_with("invalid.device.result.") && f.ends_with(".expect.json"))
        .collect();
    assert!(!sidecars.is_empty());
    for sidecar in &sidecars {
        let expect: Value = serde_json::from_slice(&read(sidecar)).unwrap();
        assert_eq!(expect["refused_at"], "parse", "{sidecar}");
        let fixture = expect["fixture"].as_str().unwrap();
        let want = expect["code"].as_str().unwrap();
        // Refused by the message parse, or by the output check against the action of the
        // command fixture with the same command_id.
        let got = parse_device_message(&read(fixture)).and_then(|msg| match &msg {
            DeviceMessage::Result(r) => match &r.outcome {
                Outcome::Succeeded { output } => {
                    let action = actions
                        .get(r.command_id.as_str())
                        .unwrap_or_else(|| panic!("{fixture}: no command fixture"));
                    validate_output(action, output)
                }
                Outcome::Failed { .. } => Ok(()),
            },
            _ => Ok(()),
        });
        assert_eq!(got.map_err(|e| e.code.as_str()), Err(want), "{fixture}");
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
    assert!(!vectors.is_empty());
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
    let mut cmd = parse_command(&read(name)).unwrap().into_envelope();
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
    for key in ["from_dewee_desktop_218", "added_by_adr_039"] {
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
    let retryable: Vec<&str> = FailureCode::RETRYABLE.iter().map(|c| c.as_str()).collect();
    assert_eq!(list["retryable"], serde_json::json!(retryable));
}

/// The attach-proof vector: the message is exactly the bytes this crate builds, and the
/// signature over it verifies with the vector's key. Any other installation, nonce, key
/// or signature does not.
#[test]
fn the_attach_proof_vector_verifies() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use dewee_device_protocol::{attach_message, DeviceId, KEY_PREFIX};
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};

    let v: Value = serde_json::from_slice(&read("proof.computer.device.attach.json")).unwrap();
    let s = |k: &str| v[k].as_str().unwrap();
    let decode = |text: &str| {
        STANDARD
            .decode(text.strip_prefix(KEY_PREFIX).unwrap())
            .unwrap()
    };
    let device = DeviceId::new(s("device_id")).unwrap();
    let message = attach_message(&device, s("nonce")).unwrap();
    assert_eq!(STANDARD.encode(&message), s("message_base64"));

    let key = VerifyingKey::from_bytes(&decode(s("public_key")).try_into().unwrap()).unwrap();
    let signature = Signature::from_slice(&decode(s("signature"))).unwrap();
    assert!(key.verify(&message, &signature).is_ok());

    let other = DeviceId::new("0193a5b0-7000-4000-8000-0000000000d2").unwrap();
    for message in [
        attach_message(&other, s("nonce")).unwrap(),
        attach_message(&device, "n-000000000000").unwrap(),
    ] {
        assert!(key.verify(&message, &signature).is_err());
    }
    let mut tampered = signature.to_bytes();
    tampered[10] ^= 1;
    assert!(key
        .verify(&message, &Signature::from_bytes(&tampered))
        .is_err());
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

/// Every command fixture that parses, by `command_id`.
fn commands_by_id() -> std::collections::BTreeMap<String, ParsedCommand> {
    files()
        .into_iter()
        .filter(|f| !f.ends_with(".expect.json"))
        .filter_map(|name| parse_command(&read(&name)).ok())
        .map(|cmd| (cmd.command_id.as_str().to_string(), cmd))
        .collect()
}

/// `bytes`, a JSON object, as canonical JSON (JCS).
fn canonical(bytes: &[u8]) -> String {
    let Value::Object(map) = serde_json::from_slice(bytes).unwrap() else {
        panic!("not an object");
    };
    canonical_params(&map)
}

#[test]
fn every_device_message_is_encoded_by_its_constructor_exactly_as_the_fixture() {
    let commands = commands_by_id();
    let listed: Vec<String> = files()
        .into_iter()
        .filter(|f| f.starts_with("device."))
        .collect();
    assert!(!listed.is_empty());
    for name in &listed {
        let bytes = read(name);
        let msg = parse_device_message(&bytes).unwrap_or_else(|e| panic!("{name}: {e}"));
        let cmd = commands
            .get(msg.command_id().as_str())
            .unwrap_or_else(|| panic!("{name}: no command fixture for its command_id"));
        let sent = match msg {
            DeviceMessage::Ack(a) => OutgoingMessage::ack(cmd, a.received_at_ms),
            DeviceMessage::OutcomeUnknown(u) => OutgoingMessage::outcome_unknown(cmd, u.reason),
            DeviceMessage::Result(r) => match r.outcome {
                Outcome::Failed { code } => OutgoingMessage::failed(cmd, code),
                Outcome::Succeeded { output } => OutgoingMessage::succeeded(cmd, output)
                    .unwrap_or_else(|e| panic!("{name}: {e}")),
            },
        };
        assert_eq!(canonical(sent.as_bytes()), canonical(&bytes), "{name}");
    }
}
