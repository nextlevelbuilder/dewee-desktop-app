# ADR 0007: Governed cross-platform Computer Use

Status: owner-approved product direction (2026-11-29); D11. Provider and framework selection remain spikes; no implementation/release approval. P0 provider recommendation below is **Proposed** (2026-12-03), not accepted.

A collaborative background-first -> B explicit attended foreground -> C autonomous isolated desktop (not unattended personal machine). macOS/Windows/Linux from first Computer Use release, capability-based and physically verified. Separate supervised Rust broker, Dewee authority + local enforcement, typed provider-neutral protocol across local/isolated targets. Reuse Browser Relay and scoped files, semantic-first vision fallback. Adaptive hierarchical locks, serialized initial implementation, parallelism only after verified isolation, exclusive global input, human priority and independent offline stop. Configurable strict/session/adaptive governance (adaptive proposed default), deny overrides, no policy widening or self-approval. Preserve grants, revocation, no silent fallback and unknown outcome reconciliation.

Cua Driver preferred P0 candidate only; compare pinned native OS APIs and computer-use-rs/verified equivalent. DSH reference, not runtime. Reject generic shell/raw driver MCP, pixel-only primary automation, unconditional parallelism. Separate process is not sandboxing. C needs separate desktop VM/worker isolation and budget feasibility, not presumed DevBox capability.

Evidence: [Computer Use spec](../COMPUTER-USE.md); parent [#12](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12), P0 #15, P1 #16/#17, P2 #18, P3 #19; upstream [#3235](https://github.com/nextlevelbuilder/dewee/issues/3235), #3258/#3259. Hard security, license, signing, target isolation and stop gates before dependency choice/release. Disable unsupported capabilities, no forced parity. [Evidence ledger](../../plans/EVIDENCE.md). Core MVP unchanged.

## P0 provider recommendation (Proposed, 2026-12-03)

Status: **Proposed**, awaiting independent security review and owner decision. Not accepted. Nothing is bundled and no dependency is approved. Evidence: [pinned comparative report](../../plans/reports/261203-1443-fullstack-developer-computer-use-p0-comparison.md) ([#15](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/15)). The physical evidence is Windows only.

| OS | Recommendation | Basis |
| --- | --- | --- |
| Windows | **GO (Proposed)** for a native-first provider: UI Automation patterns and `PrintWindow` single-window capture behind the broker's own guard and a Job Object kill path. Classic Win32 targets only. | Measured on physical Windows 11 against spike fixtures. Primitives 390/390 per operation, Wilson 95% lower bound 0.990. Workflow 130/130, lower bound 0.971. Observe p95 under 100 ms. Stop ack p95 0.1 ms. Hard kill p95 2.9 ms with 0 survivors. No out-of-scope effects. |
| Windows, Cua Driver | **NO-GO as a bundled dependency now (Proposed)**. Keep as a reference, or as a sidecar after a hardening review. | Measured results comparable to native. The NO-GO rests on the pinned defaults: telemetry on, a `uiAccess` worker in the project, changes to other apps' window state, a broad tool surface, and prerelease status. |
| Windows, computer-use-rs | **NO-GO** | Its capture fallback copies the screen region under the window (privacy hard gate). |
| macOS | **No recommendation**: BLOCKED by hardware | Needs an owner policy on private SPI (Cua and computer-use-rs use SkyLight SPI). |
| Linux (GNOME, KDE Wayland) | **No recommendation**: BLOCKED by hardware | Desk evidence: background input is limited to AT-SPI semantic actions; portal/libei input is focus-directed. |

Requirements for any provider:
- The broker owns the scope, modal-ancestry and stale-element checks. Every refusal measured in P0 came from spike guard code, not from a provider. With only a pid guard, Cua Driver's Invoke landed on a modal-blocked window.
- A provider result is not proof of effect. Work in flight at a stop is `outcome_unknown` until re-observed.
- No elevated or `uiAccess` component.
- XAML/WinUI/UWP, Chromium/Electron/WebView2 and WPF targets stay disabled until a background-safe approach is measured on them.

