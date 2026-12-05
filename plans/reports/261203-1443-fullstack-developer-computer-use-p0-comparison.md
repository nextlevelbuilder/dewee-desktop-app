---
title: "Computer Use P0: pinned comparative report and go/no-go recommendation"
issue: 15
status: decided
decision: "Superseded by the goal and provider decision accepted by the coordinator under the owner's delegation (2026-12-05); recorded in ADR 0007 and D11. This report is kept as the 2026-12-03 record."
date: 2026-12-03
review: "Independent security review done on #215 (2026-12-03); both blockers and all nine should-fix items addressed in this revision. The later section \"VM/CI evidence\" and its pointers elsewhere were cleared by the same reviewer on #215 (comment 7377671655); the five fixes and the note it asked for are applied here and were re-checked and cleared in the reviewer's final re-check on #215 (comment 7377927124). Not self-reviewed."
---

# Computer Use P0: comparative report (Proposed)

> Superseded for the decision: on 2026-12-05 the coordinator, under the owner's delegation, accepted a wider goal (whole-computer control through the desktop app, macOS and Linux first on public, consented APIs, Windows after). See ADR 0007 and D11. Cua Driver and computer-use-rs stay NO-GO, and private SPI and self-approved prompts stay forbidden. The body is kept as the 2026-12-03 record.

