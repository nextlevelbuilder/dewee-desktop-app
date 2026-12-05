# Spike: lane-4 egress isolation in a second WebView2 environment (#158)

Date: 2026-12-02 (Asia/Saigon). Windows 11, WebView2 Runtime 158.0.4370.45, Tauri 2.13.0 and wry 0.58.2 (pinned as in `apps/desktop/src-tauri/Cargo.lock`), Node 24.11.0. Spike code: `spikes/lane4-egress/`, a standalone test app that is never shipped and does not touch `apps/desktop`. `spikes/` is outside every CI path filter and the pnpm workspace, so changes here trigger no CI job; the checks below were run by hand.

## Outcome

- **Recommended shape: separate window.** Under the recommended configuration below, both shapes closed every tested channel and kept the main window and the bridge working. The child webview fails the decision's other two conditions:
  - `unstable` cannot be confined to one crate path. Cargo unifies features per build, and `tauri/unstable` turns on `tauri-runtime-wry/unstable`, which changes how *every* window's content webview is built (`WebviewKind::WindowChild` with auto-resize bounds instead of `WindowContent`, `tauri-runtime-wry-2.13.0/src/lib.rs:4800-4826, 5240-5256`). So it changes the main window too.
  - Lane-4 view cannot call Tauri commands: **FAIL** for the child shape as tested. The child shape was not recommended; see the coordinator's decision on #158.
- **Recommended lane-4 environment** (`full` below): its own `data_directory`, and `additional_browser_args` containing wry's default `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`, `--proxy-server=http://127.0.0.1:<host proxy port>`, `--proxy-bypass-list=<-loopback>` and `--webrtc-ip-handling-policy=disable_non_proxied_udp`. The host proxy denies by default, allows only the declared `host:port` pairs and never resolves a denied name. Egress is enforced by the proxy; the lane-4 navigation policy is a UX rule, not an egress control.
- **Three corrections to the decision's wording**, each shown by the matrix:
  1. WebView2 ignores `--force-webrtc-ip-handling-policy=...` (STUN still sent). It honours the unprefixed `--webrtc-ip-handling-policy=disable_non_proxied_udp`. Neither switch is on Microsoft's documented WebView2 flag list, so the escape test must pin this behaviour on every runtime update.
  2. Tauri `proxy_url` is dropped whenever `additional_browser_args` is set. wry adds `--proxy-server` only in its default-arguments branch (`wry-0.58.2/src/webview2/mod.rs:343-371`), and the browser command line had no proxy. Put `--proxy-server` in the arguments yourself.
  3. `--proxy-bypass-list=<-loopback>` is required. Without it, Chromium sends loopback targets direct, and every channel reached the loopback sinks.
- **Does the proxy flag affect non-HTTP traffic? Yes for TCP, no for UDP.** With the proxy alone, TURN over TCP went through the proxy as `CONNECT` and was denied; preconnect and the WebSocket handshake went through it too; STUN over UDP still went direct. The WebRTC switch is what stops STUN. Other UDP paths were not tested (Limitations).

## What ran

Each run launches the spike app with a fresh temporary profile: a main window (the control: no proxy, no flags) and a lane-4 environment with the configuration under test. `run.mjs` drives both over raw CDP from the main page, the lane-4 top document (no CSP, so only the network controls act) and a `sandbox="allow-scripts"` srcdoc frame inside it. Navigation probes run under the view policy of PR #134 (`frame-src 'none'`, `connect-src 'none'`, …).

- **Targets per probe:** loopback (127.0.0.1) and LAN IPv4 sinks, one sink per probe, counting TCP connections, HTTP requests, WebSocket upgrades and UDP packets; a `*.l4spike.invalid` name mapped by `--host-resolver-rules` to its own LAN sink; and an **unmapped** `*.l4spike.invalid` name, the DNS check, read from each environment's Chromium NetLog. A lookup is a resolver job for the name.
- **Fail-closed verdicts:** a probe that timed out, errored or left no record, a missing NetLog, or a navigation probe that did not mount is `invalid`, and the runner exits 1. Every IPC call is scored on its own: it must be answered (resolved or refused) within its timeout; the frame probe starts after the frame loads and is retried in a fresh frame up to three times, and a call still unanswered makes the run invalid. "Lane-4 view cannot call Tauri commands" fails on any resolved lane-4 call and on any app-log entry showing a command body reached by the view, even when that command then refused it. A lane-4 target is `closed` only when the main-window control reached the same channel and target, otherwise `n/o` (not observable). `node run.mjs --self-test` checks these rules on synthetic rows.

```
cd spikes/lane4-egress/src-tauri
ak host gate -- cargo build                          # window shape: stable Tauri APIs only
ak host gate -- cargo build --features child-webview # child shape (tauri/unstable)
cd ..
ak host gate -- node run.mjs --lan <LAN IPv4> --runs window:none   # then window:full, child:full
```

