# Computer Use and device execution

Status: owner-approved product direction, 2026-11-29. Design only; dependency selection and releases require evidence. [ADR 0007](adr/0007-device-broker.md), [Emree #12](https://github.com/nextlevelbuilder/emree/issues/12), [Dewee #3235](https://github.com/nextlevelbuilder/dewee/issues/3235).

## Product modes

| Mode | Scope | Sequence |
| --- | --- | --- |
| A Collaborative | Scoped background app/window control; human continues working; verified adaptive concurrency | First |
| B Delegated | Explicit attended foreground desktop handoff, time-limited, human takeover | After A |
| C Autonomous | Dedicated isolated desktop/VM, remote broker; user computer may be offline | After A/B and separate infrastructure/budget gate |

macOS, Windows and Linux are first Computer Use release targets, capability-based rather than uniform parity. Record physically tested OS/app/compositor combinations and unsupported actions; owner release decision for partial support. Before approving P1 release, P0 must define an explicit **OS viability floor** (the minimum verified capability set required per OS family to ship enabled rather than disabled-by-default) so partial OS support is deterministic. Never silently switch A to B. C does not authorize unattended personal desktop control. Independently opt-in, default-off, post-core-MVP.

## Architecture and technology

Dewee Gateway authoritative for tenant, identity, delegation, ACL, policy, approvals, grants, quotas, trace. Separate supervised least-privilege Rust Device Broker independently checks authority and executes typed scoped operations. Tauri 2 framework remains a spike. Per-install key in OS secure storage, proof of possession, outbound TLS, rotation/revoke; separate desktop and browser credentials. Enrollment grants nothing. Private authenticated IPC (prefer inherited pipes), no inbound public listener, no untrusted renderer/plugin access or arbitrary shell/native/driver MCP bridge. Separate process alone is not sandboxing. Visible trusted native consent/indicator and independent stop lane. On disconnect, lock, unavailable authority or crash, deny new control, release held input, reconcile before recovery.

| Provider | Candidate |
| --- | --- |
| Browser | Reuse Dewee Browser Relay, exact origin/tab scope, no managed fallback |
| Files | Rust scoped file handles, read/write, safe realpath/symlink/TOCTOU |
| Desktop | Cua Driver preferred P0 candidate only; supervised private sidecar/embedding |
| macOS | ScreenCaptureKit, AXUIElement, CoreGraphics; signing/TCC/private API review |
| Windows | Windows Graphics Capture, UI Automation, SendInput; lock/UIPI/elevation |
| Linux | AT-SPI, Wayland portals/PipeWire/EIS where supported; X11 separately reviewed |
| Alternatives | Native OS APIs, computer-use-rs or verified equivalent; DSH lifecycle reference, not runtime |

Unified provider-neutral and model-neutral typed protocol. Discover real capabilities per OS/build/app/compositor/provider/version, not inferred parity. Prefer authorized API/MCP/CLI, existing Browser Relay, semantic accessibility actions, then selected-surface screenshot/vision fallback; no silent target/provider/mode escalation. Global input requires distinct foreground grant. No dependency adoption before pinned version/license/transitive review, packaging/signing, isolation, background/concurrency evidence.

## Grant and command contract (proposed)

Grant binds installation/target identity and kind (local/isolated), tenant, requester, agent/session, capability, mode, exact resource, permitted action, duration, policy epoch, lease generation, grant ID and nonce. Separate observe/control and background/foreground. OS permission distinct from local consent. Deny protected surfaces, permission prompts, elevation and automated consent.

Versioned typed envelope: command ID, device/target/grant/agent/session IDs, policy epoch, lease generation, target handle, snapshot/element ref, validated action enum/args, deadline, trace ID. Recheck current policy, target/focus and grant at effect, after queue/approval/resume. Stale snapshot/coordinates -> re-observe. ACK distinct from result; deduplicate without repeating effects; lost result -> outcome_unknown, reconcile, no blind replay. Revocation fences live/queued work; stop works offline and prevents new dispatch, not undo. No stale cached positive authority. Bounded output and typed errors.

## Adaptive concurrency

Start serialized; enable parallel control only after proof of provider/resource isolation. Gateway admission/quota, broker final local arbiter. Bounded device/session admission; app lock where shared state; independent windows/tabs only if verified; document/file shared reads/exclusive writes; clipboard/global foreground mouse/keyboard exclusive; scoped concurrent observation; verify modal parent ancestry. Different windows need not isolate app state. Deterministic lock order/atomic acquisition, bounded fair conflict queues, deadlines, cancellation, generation fencing, human priority. Avoid holding locks during model wait; re-observe/recheck before effect, release after cleanup/held input release. To prevent stale-snapshot livelock when a human or peer continuously mutates the target UI, enforce a bounded max re-observe retry limit with backoff per action and deterministically pause for human handoff or fail cleanly with `target_contested` rather than spinning indefinitely. Unknown isolation -> serialize or deny. Per-agent/session/resource and independent device-wide stop.

## Fully configurable governance

Strict (each effectful action), session-based (within task/resource/time grant), adaptive risk-based (proposed default). Configure by workspace, agent, app/resource, device, action and risk. Effective authority intersects operator/platform caps, workspace policy, requester, delegation, ACL, OS/local and session grant. Deny overrides; strictest applicable approval wins; unknown policy fails closed. Low read/observe, medium scoped edits, high send/publish/export/delete, critical financial/permission change requires explicit step-up or deny, restricted elevation/bypass/auto-consent always deny. Risk depends on effect and context, not click name; verified rules, not LLM alone. Unknown effect -> trusted approval or deny. Approval binds exact resource/params/revision/requester/expiry/policy epoch; revalidate after approval. Agent cannot self-approve; Dewee owns policy, broker enforces locally.

## UX and privacy

Conversation initiates request -> trusted native consent/approval -> authorized outcome in original context, private results only to requester. Device panel shows capability, grant, agent, target/mode, activity, countdown, queue/reason. Read-only default, explicit control grant, pause/takeover/revoke/stop, release held keys/buttons, resume with fresh authority. Offline/unsupported/denied/expired/protected/unknown states. No hidden background activation. **Indirect visual prompt injection defense:** all text, UI labels and metadata extracted from screenshots or accessibility trees are strictly untrusted data; on-screen instructions can never widen an active grant, alter risk classification or authorize high-risk/cross-target actions—any pivot outside the exact active grant requires independent trusted user step-up approval. Sensitive screenshot/tree bounded encrypted ephemeral data, no recording by default, minimize/redact and deny unsafe surfaces; no perfect secret detection claim. Redacted trace metadata/hash/outcome. Optional live view separate read grant, not input.

## Isolated desktop (C)

Remote broker same typed protocol inside independent guest/VM trust domain. Separate workload identity/grants, lifecycle, egress/secret/storage policy, quota/cost/time budgets, stop/cleanup. Reuse DevBox concepts only after feasibility; gVisor coding sandbox is not automatically desktop VM. No host/personal-desktop fallback, inherited credentials or tenant mixing. Explicit persistent/disposable lifecycle, scheduling and retention. Owner infrastructure/budget acceptance and independent security review before implementation/enablement.

## Evidence, alternatives and stop criteria

P0 [#15](https://github.com/nextlevelbuilder/emree/issues/15) compare pinned Cua Driver, native OS APIs and computer-use-rs/verified alternative on physical macOS/Windows/Linux including named Wayland compositors, same tasks/models/fixtures. Measure success, sample sizes, observe/stop latency, CPU/RAM, model tokens/cost, licenses, packaging/private API/IPC risks. Proposed targets: >=99% primitive, >=95% simple workflow, observe p95 <=500 ms under declared workload, local stop p95 <=250 ms for preventing new dispatch, zero unauthorized effects/duplicate effects/leaks in negative tests, no elevated broker. Weights security 25%, background 20%, reliability 20%, concurrency 15%, cross-platform 10%, maintenance 5%, performance 5%; hard safety/license gates outrank score. Targets unmeasured. Test Vietnamese/Unicode, modal, stale handles, DPI/multimonitor, simultaneous human activity, independent/conflicting agents, lock/revoke/crash/disconnect, protected surfaces, screen injection and IPC. Stop/fallback to reviewed native or disable unsafe capability if isolation, stop, signing/licensing or maintainability fails. Independent review and owner dependency decision required.

P1 foundation [#16](https://github.com/nextlevelbuilder/emree/issues/16), collaborative [#17](https://github.com/nextlevelbuilder/emree/issues/17), P2 [#18](https://github.com/nextlevelbuilder/emree/issues/18), P3 [#19](https://github.com/nextlevelbuilder/emree/issues/19); upstream [#3258](https://github.com/nextlevelbuilder/dewee/issues/3258) and [#3259](https://github.com/nextlevelbuilder/dewee/issues/3259). Every stage independently demoable, real hardware/negative tests, independent review and default-off gates. C not an A/B or core MVP blocker. See [evidence ledger](../plans/EVIDENCE.md). No runtime or platform support claimed here.
