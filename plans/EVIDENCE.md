# Milestone evidence ledger

For UX/AX evidence, consult [proposed standards](../docs/UX-AX-STANDARDS.md): record reference device/network, actual interaction timings, novice and agent journey outcomes, permission/recovery behavior and review. Proposed numerical budgets require calibration; do not report PASS based on mock UI or unexecuted tests.

Initial status: NOT TESTED for all gates. G0–G7 shared scope requires web/PWA and desktop evidence, including cross-host session/state sync and capability matrix; G6 remains independent. Record browser/OS/build, PWA install/notification/deep-link/offline/update and security evidence. Planning/issue creation is not implementation evidence. This ledger is updated by implementing and independent reviewing agents per merged slice; record reproducible artifacts in PRs and links here. Never publish secrets, customer data, private logs or credentials.

| Gate | Issue | Status | Commit/build, environment, fixture versions, commands/results, trace and review |
|---|---|---|---|
| G0 | #2 | NOT TESTED | — |
| G1 | #3 | PASS (desktop, macOS on a physical Apple Silicon Mac; Windows installer signature-verified only; Linux not tested on a device) | Owner acceptance, 2026-12-21/22. Staging: Dewee Beta v0.1.0-beta.138, then v0.1.0-beta.142 (`sh.dewee.desktop.beta`, staging issuer). PASS for sign-in, workspace list and switch, streamed chat, image attachment and in-session preview, history, live and historical tool/thinking steps (#431), [+] new conversation (#429), Computer Use banner collapse (#430), stop, reload mid-answer reattach (#186), account switch mid-answer, Cmd+Q draft guard and sign-out (#73, #188). Production: notarized v0.1.0-rc.3 and v0.1.0-rc.5 (`sh.dewee.desktop`, issuer https://app.dewee.sh, main 4aa9f4af). PASS for sign-in, streamed reply, stop, sign-out, first-press Cmd+Q and menus (#160), and the in-app update rc.3 → rc.5 through `updater/latest-public-beta.json`, keeping the sign-in. rc.5 artifacts: dmg notarized (spctl accepted, stapled), Windows exe Authenticode-signed with an SSL.com timestamp (`osslsigncode verify`), updater manifest for four platforms. Production dependency: `DEWEE_CLIENT_OAUTH_ENABLED=1` on the `dewee-app` Worker (nextlevelbuilder/dewee#4773 on dev, #4865 on main). Without it, `/api/client/v1/me` returns 404 and Desktop shows "doesn't offer sign-in". Known limitations: re-opening an attachment preview after reload waits on dewee#4774 (#432). Desktop sessions last 90 days and can be revoked only by SQL break-glass until dewee#3365. Web/PWA step 7 trace tags and step 8 kill switch: as recorded on #188. Reviewer: independent QA per PR; owner decision: PASS, stable approved. Evidence: #411. |
| G2 | #4 | NOT TESTED | — |
| G3 | #5 | NOT TESTED | — |
| G4 | #6 | NOT TESTED | — |
| G5a | #7 | NOT TESTED | — |
| G5b | #8 | NOT TESTED | — |
| G6 | #9 | NOT TESTED (independent) | — |
| G7 | #10 | NOT TESTED | — |
| CU-P0 | #15 | NOT TESTED | Technology comparison, physical three-OS evidence and owner dependency decision |
| CU-P1 foundation | #16 / an upstream request | NOT TESTED | Broker, grants, governance, browser/file and offline stop |
| CU-P1 collaborative | #17 | NOT TESTED | Background isolation and adaptive concurrency |
| CU-P2 | #18 | NOT TESTED | Explicit foreground grant, takeover and cleanup |
| CU-P3 | #19 / an upstream request | NOT TESTED | Isolation, lifecycle, infrastructure/budget acceptance |
| CU Windows provider (slice, not a gate) | #12 | NOT TESTED (no person's computer) | `crates/provider-windows`, linked into no binary. CI virtual machine only: [Computer Use on Windows](https://github.com/nextlevelbuilder/dewee-desktop-app/actions/runs/52692895274), 2026-12-30, commit 90b03b7, hosted `windows-latest` (Windows Server 2025, one 1024x768 display, account not elevated through UAC): 19 self-test steps passed through the control session with test grants and 1 was skipped (protected surfaces), among them precomposed and decomposed Vietnamese, password refusal in a Win32 field and in Edge, takeover, the stop hotkey and release of held keys. The steps that stand for the person send injected input. Not exercised: lock screen, UAC secure desktop, elevated windows, permission prompts, DPI above 100%, several monitors, packaged apps, input method editors, antivirus. Independent review pending |
| Lane-3 release check `lane3-dm-run-visibility` (proposal) | #151 / an upstream request | NOT TESTED (not run) | Lane-3 personal-DM run timelines and tool events are visible only to the run's owner, metadata only on the tenant-admin bypass. Alternative to the upstream timeline read-scope fix being deployed. It gates the owner's approval to enable the lane-3 flag; it is not a runtime check |
| Lane-3 release check `lane3-toolcall-outside-run` (proposal) | #151 / an upstream request | NOT TESTED (not run) | A lane-3 `toolCall` runs outside any agent run, and its result never reaches the agent in any form: transcript, agent context, action context, the action line or tool-event content. If it fails, the upstream transcript read-scope issue becomes a beta flag prerequisite. Gates the owner's approval to enable the lane-3 flag |
| Mini-app views, desktop (Windows) | #85 / #93 | BLOCKED (third-party and untrusted views wait on #158; the bundled demo sample passes the WebView2 escape test) | `dewee-app` scheme serving `contracts/app-view/proxy.html` (#133, merged as cbaebb6) on its exact origin only; the main window frames nothing on any platform (`frame-src 'none'`), and on Windows views render only in the separate view window (#158); top-level loads of the scheme refused, and a Rust test fails if `lib.rs` stops installing that guard. Capability tests cover every capability source. WebView2 escape test (`tests/e2e/desktop-escape/run.mjs`), run by `ci.yml` as the path-filtered `escape` job that `ci-ok` needs: hosted runner, WebView2 157.0.4341.60, CI run 46813866646 (head 8e2f6aa merged into cbaebb6): 45 passed, 4 known gaps, 0 failed; later runs are listed in the PR. It includes a positive control for the keyed postMessage transport, which also shows the frames hold a usable invoke key, and the app's own demo panel rendering its view through the proxy. In those runs the navigation checks counted HTTP requests, not connections. Local Windows 11, WebView2 158.0.4370.45, at an earlier head: 44/44 with the browser control. Those runs reported WebRTC (STUN) and `<link rel=preconnect>` from the view and the proxy as known gaps (#158). With #158's view window (views only in a separate window with its own WebView2 environment behind a deny-all egress proxy, WebRTC UDP limited to it, and an isolation check before each view that needs WebRTC to have run and the proxy to have seen TURN on its own port; the main window frames nothing), the test opens views through that window and checks those channels as ordinary checks. Local Windows 11, WebView2 159.0.4402.55, on the #158 branch after QA round 1: 73/73. Each channel has its own sink and counts as closed only where the main page's own attempt reached it: STUN, TURN over UDP, TURN over TCP and preconnect reached nothing from the view, the proxy or the view window's own page (main-page control: 4, 8, 1 and 1). dns-prefetch, prefetch, preload, modulepreload and WebTransport had no working main-page control, so the run proves nothing about them. Refused navigations are now counted as TCP connections at loopback sinks: self, stuck, anchor, parent and top navigation, meta refresh and a nested frame repeated three times opened 0 connections from the view and the proxy. Self-navigation, meta refresh and nested frames have main-page controls (4, 4 and 3 connections); stuck, anchor, parent and top have no control of their own. `app_view_reply`, the view window's one command, called from the proxy and the view with the current generation over invoke, the IPC endpoint and a keyed postMessage, reached nothing; the view window's own page reached the main page (control). A second test build without the isolating switches was refused by the isolation check (5 STUN packets and 3 direct connections, proxy saw no TURN), its window closed and the panel showed "Couldn't open Lịch safely". Reloading the view window after its view mounted closed it. Two opens at once left one isolated window for the later one; with WEBVIEW2_USER_DATA_FOLDER set the view window did not open (open failed, not a refusal), and WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS was merged by this runtime and the window stayed isolated. The demo panel rendered its view in the view window with nothing framed in the main page. Not run with the browser control. Not tested there: IPv6, non-loopback and public-address sinks, DNS lookups (STUN/TURN host names, refused navigations to host names, dns-prefetch). `apps-isolated` and `apps-community` stay dark until the gate's independent QA. The weekly re-run starts only once `desktop-escape.yml` is on `main`. Not tested: macOS and Linux (off). Full table in the PR. |

