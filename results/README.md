# Results

All runs: physical Windows 11 (build 26300.9974), one 3840x2160 monitor at 150% display scale (logical 2560x1440, which the main runs record because they were not DPI-aware; the DPI-aware gate runs record 3840x2160), 28 logical CPUs, the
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
| `cua-windows-run2.json` | Cua Driver | 1.3 | plus cursor landing check | Superseded; its 22 foreground changes fell inside Cua calls and are unattributed (see below); not reproduced in run 3 |
| `cua-windows-run3.json` | Cua Driver | 1.3 | final | **Reported** |
| `cua-egress-run{1,2,3}.json` | Cua Driver | | | TCP/UDP endpoints owned by any `cua-driver.exe` from the pinned build, sampled roughly every 1.5 s during the matching run (`tools/egress-monitor.ps1`). Too coarse to show absence of egress: it saw 2 to 4 of about 57 `cua-driver` processes per run, misses closed connections and cannot see DNS lookups. **Not demonstrated.** |

Cua run2's 22 foreground changes all fell inside Cua calls (9 pixel observes, 11 tree observes, 2 `run_loop`), and run2 predates destination tracking. They are **unattributed**; an observe runs Cua's own code, so observes are not an inert control group for Cua.

## Security-gate runs (`harness --suite gates`)

Same machine. Each run proves the kill path first, then runs the occlusion test and, for native, raw UI Automation under a modal.

| File | Provider | Use |
| --- | --- | --- |
| `native-windows-gates-run1.json` | native | Superseded: raw-UIA errors not recorded, no screen positive control |
| `native-windows-gates-run2.json` | native | Superseded: no screen positive control |
| `native-windows-gates-run3.json` | native | Superseded: the all-black fixture was not topmost |
| `native-windows-gates-run4.json` | native | **Reported** |
| `cua-windows-gates-run1.json` | Cua Driver | Superseded: Cua's refusal text not recorded |
| `cua-windows-gates-run2.json` | Cua Driver | Superseded: the all-black fixture was not topmost, so the person's own windows were above it and its uncovered baseline already failed |
| `cua-windows-gates-run3.json` | Cua Driver | **Reported** |
| `osv-scan.json` | both lockfiles | Advisory scan through OSV (`tools/osv_scan.py`) |

- **Kill path.** K1 20, K2 40, K3 10 trials. Survivors are every process id still in the job (`JobObjectBasicProcessIdList`) after the kill. In K2 the sub-supervisor's kill-on-close job holds a fixture **and the provider** (for Cua, the adapter and `cua-driver`), every process in it is waited on, and live children of those processes are counted too. K1 latency is now the time until the job's process list is empty, which happens at once after `TerminateJobObject`; process-exit latency is in the main runs.
- **Occlusion.** Two fixtures: the normal one, and `--dark`, an all-black topmost captionless window whose `PrintWindow` result is near-black. Three magenta covers from `cover.exe`: opaque over the whole target, opaque over its top-left 35% corner, and a click-through (`WS_EX_LAYERED | WS_EX_TRANSPARENT`, alpha 200) overlay over the whole target. Ten captures each. A capture containing magenta has read another window's pixels. `screen_control_cover_pixels` is a BitBlt of the screen over the same rectangle, the positive control that the cover was really there; it is kept in memory only.
- **Raw UIA under a modal.** The native driver's guard is bypassed (`bypass_guard`, used only by this test) and Invoke / SetValue are called while the fixture's own modal disables its window.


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
  job, on a fresh private home directory each time (on Windows `mcp` runs in-process only when no
  socket is given and no persisted preference sends it to a daemon; a fresh home guaranteed that), with `DO_NOT_TRACK=1`, telemetry and update-check opt-outs, `run_script` disabled, a
  private home directory, and the agent cursor overlay switched off. The adapter calls
  `set_agent_cursor_enabled {"enabled": false}` without an explicit `session`; over `mcp` stdio
  the driver injects the transport's implicit session (`_session_id`), which every later tool call
  on the same connection also uses. A separate probe against the same binary confirmed the call
  returns success ("Agent cursor for session 'mcp-...' disabled").

## Residue check

`cua-residue.json`, written by `tools/residue_check.py` after all Cua runs (the homes were not touched in between). Each private home the harness gave Cua (`cua-home` for the main runs, `cua-home-gates1..3` for the gate runs) holds only `cua-stderr.log`, with no `*.png` left. No entry named `cua` under `%APPDATA%`, `%LOCALAPPDATA%`, `%USERPROFILE%` or `%TEMP%`, and no scheduled task, named pipe or process named `cua`.
