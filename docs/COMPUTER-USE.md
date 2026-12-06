# Computer Use and device execution

Status: owner-approved product direction, 2026-11-29. Design only; dependency selection and releases require evidence. Goal and provider decision: accepted by the coordinator under the owner's delegation (2026-12-05); see ADR 0007 and the [screen-lock decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7435306211). Agents control the whole computer through the desktop app; B (delegated foreground) is the main line, macOS and Linux first. Providers merge dark; use needs a staging-only server switch plus on-device consent. [ADR 0007](adr/0007-device-broker.md), [Dewee client #12](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12), an upstream request.

## Product modes

| Mode | Scope | Sequence |
| --- | --- | --- |
| A Collaborative | Scoped background app/window control; human continues working; verified adaptive concurrency | Later refinement of B |
| B Delegated | Whole-computer capture plus pointer and keyboard with the person present, time-limited, human takeover | Main line (2026-12-05) |
| C Autonomous | Step (a): a headless session on the person's Linux machine under the same OS user, with its own display and grant. Step (b): a dedicated isolated desktop/VM with a remote broker; the user's computer may be offline | Step (a), a headless Linux session: after the B macOS and Linux providers (order: coordinator design), with the same gates. Step (b), a VM: after a separate infrastructure/budget gate ([coordinator decision](https://github.com/nextlevelbuilder/dewee-desktop-app/pull/215#issuecomment-7435819040)) |

Order: macOS and Linux first, then Windows. Parity is the tested list in ADR 0007, per OS, never assumed. Record physically tested OS/app/compositor combinations and unsupported actions; owner release decision for partial support. Never silently switch A to B. C does not authorize unattended personal desktop control. The one exception is opt-in keep-awake while an agent works under an active grant: it avoids idle sleep and auto-lock and never bypasses a lock. Independently opt-in, default-off, post-core-MVP.

## Architecture and technology

Dewee Gateway authoritative for tenant, identity, delegation, ACL, policy, approvals, grants, quotas, trace. Separate supervised least-privilege Rust Device Broker independently checks authority and executes typed scoped operations. Tauri 2 framework remains a spike. Per-install key in OS secure storage, proof of possession, outbound TLS, rotation/revoke; separate desktop and browser credentials. Enrollment grants nothing. Private authenticated IPC (prefer inherited pipes), no inbound public listener, no untrusted renderer/plugin access or arbitrary shell/native/driver MCP bridge. Separate process alone is not sandboxing. Visible trusted native consent/indicator and independent stop lane. On disconnect, lock, unavailable authority or crash, deny new control, release held input, reconcile before recovery.

| Provider | Candidate |
| --- | --- |
| Browser | Reuse Dewee Browser Relay, exact origin/tab scope, no managed fallback |
| Files | Rust scoped file handles, read/write, safe realpath/symlink/TOCTOU |
| Desktop | Native providers on public OS APIs, reachable only through the broker's policy path. Cua Driver and computer-use-rs NO-GO as bundled dependencies |
| macOS | ScreenCaptureKit capture, CGEvent input, AX semantics where useful; Screen Recording and Accessibility granted by the person in System Settings; no private SPI or self-approved prompts |
| Windows | After macOS and Linux, re-scoped then. P0: UI Automation and `PrintWindow` behind the broker guard and a Job Object kill path; classic Win32 limits the semantic path only |
| Linux | Wayland: xdg-desktop-portal RemoteDesktop and ScreenCast (compositor consent, PipeWire frames). X11: XTest plus capture behind in-app consent. AT-SPI semantics optional |
| Alternatives | DSH lifecycle reference, not runtime. A Cua sidecar needs the hardening in ADR 0007 and a new owner decision |

Packaging: the macOS and Linux release builds ship the broker as a Tauri sidecar named per channel, `dewee-device-broker` on stable and `dewee-device-broker-beta` on beta (so the two Linux packages never install the same file), built from `crates/` by `.github/scripts/build-device-broker.sh` in `.github/workflows/release.yml` (CI runs the same script) and added through `apps/desktop/src-tauri/tauri.sidecar.conf.json` or `tauri.sidecar.beta.conf.json`; the host finds its sidecar by that name. Windows builds do not include it. On macOS the sidecar is signed with the app, and `Info.plist` carries the Screen Recording usage text. Screen Recording and Accessibility are granted by the person in System Settings and need no entitlement. The app's minimum macOS stays as it is; the broker links ScreenCaptureKit (macOS 12.3) and captures only on macOS 14 or later. On Linux the broker is built on stock Ubuntu 24.04, and the app on Ubuntu 22.04. The .deb depends on `libpipewire-0.3-0t64 | libpipewire-0.3-0` (Ubuntu 24.04 renamed the package) and `libdbus-1-3`, and the .rpm on `pipewire-libs` and `dbus-libs`. The AppImage uses the system's libpipewire, which is on the AppImage exclude list that linuxdeploy applies, so it is not bundled and must match the running PipeWire daemon.

Minimums: Computer Use on Linux needs PipeWire 1.0 or later, both the library and the running service (Ubuntu 24.04, Fedora 40 or later). The broker is built against PipeWire 1.0 and may still load on an older system (Ubuntu 22.04's glibc is enough for it), so it checks at run time instead. Before anything else on Linux, and before any portal dialog, it reads the version of the libpipewire it loaded. Once connected, it also reads the version the PipeWire service reports. If either is older than 1.0, or can't be read (the service doesn't answer within 2 seconds, answers without a version, or can't be reached), the broker answers `provider_unavailable` and Computer Use shows as unavailable. In those cases it does not fall back to a session without screen capture. The service is checked before any screen stream is read. Once the service has been accepted, a screen stream that fails afterwards does not end the session: it goes on, with input still working, just without screen capture. The rest of the app runs as usual in every case. Ubuntu 22.04 is tracked in [#311](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/311).

Owner test on the macOS beta:

1. The stop hotkey (Control-Option-Command-Period) registers while the broker runs and stops the agent.
2. The broker session runs off the main thread: the app stays responsive while the agent captures and types.
3. No Dock icon appears for the broker.
4. The macOS beta is signed with the stable Developer ID and notarized once the six `APPLE_*` repository secrets are set; until then it is unsigned, its release notes say so, and it may ask again for Screen Recording and Accessibility after each update. After adding or changing the signing secrets, the next beta needs fresh release notes, because a draft keeps the notes it was created with. A run on a `dev` commit that already has an unpublished beta tag (a re-run, or a manual run of the workflow) finishes that same draft. So either land a new commit on `dev`, or first delete the old draft release and then start a new run; its tag can stay, and the run reuses that version and writes a new draft with current notes. With a signed beta, check that both grants remain after updating to the next signed beta ([#297](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/297)).
5. The consent prompt is a system alert. Ask for consent from an agent and check that the alert appears, that it comes to the front over other apps, that Allow and Don't allow each give the expected answer, and that an unanswered alert closes by itself after 2 minutes and counts as a refusal.

Owner test on the Linux beta: start the AppImage on a real Ubuntu 22.04 desktop. The app works as before, and Computer Use shows as unavailable because PipeWire is older than 1.0. On Ubuntu 24.04, Computer Use can be opted in ([#315](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/315)).

Owner test of the consent prompt on Linux: the prompt is a GTK dialog that does not block Dewee's window. On Ubuntu 24.04 with GNOME, under both Wayland and X11, ask for consent from an agent and check:

1. The dialog appears.
2. Whether it comes to the front. On Wayland it may open behind other windows.
3. Stop in Dewee still works while the dialog is open.
4. An unanswered dialog closes by itself after 2 minutes and counts as a refusal.

Dewee shows the stop shortcut as the default, Ctrl+Alt+Super+. on Linux. On Wayland the shortcut is bound through the desktop's global shortcuts portal, where the person may be asked to approve it and can change it, so the shortcut in use may differ from the default Dewee shows. Note the shortcut the desktop actually uses in the results.

Record the results of both consent prompt tests on [#315](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/315).

Unified provider-neutral and model-neutral typed protocol. Discover real capabilities per OS/build/app/compositor/provider/version, not inferred parity. Prefer authorized API/MCP/CLI and the existing Browser Relay where they fit; otherwise capture plus pointer and keyboard within the grant, with semantic accessibility actions where useful; no silent target/provider/mode escalation. Global input requires distinct foreground grant. No dependency adoption before pinned version/license/transitive review, packaging/signing, isolation, background/concurrency evidence.

## Grant and command contract (proposed)

Grant binds installation/target identity and kind (local/isolated), tenant, requester, agent/session, capability, mode, exact resource, permitted action, duration, policy epoch, lease generation, grant ID and nonce. Separate observe/control and background/foreground. OS permission distinct from local consent. Deny protected surfaces, permission prompts, elevation and automated consent.

Versioned typed envelope: command ID, device/target/grant/agent/session IDs, policy epoch, lease generation, target handle, snapshot/element ref, validated action enum/args, deadline, trace ID. Recheck current policy, target/focus and grant at effect, after queue/approval/resume. Stale snapshot/coordinates -> re-observe. ACK distinct from result; deduplicate without repeating effects; lost result -> outcome_unknown, reconcile, no blind replay. Revocation fences live/queued work; stop works offline and prevents new dispatch, not undo. No stale cached positive authority. Bounded output and typed errors.

## Adaptive concurrency

Start serialized; enable parallel control only after proof of provider/resource isolation. Gateway admission/quota, broker final local arbiter. Bounded device/session admission; app lock where shared state; independent windows/tabs only if verified; document/file shared reads/exclusive writes; clipboard/global foreground mouse/keyboard exclusive; scoped concurrent observation; verify modal parent ancestry. Different windows need not isolate app state. Deterministic lock order/atomic acquisition, bounded fair conflict queues, deadlines, cancellation, generation fencing, human priority. Avoid holding locks during model wait; re-observe/recheck before effect, release after cleanup/held input release. Unknown isolation -> serialize or deny. Per-agent/session/resource and independent device-wide stop.

## Fully configurable governance

Strict (each effectful action), session-based (within task/resource/time grant), adaptive risk-based (proposed default). Configure by workspace, agent, app/resource, device, action and risk. Effective authority intersects operator/platform caps, workspace policy, requester, delegation, ACL, OS/local and session grant. Deny overrides; strictest applicable approval wins; unknown policy fails closed. Low read/observe, medium scoped edits, high send/publish/export/delete, critical financial/permission change requires explicit step-up or deny, restricted elevation/bypass/auto-consent always deny. Risk depends on effect and context, not click name; verified rules, not LLM alone. Unknown effect -> trusted approval or deny. Approval binds exact resource/params/revision/requester/expiry/policy epoch; revalidate after approval. Agent cannot self-approve; Dewee owns policy, broker enforces locally.

## UX and privacy

Conversation initiates request -> trusted native consent/approval -> authorized outcome in original context, private results only to requester. Device panel shows capability, grant, agent, target/mode, activity, countdown, queue/reason. Read-only default, explicit control grant, pause/takeover/revoke/stop, release held keys/buttons, resume with fresh authority. Offline/unsupported/denied/expired/protected/unknown states. No hidden background activation. Sensitive screenshot/tree bounded encrypted ephemeral data, no recording by default, minimize/redact and deny unsafe surfaces; no perfect secret detection claim. Redacted trace metadata/hash/outcome. Optional live view separate read grant, not input.

An approval that does not take effect: when the broker reports `grant_failed`, the stop bar shows a notice in Dewee's own words and never shows the Gateway's text. For `grant_not_created` (the Gateway did not create the grant the person approved), it says the approval didn't take effect and asks them to ask the agent to try again. For `lease_behind` (this device's grant is behind the Gateway's), it says Computer Use access needs approving again. Repeated reports while the notice shows stay one notice. It goes away when the person chooses Dismiss, when the next consent prompt shows, or when the broker stops. A code the app does not know is logged and shows nothing.

## Isolated desktop (C)

Order ([screen-lock decision](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/12#issuecomment-7435306211)): (a) a headless virtual session on the same Linux machine (Xvfb or a headless Wayland compositor under the same user, its own display, its own grant), under the same OS user by decision, so its isolation is a separate display and its own grant, not a separate trust domain; (b) a cloud or DevBox VM, to which the rules below apply. macOS has no public API for a second hidden desktop, so on a Mac unattended work means the VM path.

Remote broker same typed protocol inside independent guest/VM trust domain. Separate workload identity/grants, lifecycle, egress/secret/storage policy, quota/cost/time budgets, stop/cleanup. Reuse DevBox concepts only after feasibility; gVisor coding sandbox is not automatically desktop VM. No host/personal-desktop fallback, inherited credentials or tenant mixing. Explicit persistent/disposable lifecycle, scheduling and retention. Owner infrastructure/budget acceptance and independent security review before implementation/enablement.

## Evidence, alternatives and stop criteria

P0 [#15](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/15) compare pinned Cua Driver, native OS APIs and computer-use-rs/verified alternative on physical macOS/Windows/Linux including named Wayland compositors, same tasks/models/fixtures. Measure success, sample sizes, observe/stop latency, CPU/RAM, model tokens/cost, licenses, packaging/private API/IPC risks. Proposed targets: >=99% primitive, >=95% simple workflow, observe p95 <=500 ms under declared workload, local stop p95 <=250 ms for preventing new dispatch, zero unauthorized effects/duplicate effects/leaks in negative tests, no elevated broker. Weights security 25%, background 20%, reliability 20%, concurrency 15%, cross-platform 10%, maintenance 5%, performance 5%; hard safety/license gates outrank score. P0 measured them on physical Windows only (see the P0 report linked from ADR 0007); macOS and Linux are physically unmeasured (VM/CI runs only). Test Vietnamese/Unicode, modal, stale handles, DPI/multimonitor, simultaneous human activity, independent/conflicting agents, lock/revoke/crash/disconnect, protected surfaces, screen injection and IPC. Stop/fallback to reviewed native or disable unsafe capability if isolation, stop, signing/licensing or maintainability fails. Independent review and owner dependency decision required.

P1 foundation [#16](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/16), collaborative [#17](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/17), P2 [#18](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/18), P3 [#19](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/19); two upstream requests. Every stage independently demoable, real hardware before release, negative tests, independent review and default-off gates. C not an A/B or core MVP blocker. See [evidence ledger](../plans/EVIDENCE.md). No runtime or platform support claimed here.

## Self-hosting: the Gateway socket

Dewee Desktop connects Computer Use to the Gateway socket that the server names in each relay key it hands out (`ws_url`). The Gateway names that socket only when its Gateway public URL is configured: an `https` URL gives `wss://<host>/ws`. Dewee Desktop and its broker accept only `wss://`, plus `ws://` to `localhost`, `127.0.0.1` or `::1` for a Gateway run on the same computer during development, and never an address with a `#` fragment. With no public URL, or one over plain `http` to another host, Computer Use shows as not connected and the device does nothing. If the broker refuses the address anyway, Computer Use shows as unavailable and is not started again until the person tries again.

Dewee Desktop reads the workspace's Computer Use switch again every 30 seconds while the broker can run. When the switch is turned off on the server, the broker stops within about 30 seconds. One failed read changes nothing. If reads keep failing (4 in a row, about 2 minutes), the broker stops and Settings says Dewee can't confirm that Computer Use is on. When a read answers again with the switch on, the broker starts again on its own. The Gateway checks the switch on its side regardless.
