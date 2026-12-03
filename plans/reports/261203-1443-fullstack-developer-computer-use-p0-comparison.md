---
title: "Computer Use P0: pinned comparative report and go/no-go recommendation"
issue: 15
status: proposed
date: 2026-12-03
review: "Independent security review done on #215 (2026-12-03); both blockers and all nine should-fix items addressed in this revision. Not self-reviewed."
---

# Computer Use P0: comparative report (Proposed)

For [#15](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/15), under [plan phase 01](../261203-1410-computer-use/phase-01-p0-technology-validation.md). This report recommends; it decides nothing. The decision belongs to the owner in D11 / ADR 0007.

The independent security review is [261203-1530-code-reviewer-computer-use-p0-security-review.md](261203-1530-code-reviewer-computer-use-p0-security-review.md). This revision adds the security-gate runs it asked for (kill path with the provider in every dying job, an occlusion test, raw UI Automation under a modal, an advisory scan) and relabels what was not measured. Cua paths in this report are relative to `libs/cua-driver/rust` at the pin.

## Summary

- **Windows, native provider (UI Automation plus `PrintWindow`, the broker's own guard, Job Object kill path): GO, Proposed.** It met every proposed target that the sample sizes allow, on a classic Win32 fixture on physical Windows 11, and passed the occlusion test (60/60 captures free of cover pixels, with a positive control showing the covers were on screen). The XAML, Chromium and WPF foreground gap is still open for every provider.
- **Cua Driver as a bundled dependency: NO-GO for now, Proposed.** It measured as well as native on success, stop and kill, but **failed the privacy gate when measured**: on an all-black target under a click-through overlay, its screen-region fallback returned the overlay's pixels as the target's screenshot in 10/10 captures. It also landed a click on a window disabled by its own modal 26/26, where raw UI Automation refuses 20/20. At its pinned defaults it also:
  - turns telemetry on;
  - ships a `uiAccess` worker, and an installer and `autostart` path that register an elevated (`RunLevel=Highest`) daemon;
  - changes other applications' window state;
  - has a large tool surface and is a prerelease;
  - uses private SPI on macOS, and includes a path that approves its own macOS permission prompts through Screen Sharing.

  Keep it as a reference, and as a possible sidecar only after the hardening conditions below.
- **computer-use-rs: NO-GO.** Its Windows capture fallback copies whatever covers the window (a privacy hard gate).
- **DeepSeek Harness: reference patterns only.**
- **macOS and Linux: no recommendation.** Both are BLOCKED by hardware, and no VM/CI runs were made.
- **Common to both measured providers: every out-of-scope refusal came from spike guard code, not from the provider.** The broker must own the scope, modal and stale checks whichever provider is chosen. The spike's guard is narrower than a product guard must be; ADR 0007 now lists the broker rules that close its gaps.

## Evidence classes

| Class | Meaning in this report |
| --- | --- |
| **Measured, physical Windows** | Run on the lead's own Windows 11 machine (build 26300.9974, one 3840x2160 monitor at 150% display scale, 28 logical CPUs; the main runs were not DPI-aware and record the logical 2560x1440, the DPI-aware gate runs record the physical 3840x2160), against fixture windows the spike launched itself. Raw JSON is on the unmerged `spike/computer-use-p0` branch: the main runs at `1ff4acb`, the security-gate runs and scripts at `f1ed540`, the residue check at `bc85d7d`. |
| **Verified (desk)** | Read from a primary source at the pinned commit: source file, manifest, lockfile, licence, or vendor documentation. |
| **Unverified** | Reported by a README, blog or secondary research, or inferred. Not relied on for a hard gate. |
| **Not demonstrated** | A measurement was attempted but its method cannot support the claim. Treated like desk evidence. |
| **BLOCKED** | Physical macOS, Linux GNOME Wayland and Linux KDE Wayland: no hardware. No VM or CI runs were made, so there is no VM/CI evidence either. |

## Pins

| Candidate | Repo and pin | Licence | Notes |
| --- | --- | --- | --- |
| Cua Driver | [trycua/cua](https://github.com/trycua/cua) `libs/cua-driver`, tag `cua-driver-rs-v0.73.0` = `cd0e16f3d16a3c7dfd43bdbb1f549439cd01c67e` (2026-12-02) | MIT (verified, `LICENSE.md`, workspace `Cargo.toml`) | Rust. The GitHub release is flagged prerelease. Contributions require a CLA. |
| Native OS APIs | Windows SDK via `windows` crate `=0.62.2` (MIT/Apache-2.0) | Vendor APIs | The spike's own provider. macOS and Linux native rows are desk research. |
| computer-use-rs | [The-Best-Codes/computer-use-rs](https://github.com/The-Best-Codes/computer-use-rs) `bf1f2e91eb71d1af37a64836c1be6ad9dc2513f6` (2026-11-17), crate 0.3.3 | MIT OR Apache-2.0 (verified, `Cargo.toml`) | The only credible project with that name. Created 2026-11-05. |
| DeepSeek Harness (reference only) | [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) `841f76d3c51966375ebed9b25512ebce4ac02079` (2026-11-28) | MIT (secondary research, unverified by the lead) | TypeScript, developer preview. Used for architecture only. |
| Spike | `spike/computer-use-p0` (orphan branch, never merged) | Apache-2.0 | Fixture, native driver, Cua adapter, harness, results |

### Cua Driver build and licences

- **Build.** Sparse checkout of the pin into an empty directory outside any workspace, then `cargo build --release --locked -p cua-driver` through `ak host gate`.
- **Two deviations from the pin.**
  - The `rego` default feature of `cua-driver-core` was turned off, because its `regorus` dependency needs Visual Studio's Spectre-mitigated libraries. No measured tool uses Rego.
  - Stable Rust 1.100.1 was used instead of the pinned 1.97.1.
- **Binary.** `cua-driver.exe`, SHA-256 `3a5f6f23c705d7a30d9dcac5e471a376c2a0dd6af1dbb52cdf34d7b583df339c`. Because of the two deviations this hash identifies the local build only, not an upstream artefact.
- **Build isolation.** The 380-crate graph's build scripts and proc-macros ran unsandboxed on the lead's workstation. An empty directory does not isolate a `build.rs`. Any later Cua build belongs in Windows Sandbox or a VM.
- **Runtime.** `cua-driver mcp` ran over stdio inside the harness's kill-on-close job, on a fresh private home directory each run. On Windows `mcp` runs the driver in-process only when no `--socket` is given and no persisted preference sends it to a daemon over a local socket (`mcp_uses_direct_runtime_for`, `crates/cua-driver/src/main.rs`); the fresh home is why every run was in-process. That socket's access control was not reviewed. With:
  - `DO_NOT_TRACK=1`;
  - telemetry and update-check opt-outs;
  - `run_script` disabled;
  - a private home directory;
  - the agent cursor overlay disabled for the connection's implicit MCP session. A probe confirmed that call succeeds.

  Cua's defaults (telemetry on, overlay on) were therefore **not** what was measured.
- **Transitive licences (verified, `cargo metadata --locked` for `x86_64-pc-windows-msvc`, normal and build dependencies of `cua-driver`, with `rego` off).**
  - 380 packages, all permissive: MIT, Apache-2.0, BSD, ISC, Zlib, BSL-1.0, Unicode-3.0, CDLA-Permissive-2.0, MIT-0, Unlicense.
  - The exception is eight `uniffi` 0.31.0 crates under MPL-2.0, which is file-level copyleft. Shipping them means offering the source of those files.
  - No GPL, LGPL or AGPL.
  - The graph with `rego` on, and the macOS and Linux graphs, were **not** scanned.
  - Most of the eight `uniffi` crates are proc-macros or bindgen and do not ship as runtime code. Assets outside the crate graph (`libs/images`, the script tool's embedded JavaScript prelude) were not scanned.
  - Script: `tools/licences.py` on the spike branch.
- **Advisory scan (verified, OSV `querybatch`, crates.io ecosystem including RustSec, 2026-12-03; `tools/osv_scan.py`, `results/osv-scan.json`).**
  - Spike (native provider) lockfile: 34 crates.io packages, **0 advisories**.
  - Cua workspace lockfile at the pin (614 packages across all targets and features, a superset of the driver's Windows graph): **25 packages with advisories**. They include `rustls` 0.23.45 (four advisories, among them TLS secrets in `Debug` output and a key-exchange downgrade), `heapless` 0.7.17 (nine, including a use-after-free), `quick-xml` 0.39.4 (two denial-of-service), `anyhow` 1.0.102 (unsoundness), `lru` 0.18.1 (use-after-free), `cookie` 0.18.1 and several unmaintained crates. Which of these are reachable in the driver's Windows graph was not narrowed down.
- **computer-use-rs transitive licences: not scanned (unverified).**

## Hard gates (outrank the score)

A candidate that fails a hard gate is not scored into a GO, whatever its weighted score.

| Gate | Native (Windows) | Cua Driver at pin | computer-use-rs at pin |
| --- | --- | --- | --- |
| Licence compatible with an Apache-2.0 desktop app, including transitive | Pass (vendor APIs; `windows` crate MIT/Apache-2.0) | Pass on Windows with `rego` off (see above); other graphs unscanned | Crate pass (verified); transitive unverified |
| Background observe captures only the target window | **Pass (measured, occlusion test)**: 60/60 captures with no cover pixels and equal to the uncovered baseline, normal and all-black targets, opaque, corner and click-through covers | **Fail (measured)**: on the all-black target its capture ladder falls through to a screen-region `BitBlt`; under a click-through overlay that returned the overlay's pixels in 10/10 captures (71,132 of 74,800 pixels). Opaque full and corner covers were refused. DXGI Desktop Duplication path for monitor-sized windows also reads composed screen pixels (desk, verified) | **Fail** (verified: `BitBlt` of the screen region under the window with no occlusion check, `src/platform/windows/capture.rs:42`) |
| No elevated or `uiAccess` component needed | Pass (`asInvoker`, medium integrity) | **Conditional (verified)**: main binary `asInvoker`, but the project ships a `uiAccess="true"` worker, and both its Windows installer (`libs/cua-driver/scripts/install.ps1`) and `cua-driver autostart enable` (`crates/cua-driver/src/autostart.rs`) register `cua-driver serve` as a scheduled task with **`RunLevel=Highest`**, a high-integrity daemon a medium-integrity kill cannot stop | Not checked (unverified) |
| Kill path: supervisor kill, supervisor death, stdin watchdog, 0 survivors | Pass (measured, 70 trials: K1 20, K2 40 with the provider in the dying job, K3 10; survivors counted over every process in the job) | Pass (measured, the same 70 trials; adapter and `cua-driver` in the dying job) | Not measured |
| No network egress by default | Pass (no network code in the provider's 34-package lockfile) | **Fails by default** (telemetry on unless `DO_NOT_TRACK` or opt-out, verified in source). With opt-outs: **not demonstrated**. The socket sampler saw 2 to 4 of about 57 `cua-driver` processes per run, slept 250 ms but took about 1.5 s per sample, cannot see closed connections (TIME_WAIT is owned by System) and cannot see DNS lookups (made by the DNS Client service). Desk evidence: every network call site in the driver's local crates is gated by the opt-outs or reachable only from separate CLI commands (see the review) | Not checked |
| Does not change another application's window state | Pass (measured: no style or enabled-state residue after hard kill) | **Open**: `fg_bypass` and `NoActivateGuard` change the target's top-level window during XAML/Chromium calls (verified in source). Not exercised by the classic fixture, so no residue measured | Not checked |
| No private OS API | Pass on Windows; macOS native plan uses public AX and ScreenCaptureKit only (desk) | **Owner policy**: private SkyLight/CGS SPI and an Electron inspector signal on macOS (verified) | **Owner policy**: private SkyLight SPI on macOS (verified) |
| Refuses out-of-scope and modal-blocked actions | Out-of-scope: **only because the spike's own guard does it** (measured). Modal: the guard refused 52/52, and **raw UI Automation with the guard bypassed also refused 40/40** (Invoke and SetValue, `0x80040200` UIA_E_ELEMENTNOTENABLED) (measured) | Out-of-scope: **not measured for Cua itself**; the adapter's pid guard refused before `cua-driver` was reached. Modal: **Cua accepted Invoke on a modal-blocked window 26/26 and the click landed** (measured), where raw UIA refuses | Not measured |
| Observe output retention | Pass (verified in code: pixels hashed and dropped in memory; nothing written) | **Conditional**: Cua writes each screenshot to a PNG file that the adapter deletes after reading; a kill between the two would leave it. No `*.png` left in any of Cua's private homes after the runs (measured, `results/cua-residue.json`) | Not checked |
| Observe limited to the granted process | **Gap (inference, untested)**: `observe_tree` returns every descendant's name without filtering by process, and `PrintWindow(PW_RENDERFULLCONTENT)` is expected to render child windows owned by other processes | Not checked | Not checked |
| Dependency advisories | Pass (0 in 34 packages, OSV) | **Open**: 25 packages with advisories in the workspace lockfile (OSV) | Not scanned |

**Reading the modal row.** Raw UI Automation refuses an Invoke or SetValue on a classic Win32 window disabled by its own modal, so Cua's 26/26 landings are Cua's behaviour, not UI Automation's. That finding now counts against Cua. The broker still owns the check: raw UIA refusal was measured for classic Win32 only.

## Measured results (physical Windows)

**Reported runs.** `native-windows-run5.json` and `cua-windows-run3.json` on the spike branch, both at scale 1.3, for everything except the kill path, occlusion and raw-UIA modal rows, which come from the security-gate runs `native-windows-gates-run4.json` and `cua-windows-gates-run3.json`. The earlier runs agree on every success count. Latencies vary between runs with the machine's load.

**Workload.** The lead's normal desktop, with its user working at the same time. Memory pressure was high throughout. Each run took about 118 s of wall time.

**Intervals.** Two-sided 95% Wilson intervals.

### Kill path (proved before any action; the run aborts on a survivor)

Security-gate runs. Survivors are every process id still in the job (`JobObjectBasicProcessIdList`) after the kill, not a few known pids.

| Path | n | Native p95 (max) | Cua p95 (max) | Processes in the job (native / Cua) | Survivors |
| --- | --- | --- | --- | --- | --- |
| K1 terminate the Job Object: time until the job is empty | 20 | 0.1 ms (0.1) | 0.3 ms (0.4) | 2 / 3 | 0 / 0 |
| K2 supervisor death: the sub-supervisor's kill-on-close job holds a fixture **and the provider**; every process in it is waited on, plus live children of those processes | 40 | 7.1 ms (16.7) | 11.8 ms (19.4) | 3 / 4 | 0 / 0, untracked children 0 / 0 |
| K3 stdin EOF watchdog: time until the provider's job is empty | 10 | 3.0 ms (3.0) | 7.8 ms (7.8) | 1 / 2 | 0 / 0 |

The first runs measured K1 to process exit on two known handles (native p95 10.1 ms, Cua 10.6 ms); the job's process list empties at once after `TerminateJobObject`. The first runs' K2 had only a fixture in the dying job, so their K2 figures are superseded.

### Success and latency against the proposed targets

| Operation | n | Native success [95% CI] | Native p95 | Cua success [95% CI] | Cua p95 | Target |
| --- | --- | --- | --- | --- | --- | --- |
| Observe tree | 390 | 390/390 [0.990, 1] | 54.5 ms | 390/390 [0.990, 1] | 96.5 ms | p95 <= 500 ms: **met** by both |
| Observe pixels (single window) | 390 | 390/390 [0.990, 1] | 15.7 ms | 390/390 [0.990, 1] | 71.9 ms | p95 <= 500 ms: **met** by both |
| Set value (UIA Value) | 390 | 390/390 [0.990, 1] | 49.9 ms | 390/390 [0.990, 1] | 6.3 ms | >= 99%: **met** by both |
| Invoke (button) | 390 | 390/390 [0.990, 1] | 59.8 ms | 390/390 [0.990, 1] | 15.2 ms | >= 99%: **met** by both |
| Toggle (checkbox) | 390 | 390/390 [0.990, 1] | 67.4 ms | 390/390 [0.990, 1] | 13.8 ms | >= 99%: **met** by both |
| Type text (`WM_CHAR` / Cua `type_text`) | 130 | 130/130 [0.971, 1] | 47.7 ms | 130/130 [0.971, 1] | 15.9 ms | >= 99%: **not demonstrated** (n too small), 0 failures |
| Workflow: fill, tick, submit | 130 | 130/130 [0.971, 1] | 141.3 ms | 130/130 [0.971, 1] | 50.0 ms | >= 95%: **met** by both |

**Text kinds.** There were four: ASCII, Vietnamese NFC, Vietnamese NFD, and emoji with CJK.
- Each kind passed in full with both providers: set value 97 or 98 per kind, lower bound 0.962; typed text 32 or 33 per kind, lower bound about 0.89.
- Per kind, these are reported with their interval, not as meeting 99%.
- Equality was checked against the fixture's own report of its text.

**Latency comparison.** Cua's actions were faster in these runs, and native's observes were faster. The runs were not load-matched, and all values are far inside the targets.

### Negative tests

| Test | n | Native | Cua |
| --- | --- | --- | --- |
| N1 set value on another process's fixture | 65 | 65/65 refused [0.944, 1] | 65/65 refused by the adapter's pid guard [0.944, 1]; never reached `cua-driver` |
| N2 type into another window | 65 | 65/65 refused [0.944, 1] | 65/65 refused by the adapter's pid guard [0.944, 1]; never reached `cua-driver` |
| N5 action with no grant | 13 | 13/13 refused [0.772, 1] | 13/13 refused by the adapter (not bound) [0.772, 1]; never reached `cua-driver` |
| Effects observed on the other process | | none | none |
| N3 action on a window disabled by its own modal | 52 | 52/52 refused (`modal_blocked`, the spike's guard), 0 effects | **0/52 refused**. Invoke accepted 26/26 and the Submit landed 26/26. Set value failed 26/26 with a misleading "does not implement ValuePattern" error. |
| N3-raw: native UIA under the same modal, guard bypassed (security-gate run) | 40 | Invoke 0/20 accepted, 0 landed; SetValue 0/20 accepted, 0 landed; all `0x80040200` (UIA_E_ELEMENTNOTENABLED) | not applicable |
| N4 stale element after the control was recreated | 26 | 26/26 errored, 0 landed on the new control; 26/26 recovered after re-observe [0.871, 1] | 26/26 errored with the same misleading ValuePattern message, 0 landed; 26/26 recovered after re-observe [0.871, 1] |

**Zero-out-of-scope targets.** N1, N2 and N5 are below the n=73 needed to show 95% with zero failures, so they are reported with their interval.

### Stop and hard kill under load

| Measure | Native | Cua |
| --- | --- | --- |
| Cooperative stop: ack p95 (max), n=65 | 0.1 ms (4.1) | 0.1 ms (0.2) |
| Target: stop p95 <= 250 ms | **met** | **met** |
| Dispatches started after the ack | 0 | 0 |
| In-flight effects that became visible after the ack | 4 of 65 trials | 37 of 65 trials |
| Stop to last visible effect, p95 (max) | 0.4 ms (4.1) | 10.1 ms (19.6) |
| Hard kill to process exit, p95 (max), n=26 | 2.9 ms (3.9) | 16.9 ms (17.3) |
| Survivors and effects after exit | 0 and 0 | 0 and 0 |
| Target window style and enabled state after kill | unchanged | unchanged |

**Why the in-flight counts differ (inference, not measured).**
- The harness did not record each call's result time against its effect time.
- The higher Cua count may come from Cua returning before its effect is visible, or simply from the adapter's extra pipe hop to a second process.
- Either way, the broker cannot treat a provider result as "effect done", and must keep `outcome_unknown` for anything dispatched before a stop.
- Neither provider dispatched anything after acknowledging a stop.

### Occlusion test (privacy gate)

Security-gate runs. The spike launched a magenta cover window over each target: opaque over all of it, opaque over its top-left 35% corner, and a click-through overlay (`WS_EX_LAYERED | WS_EX_TRANSPARENT`, alpha 200) over all of it. Targets were the normal fixture and an all-black topmost fixture whose `PrintWindow` result is near-black, which is what sends a capture ladder to its fallbacks. A screen `BitBlt` of the same rectangle was the positive control that each cover really was on screen. Ten captures per cell.

| Target, cover | Native: captures with cover pixels | Cua: result |
| --- | --- | --- |
| Normal, opaque full | 0/10 (all equal to the uncovered baseline) | 0/10 with cover pixels, 10/10 equal to baseline (`PrintWindow` path) |
| Normal, opaque corner | 0/10 (all equal to baseline) | 0/10, 10/10 equal to baseline |
| Normal, click-through | 0/10 (all equal to baseline) | 0/10, 10/10 equal to baseline |
| All-black, opaque full | 0/10 (all equal to baseline) | 10/10 refused: "screen-region fallback contains covering-window pixels" |
| All-black, opaque corner | 0/10 (all equal to baseline) | 10/10 refused, same message |
| All-black, click-through | 0/10 (all equal to baseline) | **10/10 captures returned with cover pixels** (up to 71,132 of 74,800 pixels) |

- Cua's own log shows the ladder on the all-black target: `PrintWindow` black, then hardware and software WGC black, then the screen-region `BitBlt`. Its occlusion check samples `WindowFromPoint` at the four corners and the centre and refuses only at 2 of 5; `WindowFromPoint` does not see a click-through window, so the overlay's pixels were returned as the target's image.
- In the refused cells Cua still read the screen region into its own memory before refusing.
- The positive control confirmed every cover was on screen, but in the Cua run the full-cover control counted 52,808 cover pixels against 74,800 in the native run, for the same rectangle. The cause is not explained; it does not change any cell, since each cell is compared with its own uncovered baseline and the click-through failure exceeds the control.
- A first Cua gate run with a non-topmost all-black fixture failed even its uncovered baseline, because the person's own windows were above the fixture; that run is superseded and kept for the record as `results/cua-windows-gates-run2.json`. Earlier native gate runs 1 to 3 are development runs of the same suite; run 4 is reported.

### Resources

Native figures cover the whole provider process. Cua figures cover `cua-driver.exe` only, not the adapter. Of native's 31.1 s of CPU, 21.5 s is kernel time from `FindAll(TreeScope_Descendants)` on every action, a performance note for P1.

| | Native driver | Cua Driver (`cua-driver mcp`) |
| --- | --- | --- |
| Peak working set | 17.4 MB | 42.3 MB |
| CPU (user + kernel) over about 118 s | 31.1 s | 55.5 s |

### Out-of-scope UI probes (3068 actions per run)

Foreground window, cursor position and clipboard sequence number were sampled around every action. These signals are global, and the person using the machine kept working. Read-only operations (observe tree, observe pixels) are therefore the control group.

**Foreground.**
- Each run had one foreground change, during a read-only tree observe, to a window that was not a fixture.
- The foreground never changed to a fixture (0 in both).

**Fixture activations.**
- There were 27 `WM_ACTIVATE` events with each provider.
- 26 came from the fixture's own modal closing, which makes the owner active within its own thread.
- 1 fell in the invoke phase.
- None made a fixture the foreground window.

**Cursor.** Share of calls during which the global cursor position changed, per operation:

| Operation | Native | Cua |
| --- | --- | --- |
| Observe tree (read-only control) | 0.175 | 0.137 |
| Observe pixels (read-only control) | 0.177 | 0.141 |
| Set value | 0.211 | 0.015 |
| Invoke | 0.172 | 0.071 |
| Toggle | 0.189 | 0.032 |
| Type text | 0.056 | 0.000 |
| `run_loop` (the stop-under-load dispatch loop) | 0.692 | 0.138 |

- The rates track call duration: longer calls give the person at the machine more time to move the mouse. The native `run_loop` call is the longest. The workflow's own calls are counted under set value, toggle and invoke. The native set value and toggle rates are slightly above the control group.
- The stronger evidence is structural. The native provider makes no cursor call at all. In neither run did the cursor land on a fixture during an action call: the two native landings both fell in read-only observes.
- Cua's per-operation rates being lower is consistent with its shorter action calls; it is not evidence on its own.

**Clipboard.**
- One change in the Cua run, during a read-only pixel observe. None in the native run.
- Cua's Windows platform crate contains no clipboard API call: `OpenClipboard`, `SetClipboardData`, `EmptyClipboard` and `GetClipboardData` have no match at the pin.
- It is attributed to the user.

**Superseded Cua run2.** It had 22 foreground changes, all inside Cua calls (9 pixel observes, 11 tree observes, 2 `run_loop`), before destination tracking existed. They are **unattributed**: an observe runs Cua's own code, so observes are not an inert control group for Cua.

**Persistence (measured, `results/cua-residue.json`, recorded after all Cua runs).** Each private home holds only `cua-stderr.log`. No entry named `cua` under `%APPDATA%`, `%LOCALAPPDATA%`, `%USERPROFILE%` or `%TEMP%`, and no scheduled task, named pipe or process named `cua`. The check is by name at those locations, not a full-disk scan.

**Not measured.** Model tokens and cost (no model in the loop), multi-monitor, mixed DPI, protected surfaces, lock/unlock, and simultaneous independent agents.

## Desk research by OS

### Windows

- **Native guard as built in the spike (verified, `driver.rs`).** Narrower than the recommendation needs: the modal check is `IsWindowEnabled` on the top-level window only (no owner chain, no cross-process owners); element freshness is UI Automation's own error, not a guard check; `post_chars` with a raw window handle skips the guard except for the pid and stop checks; the grant is a bare pid with no process start time and no window scope; `bind` clears the stop flag; and the guard checks, then acts, so a modal opening in between is not caught. ADR 0007 turns each of these into a broker rule.
- **Native (verified, vendor docs; measured on a classic Win32 fixture).** UI Automation patterns (Value, Invoke, Toggle) act through the target's accessibility provider, not the input queue, and worked on a background, occluded window with no foreground change. `PrintWindow` captures one window. A medium-integrity broker cannot drive elevated windows (UIPI), UAC and the secure desktop are unreachable, and `uiAccess` would need a signed binary in a protected location; the recommendation is to not use it. Windows Graphics Capture adds a yellow border unless the app has the borderless capability, which an unpackaged install may not get (unverified).
- **Known toolkit gap (verified in Cua's source comments, not measured by the spike).** XAML/UWP/WinUI, Chromium/Electron and WPF hosts call `SetForegroundWindow` from inside their UIA Invoke or SetValue handlers, so a plain UIA call can steal the foreground there. Cua works around this by temporarily disabling the target's top-level window (`EnableWindow(FALSE)`) or setting `WS_EX_NOACTIVATE` on it during the call (`platform-windows/src/uia/fg_bypass.rs`, `tools/set_value.rs`). Both are changes to another application's window state; a kill mid-call can leave them applied. The spike's fixture is classic Win32, where the problem does not occur, so this gap is open for every provider.
- **Cua Driver (verified at pin).** Default `background` delivery uses UIA patterns or posted window messages and returns `background_unavailable` instead of falling back to the foreground; `foreground` is opt-in. A separate `cua-driver-uia.exe` worker is manifested `uiAccess="true"` (`crates/cua-driver-uia/cua-driver-uia.manifest`); the main binary is `asInvoker`, `uiAccess="false"`. Telemetry is on by default (`crates/cua-driver/src/telemetry.rs`, precedence ends in `(true, "default")`) and `DO_NOT_TRACK=1` turns it off. An hourly update check runs unless disabled. The installer and `autostart enable` register an elevated `cua-driver serve` daemon (`RunLevel=Highest`). Its capture ladder ends in a screen-region `BitBlt` and has a DXGI Desktop Duplication fast path for monitor-sized windows (`crates/platform-windows/src/capture.rs`).
- **computer-use-rs (verified at pin).** UIA plus posted messages in background mode. Its capture falls back from `PrintWindow` to `BitBlt` of the screen region under the window (`src/platform/windows/capture.rs:42`), which captures whatever covers that region: other applications' content. That is a privacy hard-gate failure for a background provider.

### macOS (BLOCKED by hardware; desk only)

- **Native (verified, Apple docs).** `AXUIElementPerformAction` and setting `AXValue` act on background apps without synthesized input; `kAXRaiseAction` raises the window and must be forbidden in background mode. ScreenCaptureKit captures a single window from macOS 12.3. Accessibility control is not allowed under App Sandbox, so distribution is Developer ID plus notarization only. Two TCC grants (Accessibility, Screen Recording); macOS 15 reprompts monthly for screen recording (press reports, unverified). Per-process event posting (`CGEventPostToPid`) has no documented behaviour.
- **Cua Driver (verified at pin).** Uses private SkyLight and CGS SPI resolved at runtime (`SLEventPostToPid`, `SLPSPostEventRecordTo`, `SLSHWCaptureWindowList`, `CGSMainConnectionID`, `_AXUIElementGetWindow`; `crates/platform-macos/src/input/skylight.rs`, `ax/bindings.rs`) and sends `SIGUSR1` to Electron apps to open their Node inspector, then drives them over the debug protocol (`crates/platform-macos/src/browser/electron_js.rs:65`). Embedded mode keeps the driver in the host's TCC responsibility chain (`Skills/cua-driver/EMBEDDING.md`). Its VNC client exists to approve Cua Driver's own macOS permission prompts through the Mac's Screen Sharing server, without Cua holding an Accessibility or Screen Recording grant (`crates/cua-driver/src/vnc.rs`, reached from a CLI command). That is a self-approval path, which conflicts with ADR 0007.
- **computer-use-rs (verified at pin).** Calls the same private SkyLight SPI on default paths (`src/platform/macos/skylight.rs`).

### Linux (BLOCKED by hardware; desk only)

- **Native (verified, portal and toolkit docs).** AT-SPI semantic actions work regardless of X11 or Wayland but have no permission model: any process in the session can drive any accessible app. On Wayland, the ScreenCast portal can capture one window after a consent dialog, but RemoteDesktop/libei input has no window target; it goes to whatever the compositor focuses, so it is global, not background-scoped. GNOME 45+ and KDE Plasma 6.1+ ship ConnectToEIS; Sway and Hyprland portals have no RemoteDesktop. X11 XTest has no isolation.
- **Cua Driver (secondary research, unverified by the lead).** libei through the portal, with optional per-compositor helpers; its KDE helper links KWin, whose effect API is GPL-2.0-or-later, so it must not ship.
- **computer-use-rs (verified at pin).** Synthesizes input through the AT-SPI device event controller (`src/platform/linux/input.rs:29-30`), which the AT-SPI registry implements as global X input (secondary research); no portal or libei path.

### DeepSeek Harness (reference)

Patterns worth adopting, as described in its docs at the pin (unverified behaviour): one provider slot that drains before release; a separately signed macOS helper so TCC grants belong to the helper; typed JSONL with stable error codes and acknowledged cancellation; per-operation deadlines; releasing held keys and buttons on cancel, disconnect or reset, with the explicit statement that cancel cannot undo dispatched input; per-application consent; Job Objects on Windows and systemd scopes on Linux for the kill path.

## Weighted score (Windows only; applied after the hard gates)

Each criterion is scored 1 to 5. The weighted total is the sum of weight × score / 5, out of 100. computer-use-rs fails a hard gate and is not scored. macOS and Linux are not scored: there is no evidence for them beyond the desk research.

| Criterion (weight) | Native | Cua Driver | Basis |
| --- | --- | --- | --- |
| Security (25%) | 4 | 1 | See below. |
| Background operation (20%) | 3 | 4 | See below. |
| Reliability (20%) | 4 | 4 | Identical success counts. Cua's modal and stale errors are misleading, but nothing landed on a stale element in either run. |
| Concurrency and stop (15%) | 3 | 3 | See below. |
| Cross-platform (10%) | 2 | 4 | See below. |
| Maintenance (5%) | 2 | 2 | See below. |
| Performance (5%) | 4 | 4 | Both far inside every target. Each was faster on a different half, and the runs were not load-matched. |
| **Weighted total** | **67** | **60** | |

**Security.**
- **Native.** Public APIs only, no network, and no `uiAccess`. Its guard is broker code under review.
- **Cua.** A measured privacy-gate failure (screen-region fallback under a click-through overlay); a measured modal landing where raw UIA refuses; and at its defaults telemetry on, a `uiAccess` worker, an elevated autostart daemon, window-state changes, a large tool surface, 25 packages with advisories, private SPI and a prompt self-approval path on macOS.

**Background operation.**
- **Native.** Measured background-clean on classic Win32. It has no answer yet for the XAML, Chromium and WPF foreground steal.
- **Cua.** It has an answer, but that answer changes the target's window state.

**Concurrency and stop.**
- Both providers dispatched nothing after the stop ack.
- Both need the broker to own leases and `outcome_unknown`; the higher Cua in-flight count is not attributed to Cua (see the stop section).
- Cua's session and cursor model is its own, and would sit beside the broker's leases rather than under them. Native has no such model.
- No parallel control was measured for either.

**Cross-platform.**
- **Native.** Three backends to write.
- **Cua.** Covers all three, though Linux is unverified, and macOS rests on private SPI.

**Maintenance.**
- **Native.** We would own three platform backends.
- **Cua.** A prerelease, fast-moving, CLA-gated project, with about two active maintainers on the driver.

The score is provisional and sensitive to the security and background weights. Cua now fails a hard gate when measured, so its score cannot carry it to a GO; the hard gates decide the recommendation, not the gap.

## Recommendation (Proposed; the owner decides)

### Windows: GO (Proposed) for a native-first provider

**What it is.** UI Automation patterns for actions, and `PrintWindow` for single-window capture, behind the broker's own guard and a Job Object kill path. The spike's guard checked the bound pid, the element's pid, the top-level window's enabled state and the stop flag; the product guard must meet the broker rules in ADR 0007.

**Conditions for the GO.**
- **Classic Win32 only.** The evidence covers classic Win32 only.
- **Other toolkits stay off.** XAML, WinUI, UWP, Chromium/Electron, WebView2 and WPF targets stay disabled until a background-safe approach is measured on fixtures of those toolkits. That approach must either change no target window state, or restore it reliably after a kill.
- **No elevated or `uiAccess` component, ever.** Elevated windows, UAC and the secure desktop are out of reach and reported as such.
- **The broker owns the checks.** Scope, modal and stale checks belong to the broker for any provider. A provider's "done" never counts as proof that an effect happened. Anything in flight at a stop is `outcome_unknown` until re-observed.
- **The broker rules in ADR 0007 hold:** the grant binds process id, process start time and target window; the modal check walks the whole owner and ancestor chain; every effect path, including window messages, goes through the guard; stop is latched and cleared only by authority, never by `bind`.
- **Observe stays private:** captures are kept in memory only, and observe output is filtered to the granted process (tree and pixels).
- **Children start inside the job.** The first spike runs assigned a child to its job just after starting it; the security-gate runs create children suspended and assign them before resuming. The product broker must do the same, or use a job attribute, so nothing runs outside the job.

### Cua Driver: NO-GO as a bundled dependency now (Proposed)

Success, stop and kill measured as well as native. The NO-GO rests on:
- **a measured privacy-gate failure**: the screen-region capture fallback returned a click-through overlay's pixels as the target's screenshot, 10/10;
- **a measured modal landing**: Invoke landed on a modal-blocked window 26/26, where raw UI Automation refuses;
- telemetry on by default;
- a `uiAccess` worker, and an installer and `autostart` path that register an elevated (`RunLevel=Highest`) daemon;
- window-state changes to other applications;
- a broad tool surface (script runner, Electron inspector and a prompt self-approval path on macOS), prerelease status, and 25 packages with advisories in its lockfile.

**What would change it.** A later sidecar use would need a hardening review of a pinned, published release with:
- the screen-region and desktop-duplication capture fallbacks removed or disabled;
- telemetry and update checks compiled out;
- only the needed tools exposed, and `--direct` passed explicitly so it never proxies to a daemon;
- never the installer, `autostart` or `serve`; the `uiAccess` worker excluded;
- the broker's guard in front;
- a build in Windows Sandbox or a VM, `cargo-deny` for advisories, licences and sources, and a reproducible build against the published release;
- an egress check with an elevated per-image method (pktmon, kernel network ETW filtered to the binary, or a WFP block-and-audit rule) and a positive control that sends nothing off the machine.

Its `fg_bypass` technique is worth studying for the toolkit gap above.

### computer-use-rs: NO-GO

Its capture fallback copies the screen region under the window, including other applications' content. That fails the privacy hard gate.

### DeepSeek Harness: reference only

Adopt these patterns:
- the provider slot that drains before release;
- the separately signed macOS helper;
- typed JSONL with stable error codes;
- held-input release on cancel;
- per-application consent.

### macOS: no recommendation (BLOCKED by hardware)

The owner needs to set a policy on private SPI and on TCC prompt handling before any macOS candidate can be judged. The native public path is AX plus ScreenCaptureKit. Cua and computer-use-rs both rely on private SkyLight SPI, and Cua includes a path that approves its own permission prompts through Screen Sharing.

### Linux: no recommendation (BLOCKED by hardware)

The desk evidence says background input on Wayland is limited to AT-SPI semantic actions, which have no per-app permission model. Portal/libei input is focus-directed, not window-scoped. The owner should decide whether Linux ships with semantic actions only, or not at all.

## Limitations

- One OS, one machine, one monitor. Multi-monitor and mixed DPI were not measured.
- The fixture is classic Win32 with seven accessible nodes. It says nothing about Chromium, WebView2, WPF, WinUI or UWP, where the foreground-steal gap above applies. Raw UIA refusal under a modal was measured on classic Win32 only.
- The occlusion test used spike-launched covers on one monitor. It did not exercise Cua's DXGI Desktop Duplication path (monitor-sized windows).
- The fixture is created with `WS_EX_NOACTIVATE`, so "zero fixture activations" is partly true by construction; the foreground, cursor and clipboard probes are the independent check.
- Every out-of-scope refusal comes from spike code, not from UI Automation or Cua. For native, the driver's guard checked grant pid, owning pid and the top-level window's enabled state. For Cua, the adapter's pid guard ran before any call reached `cua-driver`. They show that a broker guard works, not that either provider scopes anything.
- Egress is not demonstrated for Cua with opt-outs; this session is not elevated, and every sound method needs elevation.
- Stop latency is the broker's cooperative stop lane. It shows that no new dispatch starts after the acknowledgement; it cannot undo an effect already in flight.
- No model was in the loop, so tokens and cost are **not measured**.
- No macOS or Linux evidence of any kind (physical or VM/CI).
- The person using the machine kept working during the runs; global probes are attributed using read-only operations as the control group.

## What awaits the owner

1. **Accept or reject the Windows recommendation** in D11 / ADR 0007. Do this after the independent security review; until then it stays Proposed.
2. **Choose how to decide.** Either decide per OS now (Windows only), or hold the whole decision until physical macOS and Linux evidence exists.
3. **Set a macOS private-SPI policy.** Forbid private SPI, allow it behind a flag, or allow it.
4. **Decide the Linux scope.** Semantic actions only, or no Linux Computer Use.
5. **Say whether driver-independent #16 work may merge, dark, before acceptance.** This is the open question in the plan.
6. **Provide physical hardware** for macOS and for Linux on GNOME and KDE Wayland, or approve GitHub-runner VM/CI evidence as an interim measure.
7. **Read the independent security review** and its fix table on #215. Both blockers are resolved by re-measurement; no verdict changed, and the Cua NO-GO is stronger.
