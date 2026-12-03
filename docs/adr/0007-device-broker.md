# ADR 0007: Governed cross-platform Computer Use

Status: owner-approved product direction (2026-11-29); D11. Provider and framework selection remain spikes; no implementation/release approval. P0 provider recommendation below is **Proposed** (2026-12-03), not accepted.

A collaborative background-first -> B explicit attended foreground -> C autonomous isolated desktop (not unattended personal machine). macOS/Windows/Linux from first Computer Use release, capability-based and physically verified. Separate supervised Rust broker, Dewee authority + local enforcement, typed provider-neutral protocol across local/isolated targets. Reuse Browser Relay and scoped files, semantic-first vision fallback. Adaptive hierarchical locks, serialized initial implementation, parallelism only after verified isolation, exclusive global input, human priority and independent offline stop. Configurable strict/session/adaptive governance (adaptive proposed default), deny overrides, no policy widening or self-approval. Preserve grants, revocation, no silent fallback and unknown outcome reconciliation.

Cua Driver preferred P0 candidate only; compare pinned native OS APIs and computer-use-rs/verified equivalent. DSH reference, not runtime. Reject generic shell/raw driver MCP, pixel-only primary automation, unconditional parallelism. Separate process is not sandboxing. C needs separate desktop VM/worker isolation and budget feasibility, not presumed DevBox capability.

Evidence: [Computer Use spec](../COMPUTER-USE.md); parent [#12](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12), P0 #15, P1 #16/#17, P2 #18, P3 #19; upstream requests. Hard security, license, signing, target isolation and stop gates before dependency choice/release. Disable unsupported capabilities, no forced parity. [Evidence ledger](../../plans/EVIDENCE.md). Core MVP unchanged.

## P0 provider recommendation (Proposed, 2026-12-03)

Status: **Proposed**, awaiting owner decision. Independent security review done ([report](../../plans/reports/261203-1530-code-reviewer-computer-use-p0-security-review.md)); its findings are addressed in the comparative report and below. Not accepted. Nothing is bundled and no dependency is approved. Evidence: [pinned comparative report](../../plans/reports/261203-1443-fullstack-developer-computer-use-p0-comparison.md) ([#15](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/15)). The physical evidence is Windows only.

| OS | Recommendation | Basis |
| --- | --- | --- |
| Windows | **GO (Proposed)** for a native-first provider: UI Automation patterns and `PrintWindow` single-window capture behind the broker's own guard and a Job Object kill path. Classic Win32 targets only. | Measured on physical Windows 11 against spike fixtures. Primitives 390/390 per operation, Wilson 95% lower bound 0.990. Workflow 130/130, lower bound 0.971. Observe p95 under 100 ms. Stop ack p95 0.1 ms. Kill path 70 trials, 0 survivors in the job, including 40 supervisor deaths with the provider in the dying job. Occlusion test 60/60 captures free of cover pixels. Raw UI Automation refused 40/40 actions under a modal. 0 dependency advisories. No out-of-scope effects. |
| Windows, Cua Driver | **NO-GO as a bundled dependency now (Proposed)**. Keep as a reference, or as a sidecar after a hardening review. | Success, stop and kill comparable to native. **Failed the capture privacy gate when measured**: its screen-region fallback returned a click-through overlay's pixels as the target's screenshot 10/10. Invoke landed on a modal-blocked window 26/26 where raw UI Automation refuses. Pinned defaults: telemetry on, a `uiAccess` worker, an installer and `autostart` path registering an elevated (`RunLevel=Highest`) daemon, changes to other apps' window state, a broad tool surface, 25 packages with advisories, prerelease status. |
| Windows, computer-use-rs | **NO-GO** | Its capture fallback copies the screen region under the window (privacy hard gate). |
| macOS | **No recommendation**: BLOCKED by hardware | Needs an owner policy on private SPI (Cua and computer-use-rs use SkyLight SPI) and on TCC prompts: Cua includes a path that approves its own permission prompts through Screen Sharing. |
| Linux (GNOME, KDE Wayland) | **No recommendation**: BLOCKED by hardware | Desk evidence: background input is limited to AT-SPI semantic actions; portal/libei input is focus-directed. |

Requirements for any provider:
- The broker owns the scope, modal-ancestry and stale-element checks. Every out-of-scope refusal measured in P0 came from spike guard code, not from a provider. With only a pid guard, Cua Driver's Invoke landed on a modal-blocked window.
- A provider result is not proof of effect. Work in flight at a stop is `outcome_unknown` until re-observed.
- No elevated or `uiAccess` component, and nothing installed as a service, scheduled task or autostart entry.
- Observe captures only the granted window: no screen-region or desktop-duplication fallback. Captures stay in memory and are not written to disk. Observe output (tree and pixels) is filtered to the granted process.
- No network egress by default; a provider's egress is shown with a per-process method and a positive control before it ships.
- No dependency with an open advisory without a recorded exception.

Broker rules for the product guard (the P0 spike guard met none of the first five; the spike met the last only from its security-gate runs):
- **Grant binding.** A grant binds process id, process start time and target window handle, so a recycled process id or a new window is out of scope.
- **Modal check.** Walk the whole owner and ancestor chain of the target, including owners in other processes, and refuse if any is disabled or has an enabled modal owned window.
- **One guard for every effect path.** Window messages and any other raw path go through the same scope, modal and stop checks as pattern actions.
- **Stop is latched.** Only the stop authority clears it; binding or re-binding a target never does.
- **Check close to the act.** Re-check scope and modal state immediately before each effect, and treat a change between observe and act as stale.
- **Children start inside the job.** Provider processes are created suspended or with a job attribute, so nothing runs outside the kill-on-close job.

Further broker rules from the VM/CI evidence in the comparative report (the spike guard met none of them):
- **In-page modals.** A web-content target (an Electron or Chromium app, or a WebView2 host) can block its page with its own dialog (for example an HTML `<dialog>` opened with `showModal()`) without disabling any window, so the window-level modal check cannot see it. The broker refuses an action on web content unless it can prove from the content's own state that no modal is open; when it cannot read that state, it refuses.
- **AT-SPI and AX enforce no modality.** Raw AT-SPI actions on Linux and raw AX actions on macOS landed under a modal dialog or sheet every time. On those platforms the broker's own modal check is mandatory before every action and fails closed: an unreadable or ambiguous modal state is a refusal, never a pass.
- **Stale elements.** Re-resolve the target element and verify its identity (process, window, role, name and position in the tree against the last observe) immediately before every action. A provider accepting an action is never proof of identity or effect: on WPF and WinUI, and in most Electron trials, an action on a destroyed element was accepted without error and did nothing.
- **No UI Automation set-value on Electron.** UI Automation set-value on an Electron window took the foreground on the VM runs, once per run. It is not allowed on Electron targets: use a measured background-scoped path for that toolkit, or refuse.

A Cua Driver sidecar would additionally need: the screen-region and desktop-duplication capture fallbacks removed; telemetry and update checks compiled out; `--direct` passed explicitly so `mcp` never proxies to a daemon; never the installer, `autostart` or `serve`; the `uiAccess` worker excluded; only the needed tools exposed; a build in Windows Sandbox or a VM with `cargo-deny` and a reproducible build against a published release; and the macOS Screen Sharing approval path excluded.
- XAML/WinUI/UWP, Chromium/Electron/WebView2 and WPF targets stay disabled until a background-safe approach is measured on them.

