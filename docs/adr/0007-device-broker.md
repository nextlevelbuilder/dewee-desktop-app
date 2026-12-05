# ADR 0007: Governed cross-platform Computer Use

Status: owner-approved product direction (2026-11-29); D11. Computer Use goal and provider decision below: **Accepted by the coordinator under the owner's delegation (2026-12-05)**. Framework selection remains a spike. Providers may merge dark only behind the gates below; no release or production enablement.

Modes: A collaborative background, B explicit attended foreground, C autonomous isolated desktop (not unattended personal machine). Since the 2026-12-05 decision below, B (whole-computer capture plus pointer and keyboard, with the person present) is the main line, macOS and Linux first, then Windows; A is a later refinement and C stays after both. Capability-based and physically verified per OS before release. Separate supervised Rust broker, Dewee authority + local enforcement, typed provider-neutral protocol across local/isolated targets. Reuse Browser Relay and scoped files; capture plus pointer and keyboard input is the main path, with semantic actions where they are useful. Adaptive hierarchical locks, serialized initial implementation, parallelism only after verified isolation, exclusive global input, human priority and independent offline stop. Configurable strict/session/adaptive governance (adaptive proposed default), deny overrides, no policy widening or self-approval. Preserve grants, revocation, no silent fallback and unknown outcome reconciliation.

Cua Driver was the preferred P0 candidate only, compared with pinned native OS APIs and computer-use-rs; P0 made both NO-GO as bundled dependencies. DSH reference, not runtime. Reject generic shell/raw driver MCP and unconditional parallelism. (The earlier rejection of pixel-based primary automation is superseded by the 2026-12-05 goal.) Separate process is not sandboxing. C needs separate desktop VM/worker isolation and budget feasibility, not presumed DevBox capability.

