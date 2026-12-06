---
title: "Computer Use P0: independent security review of the comparative report, ADR 0007 and D11"
issue: 15
pr: 215
date: 2026-12-03
reviewed:
  pr_head: 0a80c2d46f74e0ab88d603dd1862373724143ba2
  spike: 1ff4acbd35c65e7726261bdb023c2876b2d31f05 (spike/computer-use-p0)
  cua_pin: cd0e16f3d16a3c7dfd43bdbb1f549439cd01c67e (tag cua-driver-rs-v0.73.0)
  computer_use_rs_pin: bf1f2e91eb71d1af37a64836c1be6ad9dc2513f6
reviewer: independent; did not write the spike, the report or the ADR change
---

# Security review: Computer Use P0 (#15, PR #215)

## Verdict

**The recommendation stands, provided two BLOCKERs are fixed first.** The four verdicts are unchanged:

- Windows native-first GO for classic Win32 (Proposed).
- Cua Driver bundled NO-GO. This review strengthens it.
- computer-use-rs NO-GO.
- macOS and Linux: no recommendation.

Both BLOCKERs are hard-gate cells that claim a measurement which was not made. Each needs a relabel or a re-measurement before the owner accepts anything. Neither is expected to flip a verdict.

## Method

I read the spike branch at `1ff4acb`:

- `driver.rs`, `cua_adapter.rs`, `lib.rs` and `harness.rs` in full;
- `fixture.rs`: its effect reporting (`EN_CHANGE`, `BN_CLICKED`), state, recreate and modal paths;
- the results README and the raw JSON of every run.

I re-derived these from `native-windows-run5.json` and `cua-windows-run3.json` with a script, and **all of them match**:

- the success and latency tables;
- the per-text-kind counts;
- stop and hard kill;
- the negative tests;
- the per-operation cursor, foreground and clipboard tallies;
- the activation split by phase;
- resources.

One row is mislabelled (NIT 2).

I read the pinned Cua source at `cd0e16f` and the computer-use-rs capture code at `bf1f2e9`. The Cua files were: telemetry, version check, the `mcp` runtime selection, the script tool, the Windows capture ladder, `set_value`, both manifests, autostart and the installer.

I also enumerated every network call site in the ten local crates of `cua-driver`'s dependency graph.

I also checked these against the evidence:

- I re-ran the transitive licence scan over the `cargo metadata` output.
- I hashed the local Cua build.
- I resolved the pins with `git ls-remote` and raw fetches.

**No measurement was re-run.** This session is not elevated, and every real egress method needs elevation (pktmon, a kernel network ETW session, or a firewall audit log). Running Cua with telemetry on as a positive control would send data to a third party from the user's machine. No window was driven.

## BLOCKER (fix before owner acceptance; relabel or re-measure)

### B1. Kill path: K2 "supervisor death" never includes the provider

**What the code does.** `harness --subsup` creates a kill-on-close job, puts itself in it, and starts only a fixture. When the test kills the sub-supervisor, it waits only on that fixture's pid (`harness.rs`, `subsup()` and K2 in `kill_path()`).

**What the report claims.** The K2 row lists a per-provider latency: native 9.1 ms, Cua 4.9 ms. The hard-gate row says "Pass (measured, 40 trials)" for each provider. Neither provider, and for Cua neither the adapter nor `cua-driver.exe`, was in the job that died. The two K2 columns measure the same fixture-only scenario twice.

**Related: the survivor count is too narrow.** "0 survivors" waits on two known handles: the adapter, and the one `cua-driver` pid the adapter reports. It is not a job-wide check. A process Cua starts on its own would not be counted, for example its telemetry worker or its shell-launch helper.

**Fix.**
1. Run K2 with the provider started inside the sub-supervisor's job, and wait on its processes.
2. Assert an empty job process list after every kill path, using `QueryInformationJobObject` with `JobObjectBasicProcessIdList`.
3. If this is not re-run, relabel K2 as a mechanism check without the provider, and remove it from the per-provider trial count.

**Expected outcome.** K2 should still pass. K1 already shows the job takes Cua down, and job membership is inherited because no breakaway limit is set. But as written, the claim is not evidence.

### B2. Privacy gate "background observe captures only the target window": "measured" is unsupported for both providers, and the Cua cell is wrong

**Nothing here tested whether other pixels get in.**

- **Native.** The harness counts a capture as successful when any row of pixels is non-uniform.
- **Cua.** The adapter hard-codes `"non_uniform_rows": 1` and checks only that the PNG file has a non-zero length.
- **No occlusion test.** No covering window was ever placed over the target.

