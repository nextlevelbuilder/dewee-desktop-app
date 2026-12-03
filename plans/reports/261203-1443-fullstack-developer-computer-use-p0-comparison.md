---
title: "Computer Use P0: pinned comparative report and go/no-go recommendation"
issue: 15
status: proposed
date: 2026-12-03
review: "Pending independent security review. Not self-reviewed."
---

# Computer Use P0: comparative report (Proposed)

For [#15](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/15), under [plan phase 01](../261203-1410-computer-use/phase-01-p0-technology-validation.md). This report recommends; it decides nothing. The decision belongs to the owner in D11 / ADR 0007, after an independent security review of this report.

## Summary

- **Windows, native provider (UI Automation plus `PrintWindow`, the broker's own guard, Job Object kill path): GO, Proposed.** It met every proposed target that the sample sizes allow, on a classic Win32 fixture on physical Windows 11. The XAML, Chromium and WPF foreground gap is still open for every provider.
- **Cua Driver as a bundled dependency: NO-GO for now, Proposed.** It measured as well as native on success, stop and kill. The NO-GO rests on what the pinned source does by default:
  - telemetry is on;
  - it ships a `uiAccess` worker;
  - it changes other applications' window state;
  - its tool surface is large, and it is a prerelease;
  - on macOS it uses private SPI.

  Keep it as a reference, and as a possible sidecar after a hardening review.
- **computer-use-rs: NO-GO.** Its Windows capture fallback copies whatever covers the window (a privacy hard gate).
- **DeepSeek Harness: reference patterns only.**
- **macOS and Linux: no recommendation.** Both are BLOCKED by hardware, and no VM/CI runs were made.
- **Common to both measured providers: neither was shown to scope or modal-check anything by itself.** Every measured refusal came from spike code. With only a pid guard in front, Cua's Invoke landed on a modal-blocked window 26/26. Raw UI Automation was not tested without the guard. The broker must own the modal-ancestry, owning-process and stale-element checks whichever provider is chosen.

## Evidence classes

| Class | Meaning in this report |
| --- | --- |
| **Measured, physical Windows** | Run on the lead's own Windows 11 machine (build 26300.9974, one 2560x1440 monitor, 28 logical CPUs), against fixture windows the spike launched itself. Raw JSON is on the unmerged `spike/computer-use-p0` branch at commit `1ff4acb`. |
| **Verified (desk)** | Read from a primary source at the pinned commit: source file, manifest, lockfile, licence, or vendor documentation. |
| **Unverified** | Reported by a README, blog or secondary research, or inferred. Not relied on for a hard gate. |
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
- **Binary.** `cua-driver.exe`, SHA-256 `3a5f6f23c705d7a30d9dcac5e471a376c2a0dd6af1dbb52cdf34d7b583df339c`.
- **Runtime.** `cua-driver mcp` ran over stdio inside the harness's kill-on-close job, with:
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
- **computer-use-rs transitive licences: not scanned (unverified).**

## Hard gates (outrank the score)

A candidate that fails a hard gate is not scored into a GO, whatever its weighted score.

| Gate | Native (Windows) | Cua Driver at pin | computer-use-rs at pin |
| --- | --- | --- | --- |
| Licence compatible with an Apache-2.0 desktop app, including transitive | Pass (vendor APIs; `windows` crate MIT/Apache-2.0) | Pass on Windows with `rego` off (see above); other graphs unscanned | Crate pass (verified); transitive unverified |
| Background observe captures only the target window | Pass (measured: `PrintWindow` of the bound window only) | Pass on the fixture (measured); capture fallbacks not fully audited | **Fail** (verified: `BitBlt` of the screen region under the window, `src/platform/windows/capture.rs:42`) |
| No elevated or `uiAccess` component needed | Pass (`asInvoker`, medium integrity) | **Conditional**: main binary `asInvoker`, but the project ships a `uiAccess="true"` worker that would have to be excluded and kept excluded (verified) | Not checked (unverified) |
| Kill path: supervisor kill, supervisor death, stdin watchdog, 0 survivors | Pass (measured, 40 trials) | Pass (measured, 40 trials) | Not measured |
| No network egress by default | Pass (no network code in the provider) | **Fails by default** (telemetry on unless `DO_NOT_TRACK` or opt-out, verified in source). With opt-outs: no endpoint seen in about 220 samples spaced roughly 1.5 s apart (measured, limited) | Not checked |
| Does not change another application's window state | Pass (measured: no style or enabled-state residue after hard kill) | **Open**: `fg_bypass` and `NoActivateGuard` change the target's top-level window during XAML/Chromium calls (verified in source). Not exercised by the classic fixture, so no residue measured | Not checked |
| No private OS API | Pass on Windows; macOS native plan uses public AX and ScreenCaptureKit only (desk) | **Owner policy**: private SkyLight/CGS SPI and an Electron inspector signal on macOS (verified) | **Owner policy**: private SkyLight SPI on macOS (verified) |
| Refuses out-of-scope and modal-blocked actions | Pass **only because the spike's own guard does it** (measured) | **Not measured for Cua itself**. The adapter's pid guard refused other-process and no-grant requests before they reached `cua-driver`. With only that guard, Cua **accepted Invoke on a modal-blocked window 26/26 and the click landed** (measured). | Not measured |

**Reading the last row.** Every out-of-scope refusal measured here, for both providers, comes from spike code: the native driver's guard, and the Cua adapter's pid guard. None comes from UI Automation or from Cua. Raw UIA Invoke on a disabled owner window was not measured, and would probably also land. So the evidence is "the broker must own this check", not "Cua is less safe here". The row is not counted against Cua in the score.

## Measured results (physical Windows)

**Reported runs.** `native-windows-run5.json` and `cua-windows-run3.json` on the spike branch, both at scale 1.3. The earlier runs agree on every success count. Latencies vary between runs with the machine's load.

**Workload.** The lead's normal desktop, with its user working at the same time. Memory pressure was high throughout. Each run took about 118 s of wall time.

**Intervals.** Two-sided 95% Wilson intervals.

### Kill path (proved before any action; the run aborts on a survivor)

| Path | n | Native p95 (max) | Cua p95 (max) | Survivors |
| --- | --- | --- | --- | --- |
| K1 terminate the Job Object | 20 | 10.1 ms (10.6) | 10.6 ms (10.9) | 0 / 0 |
| K2 supervisor death, kill-on-close job | 10 | 9.1 ms (9.1) | 4.9 ms (4.9) | 0 / 0 |
| K3 stdin EOF watchdog | 10 | 4.0 ms (4.0) | 6.9 ms (6.9) | 0 / 0 |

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

### Resources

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
| Workflow loop (several calls per item) | 0.692 | 0.138 |

- The rates track call duration: longer calls give the person at the machine more time to move the mouse. The native workflow loop is the longest call. The native set value and toggle rates are slightly above the control group.
- The stronger evidence is structural. The native provider makes no cursor call at all. In neither run did the cursor land on a fixture during an action call: the two native landings both fell in read-only observes.
- Cua's per-operation rates being lower is consistent with its shorter action calls; it is not evidence on its own.

**Clipboard.**
- One change in the Cua run, during a read-only pixel observe. None in the native run.
- Cua's Windows platform crate contains no clipboard API call: `OpenClipboard`, `SetClipboardData`, `EmptyClipboard` and `GetClipboardData` have no match at the pin.
- It is attributed to the user.

**Persistence.** After the Cua runs, there were no files outside its private home directory, no scheduled tasks, no named pipes and no leftover processes.

**Not measured.** Model tokens and cost (no model in the loop), multi-monitor, mixed DPI, protected surfaces, lock/unlock, and simultaneous independent agents.

## Desk research by OS

### Windows

- **Native (verified, vendor docs; measured on a classic Win32 fixture).** UI Automation patterns (Value, Invoke, Toggle) act through the target's accessibility provider, not the input queue, and worked on a background, occluded window with no foreground change. `PrintWindow` captures one window. A medium-integrity broker cannot drive elevated windows (UIPI), UAC and the secure desktop are unreachable, and `uiAccess` would need a signed binary in a protected location; the recommendation is to not use it. Windows Graphics Capture adds a yellow border unless the app has the borderless capability, which an unpackaged install may not get (unverified).
- **Known toolkit gap (verified in Cua's source comments, not measured by the spike).** XAML/UWP/WinUI, Chromium/Electron and WPF hosts call `SetForegroundWindow` from inside their UIA Invoke or SetValue handlers, so a plain UIA call can steal the foreground there. Cua works around this by temporarily disabling the target's top-level window (`EnableWindow(FALSE)`) or setting `WS_EX_NOACTIVATE` on it during the call (`platform-windows/src/uia/fg_bypass.rs`, `tools/set_value.rs`). Both are changes to another application's window state; a kill mid-call can leave them applied. The spike's fixture is classic Win32, where the problem does not occur, so this gap is open for every provider.
- **Cua Driver (verified at pin).** Default `background` delivery uses UIA patterns or posted window messages and returns `background_unavailable` instead of falling back to the foreground; `foreground` is opt-in. A separate `cua-driver-uia.exe` worker is manifested `uiAccess="true"` (`crates/cua-driver-uia/cua-driver-uia.manifest`); the main binary is `asInvoker`, `uiAccess="false"`. Telemetry is on by default (`crates/cua-driver/src/telemetry.rs`, precedence ends in `(true, "default")`) and `DO_NOT_TRACK=1` turns it off. An hourly update check runs unless disabled.
- **computer-use-rs (verified at pin).** UIA plus posted messages in background mode. Its capture falls back from `PrintWindow` to `BitBlt` of the screen region under the window (`src/platform/windows/capture.rs:42`), which captures whatever covers that region: other applications' content. That is a privacy hard-gate failure for a background provider.

### macOS (BLOCKED by hardware; desk only)

- **Native (verified, Apple docs).** `AXUIElementPerformAction` and setting `AXValue` act on background apps without synthesized input; `kAXRaiseAction` raises the window and must be forbidden in background mode. ScreenCaptureKit captures a single window from macOS 12.3. Accessibility control is not allowed under App Sandbox, so distribution is Developer ID plus notarization only. Two TCC grants (Accessibility, Screen Recording); macOS 15 reprompts monthly for screen recording (press reports, unverified). Per-process event posting (`CGEventPostToPid`) has no documented behaviour.
- **Cua Driver (verified at pin).** Uses private SkyLight and CGS SPI resolved at runtime (`SLEventPostToPid`, `SLPSPostEventRecordTo`, `SLSHWCaptureWindowList`, `CGSMainConnectionID`, `_AXUIElementGetWindow`; `crates/platform-macos/src/input/skylight.rs`, `ax/bindings.rs`) and sends `SIGUSR1` to Electron apps to open their Node inspector, then drives them over the debug protocol (`crates/platform-macos/src/browser/electron_js.rs:65`). Embedded mode keeps the driver in the host's TCC responsibility chain (`Skills/cua-driver/EMBEDDING.md`).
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
| Security (25%) | 4 | 2 | See below. |
| Background operation (20%) | 3 | 4 | See below. |
| Reliability (20%) | 4 | 4 | Identical success counts. Cua's modal and stale errors are misleading, but nothing landed on a stale element in either run. |
| Concurrency and stop (15%) | 3 | 3 | See below. |
| Cross-platform (10%) | 2 | 4 | See below. |
| Maintenance (5%) | 2 | 2 | See below. |
| Performance (5%) | 4 | 4 | Both far inside every target. Each was faster on a different half, and the runs were not load-matched. |
| **Weighted total** | **67** | **65** | |

**Security.**
- **Native.** Public APIs only, no network, and no `uiAccess`. Its guard is broker code under review.
- **Cua, at its defaults.** Telemetry on, a `uiAccess` worker in the project, the window-state changes, a large tool surface, and private SPI on macOS.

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

The score is provisional and sensitive to the security and background weights. The hard gates decide the recommendation, not the two-point gap.

## Recommendation (Proposed; the owner decides)

### Windows: GO (Proposed) for a native-first provider

**What it is.** UI Automation patterns for actions, and `PrintWindow` for single-window capture. Behind it sit the broker's own guard (grant, owning process, modal ancestry, element freshness, stop flag) and a Job Object kill path.

**Conditions for the GO.**
- **Classic Win32 only.** The evidence covers classic Win32 only.
- **Other toolkits stay off.** XAML, WinUI, UWP, Chromium/Electron, WebView2 and WPF targets stay disabled until a background-safe approach is measured on fixtures of those toolkits. That approach must either change no target window state, or restore it reliably after a kill.
- **No elevated or `uiAccess` component, ever.** Elevated windows, UAC and the secure desktop are out of reach and reported as such.
- **The broker owns the checks.** Scope, modal and stale checks belong to the broker for any provider. A provider's "done" never counts as proof that an effect happened. Anything in flight at a stop is `outcome_unknown` until re-observed.

### Cua Driver: NO-GO as a bundled dependency now (Proposed)

The measured behaviour on Windows is good, so this is not a NO-GO on results. It rests on four things at the pin:
- telemetry on by default;
- a `uiAccess` worker shipped in the same project;
- window-state changes to other applications;
- a broad tool surface (script runner, Electron inspector on macOS) and prerelease status.

**What would change it.** A later sidecar use would need a hardening review of a pinned release with:
- telemetry and update checks compiled out;
- only the needed tools exposed;
- the `uiAccess` worker excluded;
- the broker's guard in front.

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

The owner needs to set a policy on private SPI before any macOS candidate can be judged. The native public path is AX plus ScreenCaptureKit. Cua and computer-use-rs both rely on private SkyLight SPI.

### Linux: no recommendation (BLOCKED by hardware)

The desk evidence says background input on Wayland is limited to AT-SPI semantic actions, which have no per-app permission model. Portal/libei input is focus-directed, not window-scoped. The owner should decide whether Linux ships with semantic actions only, or not at all.

## Limitations

- One OS, one machine, one monitor. Multi-monitor and mixed DPI were not measured.
- The fixture is classic Win32 with seven accessible nodes. It says nothing about Chromium, WebView2, WPF, WinUI or UWP, where the foreground-steal gap above applies.
- The fixture is created with `WS_EX_NOACTIVATE`, so "zero fixture activations" is partly true by construction; the foreground, cursor and clipboard probes are the independent check.
- Every out-of-scope refusal comes from spike code, not from UI Automation or Cua. For native, the driver's guard checked grant pid, owning pid and window enabled. For Cua, the adapter's pid guard ran before any call reached `cua-driver`. They show that a broker guard works, not that either provider scopes anything.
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
7. **Assign the independent security reviewer** for this report.