Evidence: [Computer Use spec](../COMPUTER-USE.md); parent [#12](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12), P0 #15, P1 #16/#17, P2 #18, P3 #19; upstream requests. Hard security, license, signing, target isolation and stop gates before dependency choice/release. Disable unsupported capabilities and explain them; parity is the tested list below, never assumed. [Evidence ledger](../../plans/EVIDENCE.md). Core MVP unchanged.

## Goal and provider decision (accepted by the coordinator under the owner's delegation, 2026-12-05)

Status: **Accepted by the coordinator under the owner's delegation (2026-12-05)** ([decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434881361)). It supersedes the same-day least-enabling decision ([earlier decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434746055)) and the P0 recommendation Proposed on 2026-12-03. The owner can change any item on #12.

**Goal.** Dewee agents control the whole computer through the desktop app, on par with other agentic computer-use tools: any app on the whole screen, through screen capture plus pointer and keyboard input, driven through the broker. Mode B, delegated foreground control with the person's session present (#18), is the main line on all three OSes. Mode A's background-first control (#17) becomes a later refinement, and mode C (#19) stays after both. Order: macOS and Linux first, then Windows.

| OS | Decision | Basis |
| --- | --- | --- |
| macOS | **Implement on public APIs:** ScreenCaptureKit for capture, CGEvent for input, Accessibility (AX) for semantics where useful. The person grants Screen Recording and Accessibility in System Settings. | Public, user-consented APIs meet the goal without the private SPI P0 rejected. The owner's run on a physical MacBook is the physical evidence; runner results are VM/CI. |
| Linux, Wayland | **Implement** through the xdg-desktop-portal RemoteDesktop and ScreenCast portals: the compositor's own consent dialog, PipeWire frames. AT-SPI semantics optional. | The portal is a public, consented path; P0's objection was AT-SPI's missing permission model and modal enforcement. Physical GNOME and KDE Wayland evidence stays an open release gate. |
| Linux, X11 | **Implement** with XTest input plus capture, behind in-app consent, because X11 has no permission model. | As above; CI uses Xvfb. |
| Windows | **After macOS and Linux, re-scoped then.** The P0 native-first GO stands. "Classic Win32 only" and "Electron off" limit the UI Automation semantic path only, as P0 measured it, not a capture-and-input path. | [P0 measured results](../../plans/reports/261203-1443-fullstack-developer-computer-use-p0-comparison.md#measured-results-physical-windows), physical Windows 11 (see the evidence table below). |
| Cua Driver, computer-use-rs | **NO-GO as bundled dependencies.** | P0 hard gates ([report](../../plans/reports/261203-1443-fullstack-developer-computer-use-p0-comparison.md), [security review](../../plans/reports/261203-1530-code-reviewer-computer-use-p0-security-review.md)). |

**Kept** (the owner can change them):
- No private SPI and no self-approved permission prompts.
- No unattended personal desktop. Control runs only in an unlocked session the person has granted, with a visible on-screen indicator, a global stop hotkey, and takeover when the person touches the mouse or keyboard (best effort on Wayland; see the follow-up decision). The opt-in keep-awake setting from the screen-lock decision is the one accepted exception: it avoids the lock rather than bypassing it, shows the indicator, keeps the stop hotkey, and a manual lock or the person's input still stops or pauses the agent; the setting states the trade-off that the computer stays unlocked while unattended.
- Default-off; production untouched.
- Local consent, and a stop that works offline.
- An independent security review per provider; its findings are fixed before the provider merges.
- Typed protocol only: no raw driver MCP and no generic shell bridge.
- Secure input, the lock screen and permission prompts are denied, never driven.

**Gates that block each merge:**
- **Order.** The broker foundation (#218, #220, #221, #223) merges first. A provider is reachable only through the broker's policy path.
- **Enablement in a public beta.** Using a provider requires both a staging-only server switch and explicit consent on the device. Stop works offline. Nothing is on by default.
- **Tests** drive fixture windows, a nested or virtual display (Xvfb or a headless compositor in CI) or an isolated session, never a developer's live foreground.
- **Evidence.** CI/VM evidence is labelled as such. The owner's MacBook run is the physical macOS evidence. Physical Linux (GNOME and KDE Wayland) stays an open release gate.

**Follow-up decision** ([decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7434972413), same status and date):
- **Channel.** A dark self-test panel, reachable only through the broker's policy path. It runs only against fixture windows the app opens itself, plus actions the person picks, and it is never the model loop. The device relay, the desktop install identity and the command contract are owned upstream; this client implements its side once their shape lands. No local listener, no MCP bridge and no invented route.
- **Server switch.** `computer_use`, staging only and off by default. The Rust host enforces all three conditions: a beta built against a non-production issuer; `computer_use` on in the capability read for the open workspace; consent on the device. The WebView's view is advisory only.
- **macOS takeover.** HID idle time comes from [`CGEventSourceSecondsSinceLastEventType`](https://developer.apple.com/documentation/coregraphics/cgeventsource/secondssincelasteventtype%28_%3Aeventtype%3A%29?language=objc), and the provider posts from a private event source. The stop hotkey uses `RegisterEventHotKey` (Carbon; Apple's reference page for it is retired, and an [Apple engineering note](https://developer.apple.com/forums/thread/763878) covers its modifier rules). No Input Monitoring permission is used.
- **Wayland takeover is best effort**, and the capability matrix and the UI say so. Stop relies on the GlobalShortcuts portal hotkey, the indicator and the in-app stop.
- **macOS beta signing.** The person re-grants Screen Recording and Accessibility after each beta update. The permission checklist says when an update removed a grant. A stable signing identity is a separate owner follow-up.

**Screen-lock decision** ([decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7435306211), same status and date):
- **A locked session is never driven.** The lock screen, secure input and the login window are refused before any effect, with an explained failure (the contract's failure codes `screen_locked` and `secure_input`). The agent never types or stores the login password and never auto-approves OS prompts.
- **Keep awake while an agent is working.** Opt-in, per session, off by default, part of the provider work. While a grant is active the app prevents idle display sleep and auto-lock (macOS power assertion; Linux/Windows equivalents), and it can be time-limited. The indicator stays visible and the stop hotkey works. A manual lock or the person's input still stops or pauses the agent. The UI states plainly that the computer stays unlocked while this is on. It avoids the lock; it never bypasses it.
- **Unattended work while locked belongs to #19.** After the macOS and Linux providers, #19 first gets a headless virtual session on the same Linux machine (Xvfb or a headless Wayland compositor under the same user, its own display, its own grant), then a cloud or DevBox VM, which works with the person's computer locked or off. The headless session runs under the same OS user by decision, so its isolation is a separate display and its own grant, not a separate trust domain. macOS has no public API for a second hidden desktop, so on a Mac unattended work means the VM path.

**Parity list** (the definition of "on par"; each item is a test):
- Actions: capture of the full screen, one display or one window, and zoom on a region; mouse move, left, right, middle and double click, drag and scroll; typing Unicode text and key combinations; listing and focusing apps and windows, and opening an app; clipboard read and write behind their own grant; wait or observe.
- Targets: any app the person grants, multiple displays, HiDPI scaling with correct coordinates.
- Stop: the local hotkey and the in-app stop halt further dispatch in ≤250 ms p95, offline. Held keys and buttons are released. Anything in flight is `outcome_unknown` until re-observed.
- Failures are explained, never silent: missing permission, a locked screen or secure input, a revoked grant, an unsupported compositor.
- Model loop: screenshot, action, screenshot through the typed protocol, provider-agnostic, usable by any Dewee agent model.

### P0 evidence (2026-12-03)

Independent security review done ([report](../../plans/reports/261203-1530-code-reviewer-computer-use-p0-security-review.md)); its fix table on #215 applies to every PR that lands. Evidence: [pinned comparative report](../../plans/reports/261203-1443-fullstack-developer-computer-use-p0-comparison.md) ([#15](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/15)). The physical evidence is Windows only.

| Candidate | P0 verdict | Basis |
| --- | --- | --- |
| Windows, native (UI Automation, `PrintWindow`, broker guard, Job Object kill path) | GO for the semantic path on classic Win32 | Measured on physical Windows 11 against spike fixtures. Primitives 390/390 per operation, Wilson 95% lower bound 0.990. Workflow 130/130, lower bound 0.971. Observe p95 under 100 ms. Stop ack p95 0.1 ms. Kill path 70 trials, 0 survivors in the job, including 40 supervisor deaths with the provider in the dying job. Occlusion test 60/60 captures free of cover pixels. Raw UI Automation refused 40/40 actions under a modal. 0 dependency advisories. No out-of-scope effects. |
| Windows, Cua Driver | NO-GO as a bundled dependency | Success, stop and kill comparable to native. **Failed the capture privacy gate when measured**: its screen-region fallback returned a click-through overlay's pixels as the target's screenshot 10/10. Invoke landed on a modal-blocked window 26/26 where raw UI Automation refuses. Pinned defaults: telemetry on, a `uiAccess` worker, an installer and `autostart` path registering an elevated (`RunLevel=Highest`) daemon, changes to other apps' window state, a broad tool surface, 25 packages with advisories, prerelease status. |
| Windows, computer-use-rs | NO-GO | Its capture fallback copies the screen region under the window (privacy hard gate). |
| macOS desk research | Private SPI rejected | Cua and computer-use-rs use SkyLight SPI, and Cua includes a path that approves its own permission prompts through Screen Sharing. |
| Linux desk research | AT-SPI-only rejected | Background input is limited to AT-SPI semantic actions; portal and libei input is focus-directed. |

Requirements for any provider:
- The broker owns the scope, modal-ancestry and stale-element checks. Every out-of-scope refusal measured in P0 came from spike guard code, not from a provider. With only a pid guard, Cua Driver's Invoke landed on a modal-blocked window.
- A provider result is not proof of effect. Work in flight at a stop is `outcome_unknown` until re-observed.
- No elevated or `uiAccess` component, and nothing installed as a service, scheduled task or autostart entry.
- Capture is scoped to what the grant names: a window, a display or the full screen. A window grant never falls back to a screen-region or desktop-duplication capture. Captures stay in memory and are not written to disk. Semantic output for a window grant is filtered to the granted process.
- No network egress by default; a provider's egress is shown with a per-process method and a positive control before it ships.
- No dependency with an open advisory without a recorded exception.

Broker rules for the product guard (the P0 spike guard met none of the first five; the spike met the last only from its security-gate runs):
- **Grant binding.** A window grant binds process id, process start time and target window handle, so a recycled process id or a new window is out of scope. A display or full-screen grant (mode B) binds the device, the signed-in OS user, the unlocked session and the display identities. What the display shows is in scope, except the surfaces the broker always refuses: the lock screen, secure input, permission, elevation and secure-desktop prompts, the OS privacy and permission settings, and Dewee's own consent, grant, stop and settings surfaces. Its guards are the visible indicator, takeover (best effort on Wayland), the latched stop and those refusals (set in this ADR by the coordinator under the owner's delegation, 2026-12-05).
- **Modal check.** For window grants and semantic actions, walk the whole owner and ancestor chain of the target, including owners in other processes, and refuse if any is disabled or has an enabled modal owned window. Display and full-screen grants act on what is on screen and re-observe before each effect instead. Coordinate input under a display or full-screen grant follows the Grant binding rule above.
- **One guard for every effect path.** Window messages and any other raw path go through the same scope, modal and stop checks as pattern actions.
- **Stop is latched.** Only the stop authority clears it; binding or re-binding a target never does.
- **Check close to the act.** Re-check scope and modal state immediately before each effect on a window grant or a semantic action. On a display or full-screen grant, re-check the grant, the session lock state and the refused surfaces, and re-observe. Treat a change between observe and act as stale.
- **Children start inside the job.** Provider processes are created suspended or with a job attribute, so nothing runs outside the kill-on-close job.

Further broker rules from the VM/CI evidence in the comparative report (the spike guard met none of them):
- **In-page modals.** A web-content target (an Electron or Chromium app, or a WebView2 host) can block its page with its own dialog (for example an HTML `<dialog>` opened with `showModal()`) without disabling any window, so the window-level modal check cannot see it. The broker refuses a semantic or element action on web content unless it can prove from the content's own state that no modal is open; when it cannot read that state, it refuses.
- **AT-SPI and AX enforce no modality.** Raw AT-SPI actions on Linux and raw AX actions on macOS landed under a modal dialog or sheet every time. On those platforms the broker's own modal check is mandatory before every AX or AT-SPI semantic action and fails closed: an unreadable or ambiguous modal state is a refusal, never a pass.
- **Stale elements.** Before every element-targeted action, re-resolve the target element and verify its identity (process, window, role, name and position in the tree against the last observe). A provider accepting an action is never proof of identity or effect: on WPF and WinUI, and in most Electron trials, an action on a destroyed element was accepted without error and did nothing.
- **No UI Automation set-value on Electron.** UI Automation set-value on an Electron window took the foreground on the VM runs, once per run. It is not allowed on Electron targets: use a measured background-scoped path for that toolkit, or refuse.

Windows semantic path:
- UI Automation semantic path on Windows: classic Win32 only. WPF and WinUI (XAML) stay off that path until the broker's stale-element identity rule is implemented and re-measured; UWP, Chromium, Electron and WebView2 stay off it. This limits the semantic path only, not capture and input.

A Cua Driver sidecar would additionally need: the screen-region and desktop-duplication capture fallbacks removed; telemetry and update checks compiled out; `--direct` passed explicitly so `mcp` never proxies to a daemon; never the installer, `autostart` or `serve`; the `uiAccess` worker excluded; only the needed tools exposed; a build in Windows Sandbox or a VM with `cargo-deny` and a reproducible build against a published release; and the macOS Screen Sharing approval path excluded.