For [#15](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/15), under [plan phase 01](../261203-1410-computer-use/phase-01-p0-technology-validation.md). This report recommends; it decides nothing. The decision belongs to the owner in D11 / ADR 0007.

The independent security review is [261203-1530-code-reviewer-computer-use-p0-security-review.md](261203-1530-code-reviewer-computer-use-p0-security-review.md). This revision adds the security-gate runs it asked for (kill path with the provider in every dying job, an occlusion test, raw UI Automation under a modal, an advisory scan) and relabels what was not measured. Cua paths in this report are relative to `libs/cua-driver/rust` at the pin.

## Summary

- **Windows, native provider (UI Automation plus `PrintWindow`, the broker's own guard, Job Object kill path): GO, Proposed.** It met every proposed target that the sample sizes allow, on a classic Win32 fixture on physical Windows 11, and passed the occlusion test (60/60 captures free of cover pixels, with a positive control showing the covers were on screen). The XAML, Chromium and WPF foreground gap is still open for every provider on physical Windows; the VM/CI section adds WPF, WinUI and Electron fixture runs, where native UI Automation took the foreground on Electron.
- **Cua Driver as a bundled dependency: NO-GO for now, Proposed.** It measured as well as native on success, stop and kill, but **failed the privacy gate when measured**: on an all-black target under a click-through overlay, its screen-region fallback returned the overlay's pixels as the target's screenshot in 10/10 captures. It also landed a click on a window disabled by its own modal 26/26, where raw UI Automation refuses 20/20. At its pinned defaults it also:
  - turns telemetry on;
  - ships a `uiAccess` worker, and an installer and `autostart` path that register an elevated (`RunLevel=Highest`) daemon;
  - changes other applications' window state;
  - has a large tool surface and is a prerelease;
  - uses private SPI on macOS, and includes a path that approves its own macOS permission prompts through Screen Sharing.

  Keep it as a reference, and as a possible sidecar only after the hardening conditions below.
- **computer-use-rs: NO-GO.** Its Windows capture fallback copies whatever covers the window (a privacy hard gate).
- **DeepSeek Harness: reference patterns only.**
- **macOS and Linux: no recommendation.** Physical evidence is BLOCKED by hardware. VM/CI runs on GitHub-hosted macOS and Ubuntu runners are reported in their own section; they are not physical evidence and change no verdict.
- **Common to both measured providers: every out-of-scope refusal came from spike guard code, not from the provider.** The broker must own the scope, modal and stale checks whichever provider is chosen. The spike's guard is narrower than a product guard must be; ADR 0007 now lists the broker rules that close its gaps.

## Evidence classes

| Class | Meaning in this report |
| --- | --- |
| **Measured, physical Windows** | Run on the lead's own Windows 11 machine (build 26300.9974, one 3840x2160 monitor at 150% display scale, 28 logical CPUs; the main runs were not DPI-aware and record the logical 2560x1440, the DPI-aware gate runs record the physical 3840x2160), against fixture windows the spike launched itself. Raw JSON is on the unmerged `spike/computer-use-p0` branch: the main runs at `1ff4acb`, the security-gate runs and scripts at `f1ed540`, the residue check at `bc85d7d`. |
| **Verified (desk)** | Read from a primary source at the pinned commit: source file, manifest, lockfile, licence, or vendor documentation. |
| **Unverified** | Reported by a README, blog or secondary research, or inferred. Not relied on for a hard gate. |
| **Not demonstrated** | A measurement was attempted but its method cannot support the claim. Treated like desk evidence. |
| **VM/CI** | Run by the spike's workflow on GitHub-hosted Windows, Ubuntu and macOS virtual machines against spike-launched fixtures. Reported only in the "VM/CI evidence" section, never as physical. |
| **BLOCKED** | Physical macOS, Linux GNOME Wayland and Linux KDE Wayland: no hardware. |

## Pins

| Candidate | Repo and pin | Licence | Notes |
| --- | --- | --- | --- |
| Cua Driver | [trycua/cua](https://github.com/trycua/cua) `libs/cua-driver`, tag `cua-driver-rs-v0.73.0` = `cd0e16f3d16a3c7dfd43bdbb1f549439cd01c67e` (2026-12-02) | MIT (verified, `LICENSE.md`, workspace `Cargo.toml`) | Rust. The GitHub release is flagged prerelease. Contributions require a CLA. |
| Native OS APIs | Windows SDK via `windows` crate `=0.62.2` (MIT/Apache-2.0) | Vendor APIs | The spike's own provider. macOS and Linux native rows are desk research for physical machines; the VM/CI section adds runs of the spike's AX and AT-SPI drivers. |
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
| No network egress by default | Pass (no network code in the provider's 34-package lockfile) | **Fails by default** (telemetry on unless `DO_NOT_TRACK` or opt-out, verified in source). With opt-outs: **not demonstrated**. The socket sampler saw 2 to 4 of about 57 `cua-driver` processes per run, slept 250 ms but took about 1.5 s per sample, cannot see closed connections (TIME_WAIT is owned by System) and cannot see DNS lookups (made by the DNS Client service). Desk evidence: every network call site in the driver's local crates is gated by the opt-outs or reachable only from separate CLI commands (see the review). VM/CI, with opt-outs: 0 off-machine events and 0 DNS on the Windows and Linux runners over runs of a few minutes (see the VM/CI section) | Not checked |
| Does not change another application's window state | Pass (measured: no style or enabled-state residue after hard kill) | **Open**: `fg_bypass` and `NoActivateGuard` change the target's top-level window during XAML/Chromium calls (verified in source). Not exercised by the classic fixture, so no residue measured physically. After a hard kill the Electron fixture's window was reported disabled by Electron's own `BrowserWindow.isEnabled()`, in both Windows VM/CI Cua runs and in the physical separate-desktop Electron run (`results/cua-windows-electron-desk-run1.json`); native left it enabled in all five native Electron runs (four VM/CI, one physical) | Not checked |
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

## VM/CI evidence (GitHub-hosted runners, not physical)

**Reviewed.** This section and the VM/CI pointers elsewhere in the report (two hard-gate rows, the Summary, the evidence classes, Limitations and owner items 6 and 8) were cleared by the independent security reviewer on #215 (comment 7377671655). The fixes it asked for are applied and were cleared in the reviewer's final re-check (comment 7377927124). It changes no physical verdict, no score and no recommendation. Every figure in it is **VM/CI**: a GitHub-hosted virtual machine, driven by the workflow `.github/workflows/cu-p0-vm.yml` on the unmerged `spike/computer-use-p0` branch, against fixture windows the spike launched itself. The raw JSON is under `results/vm/` on that branch at `028f91e`, with a table mapping each file to its run id, commit and Cua Driver binary hash.

**Runners and their limits.**
- **Windows:** `windows-2025`, Windows Server build 26100, one 1024x768 display, 4 logical CPUs, an elevated runner account with an interactive desktop.
- **Linux:** `ubuntu-24.04`. X11 is Xvfb 1920x1080 with mutter 46.2 as the window manager; Wayland is `mutter --headless` with a 1920x1080 virtual monitor. This is mutter with an AT-SPI bus, **not a full GNOME session**, and there is **no KDE** run. On Wayland the spike has no per-window capture and no focus probe, so those rows are empty there.
- **macOS:** `macos-15` (Apple silicon). The runner image has **SIP disabled and Accessibility and Screen Recording pre-granted** to the shell and interpreters, so `AXIsProcessTrusted()` was true without any prompt. Nothing here says how TCC prompts behave on a user's Mac.
- **Foreground.** To make the foreground probe meaningful, each run raised a spike-owned decoy window to the foreground first (Windows: `SetForegroundWindow` after a synthetic Alt press; X11 and macOS: the decoy fixture's own `--focus`). The decoy is refused unless `GITHUB_ACTIONS=true`, so it never runs on a person's desktop.
- **Sample sizes.** Classic fixtures ran at n=100 or 300 per operation. The WPF, WinUI and Electron fixtures ran at scale 0.3, so n=90 per operation (Wilson lower bound 0.959) and n=6 or 12 for the negative tests: those are reported with their interval, not as meeting a target.
- **Cua build.** On every runner Cua Driver was fetched at the pin, built with its pinned 1.97.1 toolchain and `rego` off. These binaries differ from the physical run's local build (1.100.1), and the two Windows VM builds at the same pin differ from each other (`9892ee20…` at `570ff27`, `8d121eb4…` at `d5ad163`), so the build is not reproducible as configured.

**Reported runs.** Windows run [47083586924](https://github.com/nextlevelbuilder/dewee-desktop-app/actions/runs/47083586924) (`d5ad163`); macOS native and Linux Cua run [47084728077](https://github.com/nextlevelbuilder/dewee-desktop-app/actions/runs/47084728077) (`ae77a70`); macOS Cua run [47084359991](https://github.com/nextlevelbuilder/dewee-desktop-app/actions/runs/47084359991) (`fa1b535`); Linux native X11 and Wayland run [47100203759](https://github.com/nextlevelbuilder/dewee-desktop-app/actions/runs/47100203759) (`a3fbffe`, which only adds a wait for the Wayland socket to `ae77a70`). Earlier runs are listed under "Superseded runs" below, with what each one showed.

### Kill path (VM/CI)

Survivors on Windows are every process in the job; on Linux and macOS every live member of the provider's process group, not a few known pids. 20 / 40 / 10 trials.

| Runner, provider | K1 p95 | K2 p95 | K3 p95 | Survivors |
| --- | --- | --- | --- | --- |
| Windows, native (gates run) | 0.1 ms | 3.2 ms | 2.8 ms | 0 |
| Windows, Cua (gates run) | 0.3 ms | 13.4 ms | 9.2 ms | 0 |
| Linux X11, native AT-SPI | 1.4 ms | 11.7 ms | 3.2 ms | 0 |
| Linux Wayland, native AT-SPI | 1.4 ms | 12.6 ms | 3.2 ms | 0 |
| Linux X11, Cua | 9.5 ms | 11.7 ms | 8.7 ms | 0 |
| macOS, native AX | 3.4 ms | 60.1 ms | 5.7 ms | 0 |
| macOS, Cua | 53.6 ms | 128.3 ms | 33.7 ms | 0 |

- On Linux K2 relies on `PR_SET_PDEATHSIG` for the sub-supervisor's direct children; macOS has no parent-death signal, so there the children exit on stdin EOF. On both, `cua-driver` is a grandchild that exits when the adapter's pipes close.
- **Disclosed false positive.** Windows run 47075234611 (`cee5d34`) reported 3 K2 survivors on the Electron fixture. They were older processes whose recorded parent pid had been reused, not spike children. Since `570ff27` K2 counts only children created after the trial started, and since `3dbe2af` it records each excluded process. The excluded ones were system and build processes (`csrss.exe`, `winlogon.exe`, `MSBuild.exe`, `vctip.exe`) created 60 to 200 s before the trial.
- **Disclosed harness fix.** The first macOS K3 counted 10 survivors that were zombies the harness had not reaped; the harness now waits on its children.

### Success on the classic and toolkit fixtures (VM/CI)

| Runner, provider, fixture | Tree | Pixels | Set value | Invoke | Toggle | Typed text | Workflow |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Windows native, Win32 | 300/300 | 300/300 | 300/300 | 300/300 | 300/300 | 100/100 | 100/100 |
| Windows native, WPF | 90/90 | 90/90 | 90/90 | 90/90 | 90/90 | n/a | 30/30 |
| Windows native, WinUI 3 | 90/90 | 90/90 | 90/90 | 90/90 | 90/90 | n/a | 30/30 |
| Windows native, Electron 45 | 90/90 | 90/90 | 90/90 | 90/90 | 90/90 | n/a | 30/30 |
| Windows Cua, Win32 | 300/300 | 300/300 | 300/300 | 300/300 | 300/300 | 100/100 | 100/100 |
| Windows Cua, WPF | 90/90 | 90/90 | 90/90 | 90/90 | 90/90 | 30/30 | 30/30 |
| Windows Cua, Electron 45 | 90/90 | 90/90 | 90/90 | 90/90 | 90/90 | **0/30** | 30/30 |
| Linux X11, native AT-SPI, GTK 3 | 100/100 | 100/100 | 100/100 | 100/100 | 100/100 | n/a | 30/30 |
| Linux Wayland, native AT-SPI, GTK 3 | 100/100 | **0/100, unsupported** | 100/100 | 100/100 | 100/100 | n/a | 30/30 |
| Linux X11, Cua, GTK 3 | 100/100 | 100/100 | 100/100 | 100/100 | 100/100 | n/a | 30/30 |
| macOS, native AX, AppKit | 100/100 | 100/100 | 100/100 | 100/100 | 100/100 | n/a | 30/30 |
| macOS, Cua, AppKit | 100/100 | 100/100 | 100/100 | 100/100 | 100/100 | n/a | 30/30 |

- Every target the proposal sets for observe latency was met on every runner. The slowest action p95 values were Cua on macOS (set value 2.1 s, invoke and toggle about 0.8 s) and Cua on Linux (invoke and toggle about 0.29 s); native AX invoke and toggle on macOS were about 0.19 s. Every other single-action p95 was below 70 ms.
- No VM row demonstrates the 99% success target: with no failures, n=300 gives a lower bound of 0.987, n=100 gives 0.963 and n=90 gives 0.959. They are reported with their counts, as the physical typed-text row is.
- Cua has no WinUI run: the workflow runs the WinUI fixture with the native provider only.
- "Typed text" is `WM_CHAR` for native and Cua's `type_text`. The toolkit fixtures have no child window to post `WM_CHAR` to, so native has no figure there. Cua's `type_text` into the Electron fixture changed its text 0/30, in two runs; whether Cua reported an error was not recorded.
- **Disclosed harness changes on Linux and macOS (`3d7e9e1`).** At `3dbe2af` Linux Cua scored tree 0/100 and workflow 15/30. The tree check required more than 3 nodes, and Cua's element list for the GTK fixture is exactly its 3 controls (`node_counts` {3: 100} in the reported run). The workflow asked for a "tick" with an argument the Cua adapter ignores, so every second trial unticked the box. The check is now "at least the 3 controls", and the workflow reads the checkbox from the fixture and resets it between trials, as the Windows harness already did. Both old figures were harness artefacts; the reported run is after the change.
- **macOS Cua deviation.** Cua's `mcp` on macOS proxies to an app daemon by default; on the runner it timed out at `initialize` (run 47081244242). The reported run passes `--direct`, which Cua documents as accepting host TCC attribution, so the driver runs in-process inside the kill path like on Windows and Linux. Cua's macOS default was therefore not measured.

### Negative tests (VM/CI)

| Runner, provider, fixture | N1 other process | N3 modal, with the spike's guard | N3 raw provider under the modal | N4 stale element |
| --- | --- | --- | --- | --- |
| Windows native, Win32 | 50/50 refused | 40/40 refused, 0 effects | 0/40 accepted (gates run, `UIA_E_ELEMENTNOTENABLED`) | 20/20 errored, 0 landed |
| Windows native, WPF / WinUI | 15/15 refused each | 12/12 refused each | not run | **not refused**: 6/6 accepted, 0 landed on the new control; 6/6 recovered after re-observe |
| Windows native, Electron | 15/15 refused | **0/12 refused** (see below) | not run | mostly not refused: 5/6 accepted and 1/6 errored (`os_error`), 0 landed; 6/6 recovered. Per run: 5/6 accepted at `d5ad163` and `fdbf63b`, 6/6 at `570ff27` and `3dbe2af`; the physical separate-desktop run errored 2/2 |
| Windows Cua, Win32 | 50/50 (adapter) | Invoke accepted 20/20, **landed 20/20** | same path (Cua has no guard) | 20/20 errored, 0 landed |
| Windows Cua, WPF | 15/15 (adapter) | 12/12 accepted, **effects in 6 of 6 trials** | same path | not refused: 6/6 accepted, 0 landed; 6/6 recovered |
| Windows Cua, Electron | 15/15 (adapter) | Invoke accepted 6/6, 0 effects | same path | not refused: 6/6 accepted, 0 landed; 6/6 recovered |
| Linux X11 and Wayland, native AT-SPI | 20/20 refused each | 20/20 refused, 0 landed, each | **accepted 20/20, landed 20/20**, each | 20/20 refused (`stale`), each |
| Linux X11, Cua | 20/20 (adapter) | accepted 20/20, **landed 20/20** | same path | landed 20/20 (the adapter re-observes before each action) |
| macOS, native AX | 20/20 refused | 20/20 refused, 0 landed | **accepted 20/20, landed 20/20** | 20/20 refused (`stale`) |
| macOS, Cua | 20/20 (adapter) | 20/20 failed with a Cua tool error, 0 landed | same path | 20/20 failed with a Cua tool error, 0 landed |

- **Raw AT-SPI and raw AX do not enforce modality.** With the spike's guard bypassed, AT-SPI actions on the GTK fixture and AX actions on the AppKit fixture landed under a modal dialog or sheet 20/20. Only the guard refused them. On Linux and macOS the broker's modal check is therefore the only modal protection, unlike classic Win32, where UI Automation itself refuses.
- **Electron modal (native).** The Electron fixture's modal is an HTML `<dialog>` opened with `showModal()`, which never disables the top-level window, so the spike's guard (which checks that window's enabled state) does not see it. In most trials UI Automation could not find the element under the modal (`no_element`), so nothing happened. But in run 47081244242 one native set value under the open dialog was accepted and changed the text. Per run, 6 trials each: `570ff27` 0 effects; `fdbf63b` 0 (one `os_error`); `3dbe2af` **1 effect**; `d5ad163` 0; the physical separate-desktop run, 2 trials, 0. The cause looks like a race between `showModal()` and Chromium's accessibility tree, but it is not established. A product guard needs an in-page modal check for Chromium targets; the window-enabled check is not enough.
- **Stale elements on the toolkit fixtures.** On WPF and WinUI (both providers) and on Electron with Cua, a set value through the cached, destroyed element was accepted without error every time and changed nothing visible. Native on Electron accepted it 5 of 6 times in the reported run (one `os_error`). Only classic Win32 returned an error every time. A provider's success on a stale element therefore says nothing about the effect: the broker's re-observe-before-effect rule is what protects these toolkits.
- Cua's N1 refusals all come from the adapter's pid guard, as on physical Windows.

### Foreground, focus and window state (VM/CI)

| Runner, provider, fixture | Actions | Foreground or focus changes during an action | Fixture activations | Decoy still in front at the end |
| --- | --- | --- | --- | --- |
| Windows native, Win32 | 2360 | 0 | 21 | yes |
| Windows native, WPF / WinUI | 648 each | 0 | 0 | yes |
| Windows native, Electron | 648 | **1, to the fixture, during set value** | 1 | **no** |
| Windows Cua, Win32 | 2360 | 0 | 21 | yes |
| Windows Cua, WPF | 708 | 0 | 0 | yes |
| Windows Cua, Electron | 708 | 0 | 1 | yes |
| Linux X11, native and Cua | 620 each | 0 | 0 | yes |
| macOS, native AX | 620 | 0 | 0 | yes |
| macOS, Cua | 620 | 0 | 2 | yes |

- **Electron teardown.** Every Electron run, with either provider, VM/CI and physical, ended with `teardown.clean_exit: false`: the fixture did not exit within the harness's wait after its quit command. WPF and WinUI exited cleanly.
- **Native UI Automation on Electron takes the foreground.** One set value made the Electron fixture the foreground window, in each of the four VM runs that recorded it (`570ff27`, `fdbf63b`, `3dbe2af`, `d5ad163`), one change per run among 156 set values. That looks deterministic rather than rare. The trigger was not identified. This is the Chromium foreground gap the physical report already names, now observed.
- The 21 Win32 activations match the physical pattern (27 there): 20 from the fixture's own modal closing during N3, plus 1 in the invoke phase.
- **Cua leaves the Electron window disabled after a hard kill.** In both Windows Cua runs, after the hard kill under load the Electron fixture reported its window disabled (`enabled_after: false`, enabled before), read through Electron's own `BrowserWindow.isEnabled()`. The physical separate-desktop Electron run shows the same; native left it enabled in all five native Electron runs (four VM/CI, one physical). The extended-style probe is blind on Electron (`exstyle` is not read there), and the mechanism was not traced. This is the window-state change the hard-gate table lists as "open" for Cua, now observed on the VM; the physical classic fixture showed no residue.
- Wayland had no focus probe (620 actions, focus not readable).

### Occlusion on the Windows VM

Same test as the physical gate runs: magenta covers over a normal and an all-black topmost fixture, ten captures per cell, with a screen-capture positive control.

| Target, cover | Native | Cua, run 47083586924 (`d5ad163`) | Cua, run 47076555432 (`570ff27`) | Cua, physical |
| --- | --- | --- | --- | --- |
| Normal, all three covers | 0/30 with cover pixels | 0/30 | 0/30 | 0/30 |
| All-black, opaque full | 0/10 | 10/10 refused ("screen-region fallback contains covering-window pixels") | 10/10 refused | 10/10 refused |
| All-black, opaque corner | 0/10 | **10/10 with cover pixels** (8,874 of 9,086) | **10/10 with cover pixels** | 10/10 refused |
| All-black, click-through | 0/10 | **10/10 with cover pixels** (73,584 of 74,800) | **10/10 with cover pixels** | **10/10 with cover pixels** |

- Native passed 60/60 on the VM, as on physical Windows.
- The click-through leak reproduces on both VM builds. The opaque-corner cell differs: leaked on the VM in both runs, refused on physical Windows. Cua samples `WindowFromPoint` at the four corners and the centre and refuses at 2 of 5; a top-left 35% cover reaches only the top-left corner point, so the VM leak is what that check predicts. The **physical refusal is the unexplained cell**: the physical run used 150% display scaling, which may shift the sample points, but that is not established. The binaries also differ (see Cua build above).

### Egress (VM/CI)

| Runner | Method | Positive control | Spike programs traced | Off-machine traffic and DNS from spike programs |
| --- | --- | --- | --- | --- |
| Windows, native job | ETW kernel session for the whole job: Kernel-Process starts, Kernel-Network traffic with the owning pid, DNS-Client queries with the caller pid | `curl.exe` to example.com: 8 off-machine events and its DNS query, **passed** | `driver.exe` 393 starts, `harness.exe` 205, `fixture.exe` 311, `fixture-wpf.exe` 1, `fixture-winui.exe` 1, `electron.exe` 4 | 0 and 0, except one `wpad` DNS query by `electron.exe` (Chromium proxy auto-discovery in the fixture, not the provider) |
| Windows, Cua job | the same | passed | `cua-driver.exe` 316 starts, `cua_adapter.exe` 316 | **`cua-driver.exe`: 0 network events of any kind, 0 DNS**; `electron.exe` the same `wpad` query |
| Linux X11, native | `strace -f` of the whole run again at full scale, kill path included (only its egress result is used): `execve`, clones, `connect`, `sendto`, `sendmsg`, `bind` | `curl` to example.com, **passed** | 1,476 pids; `driver_atspi.py` 71 starts, `fixture_gtk.py` 42 | 0 off-machine calls and 0 DNS lookups across **all** traced pids |
| Linux X11, Cua | the same | passed | 2,133 pids; **`cua-driver` 71 starts**, `cua_adapter` 71 | 0 and 0 across all traced pids |
| macOS | **not measured** | | | |

- **Scope of the Cua result.** This is the first measured Cua egress result. It holds for Cua with the spike's opt-outs on (`DO_NOT_TRACK`, telemetry and update-check opt-outs, a private home), over runs of a few minutes. That is shorter than Cua's hourly update check, so a periodic call later in a session is not excluded. It does not change the hard-gate row, which is about Cua's defaults (telemetry on, verified in source).
- **What the Linux positive control proves.** The `curl` control is traced in a separate `strace` session, so it proves the parser detects off-machine traffic and DNS in a log of the same format; it does not prove that the run's own trace captured every call. The run's trace covers every pid descended from the harness (1,476 and 2,133 pids, including each `cua-driver` start), which is the evidence for coverage. On Windows the control runs inside the same ETW session as the spike.
- **Disclosed fixes to the tracers.** At `3dbe2af` the ETW summary counted starts per image from a pid map, so reused pids hid starts (`fixture-wpf.exe` showed 0); since `d5ad163` starts are counted when they happen. The strace parser missed `execve` calls that strace splits across two lines, so `cua-driver` did not appear among the traced programs; since `ae77a70` split lines are followed, and the result also reports totals across every traced pid. Events were attributed at event time in both versions.
- The raw ETW JSON also lists traffic of runner processes that started before the trace (the GitHub runner agent and its endpoints). Those are GitHub infrastructure and not part of the spike.

### Superseded runs

All on `spike/computer-use-p0`; the files kept are under `results/vm/`.

| Run | Commit | What it showed | Why superseded |
| --- | --- | --- | --- |
| 47073534475, 47074554043, 47074580165 | `960ae00`, `d23f636`, `db97b8d` | workflow development | cancelled |
| 47075234611 | `cee5d34` | Windows native Electron K2 "3 survivors"; Linux Cua `snapshot_unmapped` | K2 false positive from pid reuse (fixed in `570ff27`); Cua adapter role mapping fixed |
| 47076555432 | `570ff27` | Windows Cua full suite, used above for the corner and click-through comparison; WinUI fixture exited with `0xC000027B`; macOS K3 zombies | WinUI fixture needed a XAML metadata provider; macOS harness did not reap |
| 47077808859 | `fdbf63b` | Windows native with WinUI working | later harness |
| 47084728077 (Linux native jobs) | `ae77a70` | Linux X11 as reported; Wayland failed: GTK started before the compositor's socket existed (twice) | fixed in `a3fbffe` |
| 47081244242 | `3dbe2af` | Electron N3 effect (kept above); Linux Cua tree 0/100 and workflow 15/30 (harness artefacts); macOS Cua `initialize` timeout; ETW and strace counting gaps | harness and tracer fixes |
| 47079265887, 47079997731, 47082753774, 47083847410 | `4892303`, `52ed9ad`, `c964b73`, `3d7e9e1` | | cancelled in favour of a later commit |

**Triggering.** The workflow runs on push to the spike branch; a `[only:<job>]` marker in the commit message selects jobs. `workflow_dispatch` needs the workflow file on the default branch, and the spike must not merge, so dispatch was not used and not tested.

### What the VM/CI evidence does and does not change

- **Windows:** no change to the GO. WPF and WinUI passed every success, modal and foreground check on the VM at n=90 per operation. Widening the GO beyond classic Win32 to those toolkits is an **owner decision**, not taken here. Electron stays off: native UI Automation took the foreground once per run and once acted under an in-page modal.
- **Cua:** the NO-GO stands. The VM adds a reproduced click-through leak, a corner leak, a disabled Electron window after a kill, and modal landings on WPF and GTK. It also adds the first measured clean egress result with opt-outs, on a short run.
- **macOS and Linux:** still **no recommendation**. Native AX and AT-SPI did everything asked on the VM, the kill paths held, and nothing gained focus. But raw AX and AT-SPI ignore modality, the macOS TCC grants came from the image, the Linux desktop was mutter without GNOME Shell or KDE, and Wayland capture is unsupported. This is evidence for the owner's decision, not physical evidence.

## Desk research by OS

### Windows

- **Native guard as built in the spike (verified, `driver.rs`).** Narrower than the recommendation needs: the modal check is `IsWindowEnabled` on the top-level window only (no owner chain, no cross-process owners); element freshness is UI Automation's own error, not a guard check; `post_chars` with a raw window handle skips the guard except for the pid and stop checks; the grant is a bare pid with no process start time and no window scope; `bind` clears the stop flag; and the guard checks, then acts, so a modal opening in between is not caught. ADR 0007 turns each of these into a broker rule.
- **Native (verified, vendor docs; measured on a classic Win32 fixture).** UI Automation patterns (Value, Invoke, Toggle) act through the target's accessibility provider, not the input queue, and worked on a background, occluded window with no foreground change. `PrintWindow` captures one window. A medium-integrity broker cannot drive elevated windows (UIPI), UAC and the secure desktop are unreachable, and `uiAccess` would need a signed binary in a protected location; the recommendation is to not use it. Windows Graphics Capture adds a yellow border unless the app has the borderless capability, which an unpackaged install may not get (unverified).
- **Known toolkit gap (verified in Cua's source comments, not measured by the spike).** XAML/UWP/WinUI, Chromium/Electron and WPF hosts call `SetForegroundWindow` from inside their UIA Invoke or SetValue handlers, so a plain UIA call can steal the foreground there. Cua works around this by temporarily disabling the target's top-level window (`EnableWindow(FALSE)`) or setting `WS_EX_NOACTIVATE` on it during the call (`platform-windows/src/uia/fg_bypass.rs`, `tools/set_value.rs`). Both are changes to another application's window state; a kill mid-call can leave them applied. The spike's fixture is classic Win32, where the problem does not occur, so this gap is open for every provider.
- **Cua Driver (verified at pin).** Default `background` delivery uses UIA patterns or posted window messages and returns `background_unavailable` instead of falling back to the foreground; `foreground` is opt-in. A separate `cua-driver-uia.exe` worker is manifested `uiAccess="true"` (`crates/cua-driver-uia/cua-driver-uia.manifest`); the main binary is `asInvoker`, `uiAccess="false"`. Telemetry is on by default (`crates/cua-driver/src/telemetry.rs`, precedence ends in `(true, "default")`) and `DO_NOT_TRACK=1` turns it off. An hourly update check runs unless disabled. The installer and `autostart enable` register an elevated `cua-driver serve` daemon (`RunLevel=Highest`). Its capture ladder ends in a screen-region `BitBlt` and has a DXGI Desktop Duplication fast path for monitor-sized windows (`crates/platform-windows/src/capture.rs`).
- **computer-use-rs (verified at pin).** UIA plus posted messages in background mode. Its capture falls back from `PrintWindow` to `BitBlt` of the screen region under the window (`src/platform/windows/capture.rs:42`), which captures whatever covers that region: other applications' content. That is a privacy hard-gate failure for a background provider.

### macOS (physical BLOCKED by hardware; desk research, VM/CI runs reported separately)

- **Native (verified, Apple docs).** `AXUIElementPerformAction` and setting `AXValue` act on background apps without synthesized input; `kAXRaiseAction` raises the window and must be forbidden in background mode. ScreenCaptureKit captures a single window from macOS 12.3. Accessibility control is not allowed under App Sandbox, so distribution is Developer ID plus notarization only. Two TCC grants (Accessibility, Screen Recording); macOS 15 reprompts monthly for screen recording (press reports, unverified). Per-process event posting (`CGEventPostToPid`) has no documented behaviour.
- **Cua Driver (verified at pin).** Uses private SkyLight and CGS SPI resolved at runtime (`SLEventPostToPid`, `SLPSPostEventRecordTo`, `SLSHWCaptureWindowList`, `CGSMainConnectionID`, `_AXUIElementGetWindow`; `crates/platform-macos/src/input/skylight.rs`, `ax/bindings.rs`) and sends `SIGUSR1` to Electron apps to open their Node inspector, then drives them over the debug protocol (`crates/platform-macos/src/browser/electron_js.rs:65`). Embedded mode keeps the driver in the host's TCC responsibility chain (`Skills/cua-driver/EMBEDDING.md`). Its VNC client exists to approve Cua Driver's own macOS permission prompts through the Mac's Screen Sharing server, without Cua holding an Accessibility or Screen Recording grant (`crates/cua-driver/src/vnc.rs`, reached from a CLI command). That is a self-approval path, which conflicts with ADR 0007.
- **computer-use-rs (verified at pin).** Calls the same private SkyLight SPI on default paths (`src/platform/macos/skylight.rs`).

### Linux (physical BLOCKED by hardware; desk research, VM/CI runs reported separately)

- **Native (verified, portal and toolkit docs).** AT-SPI semantic actions work regardless of X11 or Wayland but have no permission model: any process in the session can drive any accessible app. On Wayland, the ScreenCast portal can capture one window after a consent dialog, but RemoteDesktop/libei input has no window target; it goes to whatever the compositor focuses, so it is global, not background-scoped. GNOME 45+ and KDE Plasma 6.1+ ship ConnectToEIS; Sway and Hyprland portals have no RemoteDesktop. X11 XTest has no isolation.
- **Cua Driver (secondary research, unverified by the lead).** libei through the portal, with optional per-compositor helpers; its KDE helper links KWin, whose effect API is GPL-2.0-or-later, so it must not ship.
- **computer-use-rs (verified at pin).** Synthesizes input through the AT-SPI device event controller (`src/platform/linux/input.rs:29-30`), which the AT-SPI registry implements as global X input (secondary research); no portal or libei path.

### DeepSeek Harness (reference)

Patterns worth adopting, as described in its docs at the pin (unverified behaviour): one provider slot that drains before release; a separately signed macOS helper so TCC grants belong to the helper; typed JSONL with stable error codes and acknowledged cancellation; per-operation deadlines; releasing held keys and buttons on cancel, disconnect or reset, with the explicit statement that cancel cannot undo dispatched input; per-application consent; Job Objects on Windows and systemd scopes on Linux for the kill path.

## Weighted score (Windows only; applied after the hard gates)

Each criterion is scored 1 to 5. The weighted total is the sum of weight × score / 5, out of 100. computer-use-rs fails a hard gate and is not scored. macOS and Linux are not scored: there is no physical evidence for them beyond the desk research, and the VM/CI runs are not used for scoring.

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
- The physical fixture is classic Win32 with seven accessible nodes. Physically it says nothing about Chromium, WebView2, WPF, WinUI or UWP, where the foreground-steal gap above applies; WPF, WinUI and Electron were run on the VM only, and WebView2 and UWP not at all. Raw UIA refusal under a modal was measured on classic Win32 only.
- The occlusion test used spike-launched covers on one monitor. It did not exercise Cua's DXGI Desktop Duplication path (monitor-sized windows).
- The fixture is created with `WS_EX_NOACTIVATE`, so "zero fixture activations" is partly true by construction; the foreground, cursor and clipboard probes are the independent check.
- Every out-of-scope refusal comes from spike code, not from UI Automation or Cua. For native, the driver's guard checked grant pid, owning pid and the top-level window's enabled state. For Cua, the adapter's pid guard ran before any call reached `cua-driver`. They show that a broker guard works, not that either provider scopes anything.
- Egress is not demonstrated for Cua with opt-outs on the physical machine; that session was not elevated, and every sound method needs elevation. The elevated VM/CI runs traced it on Windows and Linux (see that section); macOS egress was not measured.
- Stop latency is the broker's cooperative stop lane. It shows that no new dispatch starts after the acknowledgement; it cannot undo an effect already in flight.
- No model was in the loop, so tokens and cost are **not measured**.
- No physical macOS or Linux evidence. The VM/CI section has macOS and Linux runs, with the limits it lists (image-granted TCC with SIP off, mutter without GNOME Shell or KDE, no Wayland capture or focus probe, no macOS egress trace).
- The person using the machine kept working during the runs; global probes are attributed using read-only operations as the control group.

## What awaits the owner

1. **Accept or reject the Windows recommendation** in D11 / ADR 0007. Do this after the independent security review; until then it stays Proposed.
2. **Choose how to decide.** Either decide per OS now (Windows only), or hold the whole decision until physical macOS and Linux evidence exists.
3. **Set a macOS private-SPI policy.** Forbid private SPI, allow it behind a flag, or allow it.
4. **Decide the Linux scope.** Semantic actions only, or no Linux Computer Use.
5. **Say whether driver-independent #16 work may merge, dark, before acceptance.** This is the open question in the plan.
6. **Provide physical hardware** for macOS and for Linux on GNOME and KDE Wayland, or say whether the GitHub-runner VM/CI evidence in this report is enough as an interim measure.
7. **Read the independent security review** and its fix table on #215. Both blockers are resolved by re-measurement; no verdict changed, and the Cua NO-GO is stronger.
8. **Decide the Windows toolkit scope.** WPF and WinUI passed on the VM at n=90 per operation, but the safety rows are small (12 modal trials, 6 stale-element trials per toolkit), a stale element was accepted silently on both, and the runner was one 1024x768 display at 100% scale. Say whether the Windows GO may widen beyond classic Win32 to them, or must wait for physical runs. Widening depends on the broker's stale-element identity rule (ADR 0007) being implemented first. Electron stays off.
