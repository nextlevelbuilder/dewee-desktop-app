# Computer Use device protocol fixtures

`v1/` is a byte-for-byte copy of the upstream Dewee contract fixtures for the Computer Use device protocol, version 1, taken from upstream `dev` at commit `78848d242846c7a228f9c3bafbc082e7368005d9`, after the contract merged there. `v1/manifest.json` pins all 181 files by SHA-256. `tests/fixtures_v1.rs` pins the manifest's own digest, checks every file against it, and runs every command, device message, failure-code list and refusal sidecar through this crate, so any drift fails CI. The `event.*` and `request.*` files are checked by digest here; grant requests also run through the broker crate.

Do not edit these files here. A contract change lands upstream first and is copied in whole, together with its manifest. If a fixture and this crate disagree, report it to the contract owner instead of changing either side alone.

Every `invalid.*` and `refused.*` fixture has a `<name>.expect.json` sidecar with the expected failure `code` and where it is refused (`refused_at`: `parse` or `execute`). The tests read the sidecars; no code is derived from a file name.

- `parse` cases that fail at the envelope (version, deadline window) are checked in this crate. The rest parse as envelopes and are refused by the action table, which checks them where it lives.
- `request.computer.grant.create*` and `invalid.request.computer.grant.create.*` are grant requests the device sends after native consent. The action-table crate parses them as the Gateway does (`consent_id` required, lifetime bounds, `desktop:<id>` naming the device, clipboard actions alone); the broker crate also creates grants from them.
- `execute` cases are valid commands that the broker refuses when it runs them: a `target_id` outside the granted resource, an approval for other args, a second control command in flight (`busy`, the only code `failure-codes.json` lists as retryable) in the broker crate, and a capture taken under another app in the action-table crate.
- `digest.params.*` vectors pin the canonical RFC 8785 bytes and the parameters digest of real command fixtures. This crate reproduces both (`params_digest`).
- `event.computer.grant.request.json` and `invalid.event.computer.grant.request.*` are an agent's request for a grant. The action-table crate parses them; the agent-written `reason` and `agent_name` must be bounded plain text, without controls, invisible format characters or line separators.
- `proof.computer.device.attach.json` pins the install-key attach proof: this crate builds the signed bytes (`attach_message`) and its tests verify the vector's Ed25519 signature.