Checks: `cargo fmt --check`; `cargo clippy --all-targets -- -D warnings` with and without `--features child-webview`; `cargo test` (5 unit tests: message validation, the per-mount reply budget and its reset, log-safe view labels, the navigation policy); `biome check spikes`; `node --check run.mjs`; `node run.mjs --self-test` (15 verdict cases, 4 IPC-scoring cases, 8 command-isolation cases). All clean.

## Results: lane-4 environment, per channel and configuration

Cells give loopback, LAN and mapped-name targets in that order. **R** reached (any TCP, HTTP, UDP or WebSocket hit), **-** closed, **A** a declared origin answered, **n/o** not observable. Probe rows are the same from the lane-4 top document and from the sandboxed frame. Columns `full` and `child full` come from the fail-closed runner in this commit, `none` from the same runner at 3fb2496 (only command-isolation scoring changed since), all with every verdict valid; the others come from the runner at f7680c8 and back the three corrections only. One earlier `window:none` run at 3fb2496 ended `invalid`, because a frame IPC call was still unanswered after three attempts. The frame probe was then set to start after the frame loads, and the run was repeated; no run since has been invalid.

Configurations: `proxy` = `--proxy-server` plus `<-loopback>`; `flag` = unprefixed WebRTC switch; `force` = `force-` switch; `p+f` = proxy plus unprefixed switch, without `<-loopback>`; `full` = recommended; `full-force` = `full` with the `force-` switch; `proxy_url` = Tauri `proxy_url`, plus the unprefixed switch and `<-loopback>`, passed as arguments.

| Channel | none | proxy | flag | force | p+f | full | full-force | proxy_url | child none | child full |
|---|---|---|---|---|---|---|---|---|---|---|
| STUN / UDP | RR n/o | RR n/o | -- n/o | RR n/o | -- n/o | -- n/o | RR n/o | -- n/o | RR n/o | -- n/o |
| TURN / TCP relay | RRR | --- | RRR | RRR | R-- | --- | --- | RRR | RRR | --- |
| `<link rel=preconnect>` | RRR | --- | RRR | RRR | R-- | --- | --- | RRR | RRR | --- |
| fetch, XHR (undeclared) | RRR | --- | RRR | RRR | R-- | --- | --- | RRR | RRR | --- |
| WebSocket, EventSource (undeclared) | RRR | --- | RRR | RRR | R-- | --- | --- | RRR | RRR | --- |
| image, CSS, font | RRR | --- | RRR | RRR | R-- | --- | --- | RRR | RRR | --- |
| fetch / XHR / WS / ES to declared origins (loopback, LAN) | AA | AA | AA | AA | AA | AA | AA | AA | AA | AA |
| view `location.href` (CSP-blocked) | RRR | --- | RRR | RRR | R-- | --- | --- | RRR | RRR | --- |
| view meta refresh (CSP-blocked) | RRR | --- | RRR | RRR | R-- | --- | --- | RRR | RRR | --- |
| view nested iframe `src` set 3 times, one sink (CSP-blocked) | RRR | --- | RRR | RRR | R-- | --- | --- | RRR | RRR | --- |
| view `parent.location` / `top.location` | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

Top-document navigation probes (nested iframe `src`, meta refresh, `location.href`): closed under `full` in both shapes.

**DNS check: unmapped names.** Lookup (R) or none (-), per channel, from the top document and the frame.

| Channel | main control | none | full | child full |
|---|---|---|---|---|
| fetch, XHR, WebSocket, EventSource, image, CSS, font, TURN, preconnect, dns-prefetch | R | R | - | - |
| CSP-blocked view navigations (`location.href`, meta refresh, nested iframe) | R | R | - | - |
| STUN | n/o | n/o | n/o | n/o |

Notes:
- **DNS under `full`.** No resolver job ran for any lane-4 probe name, against a main-window control that had one for every channel except STUN. For 14 of the 30 unmapped names the NetLog shows a resolver request (task sequence `[4,9]`) that started no resolver job and ended with `ERR_NAME_NOT_RESOLVED`, in both shapes; under `none` the same probes also started a resolver job. Mapped names never show a job, because the rule replaces the lookup, so their evidence is the sink and the proxy log: undeclared names reached the proxy as `GET`/`CONNECT` targets and were denied unresolved.
- **`parent`/`top` navigations.** The sandbox (no `allow-top-navigation`) stops these in every configuration. The self-navigation rows are their control.
- **STUN hostname: n/o.** WebRTC resolves STUN server names outside both the mapped resolver and the NetLog; the main-window control saw nothing either. Under `full` no STUN is gathered at all (`gathered none`), but the lookup itself is unproven.
- **`proxy_url` column.** The lane-4 browser command line had no `--proxy-server`, which shows Tauri's proxy was dropped.

## Main window, IPC and process isolation