For each gate: exact scenario/user/role/scope (synthetic IDs only), pinned Dewee client/Dewee SHA, OS/edition/transport and capability versions, build digest, test commands/results, denied/retry/revoke/recovery evidence, authorized trace reference, limitations, independent reviewer and owner decision. Use PASS only if acceptance demonstrated on actual required environment; FAIL when tested and unmet; BLOCKED with exact dependency and next action; NOT TESTED otherwise. Mock-only evidence never passes real integration gate. Security/privilege denial, no acknowledged-message loss within declared fault model, no false advertised compatibility and rollback are required where applicable. Record actual accepted slices per day, review pass, retry and blocked elapsed time, not human hours. No production actions without explicit approval.

| Independent capability | Issue | Status |
|---|---|---|
| I0 typed composer | #122 | NOT TESTED |
| I1 media/speech | #213 | NOT TESTED |
| L0–L6 / D3 / E3 | #214 | NOT TESTED |

See [multimodal design](../docs/MULTIMODAL-LIVE-WORKSPACE.md). No change to previously recorded gate evidence.

## Computer Use broker: pause, grant stop, takeover during an action, relay pin

Refs #12, #519. Container and CI evidence only (Linux x86_64, 2026-12-30): **no physical device and no macOS run**, and no gate or slice status above changes.

- Run: `cargo test --locked --all-features`, `cargo test --locked -p dewee-device-host`, clippy with and without features, `cargo check` on Rust 1.80, clippy of the macOS provider cross-checked for `aarch64-apple-darwin`, and under Xvfb the X11 input-watch test and the Linux provider self-test.
- Covered by fakes: takeover between typed chunks and drag steps (macOS and Linux providers), pause and per-grant stop during and between actions, and the pinned relay socket against a loopback TLS server with certificates made by the test (match, mismatch, a pin added while connected, a plain socket).
- Not covered: a person really moving the mouse during an action on macOS or X11, a pinned connection through an operating system's own trust store to a real Gateway, and the desktop app sending `pause`, a grant stop or `pins` (it does not yet).

## Independent Adaptive Intelligence evidence (post-MVP)

| Slice | Owner | Status |
|---|---|---|
| V1 protected interaction / suggestions | #343 + existing composer/timeline owners | NOT TESTED |
| V3/V5 execution target journey | #344 | NOT TESTED |
| V0/V2/V4/V6/V7 contracts/outcomes | #342 + owning Gateway issues | NOT TESTED |

[Design and gates](../docs/ADAPTIVE-INTELLIGENCE.md). No existing acceptance status changed.

## Computer Use VM evidence (hosted runners, not a gate result)

2026-12-30, PR #545, `.github/workflows/computer-use-vm.yml` run 52718091260 on 7f429df0. Every machine is a GitHub-hosted VM: nothing here is physical-device evidence, and no gate or issue status above changes. Stop latency is from the hotkey (synthetic events) to the stopped lane, 40 trials per row, with 8 CPU burners for "loaded".

| Stop latency p50/p95/max, ms | macOS 15 (Intel VM) | Ubuntu 24.04 X11 (Xvfb, openbox) |
|---|---|---|
| typing ASCII, idle | 22.6 / 29.2 / 112.8 | 9.9 / 24.7 / 26.7, 3 of 40 presses ignored |
| typing Vietnamese NFD, idle | 20.5 / 40.3 / 99.1 | 67.0 / 129.8 / 130.5 |
| dragging, idle | 19.6 / 81.6 / 306.0 | 17.4 / 27.4 / 31.8 |
| typing ASCII, loaded | 24.9 / 148.3 / 308.3 | 27.4 / 59.4 / 60.5, 3 of 40 presses ignored |
| typing Vietnamese NFD, loaded | 25.9 / 119.0 / 200.1 | 51.2 / 133.7 / 153.1 |
| dragging, loaded | 16.5 / 33.4 / 41.6 | 18.6 / 31.6 / 33.2 |

p95 on shared VMs varies between runs: macOS loaded ASCII typing measured 359.6 ms in one earlier run (52710352537), over the self-test's 250 ms limit.

| Check | Result |
|---|---|
| macOS parity (TCC Accessibility and Screen Recording already granted on the runner) | 40 steps PASS, 10 FAIL: every `window:` target click, drag and scroll. The same actions pass under the `screen` target. The events reach the fixture app with no window; a left click leaves it in menu-bar tracking. |
| Linux X11 parity | 35 steps PASS, 5 FAIL: Vietnamese NFC into a busy app loses 13 of 45 characters; the stop hotkey does nothing with Shift down or while another client holds the keyboard; some presses during ASCII typing are ignored (idle and loaded). |
| Linux X11, button after a stop | Held after a stop during a drag under load in 2 of 6 hosted runs (52703292800, 52710352537); not seen in the three runs after that, nor in 16 local trials. Cause not established. |
| Beta AppImage v0.3.0-beta.9, Ubuntu 24.04 | Window opens and stays 30 s; bundled broker answers `ready`. |
| Beta AppImage v0.3.0-beta.9, Ubuntu 22.04 | Window opens and stays 30 s; the bundled broker does not load (`GLIBC_2.38' not found`), so Computer Use cannot start. |
| Ubuntu 24.04 GNOME Wayland | Not run. From the code and the 46.x `gnome.portal` file: no GlobalShortcuts portal, so the Linux provider refuses all input there. |

In one run (52715742994) neither AppImage job showed a window within 90 s; the next run did, with no change to the app. Cause not established. Linux Wayland, a physical keyboard, the person's-takeover path and multiple or HiDPI displays were not tested.

## Computer Use VM evidence: macOS pointer input under a window target

2026-12-30, `.github/workflows/computer-use-vm.yml` run 52752531630 on d934ac80, job "macOS parity and stop latency" (GitHub-hosted `macos-15-intel` VM). Refs #546. Nothing here is physical-device evidence, and no gate or issue status changes.

- 51 steps PASS, none FAIL or skipped, including move, left, right, middle, double and Shift click, drag and four scroll directions under a `window:` target.
- With another app's window laid over the target, move, click, scroll and drag were refused `target_unavailable` and neither fixture app received an event.
- Stop latency p95 at most 139.8 ms over 40 trials per row, idle and loaded.
- Not covered: an `app:` target on a real system (covered by the in-memory backend only), other toolkits than AppKit, several or HiDPI displays, a window appearing between the check and the event.

## Computer Use: Linux fixes for the VM findings (VM and container, not a gate result)

2026-12-30, hosted VMs and a Linux container, never a physical machine; no gate or issue status changes. Issue #546, items B to G, PR #552.

- X11 parity self-test under Xvfb with openbox and picom, `Computer Use VM` run 52772847028 on 92627442: 43 steps, 0 failed, 40 stop trials per row with no missed press; hotkey to stopped p95 at most 51 ms idle and 79 ms with 8 CPU burners. New steps: more characters than spare key codes into a busy app, a window that answers no ping (`outcome_unknown`), and a click while the window manager is busy (run in the container without the wait, it fails with the button still held).
- Button held after a stop during a drag: openbox grabs its bindings again on every key map change and gets to its grab on a button late. Measured in a container: after 500 key map changes a released button reached the window 6.1 s late, and in 3 ms when the press first waited for the window manager's answer to `_NET_REQUEST_FRAME_EXTENTS`. Changing the key map less was not enough: the failing step appeared once more (run 52762446721, held for 7 s) before the wait was added. openbox with picom on a hosted VM took about 40 to 50 ms for each key map change, so the wait is capped at 30 s. The failure was intermittent, so one green run is not proof that it is gone.
- Ubuntu 22.04: in an `ubuntu:22.04` container, a broker built without the glibc shim did not load (`GLIBC_2.38' not found`); built with it, it loaded and answered `provider_unavailable` (PipeWire 0.3.48). The same run's AppImage job on Ubuntu 22.04 got that answer from the broker the pull request builds.
- Wayland without the GlobalShortcuts portal: tested against a stand-in portal on a private bus. Not run on GNOME.

## Computer Use: waiting for the focus after Tab or Enter on Windows (container only)

