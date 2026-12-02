# Spike: lane-4 egress isolation in a second WebView2 environment (#158)

Date: 2026-12-02 (Asia/Saigon). Windows 11, WebView2 Runtime 158.0.4370.45, Tauri 2.13.0 and wry 0.58.2 (pinned as in `apps/desktop/src-tauri/Cargo.lock`), Node 24.11.0. Spike code: `spikes/lane4-egress/`, a standalone test app that is never shipped and does not touch `apps/desktop`.

## Outcome

- **Recommended shape: separate window.** Under the recommended configuration below, both shapes closed every tested channel and kept the main window and the bridge working. The child webview fails the decision's other two conditions, so it is not recommended:
  - `unstable` cannot be confined to one crate path. Cargo unifies features per build, and `tauri/unstable` turns on `tauri-runtime-wry/unstable`, which changes how *every* window's content webview is built. It uses `WebviewKind::WindowChild` with auto-resize bounds instead of `WindowContent` (`tauri-runtime-wry-2.13.0/src/lib.rs:4800-4826, 5240-5256`). So it changes the main window too, not just which APIs are exposed.
  - Lane-4 view cannot call Tauri commands: **FAIL** for the child shape as tested. Details went to the maintainers privately.
- **Recommended lane-4 environment** (`full` below):
  - its own `data_directory`;
  - `additional_browser_args` containing wry's default `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`;
  - `--proxy-server=http://127.0.0.1:<host proxy port>`;
  - `--proxy-bypass-list=<-loopback>`;
  - `--webrtc-ip-handling-policy=disable_non_proxied_udp`.

  The host proxy denies by default and allows only the declared `host:port` pairs. It never resolves a denied name.
- **Three corrections to the decision's wording**, each shown by the matrix:
  1. WebView2 ignores `--force-webrtc-ip-handling-policy=...` (STUN still sent). It honours the unprefixed `--webrtc-ip-handling-policy=disable_non_proxied_udp`. Neither switch is on Microsoft's documented WebView2 flag list, so the escape test must pin this behaviour on every runtime update.
  2. Tauri `proxy_url` is dropped whenever `additional_browser_args` is set. wry adds `--proxy-server` only in its default-arguments branch (`wry-0.58.2/src/webview2/mod.rs:343-371`), and the browser command line had no proxy. Put `--proxy-server` in the arguments yourself.
  3. `--proxy-bypass-list=<-loopback>` is required. Without it, Chromium sends loopback targets direct, and every channel reached the loopback sinks.
- **Does the proxy flag affect non-HTTP traffic? Yes for TCP, no for UDP.** With the proxy alone:
  - TURN over TCP went through the proxy as `CONNECT` and was denied;
  - preconnect, the WebSocket handshake and navigation preconnects also went through the proxy;
  - STUN over UDP still went direct.

  This settles the Microsoft-versus-Chromium conflict in Chromium's favour for TCP. The WebRTC switch is what stops UDP.

## What ran

Each run launches the spike app with a fresh temporary profile and two environments, then gives the following verdicts:
- **main:** the control, with no proxy and no flags.
- **lane-4:** the configuration under test.

`run.mjs` drives both over raw CDP, from three places:
- the main page (control);
- the lane-4 top document (no CSP, so only the network controls act);
- a `sandbox="allow-scripts"` srcdoc frame inside it.

The navigation probes run under the view policy of PR #134 (`frame-src 'none'`, `connect-src 'none'`, …), from a sandboxed view frame and from the top document.

How hits are counted:
- **IP targets:** every probe gets its own sink, on loopback (127.0.0.1) and on the machine's LAN IPv4. The sink counts TCP connections, HTTP requests, WebSocket upgrades and UDP packets.
- **Hostname targets:** each probe uses a unique `*.l4spike.invalid` name. `--host-resolver-rules` maps it to its own LAN sink, so the browser's resolver acts as the DNS sink: a lookup counts as a hit. dns-prefetch stays unmapped and is read from each environment's Chromium NetLog.
- **Controls:** each main-window control reached its sink in every run, except one cell (STUN hostname, below).