**Native.** The pass is structural: `PrintWindow` with `PW_RENDERFULLCONTENT` on the bound HWND. That is **Verified (desk)**, not measured.

**Cua: the "Pass" is wrong at the pin.** Its Windows capture ladder, in `platform-windows/src/capture.rs`, has these stages:
1. `PrintWindow`;
2. on a near-black result, Windows Graphics Capture;
3. WGC again on a WARP device;
4. a **screen-region `BitBlt` from the desktop DC**.

There is also a **DXGI Desktop Duplication** fast path for windows that cover a whole monitor. Both the BitBlt and DXGI paths read composed screen pixels.

The screen-region path refuses only when at least 2 of 5 `WindowFromPoint` samples land on another root window. The samples are the four corners and the centre. So two cases are captured, and they bring the covering window's pixels with them:
- a window covering one corner, or a strip between the sample points;
- a click-through overlay, which `WindowFromPoint` does not see.

That is the same failure class for which the report fails computer-use-rs. computer-use-rs falls back unconditionally (`src/platform/windows/capture.rs`); Cua adds a sampling heuristic in front. The classic fixture never reaches these paths, because `PrintWindow` succeeds on it.

**Fix.**
1. **Native cell:** "Pass (desk, structural); occlusion test pending".
2. **Add a measured occlusion test.** Place a spike-launched cover window, partial and full, over the fixture. Assert that the capture hash equals the uncovered baseline, and that it contains none of the cover's colour.
3. **Cua cell:** "Conditional, fails on the fallback path (desk, verified); not exercised by the fixture".

**Effect on the recommendation.** This reinforces the Cua NO-GO. Add "screen-region and desktop-duplication capture fallbacks removed or disabled" to the conditions for any later sidecar.

## SHOULD (verdict unchanged; tighten a label or a condition)

### S1. The egress check cannot support "no endpoint seen"

**How the sampler fell short.** The monitor script (`egress-monitor.ps1`) is not on the spike branch, so the evidence cannot be reproduced from public artefacts.
- **Too few processes seen.** Each Cua run starts about 57 `cua-driver` processes: K1 20, K3 10, the main session 1, hard kill 26. The sampler saw only 2 to 4 distinct pids per run.
- **Too slow.** It slept 250 ms per iteration, but `Get-CimInstance` and `Get-NetTCPConnection` stretched each sample to about 1.5 s.
- **Blind by design.** Polling sockets by owning pid cannot see connections that have already closed, because `TIME_WAIT` is attributed to the System process. It cannot see name lookups either, which the DNS Client service performs.

**Relabel** the egress result as "not demonstrated".

**The desk evidence is stronger, and verified at the pin.** These are the network call sites in the ten local crates of `cua-driver`'s graph:

| Call site | Gate |
| --- | --- |
| PostHog posts in `crates/cua-driver/src/telemetry.rs` (first-run registration, install, update events, CLI completion, and the single caller of `spawn_payload`) | Each checks `is_enabled()` in its own function. `DO_NOT_TRACK` is checked first. |
| The release lookup used by the update check | Gated by `CUA_DRIVER_RS_UPDATE_CHECK`, a real switch. |
| Skill-pack downloads | Reached only from the `skills` and `connect` CLI commands. |
| The VNC client | Reached only from its own CLI command. |
| Browser adapters | Loopback only. |

Two more points:
- The shared `cua-telemetry` HTTP sink is not used by the driver.
- `CUA_DRIVER_DISABLE_RUN_SCRIPT=1` is also a real switch.

This is still desk evidence about one source tree, not an observation of the binary.

**Precondition for any sidecar:** an elevated, per-image method with a positive control that sends nothing off the machine, such as a local sink. Examples are pktmon or kernel network ETW filtered to the binary, or a WFP outbound block-and-audit rule on its path.

This does not affect the native verdict. The native provider's lockfile has 23 crates.io packages, `windows` and `serde_json` among them, and contains no networking code.

### S2. The Cua privilege row leaves out the elevated autostart daemon

At the pin, both the Windows installer (`libs/cua-driver/scripts/install.ps1`) and `cua-driver autostart enable` (`crates/cua-driver/src/autostart.rs`) do the same thing:
- They register `cua-driver serve` as a scheduled task with **`RunLevel=Highest`**.
- That task runs at high integrity, after a UAC prompt.

The installer's own comments note that a medium-integrity kill cannot stop that daemon. This is a privilege-gate finding, separate from the `uiAccess` worker.

**Fix.** Add it to the NO-GO basis in the report and in ADR 0007. Add the following to the sidecar conditions: never the installer, `autostart` or `serve`; the `uiAccess` worker excluded; the broker's guard in front.