Refs #12. 2026-12-30, Linux container; **nothing was run on Windows** here, and no gate or issue status changes. Three provider tests over the in-memory backend failed on `c826f065` by typing into a password field: two Enters in a row where only the second moves on, focus that cannot be told while it moves, and a Tab as the last key of a command (`key.press` or the end of `text.type`). They pass with the fix. A focus move reported more than 1 s late is still missed, as is one by a key that follows text after the same key kept the focus earlier in the same text.

## Computer Use CI evidence (not a gate pass)

[`tests/e2e/computer-use-gateway`](../tests/e2e/computer-use-gateway/README.md) runs a real Gateway and the real Device Broker on Ubuntu 24.04 under Xvfb (X11), with the control plane, desktop host and model stood in for. On 2026-12-30, in a Linux container (not hardware), 19 of 19 checks passed with the broker of `c5868c17` and a Gateway built from its `dev` branch plus a then-unmerged fix that hands captures to the model; without that fix the vision check fails. It does not cover the desktop app, Wayland, macOS, Windows or human takeover, so CU-P2 (#18) stays NOT TESTED.

## Computer Use: keep awake and unenrolment (CI/VM only)

2026-12-30, Linux container. Rust host tests with a fake broker, fake server and fake power controls; a stand-in D-Bus peer for the Linux inhibitor and lock reads; Vitest for the Settings and stop bar; `cargo clippy` for Linux, and for the macOS power module alone against `aarch64-apple-darwin`. **NOT TESTED** on a physical Mac or Linux desktop: whether the screen stays on and unlocked, whether a manual lock releases the hold, and unenrolment against staging. No gate status changes.

## Computer Use: pause button and relay pins in the desktop app

Refs #12, #519. Container and CI evidence only (Linux x86_64, 2026-12-30): **no physical device**, and no gate or slice status above changes.

- Run: `cargo clippy --all-targets -- -D warnings`, `cargo test --lib -- computer_use auth::` (one test of the local-connection check fails in the container and touches no changed code), `pnpm typecheck`, Vitest for the Computer Use feature and the desktop app.
- Covered by fakes: the `pause` line and who paused, `pins` on `connect` and on a change, and the certificate refusal in the bar and Settings. The host and the broker were not run together.
- Not covered: a real pinned server, a real takeover, and any macOS or Linux desktop.

## Computer Use: one pin check for the app and the broker (container and CI only)

Refs #12, #519. 2026-12-31. The broker's copy of the pin verifier is gone: the desktop host and the broker both check with `crates/tls-pin`, which is the desktop's verifier moved there. **No physical device**, `tls-pinning` stays off, and no gate or slice status changes.

- Covered by tests: match, mismatch, a pin added while connected and a plain socket on the broker's relay over loopback TLS; the pinned clients and the certificate review of the desktop host; what the host hands the broker with and without the `tls-pinning` feature.
- A pinned server's pins apply to the socket its relay ticket names, on any origin (#112: every connection made for that server). Covered by unit tests of what the host hands the broker.
- Not covered: the desktop host and the broker run together, a pinned connection through an operating system's own trust store to a real Gateway, and a physical macOS, Windows or Linux desktop.

## Computer Use: workspace policy, refused consent and one prompt (CI/VM only)

Refs #12, #547. 2026-12-30, Linux container: **no physical device**, and no gate or slice status above changes.

- Rust: `cargo test --no-fail-fast --all-features` for the protocol, action-table, broker and host crates, `cargo clippy --all-targets --all-features -D warnings` for `crates/`, and in `apps/desktop/src-tauri` the `computer_use` library tests and Clippy. The Gateway in the relay tests is a fake.
- End to end: [`tests/e2e/computer-use-gateway`](../tests/e2e/computer-use-gateway/README.md), 20 of 20 checks on Xvfb (X11) against a Gateway built from nextlevelbuilder/dewee#5481, including a denied capability refused and an `ask` action typed only after the device's approval; and 20 of 20 against the upstream `dev` Gateway without it, where the policy check reports that there is none.
- Not covered: the native consent and approval dialogs (the harness answers over the broker's IPC), whether focus returns to the target window after a native approval, Wayland, macOS, Windows, and any real desktop.


## Computer Use: Windows broker, host and beta packaging (CI/VM only)

Refs #12. Container and hosted-runner evidence only: **no physical Windows computer**, and no gate or slice status above changes.

- In a Linux x86_64 container, 2026-12-30: provider and broker tests, the desktop host's Computer Use and sign-in tests (one test of the local-connection check fails in the container and touches no changed code), the Computer Use UI tests and typecheck, and `cargo clippy` for Linux and, cross-compiled, for `x86_64-pc-windows-gnu`. Nothing for Windows was run there.
- On a hosted `windows-latest` virtual machine, by the pull request's checks: the broker answers `ready`, keeps its install key across a restart, on this computer only, and stops on its hotkey (`computer-use-windows.yml`), the provider's self-test runs, and the access indicator and the consent dialog are drawn, pressed and closed by their tests, the indicator's Stop taking the keyboard focus (`ci.yml`). Read the run of the merged commit for the result.
- **NOT TESTED**: the packaged beta installer, the desktop app driving the broker against a Gateway on Windows, the lock screen, UAC and elevated windows, multiple or scaled displays, a screen saver or inactivity lock during keep-awake, and a person's mouse or keyboard taking over.

## Computer Use: policy rules for agents and applications, and the policy screen (CI/VM only)

Refs #12. 2026-12-30, Linux container: **no physical device**, and no gate or slice status above changes. The Gateway side is nextlevelbuilder/dewee#5541, merged into its `dev` branch afterwards.

- Rust: `cargo test --locked --all-features --no-fail-fast` for the protocol, action-table, broker, host and provider crates, `cargo fmt --check`, and `cargo clippy --all-targets --all-features -D warnings` for Linux and, for the desktop-control and provider crates, cross-compiled for `aarch64-apple-darwin` and `x86_64-pc-windows-gnu`. The Gateway in the relay tests is a fake.
- End to end: [`tests/e2e/computer-use-gateway`](../tests/e2e/computer-use-gateway/README.md), 21 of 21 checks on Xvfb (X11) against a Gateway built from the #5541 branch at 87befc956 (SQLite), including a rule that refuses typing for one agent and keeps an application out of the screen and the window list.
- Client: `pnpm typecheck`, `pnpm test` (all packages), Biome on the changed files; in `apps/desktop/src-tauri` `cargo test --locked --lib` (one test of the local-connection check fails in the container and touches no changed code) and `cargo clippy --locked --all-targets -D warnings`.
- Screen: headless Chrome on the built web app with a fake BFF, at 390, 768, 1024 and 1440 px, light and dark, English and Vietnamese: no horizontal scroll, and the add-rule dialog at 390 and 1024 px.
- After review, on the tree merged with `dev` (virtual screen included): the crate tests, the desktop host's tests and Clippy (the same one test fails in the container), `pnpm typecheck` and `pnpm test`, and the end-to-end harness again, 21 of 21 checks on Xvfb against a Gateway built from #5541 as merged (93715bd99, SQLite). The check that keeps a restricted application's panels and popups out of captures is tested with the fake provider only.
- Not covered: the screen against a real Gateway or control plane, in the desktop WebView, on a phone, or keyboard-only and with a screen reader by hand; macOS, Windows, Wayland and any real desktop.

## Computer Use: virtual screen on Linux (container and CI only)

Refs #19, step (a). Container and hosted-runner evidence only: **no physical Linux computer** and no real desktop session, so the CU-P3 row above does not change.

- In a Linux x86_64 container (Ubuntu 24.04), 2026-12-30: the two `virtual_session` tests (screen, pointer, keyboard, clipboard, key and grant isolation both ways between a broker on one Xvfb and the virtual screen; nothing left after a shutdown, a `SIGKILL` of the keeper and the next start), the device-host tests and Clippy, the desktop host's tests and Clippy (one test of the local-connection check fails in the container and touches no changed code), and the Computer Use UI and desktop tests, typecheck and Biome. The Gateway in all of them is a fake.
- **NOT TESTED**: a real desktop (X11 or Wayland) beside the virtual screen, the native consent prompt, hold and indicator window in the running app, a real Gateway listing both devices, the packaged `.deb`, `.rpm` or AppImage, a distribution other than Ubuntu 24.04, and programs a person would use there (browsers, Snap or Flatpak apps).

## Computer Use: hardening after review (CI/VM only)

Refs #12, #557. 2026-12-31, Linux container and hosted runners: **no physical device**, and no gate or slice status above changes.

- Windows password check: the cause was shown by a probe on the `windows-latest` virtual machine, where the first UI Automation answer for a freshly opened Edge was the pane around the page (`IsPassword` false, no keyboard focus) before the field itself. Fixed in the provider, covered by provider tests with a fake backend, and the Windows self-test passed on the runner after the fix.
- Rust in a container: tests for the desktop-control, Linux provider, Windows provider, broker and host crates, Clippy for them (and, cross-compiled, for `x86_64-pc-windows-gnu`), and in `apps/desktop/src-tauri` the `auth::` and `computer_use::` library tests and Clippy (one test of the local-connection check fails in the container and touches no changed code).
- Virtual screen: the two `virtual_session` tests as root and again as an unprivileged user, which checks that another program of that user cannot read the keeper's or either broker's `/proc` environment.
- Linux app names: unit tests, and one smoke run on a private Xvfb where a rule naming a desktop entry reached an `xterm` window.
- Client: Vitest for the Computer Use screens and the web Worker, typecheck and Biome on the changed files.
- The policy write refusal and the `computer_policy` scope need the Gateway change in nextlevelbuilder/dewee#5559; here they are tested against fakes only.
- **NOT TESTED**: a physical Windows, Linux or macOS computer, the portal session on Wayland after the broker closes its process, an app rule on a real desktop with Snap or Flatpak apps, a stop kept across a real reboot, and the policy screen against a Gateway with the change.

## Computer Use: background element actions, contract and broker core (container only)

Refs #17. 2026-12-31, Linux container: **no physical device**, and no gate or slice status above changes. The Gateway side is nextlevelbuilder/dewee#5560. No platform provider offers a background action, so none of #17's acceptance criteria is met: the person's foreground window, pointer and clipboard have not been sampled around any real action, and stop latency has not been measured.

- Rust: `cargo test --locked --all-features` for the protocol, action-table, broker, host, Linux provider and folder provider crates, and `cargo test --locked -p dewee-device-host`; `cargo fmt --check`; `cargo clippy --all-targets -D warnings` with and without all features on Linux, cross-compiled for `x86_64-pc-windows-gnu`, and for `aarch64-apple-darwin` on the protocol, action-table, broker and macOS provider crates only (the host's TLS dependency does not cross-compile here). Element behaviour is tested with the fake provider and the Gateway in the relay tests is a fake.
- Client: `tsc` and Vitest for the device screens of `packages/app-core`, Biome on the changed files, the consent dialog tests and Clippy in `apps/desktop/src-tauri`.
- Independent review fix, same day: the broker's workspace policy and rules now cover the element actions (they were left out, so a `screen` or `input` ask or deny and every rule had no effect on them), and a waiting command sent again after its cancel no longer runs. Both have tests against the fake Gateway that fail without the fix.
- **NOT TESTED**: the real Gateway end to end, the consent and approval dialogs on screen, and macOS, Windows, X11 or Wayland.

## Computer Use: background element actions on macOS (hosted VM only)

Refs #17. 2026-12-31, a GitHub-hosted `macos-15-intel` runner (macOS 15.8.3, 24H241) with Accessibility and Screen Recording already granted: **no physical Mac**, and no gate or slice status above changes. The fixtures are AppKit windows of the self-test, the person is played by a second fixture application and synthetic keys, and the Gateway is not involved.

- Code at 7852a474, Computer Use VM workflow, macOS job: every step passed. A find on a window behind returned its elements; a press was counted once and a checkbox changed; a text field and a text view held exactly the new values (Vietnamese NFD, emoji, a line break); a secure field was listed without a value and neither set nor pressed; a pop-up button was refused; a replaced element's old id was gone; elements behind a sheet or a modal window were not acted on; while the other application was in front and just after, press and set_value answered busy; 268 characters typed there during element actions all arrived, as in the same typing without the agent.
- The person's frontmost application, focused window, cursor, clipboard change count and window order were sampled every few milliseconds around the element actions: unchanged in 1,396 samples, and the application acted on never became active.
- Stop hotkey during `elements.find` over a window with 1,500 added buttons, 40 trials each, p50 / p95 / max: idle 4.9 / 39.4 / 87.3 ms; 8 CPU burners 6.7 / 138.5 / 268.7 ms. An earlier run of this branch (97924cd0) failed here with 128.3 / 549.1 / 620.9 ms under load, because one element's children were all read before the stop was looked at; the read now ends between two children.
- In the same workflow run the Linux job failed one trial of "stop while dragging (8 CPU burners)" ("the action never started"). This branch changes no Linux code and the job passed on 97924cd0.
- Rust in a Linux container: `cargo test --locked -p dewee-provider-macos --all-features` (64 passed; element behaviour against a fake accessibility tree), `cargo fmt --check`, and Clippy with `-D warnings` on Linux and cross-compiled for `aarch64-apple-darwin`.
- Unit tests only, not shown on macOS: a list or table row reused for other content gets a new id, and an element moved under a secure or modal ancestor is refused.
- Independent review fix, same day: views another process shows inside the application (file panel, share extension, sign-in view) are left out; a web link is pressed only in a known browser; a password field stays one after its text is revealed; the person is asked about again immediately before a change; a search stops reading one element's children when its time is up. Fake accessibility tree tests only (68 provider tests in all); no such view was tried on macOS. The macOS job of the pull request reruns the fixture steps.
- **NOT TESTED**: a physical Mac, Apple silicon, the Gateway and Dewee Desktop's consent and approval dialogs, any application other than the fixtures (no Safari, Chrome or Electron application), a minimised or hidden window or one on another Space, granting Accessibility while the app is running, and per-window queues or concurrent agents.

## Computer Use: background element actions on Windows (CI virtual machine only)

Refs #17. 2026-12-31, hosted `windows-latest` runner (Windows 11 build 26100) and a Linux container: **no physical computer**, and no gate or slice status above changes.

- "Computer Use on Windows" [run 52896255232](https://github.com/nextlevelbuilder/dewee-desktop-app/actions/runs/52896255232) on `bf307d80`, three attempts: 32 self-test steps with 0 failed each time (protected surfaces reported as skipped), and the device broker check passed on the first attempt. The background steps work on a classic Win32 fixture in a second process and on Character Map, behind the fixture window, with the foreground lock timeout set to 0. After each press and new value that is expected to succeed, the foreground window, keyboard focus, pointer and clipboard change count were the same as before; five presses landed while synthetic typing reached the other window in full.
- The UI Automation action patterns take the foreground on classic Win32 controls. In [run 52894849952](https://github.com/nextlevelbuilder/dewee-desktop-app/actions/runs/52894849952) a press through `InvokePattern` brought the fixture forward; probes in [run 52895297202](https://github.com/nextlevelbuilder/dewee-desktop-app/actions/runs/52895297202) (lock timeout 0) saw it for `Invoke`, `Toggle`, `Select` and `SetValue`, and in [run 52895864554](https://github.com/nextlevelbuilder/dewee-desktop-app/actions/runs/52895864554) for `Invoke`, `Toggle` and `SetValue` with the runner's own lock timeout (2147483647 ms). The provider therefore acts with the controls' messages and only reads with UI Automation. The P0 fixture was created with `WS_EX_NOACTIVATE` (its report says so), which is the likely reason P0 saw no foreground change; that was not tested.
- The earlier self-test failures were its own: it read a field while typed input was still queued, and it typed into a browser page before the browser had described it (refused `secure_input`, correctly).
- Linux container: the Windows provider's 61 tests with a fake backend, and Clippy on Linux and cross-compiled for `x86_64-pc-windows-gnu`.
- Independent review fix, same day: a field that masks its text without the password style is now reported as a password field (it was never read or set, but was listed as settable), and a press or a radio group change sends nothing to a window of another process. The first has a fake-backend test (62 tests in all); the process rule is compiled and linted for Windows but has no test of its own.
- **NOT TESTED**: a physical Windows computer or a person really typing, third-party applications beyond Character Map, stop latency for #17's 250 ms target, elevated windows, the lock screen, UAC, an elevated broker, scaling other than 100% and several monitors, and the path from a real Gateway to these actions.

## Computer Use: what an element approval shows, and why a computer lacks background actions (container only)

Refs #17. 2026-12-31, Linux container: **no physical device**, and no gate or slice status above changes.

- The broker reads the element's role and name when an approval request arrives and the native prompt shows them; the Devices screen says why a computer offers no background action. No platform provider offers a background action yet, so both are exercised with the fake provider and fixture rows only.
- Rust: `cargo test --locked -p dewee-desktop-control -p dewee-device-host`, the `computer_use` tests of `apps/desktop/src-tauri`, Clippy with `-D warnings` for both, `cargo fmt`.
- Client: Vitest for the sharing and Computer Use features of `packages/app-core`, `tsc` and Biome.
- The Devices screen needs the Gateway and control plane to send `background_actions` and `background_reason`; here they are fixtures.
- **NOT TESTED**: the prompt on a real screen in any OS, the Devices screen in the desktop WebView or a browser, at the reference widths, keyboard-only or with a screen reader, and a real Gateway.

## Computer Use: background element actions on Linux over AT-SPI (CI/VM and container only)

Refs #17. 2026-12-31, hosted Linux VM and Linux container: **no physical device**, and no gate or slice status above changes. #17's acceptance criteria are not met: nothing was sampled on a person's computer, on Wayland, or on macOS and Windows.

- `dewee-provider-linux` offers `elements.find`, `read`, `press` and `set_value`. The rules (handles, modal dialogs, password fields, person in the application, stop) are tested over an in-memory accessibility bus on every OS.
- Self-test with `DEWEE_SELFTEST_ELEMENTS=1`, container: GTK 3.24 under Xvfb and openbox with a session bus, and again with an environment built from nothing as the virtual screen's. Focus, active window, pointer and clipboard owner were unchanged around every action, all keys typed into another window arrived, and stop during a long read returned within 250 ms at the 95th percentile, idle and under CPU load. The pull request's "Computer Use VM" run is the CI evidence.
- Independent review fix, same day: a link is pressed only as a web address in a known browser's page; nothing inside a password field is read or listed, also once revealed; a combo box's arrow button, portal permission dialogs and the sandbox bus proxy are left alone; the person is asked about again immediately before a change; describing found elements is bounded in time. Tests over the in-memory bus (161 passed); the element self-test (25 steps) and the X11 parity self-test (43 steps, 8 trials) passed again in the container. The stop trial now waits 45 s for an action to start, longer than the provider's 30 s wait for the window manager.
- **NOT TESTED**: a physical computer, Wayland (the CI runner has no portal session), the virtual screen as the keeper starts it, Qt, Chromium, Electron and Flatpak programs, and the real Gateway end to end.

## Computer Use: second review of the element-action review fixes (container only)

Refs #17. 2026-12-31, Linux container: **no physical device**, and no gate or slice status above changes.

- Stop: on macOS and Linux, a stop that landed while the provider asked again whether the person was in the application did not keep the element from being pressed or set. The stop is now the last question.
- Linux: a GTK 3 link button is a push button by role and a hyperlink by interface, so `press` was offered on it in any application and would have opened the person's browser. It is now held to the link rule, also when asking it where it leads gets no answer.
- Windows: a password field whose text was revealed became readable. A field seen as a password field now stays one, as on macOS and Linux.
- Each was reproduced by a failing test first. Ran: the tests of `dewee-provider-linux`, `dewee-provider-macos`, `dewee-provider-windows`, `dewee-desktop-control` and `dewee-device-host`; Clippy with `-D warnings` for the three providers, also for `aarch64-apple-darwin` (macOS) and `x86_64-pc-windows-gnu` (Windows); the Linux element self-test (25 steps, GTK 3 under Xvfb and openbox, with a link button).
- **NOT TESTED**: a physical computer, Wayland, real browsers, and the Windows and macOS changes on their own systems (CI covers those).

## Computer Use: background-mode follow-ups from review (Linux container only)

Refs #564, #17. 2026-12-31, Linux container: **no physical device**, and no gate or slice status above changes.

- A second element approval that arrives while a prompt is open now waits, and is shown after the first is answered and its approved command has run. Tested with the fake provider through the relay; the macOS system alert that caused it is modelled by the fake, not observed.
- A Linux computer without a reachable accessibility bus declares `permission_missing`, and the Devices screen names the accessibility service on Linux. Fake accessibility bus and Vitest.
- A change in background support is declared again on the attached socket and after the next attach, tested with the fake provider. That macOS reports a newly granted Accessibility permission to the running broker is **NOT TESTED**.
- "Linux X11 parity and stop latency": in the three failed runs looked at, "stop while dragging (8 CPU burners)" used a 10 s start limit, shorter than the provider's 30 s wait for a busy window manager; the 45 s limit merged in #563 addresses it. "typing into a window that answers no ping" typed nothing 0.6 s after the step began; forcing the window manager to lag (100 and 300 key map changes before the focus change) reproduced that, with `target_unavailable`, because the self-test waited a fixed 300 ms for the focus. It now waits until the window has the focus. With the same forced lag the self-test then passed all 43 steps (1 stop trial each). The CI log of the failed run did not record the refusal, so that it was this one is inferred; the step now prints it.
- The gateway end-to-end harness now stops Computer Use before it writes the workspace policy and resumes afterwards: the Gateway image it pulls began to refuse such a write (409) while an agent can act on the writer's computer (dewee #5559), which failed "the workspace policy is checked again on the device" whatever the desktop change. CI runs it against that image; it was not run locally (no Docker here).
- "macOS parity and stop latency" failed twice on this change's CI. Once "stop while typing ASCII (idle)" reported that the lane stopped without the hotkey: the self-test's hotkey callback stopped the lane before it locked the time, so the trial could read no time. All self-test callbacks now lock the time first. Once "stop while searching elements (8 CPU burners)" was over the 250 ms budget (p95 373 ms; 92 to 176 ms in five other runs read, 171 ms on the rerun), on a runner whose other stop times were also higher. That budget and the provider were not changed.
- **NOT TESTED**: a physical computer, a real Gateway, and the prompts on a real screen.

## Computer Use: what a macOS stop waits for (CI/VM and Linux container only)

Refs #567. 2026-12-31: **no physical device**, and no gate or slice status above changes. The 250 ms stop budget is unchanged.

- The macOS self-test records when each call into the OS ran and reports, per stop scenario, the call each stop found running, how long it took, what started after the stop and the time in no call.
- The macOS provider copies an element's children 50 at a time and checks for a stop between the calls; a list whose length changes meanwhile is treated as possibly behind a sheet. A search ends after the children are read, without describing that element. The focused-window and hit-test queries are not started once a stop has landed, and no other query follows one that the stop landed in.
- The first self-test with call times showed a drag step posted 100.9 ms after the hotkey, with the lane stopped within 5.8 ms: the stop had landed while the drag looked for a permission prompt. The shared drag order, used on macOS, Linux and Windows, now checks for a stop again after that look, and never moves back after a stop. Reproduced first by a failing test.
- The broker still reports `stopped` only after the running command returns ([why](../docs/COMPUTER-USE.md#broker-ipc-pause-stop-one-grant-takeover-certificate-pins)).
- Tests over the in-memory backend and accessibility tree (74 passed); Clippy with `-D warnings` for `dewee-provider-macos` with its self-test for `aarch64-apple-darwin` and `x86_64-apple-darwin`, checked from Linux; `dewee-device-host` tests. The pull request's "Computer Use VM" run is the macOS evidence.
- **NOT TESTED**: a physical Mac.

## Computer Use: security review of the provider foreground paths (container only)

Refs #18. 2026-12-31, Linux container: **no physical device**, and no gate or slice status above changes.

- macOS: the lock screen, permission prompts and secure input were asked about once, before an action. They are now asked about again while it runs, and typing waits 150 ms after a Tab or Return so secure input can come on for the field the key moved to.
- Linux: a screen that locked during an action was not noticed, so later input of that action could reach the lock screen (on Wayland, a long text into its password field). The lock is now asked about before every input event and between drag steps. macOS: a drag now asks about the lock screen too.
- Linux (X11) and Windows: a drag under an app or window target now checks its whole path before the button goes down, as macOS did.
- Element actions: macOS asks about the lock screen and prompts again immediately before a change; Windows now asks about them, the person and a stop again there. One Windows test fixture now places the person's pointer away from the application, as an unknown pointer counts as over it.
- Each was reproduced by a failing test on the fake backends first. Ran: the tests of `dewee-provider-linux`, `dewee-provider-macos`, `dewee-provider-windows` and `dewee-provider-shared`; Clippy with `-D warnings` for the four, and for `aarch64-apple-darwin` and `x86_64-pc-windows-gnu`.
- **NOT TESTED**: a physical computer, the macOS and Windows changes on their own systems (CI covers what it covers), and how long a real macOS program takes to turn secure input on.

## Computer Use: revoke under load, web page dialogs, VM steps (CI/VM and Linux container only)

Refs #17, #18. 2026-12-31: **no physical device**, and no gate or slice status above changes. The 250 ms budget is unchanged.

- Fixed: a grant revoke, lease fence or new policy epoch from the Gateway took effect only once the running command had finished, so a long typed text went on after a revoke. It now ends the running action between two input events. Reproduced by failing tests first.
- Revoke to "command returned, held input released", through the broker's own loop and relay with a Gateway played on the loopback, 40 trials a step, Linux container (4 cores, Xvfb, openbox, picom), p95: idle 4.3 to 25.9 ms across typing ASCII and Vietnamese, dragging, a stop of one grant on the device and a lease fence; with 8 CPU burners 12.2 to 85.2 ms (maximum of any trial 97.2 ms). On the hosted macOS VM (run 52970712428, Intel, 4 cores, 40 trials a step), p95: idle 7.5 to 29.2 ms (maximum 74.8 ms), with 8 CPU burners 87.6 to 133.6 ms (maximum 156.6 ms). On the hosted Linux VM of the same run: idle at most 7.9 ms, with 8 CPU burners at most 33.7 ms (maximum 39.3 ms).
- Fixed: on Linux a modal dialog inside a wrapper that is not shown was not seen, and on macOS a dialog inside a wrapper blocked only what shared its parent; in both a button behind a web page's dialog could be pressed. A page that is loading or cannot be read in full now offers nothing to act on. Failing tests first; on Linux also with a real Chromium-based browser in the container, where the wrapper case failed without the fix.
- Found by the first hosted Mac run and fixed: Chrome on macOS answers `AXModal` false for a dialog the page marks modal, so trusting that answer let a button behind it be pressed. Every dialog on a page now counts as modal. Safari says nothing, and was already refused behind all three kinds of dialog.
- Seen on the hosted Mac and left as it is: in Safari a new value for a web text field was not seen to have replaced the old one and was answered `outcome_unknown`; in Chrome on macOS it was set and read back. Chrome on Linux offers no way to set a web field's text.
- VM steps added: region captures (compared with the whole picture and clicked through) on both, two monitors on X11, takeover on macOS, and the same web page in Chrome and Safari on macOS and in Chrome on Linux.
- **NOT TESTED**: a physical computer, a real Gateway, takeover on X11 by a real input device (the hosted X server offers only XTest, which the watch ignores by design), Firefox, Electron applications, and real HiDPI or multiple physical monitors.

## Computer Use: status on Devices, ending one grant, and more of the gateway end-to-end run (container only)

Refs #12, #17. 2026-12-31, Linux container: **no physical device**, and no gate or slice status above changes.

- Devices says what an online computer is doing and what waits there, and the stop bar ends one grant. Ran: Vitest for the sharing, Devices and Computer Use features and the desktop host adapter, `pnpm typecheck`, Biome, and in `apps/desktop/src-tauri` the `computer_use` library tests and `cargo clippy --all-targets -- -D warnings`. The broker and server in those tests are fakes.
- [`tests/e2e/computer-use-gateway`](../tests/e2e/computer-use-gateway/README.md) gained a picked folder, writes that wait for approval, ending one grant, element actions on a GTK window and a virtual screen. 26 of 26 checks passed on Xvfb (X11) against a Gateway built from the change that adds the waiting counts (nextlevelbuilder/dewee#5573). Against the published image, see the workflow run.
- **NOT TESTED**: a physical computer, the desktop app's own windows, Wayland, macOS, Windows, staging, and Qt, Chromium or Electron programs. The run ends one grant over the broker's IPC only; revoking it on the server is covered by the host's tests.

## Computer Use: Windows stop and revoke latency, input steps and kill path (CI virtual machine only)

Refs #18, #17. 2026-12-31, `windows-latest` runner, 4 logical processors, debug build: **no physical device**, and no gate or slice status above changes. Workflow "Computer Use on Windows", pull request #570. 40 trials a case; under load 8 processes spin.

Stop, from the hotkey (or the app's stop) to the lane stopped and the action returned with nothing held, p50 / p95 / max in ms:

| Action under way | idle | loaded |
|---|---|---|
| typing ASCII, hotkey | 21.2 / 51.1 / 53.0 | 73.8 / 135.8 / 141.3 |
| typing Vietnamese NFD, hotkey | 22.8 / 40.0 / 51.5 | 69.6 / 150.2 / 165.9 |
| dragging, hotkey | 5.3 / 7.6 / 9.0 | 6.4 / 9.1 / 42.7 |
| typing ASCII, stop from the app | 29.1 / 52.3 / 54.6 | 69.4 / 136.4 / 138.2 |

Revoke while typing, through the broker's loop and relay with a stand-in Gateway, p50 / p95 / max in ms:

| Revoke | to last text sent | to command returned | to answer at the Gateway |
|---|---|---|---|
| Gateway, idle | 20.0 / 44.1 / 45.7 | 27.0 / 50.9 / 52.6 | 40.0 / 70.0 / 74.5 |
| stop of the grant in the app, idle | 22.5 / 44.7 / 45.2 | 29.6 / 51.1 / 51.8 | 46.8 / 70.1 / 75.6 |
| Gateway, loaded | 76.0 / 131.5 / 166.4 | 82.7 / 138.4 / 172.8 | 118.8 / 203.9 / 304.1 |
| stop of the grant in the app, loaded | 77.1 / 123.1 / 131.0 | 84.1 / 130.5 / 137.5 | 117.3 / 216.9 / 233.6 |

- The 250 ms limit applies to the stop column and to "last text sent" and "command returned". The answer at the Gateway is not held to it: its p95 was 208 to 269 ms in earlier loaded runs of the same job, and the test relay looks for queued messages every 10 ms while the broker in the app does so every 100 ms.
- A revoke from the Gateway used to wait behind the running command. The relay now interrupts it; the relay test fails without that.
- Self-test: 40 steps passed, among them CJK typing, right, middle and double click, pointer move, and the release of a held key and button after the process was killed, directly and through a job (2 to 19 ms after the kill). The real broker binary starts its guard, which ends after a shutdown and after a kill.
- **NOT TESTED**: a physical computer, a real Gateway, the installed app's job around its broker, the guard with a real person's input held, lock screen, UAC and elevated windows.

## Computer Use: leftovers from the revoke, web dialog and Windows reviews (container only)

Run in a Linux container (4 logical processors). The X server runs are on Xvfb with openbox; the macOS and Windows changes are compiled and linted there, and macOS logic is tested over its fake backend. Hosted virtual machine results come from the CI of the change itself.

- A grant that expires, or the server switching Computer Use off (heard at the refused re-attach), ends the running command; a socket that only drops leaves it running. A press or new value interrupted before it acts answers the reason. Relay and broker tests; each fails with its part removed.
- Linux revoke self-test with the answer at the stand-in Gateway held to 250 ms (15 trials a case, 8 busy processes when loaded): answer p95 16 to 24 ms idle and 22 to 60 ms loaded. With the faster look for queued messages switched off (8 trials a case), the same run gave p95 88 to 121 ms. The stand-in Gateway now sends without Nagle's algorithm, as the Gateway does; with it, a revoke behind its cancel waited about 40 ms for an acknowledgement.
- Asking whether another program holds the keyboard or pointer took the person's input: an X server test sends 500 keys and 500 clicks while the question is asked, and got 253 of each with the old grab and all of them with the synchronous one. This is what the "the person kept typing" step lost: it failed 2 times in the loaded local runs before the change and passed 4 loaded runs after it.
- Linux element self-test, the Linux self-test with and without a window and compositing manager, and the parity self-test (52 steps) passed.
- The macOS `keyboard.type under load` failure (one run of three answered `outcome_unknown`) is **not explained**: it needs a Mac. The self-test now prints what the checks before each event were told when typing fails.
- Hosted virtual machines, on the change's own CI (8 busy processes or CPU burners when loaded; 40 trials a case), revoke to the answer at the stand-in Gateway, p95 against the 250 ms limit: Linux 7 to 13 ms idle and 14 to 41 ms loaded; macOS 8 to 36 ms idle and 61 to 147 ms loaded; Windows 71 to 76 ms idle and 181 to 237 ms loaded (largest sample 253 ms). The Windows loaded case has the least room.
- **NOT TESTED**: a physical computer, a real Gateway, a guard process that stopped reading on Windows (the telling thread is tested over a writer that blocks).

## Computer Use: a picture of one window under a background grant (CI/VM and Linux container only)

Refs #17. 2026-12-31: **no physical computer**, and no gate or slice status above changes. `elements.capture` on macOS 14.2+, Windows and Linux X11; not built on Wayland. The contract fixtures are copied from the Gateway change that adds the action, which is not merged yet.

- Linux x86_64 container, Xvfb and openbox: the window-picture gate (`DEWEE_SELFTEST_PICTURE=1`, `selftest-linux`) passed 13 of 13 steps without a compositor and 12 of 12 with picom (`--backend xrender`). Another process's orange window over the target filled 108000 of 108000 screen pixels and none of the picture; half covered, partly off the screen, a window that never repaints (refused without a compositor, no secret pixel with picom), another program's window inside it (black), another application (refused), minimised (refused), a grant without pictures (`action_not_granted`), and focus, active window, pointer and clipboard unchanged.
- Negative controls in the same container, by temporary edits that were not committed: without the paint-over and the blanking of foreign windows the "another program's window inside it" step failed (10800 secret pixels); without the paint-over alone the step with a window that never repaints failed.
- The element self-test still passed there, 25 of 25 (web page steps not run: no browser).
- Same container, end to end on SQLite: a Gateway built from the change that adds the action (4ecad74c), the real broker binary and a scripted model passed 27 of 27 checks, among them a picture of a GTK window covered by another program's window (none of the covering colour) asked for under its own consent. The same check failed with the broker's Linux wrapper made to refuse the picture, as a first version of this change did: the self-tests use the providers directly and did not see it.
- CI on the pull request (first run, commit 666f5d86): the Windows self-test passed its picture steps on `windows-latest` (44 steps, 0 failed) and the X11 picture gate passed on Ubuntu 24.04 (13 and 12 steps, 0 failed). The macOS gate failed: the self-test's own backend wrapper did not pass the picture calls on. On commit fb3137a1 all 29 checks passed, the macOS gate on a hosted Intel `macos-15` runner (15.8.3, both permissions pre-granted) among them: a covered window pictured with none of the covering colour, the person's window and a minimised one refused (80 steps, 0 failed). macOS 14.2 itself, the missing-permission refusal and a Mac a person uses were not run.
- Windows and macOS in the Linux container: cross type-check and fake backends only.
- **NOT TESTED**: a physical computer, a real desktop environment, the virtual screen, Wayland (nothing to test), a released Gateway with this action, inline system views of other processes on macOS, content another process composes into a window on Windows.

## Computer Use: element lanes on macOS and Windows (CI virtual machines only)

PR #581, hosted runners (`macos-15-intel`, `windows-latest`), `DEWEE_SELFTEST_LANES=1`: the broker's own loop and relay over the real provider with a stand-in Gateway, 40 stop trials. **Windows offers two lanes; macOS offers none.**

Stop hotkey to both lanes answered, p50 / p95 / max in ms, limit p95 250 ms:

| Head | macOS | Windows |
|---|---|---|
| `f7405be4` (run 53065899716) | 51.9 / 228.2 / 238.2, passed | 60.4 / 73.5 / 95.3, passed |
| `e148403e` | 72.9 / 277.6 / 333.3, **failed** | 39.3 / 64.2 / 83.3, passed |
| `45ef372e` | 53.1 / 254.2 / 562.6, **failed** | 38.8 / 65.8 / 68.5, passed |
| `9b4a7f09` | not run | 38.8 / 72.9 / 132.8, passed |
| `e87b4ecb` (with `dev` after the window picture change) | not run | 56.1 / 141.9 / 220.6, passed |

- The other checks passed on both in every run: B acted on while A's main thread hung, reads of two applications overlapped (Windows 3603 ms at once against 3478 and 3455 ms alone; macOS 753 ms against 636 and 647 ms), one application's commands in order, the person's typing, focus, pointer and clipboard unchanged, and, from `45ef372e`, a queued write refused once a modal dialog opened over its window.
- Between `e148403e` and `45ef372e` a macOS application is looked up by its bundle id instead of listing every running application twice. That took the slowest such lookup from 295 ms to 28 ms and the single-lane element stop p95 from 80.9 to 16.5 ms idle and 156.7 to 100.8 ms loaded, but the stop with two lanes still missed the limit. In that run no provider call in the stop step explains the tail; where the time goes is **not known**.
- The Linux X11 stop check **failed** in two of the first three runs of this change (`f7405be4`, `45ef372e`; passed on `e148403e`, and on `9b4a7f09` and `e87b4ecb` after them): a grant asked for right after a resume was refused as `stopped`. The stop step and the Linux product code are the same as on `dev`, and about 900 trials in the Linux container did not reproduce it. The cause is **not proven**. The run now resumes only once the hotkey's work has returned, accepts only a state written after the resume, and says how often the hotkey fired if it happens again. One thing seen while looking: the lanes see a stop before it is written to the journal, and the broker is told of it only after that write. Since then the broker is told first and the write comes last, tested in the Linux container with a journal whose append is held (`the_broker_hears_of_a_stop_before_the_stop_is_written`); the order before the change fails that test. This does not show it caused the failure above.
- On `e87b4ecb` the macOS parity job, which has no lanes in it, **failed** 1 of 80 steps: stop while typing Vietnamese NFD with 8 CPU burners, p95 261.9 ms against 250, the slowest trials waiting on the `keyboard_focus` question to the front application. A re-run of the job on the same commit passed 80 of 80 (that step p95 87.7 ms). This change does not touch that path, and the same question had taken 386.5 ms at worst in a run without these changes (run 53055203894). The limit is unchanged.
- **NOT TESTED**: a physical computer, a real Gateway.

## Computer Use: intermittent stop, typing and background-read failures (CI/VM and Linux container only)

Refs #580. 2027-01-01: **no physical computer**, and no gate or slice status above changes. No limit was raised and no check loosened.

- macOS typing stop over 250 ms (run 53083888313, p95 261.9 ms with 8 CPU burners): the slowest trials were waiting on the keyboard-focus question, 279.9 ms in all and 263.0 ms after the stop. This is a product defect: nothing bounded how long a stop waited for it. A stop now leaves the question behind and the action ends with nothing more sent. Tested over the fake backend and type-checked for `aarch64-apple-darwin` in a Linux container; the thread that asks is tested on Linux. **Not measured on macOS before this change's own CI run.**
- macOS `keyboard.type under load` answering `outcome_unknown` (run 52977684477, one occurrence seen): **not explained**. A typing cut short now says why (stopped, person acted and the input it went by, focus elsewhere or unanswered, refused, or a failed post), and the parity harness prints it with the input watch's counts.
- Windows `background elements.find` reporting a changed desktop around the read (run 53043557186, first attempt): **cause not proven**. The sample before was taken as soon as the focus request returned, and the window hands the keyboard to its text field only when its own thread gets to it. The run now waits for the desktop to rest on the person's window and a control in it before each such sample, still requires the sample afterwards to equal it, and names the windows when it does not.
- Windows revoke to the answer at the stand-in Gateway, loaded p95 up to 249.2 ms against 250: **cause found**. The relay noticed a queued answer only when its socket read timed out. On `windows-latest` (run 53096866303) a 5 ms read time-out took 26.0 / 40.7 / 42.0 ms (p50 / p95 / max) idle and 123.1 / 134.4 / 138.9 ms with 8 busy processes, and the host being told to the Gateway having the answer took p95 98 ms under load (run 53093553948), while the test itself looked again within 2.1 ms. The relay now waits on the socket and on a waker the broker rings. In the Linux container a test with a 4 s read wait answers at once with the change and after 4.1 s without it. With the change, on `windows-latest` (runs 53099557704 and 53102793255) the host being told to the Gateway having the answer took p95 2.9 to 3.9 ms idle and 3.2 to 35.3 ms under load, and revoke to the answer under load p95 127.1 to 153.0 ms, against 248.4 and 206.6 ms before.
- Windows `browser password field after Tab` **failed** once (run 53096866303, one of 29 logs read, on `dev` code this change does not touch): all of both typed texts after the Tab reached the password field and both commands reported success. This is a password-safety failure and its cause is **not proven**. The step now also reports what the provider is told of the focused field afterwards.
- One `crates (windows-latest)` run with the relay change **failed** one of 78 tests, `stop_takeover_and_resume_are_reported_as_the_control_state`: the relay dropped its socket as unanswered after 1.5 s (run 53102793229). An earlier run with the same relay code passed, and 60 repeats in the Linux container passed. Review of the relay change then found that it judged the Gateway silent right after its wait, before reading: a thread held up there for more than three heartbeats dropped the socket with the Gateway's answers waiting in it, which a timed read had not done. It now judges only when a read has just found nothing. A Linux test that holds the thread in its wait fails with the earlier order and passes with this one. That the run's failure was this is **not proven**: a stand-in Gateway held up for 1.5 s gives the same messages. The relay now says how long it had heard nothing and the longest it went without reading.
- Windows lane stop: one of 40 trials in run 53099557704 took 343 ms, 330 ms of it before the hotkey's journal write returned; p95 was 105.5 ms.
- macOS with two element lanes, measured twice by a temporary CI step (`macos-15-intel`): it **stays at one**. Run 53099557579: both answered p50 / p95 / max 57.6 / 268.8 / 276.2 ms, the broker told the app at p95 28.5 ms, and the slowest trials were still asking which application owns a window, once per element found, as their answers left. Each window is now asked about once. Run 53102793244, with that: 42.4 / 269.9 / 1089.4 ms; no such call among the slowest, which waited on single slow calls: listing an application's processes (545 ms on the broker's own thread, 366 ms on a lane) and Accessibility reads, with the broker telling the app at p95 219.7 ms. The journal is not the cause (one synced append 3.8 to 7.3 ms at p95). A stop cannot end a call already made, so this is **not provably fixable** here.
- The same run's one-lane element search stop under 8 CPU burners **failed**: p95 310.6 ms against 250. The slowest waited 263.5 ms after the stop for the application's process id and then 401.6 ms for its process list, asked for straight after. A search now looks the application up once. In the run with that (53106546091, `6b08198c`) the same step ran at p50 / p95 / max 4.7 / 109.7 / 131.1 ms, the one-lane parity run passed 80 of 80, and on Windows revoke to the answer under load was p95 146.8 and 151.9 ms. One passing run does not show the miss cannot recur: a single Accessibility call in flight still holds the stop.
- **NOT TESTED**: a physical computer, a real Gateway.

## Computer Use: text waits for the focus to be established (Linux container only)

Refs #583. 2027-01-01: **no physical computer**, and no gate or slice status above changes.

- Deterministic tests over the fake backends reproduce a late focus report and failed before the change: Windows, a report that stays on the old field past the 1 s wait after a Tab, after a click, and a move the program makes while text is typed (3 tests); macOS, secure input coming on after a click, a key, typed text, and while text is typed (2 tests).
- From the review: a click releases an earlier hold only once the focus is seen to move; what cannot be told at the point clicked holds text for 5 s; a click's target is asked about on a thread a stop can leave behind, with nothing pressed meanwhile (deterministic tests over the fake backend).
- The one hosted-runner failure that prompted this (`browser password field after Tab`, run 53096866303) was not reproduced, and what UI Automation answered with during it is **not known**. The provider went on typing when it had not seen a Tab move the focus; it now does not.
- Linux (X11 and Wayland) does not check typed keys for password fields, before or after this change.
- **NOT TESTED**: a physical computer, a real Gateway.

## #212 shared composer, local media and #214 L0 (partial)

Base dev 61fcc15. Linux Chromium 154 with synthetic microphone, English component harness, 390/768/1024/1440 px. Recorded WebM, stopped, played, confirmed and detached at all widths. Ogg and WebM play/seek, video PiP and Escape cleanup at 390px. Local Worker with real response headers passed capture, mute and resume. The L0 loopback probe then failed with no ICE candidate. No provider, external media or real calls. Physical audio devices, signed desktop WebViews, Safari and authenticated staging remain unverified.

- app-core `vitest run voice-note attachments.test composer-references room.test media-preview sent-files sent-image-preview composer-format composer-paste` passed 265. Includes a verified fixture composer upload, explicit Send and sign-out during recording.
- web-worker `vitest run handler.test chat-media.test chat-file.test` passed 732. TypeScript passed in app-core, desktop, web and web-worker. Both Vite builds, service worker and no-test-catalog checks, staging Worker dry run, Tauri config schema and plist parsing passed.
- No release gate change. See docs/MULTIMODAL-LIVE-WORKSPACE.md for boundaries and the L0 probe.

## #212 / #214 personal voice, default off

Linux, Chromium 154, synthetic mic. A temporary loopback LiveKit server and two SDK clients connected, transferred audio and deleted the room on departure. The first Python harness exited abnormally after delivery. Closing both SDK audio streams before disconnecting fixed the rerun. Chromium then exercised the actual joinLive client against that local server with a test grant and a simulated agent participant, reached listening, delivered frames to the worker's Microphone handler, muted and ended. The local fixture substituted the grant transport and the agent response. It did not use Cloud, Gemini or production credentials.

Scoped Vitest runs included core live.test, live-voice.test, bff-web.test, handler.test and desktop-session.test. TypeScript, both renderer builds, service worker, test catalog exclusion and Linux cargo check --tests --locked passed. Independent QA, exact revisions and deployment status are tracked on the PR. Physical devices, provider output, latency, billing and signed-in staging remain open. No live release claim.

## Computer Use on Linux: nothing typed into a password field (Linux container, virtual X display)

Refs #583. 2027-01-01: **no physical computer**, and no gate or slice status above changes.

- Before the change the Linux provider checked only element actions: 15 of the first 17 new deterministic tests over an in-memory accessibility bus failed (the two that passed are the programs that must still be typed into), and they pass with it.
- On a virtual X display (Xvfb, openbox, a session bus with AT-SPI2) in the container, `DEWEE_SELFTEST_PASSWORD=1` drove real GTK 3 windows and a Chrome page: a focused password field got no text, key or paste; a Tab within a text stopped at it; a click and a middle click on it were held; a program that stopped answering was refused; one that publishes nothing was typed into, its password field included (the documented limit).
- The hold rules the Windows provider gained in review are carried over, each with a test that failed first (5 tests): a click releases a hold only once the focus is seen to move; what cannot be told at the point clicked holds text for 5 s; nothing is held down while a click's target is asked about.
- GTK 4 (4.14) was probed by hand on the same display: its password entry was refused; a plain entry set to hide its text was typed into, as it is not marked. Over AT-SPI such an entry has the role, states and attributes of a visible one, and its text reads back unmasked.\n- After review, only Tab and Escape are pressed into a password field (Backspace, Delete, the arrows, select all, copy and cut are refused), and a middle click is refused on Wayland; both are covered by deterministic tests that failed first.
- The decision that a program publishing no accessibility tree is typed into is recorded on #583; the owner may tighten it.
- **NOT TESTED**: a physical computer, a real Gateway, a Wayland compositor, Qt, Firefox, Electron, LibreOffice, Flatpak or Snap applications.

## Computer Use: ordinary typing refused on a loaded Windows (CI virtual machines only)

Refs #580. 2027-01-01: **no physical computer**, and no gate or slice status above changes.

- Cause: the wait for a focus move ended in `secure_input` when its asks and pauses ran past 1.05 s, though the element had never changed. Traced on `windows-latest` with 8 busy processes: one refusal in 1,800 trials, the element reported the same before and after and taking no password (run 53139661839).
- A/B on `windows-latest` (run 53154839348, six jobs each), typing two letters after bringing the window forward, under a harsher load made for this run (12 high priority processes busy for part of the time, so the test is woken late): before the fix 482 of 4,659 typings refused (479 `focus_never_rested`, 3 for lack of an answer), with the fix 0 of 4,846. The load and the loop are not in the tree.
- The same runs had `windows.focus` answered `busy` in both variants under that load, before any typing was tried. Those are not counted above, and their cause is **not proven**.

## Computer Use: typing after a background element action (container tests only)

2027-01-01: **no physical computer**, no virtual machine run of the new behaviour, and no gate or slice status above changes.

- Cause, from the source: on Windows and Linux `elements.press` and `elements.set_value` recorded no possible focus move, and element lanes are providers of their own, so the provider that types knew nothing of them. macOS gave them no pause, unlike other input that can move the focus.
- Before the change, 4 new tests on Windows and 4 on Linux (in-memory backends and accessibility bus) typed into a password field reported late, or did not wait; 1 on macOS passed preflight before secure input came on. All pass with it.
- Windows also kept a UI Automation client that failed to be created, per thread, for as long as the broker ran. The test of the create-once seam failed with that behaviour and passes without it. That `CoCreateInstance` fails and later succeeds on a real Windows was **not reproduced**.