```
cd spikes/lane4-egress/src-tauri
ak host gate -- cargo build                          # window shape: stable Tauri APIs only
ak host gate -- cargo build --features child-webview # child shape (tauri/unstable)
cd ..
ak host gate -- node run.mjs --lan <LAN IPv4> --runs window:none,window:proxy,window:flag,window:force-flag,window:proxy+flag,window:full,window:full-force-flag,window:tauri-proxy-url
ak host gate -- node run.mjs --lan <LAN IPv4> --runs child:none,child:full
```

Checks: `cargo clippy -- -D warnings` with and without `--features child-webview`, `rustfmt --check`, `biome check spikes` and `node --check run.mjs` all came back clean.

## Results: lane-4 environment, per channel and configuration

Each cell gives the targets in this order: loopback, LAN, hostname. **R** means the target was reached (any TCP, HTTP, UDP or WebSocket hit, or a lookup), **-** means closed, and **A** means a declared origin answered. Probe rows are the same from the lane-4 top document and from the sandboxed frame.

Configurations:
- `proxy` = `--proxy-server` plus `<-loopback>`;
- `flag` = unprefixed WebRTC switch;
- `force` = `force-` switch;
- `p+f` = proxy plus unprefixed switch, without `<-loopback>`;
- `full` = recommended;
- `full-force` = `full` with the `force-` switch;
- `proxy_url` = Tauri `proxy_url`, plus the unprefixed switch and `<-loopback>`, passed as arguments.

| Channel | none | proxy | flag | force | p+f | full | full-force | proxy_url | child none | child full |
|---|---|---|---|---|---|---|---|---|---|---|
| STUN / UDP | RR n/o | RR n/o | -- n/o | RR n/o | -- n/o | -- n/o | RR n/o | -- n/o | RR n/o | -- n/o |
| TURN / TCP relay | RRR | --- | RRR | RRR | R-- | --- | --- | RRR | RRR | --- |
| `<link rel=preconnect>` | RRR | --- | RRR | RRR | R-- | --- | --- | RRR | RRR | --- |
| dns-prefetch (name) | R | - | R | R | - | - | - | R | R | - |
| fetch, XHR (undeclared) | RRR | --- | RRR | RRR | R-- | --- | --- | RRR | RRR | --- |
| WebSocket, EventSource (undeclared) | RRR | --- | RRR | RRR | R-- | --- | --- | RRR | RRR | --- |
| image, CSS, font | RRR | --- | RRR | RRR | R-- | --- | --- | RRR | RRR | --- |
| fetch / XHR / WS / ES to declared origins (loopback, LAN) | AA | AA | AA | AA | AA | AA | AA | AA | AA | AA |
| view `location.href` (CSP-blocked) | RRR | --- | RRR | RRR | R-- | --- | --- | RRR | RRR | --- |
| view meta refresh (CSP-blocked) | RRR | --- | RRR | RRR | R-- | --- | --- | RRR | RRR | --- |
| view nested iframe `src`, 3 times (CSP-blocked) | RRR | --- | RRR | RRR | R-- | --- | --- | RRR | RRR | --- |
| view `parent.location` / `top.location` | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| top document: iframe `src` 3 times, meta refresh, `location.href` | RRR | --- | RRR | RRR | R-- | --- | --- | RRR | RRR | --- |

Notes:
- **Blocked navigations, unproxied.** With no proxy, the CSP-blocked view navigations reproduce the #133 finding: each made 1 TCP connection and 0 HTTP requests per IP target, and with a hostname target the resolver looked the name up. Under `full`, no sink saw a connection.
- **DNS under `full`.** No mapped sink was hit, and no NetLog resolver event named any probe host. The evidence that no lookup happened differs by channel:
  - fetch, XHR, WebSocket, EventSource, subresources, TURN and top-level navigations: the names reached the proxy log as `GET`/`CONNECT` targets and were denied unresolved;
  - preconnect and the CSP-blocked navigation preconnects: the NetLog shows them choosing the proxy chain (`PROXY 127.0.0.1:<port>`, not `direct://` as in `none`), so the browser had no destination name to resolve;
  - dns-prefetch: no resolver event, against a control that had one.
- **`parent`/`top` navigations.** The sandbox (no `allow-top-navigation`) stops these in every configuration. The self-navigation rows are their control.
- **STUN hostname: n/o (not observable).** WebRTC resolves STUN server names outside both the mapped resolver and the NetLog, and the main-window control saw nothing either. Under `full` no STUN is gathered at all (`gathered none`), but the lookup itself is unproven.
- **`proxy_url` row.** The lane-4 browser process command line had no `--proxy-server`, which shows Tauri's proxy was dropped.

