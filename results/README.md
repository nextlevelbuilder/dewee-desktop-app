# Results

All runs: physical Windows 11 (build 26300.9974), one 2560x1440 monitor, 28 logical CPUs, the
lead's own machine with its normal workload and its user working at the same time. Fixture
windows only. Times in milliseconds from `GetSystemTimePreciseAsFileTime`.

| File | Provider | Scale | Harness version | Use |
| --- | --- | --- | --- | --- |
| `native-windows-run1.json` | native | 1.0 | first commit | Superseded: no per-op tallies |
| `native-windows-run2.json` | native | 1.3 | per-op tallies | Superseded: workflow used the driver's `want` flag |
| `native-windows-run3.json` | native | 1.3 | provider switch, re-observe in stale test | Superseded: activation count lost on log clear |
| `native-windows-run4.json` | native | 1.3 | plus cursor landing check | Superseded: activation count lost on log clear |
| `native-windows-run5.json` | native | 1.3 | final | **Reported** |
| `cua-windows-run1.json` | Cua Driver | 1.3 | provider switch, re-observe in stale test | Superseded: activation count lost on log clear |
| `cua-windows-run2.json` | Cua Driver | 1.3 | plus cursor landing check | Superseded; its 22 foreground changes all fell in read-only observe calls (person switching windows), not reproduced in run 3 |
| `cua-windows-run3.json` | Cua Driver | 1.3 | final | **Reported** |
| `cua-egress-run{1,2,3}.json` | Cua Driver | | | TCP/UDP endpoints owned by any `cua-driver.exe` from the pinned build, sampled roughly every 1.5 s during the matching run |

Earlier runs agree with the reported runs on every success count. Latencies vary between runs
with the machine's load.

"Fixture activations" counts `WM_ACTIVATE` received by a fixture. In the final harness they
occur identically with both providers (26 when the fixture's own modal closes and the owner
becomes its thread's active window, 1 in the invoke phase), and `foreground_changed_to_a_fixture`
is 0 in both: no fixture ever became the foreground window.

## Cua Driver build

- Source: `trycua/cua` tag `cua-driver-rs-v0.73.0` = `cd0e16f3d16a3c7dfd43bdbb1f549439cd01c67e`,
  sparse checkout of `libs/cua-driver`, `libs/cua`, `libs/images`, `LICENSE.md` into an empty
  directory outside any workspace.
- Command: `cargo +stable build --release --locked -p cua-driver -j 6` under `ak host gate`.
- Deviations from the pin:
  - The `rego` default feature of `cua-driver-core` was turned off. Its `regorus` dependency
    requires Visual Studio's Spectre-mitigated libraries, which this machine does not have.
    None of the measured tools uses Rego policy.
  - The repository pins toolchain 1.97.1; the build used the installed stable 1.100.1.
- Binary: `cua-driver.exe`, 31,118,848 bytes, SHA-256
  `3a5f6f23c705d7a30d9dcac5e471a376c2a0dd6af1dbb52cdf34d7b583df339c`.
- Runtime: `cua-driver mcp` (stdio), started by `cua_adapter` inside the harness's kill-on-close
  job, with `DO_NOT_TRACK=1`, telemetry and update-check opt-outs, `run_script` disabled, a
  private home directory, and the agent cursor overlay switched off. The adapter calls
  `set_agent_cursor_enabled {"enabled": false}` without an explicit `session`; over `mcp` stdio
  the driver injects the transport's implicit session (`_session_id`), which every later tool call
  on the same connection also uses. A separate probe against the same binary confirmed the call
  returns success ("Agent cursor for session 'mcp-...' disabled").