### S3. Whether `cua-driver mcp` runs in-process depends on persisted state

On Windows, `mcp` runs the driver in-process only when no `--socket` is given and a persisted "history preview" preference is not admitted (`mcp_uses_direct_runtime_for` in `crates/cua-driver/src/main.rs`). Otherwise it proxies to a daemon over a local socket. That socket's access control was not reviewed; assume other processes of the same user can reach it until shown otherwise.

The spike was in direct mode only because its private home directory was fresh.

**Sidecar condition:** pass `--direct` explicitly.

### S4. The guard the GO relies on is narrower than the text says

The report and the ADR describe the guard as covering the grant, the owning process, modal ancestry, element freshness and the stop flag. `driver.rs` actually does the following.

- **The modal check looks at one window only.** It is `IsWindowEnabled` on the top-level fixture window. That matches the fixture's modal exactly (`EnableWindow(owner, FALSE)` plus an owned popup). It does not walk the owner chain, the element's own window ancestry, or modals owned across processes.
- **Element freshness is UI Automation's own error,** `0x80040201` on a destroyed element. No guard check provides it.
- **`post_chars` with a raw `hwnd` bypasses `guard()`.** It checks the window's pid and `STOP`, but not enablement, the modal state, or the element's pid. N2 tests only a foreign hwnd, never an in-scope hwnd behind a modal.
- **The grant is a bare pid.** There is no process identity (creation time or a held handle), so a reused pid would silently inherit the grant. There is no window scope either, which matters for processes that host many windows.
- **`bind` clears `STOP`.** Stop is not latched: any later bind re-arms dispatch.
- **The guard checks, then acts.** A modal that opens between the check and the UI Automation call is not caught; this window cannot be fully closed.

**Fix.**
1. Reword the report to say what was measured.
2. Add these as broker invariants under "Requirements for any provider" in ADR 0007:
   - the grant binds a pid, a process identity and the target HWND;
   - the modal check walks owner and ancestor enablement;
   - every effect path goes through the guard;
   - stop is latched and cleared only by authority, never by `bind`.

### S5. Measure raw UI Automation under a modal before excusing Cua's 26/26

The report does not count N3 against Cua on the basis that raw UI Automation would "probably also land". I expect it would: a classic `BUTTON`'s Invoke sends `BM_CLICK`, which does not check whether the owner is enabled. But this is cheap to measure with the native driver's guard bypassed against the same fixture.

The conclusion that the broker must own the check is right either way. The scoring exemption should rest on a measurement.

### S6. Screenshot and observe retention is not evaluated as a gate

