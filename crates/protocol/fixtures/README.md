# Computer Use device protocol fixtures

`v1/` is a byte-for-byte copy of the upstream Dewee contract fixtures for the Computer Use device protocol, version 1, taken at upstream commit `ce67d211235b2a68aa441a0bc1c7e072bcb1542f`. `v1/manifest.json` pins all 47 files by SHA-256. `tests/fixtures_v1.rs` pins the manifest's own digest, checks every file against it, and runs every command, device message, failure-code list and refusal sidecar through this crate, so any drift fails CI. The `event.*` and `request.*` files are checked by digest here; grant requests also run through the broker crate.

Do not edit these files here. A contract change lands upstream first and is copied in whole, together with its manifest. If a fixture and this crate disagree, report it to the contract owner instead of changing either side alone.

Every `invalid.*` and `refused.*` fixture has a `<name>.expect.json` sidecar with the expected failure `code` and where it is refused (`refused_at`: `parse` or `execute`). The tests read the sidecars; no code is derived from a file name.

- `parse` cases that fail at the envelope (version, deadline window) are checked in this crate. The rest parse as envelopes and are refused by the action table, which checks them where it lives.
- `invalid.request.computer.grant.create.*` cases are grant requests the device refuses when it creates the grant, for example one that mixes clipboard and other actions. The broker crate checks them.
- `execute` cases are valid commands that the broker refuses when it runs them, for example a `target_id` outside the granted resource. The broker crate checks them.