| Check | window shape | child shape |
|---|---|---|
| Two WebView2 browser processes with distinct user-data folders; main has no `--proxy-server` and no WebRTC switch | PASS | PASS |
| Main-window controls reach every sink except STUN names (main unaffected by lane-4 flags) | PASS | PASS |
| Main window's own command answers before and after the probes | PASS | PASS |
| Lane-4 view cannot call Tauri commands | PASS | FAIL |
| View frame's IPC calls: each answered within its timeout and refused, and no command body ran for them (app log: no entry line of any command carries a frame's kind). An extra undelayed attempt observes start-up too. | PASS | PASS |
| Window holding the lane-4 webview is not always on top (read back after creation; the app refuses to start otherwise). In the child shape that window is the host window. | PASS | PASS |
| Lane-4 window stays off the main window's origin (URL unchanged) | PASS | PASS |

## Bridge for the recommended shape

- **Trusted page.** `/host`, served by the host's lane-4 scheme (`src-tauri/src/bridge.html`), is the lane-4 window's only top-level document. A production scheme should serve `/host` only, so the page check below cannot race a navigation. It holds the view in a `sandbox="allow-scripts"` srcdoc frame and relays a frame message only when it comes from the current frame's `contentWindow`.
- **Main window to the view.** The main window calls `lane4_post` with the target window and a message; the capability grants it only to `main`, and the command rejects any other caller. Rust checks that the target window is on `/host`, assigns a new mount generation when the message mounts a view (and returns it), and hands the envelope to that page alone.
- **View to the main window.** The bridge page calls `lane4_reply` with its mount generation. The lane-4 webview is granted this command and nothing else (no event permissions). Rust checks the caller's label, that it is on `/host`, the current generation and a per-mount token bucket (burst 32, 16 per second); after 16 limited replies before the budget is full again (the count resets then) it unmounts the view and sends main a `blocked` outcome. The view-chosen `kind` reaches the app log only as a bounded token of letters, digits, `-` and `_`. Main receives `{window, generation, message}`, built by Rust. The page's queue is bounded at 64.
- **Generation.** A stale-mount marker, not a secret. The source check and the frame's lack of IPC do the isolation. Within one mount the view may repeat any message, so main must treat replies as untrusted and non-idempotent. Messages are JSON objects of 64 KiB or less.
- **Consent (design, not tested).** Trusted prompts render only in host chrome: the main window or a native dialog, never the lane-4 window. Gate-5 item 3 (Confirm arms only when the prompt is visible and focused) was not tested.

| Bridge check under `full` | window shape | child shape |
|---|---|---|
| Round trip: main to bridge page to view and back | PASS, 294 ms (62 ms at 3fb2496) | PASS, 61 ms |
| Flood of 200 view messages in one mount: 32 reach main, then `blocked`, view unmounted, further posts refused | PASS | PASS |
| Remount gives generation 2 and answers; a reply with generation 1 is refused | PASS | PASS |
| View's direct calls (the relay with guessed generations 1-3, `auth_session`) ran or reached main (app log) | none | none |

Not done against the gate-5 design: the proxy frame plus view frame layout (the view sits directly under the bridge page); an instance id in the reply envelope (only window and generation); more than one lane-4 window (state is keyed by window label, but only one label was tested); a per-mount `tauri::ipc::Channel` instead of the page call (a proposal, unverified). Open for the implementation: assert that lane-4 windows are never transparent or click-through. Tauri reads back only the always-on-top flag, so those two need a platform check (on Windows, the window's extended styles).

## Processes and ports

- **Debug ports:** 9341 (main) and 9342 (lane-4), on loopback. **Ephemeral ports:** the egress proxy, two declared origins and about 170 sinks per run, on loopback and the LAN IPv4; each run's `evidence.json` lists them, and the runner closes all of them after each run.
- **Processes:** the runner closes the app politely, then force-kills it if needed, and checks that no WebView2 browser is left for that profile. Leftovers were none in every run. Afterwards no spike app, WebView2 browser, runner, debug-port listener or temporary profile remained.

  | Run | App PID | Main browser PID | Lane-4 browser PID | Proxy port |
  |---|---|---|---|---|
  | `window:none` | 57908 | 51980 | 30992 | 58400 (unused) |
  | `window:full` | 57860 | 54644 | 51428 | 64322 |
  | `child:full` | 59904 | 57292 | 58488 | 50869 |

## Limitations

- **Windows and WebView2 158 only.** WKWebView and WebKitGTK were not tested, and neither was the hosted runner.
- **Not tested:** IPv6 sinks; STUN hostname lookups (not observable this way); WebTransport over HTTP/3 (QUIC) and TURN over UDP, the other UDP paths; a public (non-private) address sink. No packet capture: DNS was read from the resolver map and the NetLog.
- **Stand-in main window.** The spike app mirrors the app's command ACL pattern rather than embedding the real UI. The real `dewee-app` scheme and PR #134 frames were not changed.
- **An undocumented switch.** The unprefixed WebRTC switch is not documented by Microsoft for WebView2.

## Unresolved questions

1. Should the owner accept the three corrections above as the lane-4 configuration?
2. Should lane-4 windows carry a distinct frame or title treatment, so content cannot imitate host chrome?