The epic (#12) requires no sensitive screenshot retention by default.

- **Native.** Pixels are hashed and dropped in memory.
- **Cua.** The adapter makes Cua write a PNG into its home directory, then deletes it, so a kill during the call would leave the file behind. In practice no residue was left after the runs: the private home holds only an empty stderr log.
- **Cross-process content in observe (inference from the code and the API's documented behaviour; untested).**
  - `observe_tree` returns the names of every descendant without filtering by pid. Content from another process's child window inside a granted window would therefore be read.
  - `PrintWindow(PW_RENDERFULLCONTENT)` is expected to render child windows that belong to other processes.

**Fix.** Add a retention row to the hard-gate table. Add P1 requirements: captures stay in memory only, and observe filters the tree and the pixels to the granted process.

### S7. Do not attribute the superseded Cua run2 foreground changes to the user

**The pattern.**
- Cua run2 had 22 foreground changes, all inside Cua calls: 9 pixel observes, 11 tree observes and 2 `run_loop`. The results README says all 22 fell in read-only observe calls, but 2 did not.
- Every native run had 0 or 1.
- Run2 predates destination tracking, so where the foreground went is unknown.

**Why "the person switching windows" is not shown.** Using observes as an inert control group is sound for native, because its observes are read-only by construction. For Cua, an observe runs Cua's code. Report run2 as unattributed.

### S8. Supply chain

**Gaps.**
- No vulnerability or advisory scan was run on either lockfile (cargo-deny or cargo-audit).
- The build scripts and proc-macros of a 380-crate graph ran unsandboxed on the primary workstation. An empty directory does not isolate a `build.rs`.
- With `rego` off and toolchain 1.100.1 instead of 1.97.1, the SHA-256 identifies a local build only, not an upstream artefact.
- The licence-scan script is not on the spike branch.

**Native is acceptable as is:** 23 crates.io packages, `windows =0.62.2`, `--locked`.

**P1 note.** `Proc::spawn` starts a child and only then assigns it to the job, so the child briefly runs outside it. The spike avoids harm here because Cua starts lazily, after the adapter has been assigned. A product broker should create its children inside the job atomically, for example suspended or with a job-list attribute.

**For any Cua sidecar:**
1. build in Windows Sandbox or a VM;
2. run cargo-deny for advisories, licences and sources;
3. build reproducibly against a published release.

### S9. macOS: Cua includes a TCC prompt self-approval path (desk, verified at the pin)

`crates/cua-driver/src/vnc.rs` says why its RFB client exists: to approve Cua Driver's macOS permission prompts through the Mac's own Screen Sharing server, while Cua Driver itself has no Accessibility or Screen Recording grant. The client is reached from a CLI command.

This conflicts with ADR 0007's "no self-approval".

**Fix.** Add it to the macOS desk evidence and to the private-SPI and TCC policy question for the owner.

## NIT

1. **Licences.** Of the eight `uniffi` MPL-2.0 crates, most are proc-macros or bindgen and do not ship as runtime code. `cbindgen`, also MPL-2.0, is not in the driver's graph, so the count of eight is right. Assets outside the crate graph were not scanned: the `libs/images` assets and the script tool's embedded JavaScript prelude.
2. **Mislabelled cursor row.** The row "Workflow loop (several calls per item)", 0.692 / 0.138, is the `run_loop` operation, which is the stop-under-load dispatch loop. The workflow's calls are counted under set value, toggle and invoke. Relabel the row.
3. **Path base.** Cua paths in the report (`crates/...`) are relative to `libs/cua-driver/rust`. Say so once.
4. **Resource comparison.** Cua's resource figures cover `cua-driver.exe` only, not the adapter. The native figures cover the whole provider.
5. **Native CPU.** Of native's 31.1 s of CPU, 21.5 s is kernel time, driven by `FindAll(TreeScope_Descendants)` on every action. This is a P1 performance note, not a security one.

## Verified as claimed

- **Pins.**
  - The `cua-driver-rs-v0.73.0` tag resolves to `cd0e16f`.
  - The computer-use-rs and DeepSeek Harness SHAs exist.
  - The local Cua binary's SHA-256 matches `3a5f6f23…339c`, at 31,118,848 bytes.
- **Manifests.** `cua-driver-uia.manifest` is `uiAccess="true"`; `cua-driver.manifest` is `asInvoker`, `uiAccess="false"`.
- **Telemetry default.** Telemetry is on by default, with precedence ending in `(true, "default")`, and `DO_NOT_TRACK` wins. Telemetry workers are started with a plain spawn, so they inherit the job.
- **Adapter opt-outs.** Every opt-out variable the adapter sets exists at the pin. Some belong to the shared `cua-telemetry` crate (`CUA_TELEMETRY_DISABLED`, `CUA_TELEMETRY_FORBID_NETWORK`), and `CUA_DRIVER_RS_HOME` is read by the extension manager.
- **Licences.** The transitive licence scan reproduces 380 packages, with the only copyleft being eight `uniffi` 0.31.0 crates under MPL-2.0. There is no GPL, LGPL or AGPL.
- **computer-use-rs capture.** It falls back to a screen `BitBlt` with no occlusion check. Its privacy-gate failure stands.
- **Scope findings.**
  - The N1, N2 and N5 refusals, for both providers, and native N3, all come from spike code: the native `guard()` and `granted()`, and the adapter's `granted()`. The N4 errors come from UI Automation and from Cua.
  - N3 on Cua: Invoke was accepted 26/26 and the Submit landed 26/26, per the raw JSON.
- **N4 on Cua.** The "element [N] does not implement ValuePattern" message comes from a dead cached element, as I checked in `set_value.rs`. Cua does not rebind stale tokens to other elements, so the report's "misleading message" is the right reading.
- **IPC and job.**
  - The spike uses only anonymous, inherited stdio pipes; there are no named pipes, sockets or ports.
  - Cua ran in direct mode.
  - The job sets kill-on-close only, with no breakaway limit.
- **Private APIs and TCC.**
  - There are no private APIs on the native Windows path.
  - The macOS SPI and TCC claims are desk only, and labelled as such.
  - Cua's embedded mode attaches TCC grants to the host app, which supports adopting the separately signed helper pattern.

## Plan follow-ups (for the lead; not edited here)

- Phase 01 criterion "Independent security review of the report recorded on #15": the review is now done on #215, but it still needs to be recorded or linked on #15.
- **Before the owner decision:** B1 and B2.
- **Fold into ADR 0007 requirements:** S2, S3, S4 and S6. S9 goes to the owner's macOS policy question.
