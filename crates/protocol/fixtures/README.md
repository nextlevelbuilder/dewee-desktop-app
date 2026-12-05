# Computer Use device protocol fixtures

`v1/` is a byte-for-byte copy of the upstream Dewee contract fixtures for the Computer Use device protocol, version 1, taken at upstream commit `e26564ef2ab8d4f4b6aa33e49163fb7df1e38a27`. `v1/manifest.json` pins all 44 files by SHA-256. `tests/fixtures_v1.rs` checks those digests and runs every fixture through this crate, so any drift fails CI.

Do not edit these files here. A contract change lands upstream first and is copied in whole, together with its manifest. If a fixture and this crate disagree, report it to the contract owner instead of changing either side alone.

Every `invalid.*` and `refused.*` fixture has a `<name>.expect.json` sidecar with the expected failure `code` and where it is refused (`refused_at`: `parse` or `execute`). The tests read the sidecars; no code is derived from a file name.

- `parse` cases that fail at the envelope (version, deadline window) are checked in this crate. The rest parse as envelopes and are refused by the action table, which checks them where it lives.
- `execute` cases are valid commands that the broker refuses when it runs them, for example a `target_id` outside the granted resource. The broker crate checks them.