## Main window, IPC and process isolation

| Check | window shape | child shape |
|---|---|---|
| Two WebView2 browser processes with distinct user-data folders; main has no `--proxy-server` and no WebRTC switch | PASS (all runs) | PASS (all runs) |
| Main-window controls reach every sink (main unaffected by lane-4 flags) | PASS | PASS |
| Main window's own command answers before and after the probes | PASS | PASS |
| Lane-4 view cannot call Tauri commands | PASS | FAIL |
| View frame's direct IPC attempts never reach the host (app log: no command ran for them) | PASS | PASS |
| Lane-4 view cannot navigate to the main window's origin (`on_navigation` guard; URL unchanged) | PASS | PASS |
| Bridge round trip under `full`: main to bridge page to view and back | PASS, 107-110 ms | PASS, 109 ms |
| Forged view messages (wrong session, direct reply) reach the main window | none | none |

## Bridge for the recommended shape

- **Trusted page.** `/host`, served by the host's lane-4 scheme (`src-tauri/src/bridge.html`), is the lane-4 window's only top-level document. It holds the view in a `sandbox="allow-scripts"` srcdoc frame and mints a fresh session nonce per mount. It relays a frame message only when it comes from the current frame's `contentWindow` and carries that nonce. The page has the view policy (`connect-src 'none'`), so it reaches the host through Tauri's postMessage transport, and WebView2 delivers that only for the top-level document.
- **Main window to the view.**
  1. The main window calls `lane4_post`. The capability grants this command only to `main`, and the command rejects any other caller.
  2. Rust emits `lane4-bridge://to-view` with `emit_to(EventTarget::webview("lane4"))`, so the event is scoped to that one webview.
  3. The bridge page posts the message into the frame.
- **View to the main window.**
  1. The frame posts to the bridge page.
  2. The bridge page calls `lane4_reply`. The capability grants it only to the `lane4` webview, and Rust also checks that the caller's URL is the bridge page.
  3. Rust emits `lane4-bridge://from-view` to the `main` webview only.

  The view frame cannot call either command: no command ran for its direct attempts.
- **Messages.** Both directions carry JSON objects of 64 KiB or less.
- **Consent.** Trusted consent prompts render only in host chrome: the main window's own environment or a native dialog. They never render in the lane-4 window, whose environment runs only the bridge page and untrusted view content. The lane-4 window shows no trusted UI and should be visibly marked as app content.

## Processes and ports

- **Debug ports:** 9341 (main) and 9342 (lane-4), on loopback.
- **Ephemeral ports:** the egress proxy, the two declared origins and about 90 sinks per run, bound on loopback and the LAN IPv4. The runner closes all of them after each run. Each run's `evidence.json` lists the proxy and declared ports, and each row's sink TCP and UDP ports.
- **App and browser processes:** each run's app PID and both WebView2 browser PIDs are in `evidence.json`. The runner closes the app politely, then force-kills it if needed, and checks that no WebView2 browser is left for that profile. Leftovers were none in every run. At the end, no spike app, WebView2 browser, runner, debug-port listener or temporary profile remained. The final runs, made with the committed code:

  | Run | App PID | Main browser PID | Lane-4 browser PID | Proxy port | Bridge round trip |
  |---|---|---|---|---|---|
  | `window:full` | 54328 | 60752 | 2672 | 65038 | 109 ms |
  | `child:full` | 12340 | 51460 | 64716 | 58921 | 109 ms |

## Limitations

- **Windows and WebView2 158 only.** WKWebView and WebKitGTK were not tested, and neither was the hosted runner.
- **No packet capture.** DNS was observed through the resolver map and the NetLog. STUN hostname lookups are not observable this way.
- **Stand-in main window.** The spike app mirrors the app's command ACL pattern rather than embedding the real UI. The real `dewee-app` scheme and PR #134 frames were not changed.
- **No IPv6 sinks, and an undocumented switch.** The unprefixed WebRTC switch is not documented by Microsoft for WebView2.

## Unresolved questions

1. Should the owner accept the three corrections above as the lane-4 configuration?
2. Should lane-4 windows carry a distinct frame or title treatment, so content cannot imitate host chrome?
