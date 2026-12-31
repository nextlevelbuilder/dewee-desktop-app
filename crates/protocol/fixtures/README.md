# Computer Use device protocol fixtures

`v1/` is a byte-for-byte copy of the upstream Dewee contract fixtures for the Computer Use device protocol, version 1: copied from upstream protocol testdata at commit `202ccc0072190163507346c86f57985f2d30b865` (nextlevelbuilder/dewee#5560, which adds background element actions; not yet merged into upstream `dev` when copied). `v1/manifest.json` pins all 409 files by SHA-256. `tests/fixtures_v1.rs` pins the manifest's own digest, checks every file against it, and runs every command, device message, failure-code list and refusal sidecar through this crate, so any drift fails CI. The `event.*` and `request.*` files are checked by digest here; grant requests also run through the broker crate, and approval requests and cancellations through the action-table crate.

Do not edit these files here. A contract change lands upstream first and is copied in whole, together with its manifest. If a fixture and this crate disagree, report it to the contract owner instead of changing either side alone.

Every `invalid.*` and `refused.*` fixture has a `<name>.expect.json` sidecar with the expected failure `code` and where it is refused (`refused_at`: `parse` or `execute`). The tests read the sidecars; no code is derived from a file name.

- `parse` cases that fail at the envelope (version, deadline window) are checked in this crate. The rest parse as envelopes and are refused by the action table, which checks them where it lives.
- `request.computer.grant.create*` and `invalid.request.computer.grant.create.*` are grant requests the device sends after native consent. The action-table crate parses them as the Gateway does (`consent_id` required, lifetime bounds, `desktop:<id>` naming the device, clipboard actions alone); the broker crate also creates grants from them.
- `execute` cases are valid commands that the broker refuses when it runs them: a `target_id` outside the granted resource, an approval for other args, a second control command in flight (`busy`, the only code `failure-codes.json` lists as retryable) in the broker crate, and a capture taken under another app in the action-table crate.
- `digest.params.*` vectors pin the canonical RFC 8785 bytes and the parameters digest of real command fixtures. This crate reproduces both (`params_digest`).
- `event.computer.grant.request.json` and `invalid.event.computer.grant.request.*` are an agent's request for a grant. The action-table crate parses them; the agent-written `reason` and `agent_name` must be bounded plain text, without controls, invisible format characters or line separators.
- `policy.capabilities.json` maps each action to the policy capability that rules it; the action-table crate checks its own map against it.
- `policy.risks.json` maps each action to the risk a workspace rule names; the action-table crate checks its own map against it.
- `response.computer.device.rules.json` is the answer to the broker's read of the workspace rules; the relay (`dewee-device-host`) reads it strictly and must refuse every `invalid.response.computer.device.rules.*`.
- `request.computer.device.capabilities*.json` is the broker's declaration of what it can do in the background; the relay's tests (`dewee-device-host`) check that what it sends matches the valid files. `invalid.request.computer.device.capabilities.*` are refused by the Gateway and checked here by digest only.
- `proof.computer.device.attach.json` pins the install-key attach proof: this crate builds the signed bytes (`attach_message`) and its tests verify the vector's Ed25519 signature.
- `request.computer.device.displays.json` and `invalid.request.computer.device.displays.*` are the display list the device sends after attach when its displays change. The device never reads one; the relay's tests (`dewee-device-host`) check that what it sends matches the valid file and that it can never send any of the refused ones (the list missing or `null`, a repeated display id, an unknown field, more than 16 displays, a display with no size, or a scale out of range).
- `response.computer.device.challenge.json`, `response.computer.device.attach.json` and `response.computer.grant.create.json` are the Gateway's answers to the device's requests, and `event.computer.grant.revoked.json` and `event.computer.policy.epoch.json` are Gateway events. `response.computer.device.policy.json` is the answer to the broker's policy read, and `request.computer.grant.deny.json` tells the Gateway that the person refused a consent request. The broker's relay (`dewee-device-host`) reads each with strict types that refuse unknown members, and its tests decode these files.

## Local fixtures

`local/` holds shapes the relay reads that upstream does not pin as protocol fixtures. They are not part of the contract manifest.

- `local/response.connect.json` is the Gateway's answer to `connect`, the socket's first request: written from the upstream Gateway connect behaviour at commit `1c9c5d561ba82e0fd0039a75c0d9dc3be810568e` (upstream `dev`). The relay reads only `tenant_id` and `user_id` from it and ignores the rest, which belongs to other clients and grows over time.
