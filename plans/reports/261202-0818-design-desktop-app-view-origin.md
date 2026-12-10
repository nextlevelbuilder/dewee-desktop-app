# Desktop mini-app content origin (#85, X28, X29)

Date: 2026-12-02 (Asia/Saigon). This is a design only; nothing is implemented. It reuses the #93 web design (sandbox proxy, header policy, nonce bridge) unchanged. The only new native surfaces are one scheme handler and one read-only command.

## Verified and not verified

**Verified**
- A headless Edge 158 probe (the WebView2 engine) with the proxy's header policy on:
  - the view's `location.href`, `location.replace`, meta refresh, anchor click, `fetch`, `<img>`, `window.open` and form submit produced zero requests;
  - `parent.location`, `top.location`, `parent.document`, `localStorage` and `document.cookie` threw `SecurityError`;
  - with `frame-src` removed, the replacement page loaded, so the header is what protects the frame.
- Tauri documentation:
  - custom schemes are `http://<scheme>.localhost` on Windows and `<scheme>://localhost` on macOS and Linux;
  - on Windows, init scripts are added to subframes;
  - on Linux, Tauri cannot tell an `<iframe>` request from the window's own request.
- This repo: both capability files target only the main webview (`webviews: ["main"]`, no `windows` entry) with no `remote`, `withGlobalTauri` is unset, and desktop capabilities are all gated.

**Not verified**
- Whether `__TAURI_INTERNALS__` is present in a subframe on WebView2.
- Which URL postMessage IPC reports for a subframe.
- What `event.origin` the scheme has in each WebView.
- Whether WebKit accepts a custom scheme in `frame-ancestors`.
- Whether `tauri dev` applies the CSP.

## Design

1. **Scheme handler `dewee-app`** (`register_uri_scheme_protocol`)
   - It follows the shared contract in `contracts/app-view/README.md`, which lands with #133 and is not on dev yet, and answers only webview label `main`. The query, `Allow` and refused-response details come from `appViewSandboxResponse` in `packages/core/src/app-view.ts` on the same #133 branch:
     - `GET` and `HEAD` of `/` get the proxy; the query string is ignored, and `HEAD` has no body;
     - any other method on `/` gets 405 with `Allow: GET, HEAD`;
     - every other path, and every request from another webview, gets 404 with `default-src 'none'; frame-ancestors 'none'`.
   - The coordinator accepted this change from the original "`GET /` only" design, recorded on #134 ([comment](https://github.com/nextlevelbuilder/dewee-desktop-app/pull/134#issuecomment-7333876512)).
   - The body is the #93 proxy document, embedded at compile time from one shared source, with the host origin filled in. The host origin is `http://tauri.localhost` on Windows, `tauri://localhost` on macOS and Linux, and the dev URL's origin in development.
   - Headers:
     - the #93 baseline policy with `frame-ancestors <host>`;
     - `no-store`;
     - `nosniff`;
     - `no-referrer`.
2. **Host policy**
   - The base `tauri.conf.json` keeps `frame-src 'none'`.
   - A new `tauri.windows.conf.json` changes only `frame-src http://dewee-app.localhost`.
   - A test asserts that the two strings differ only in `frame-src`.
3. **No IPC**
   - A static test fails if any capability names a window, targets anything other than the main webview, or uses a wildcard (`apps/desktop/src-tauri/tests/capabilities.rs`), or if any capability gains `remote`.
   - `connect-src 'none'` blocks the fetch IPC path.
   - The postMessage IPC path must be proved by the escape test.
   - Plugin init scripts may reach subframes, so a test checks that an anchor click in a view never opens the system browser.
4. **Enablement**
   - A read-only command, proposed `app_view_origin`, returns the sandbox origin on enabled platforms and nothing on the others.
   - With no origin, the panel shows today's "off" notice.
   - Windows is enabled first.
5. **X28, signed packages**
   - Same proxy, single-file HTML entry. The WebView never fetches package bytes.
   - A typed native command fetches the entry through the relay and checks its SHA-256 against the digest the Gateway supplies. It returns the HTML only when the Gateway reports the package signed and review-approved.
   - Blocked on a Gateway route.
6. **X29, hot reload**
   - Dev builds only; the command is compiled out of release builds. Refined on #114: it sits behind an explicit Cargo feature (`dev-reload`), not `debug_assertions`, because the debug artifacts used by the escape test keep debug assertions on.
   - The file path comes from an environment variable read by the native host, never from the WebView.
   - The host polls the file's modification time and remounts the panel through the same proxy.
   - No CSP change.

## Escape test (Windows, WebView2)

- **Build:** `tauri build --debug --no-bundle` with the demo flag, plus a spot check on a release build.
- **Attach:** with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<fixed loopback port>`, attach Playwright over CDP and evaluate the probes inside the frames.
- **Record:** the effective host CSP, and the `event.origin` seen in each direction. A `"null"` proxy origin blocks the platform.
- **Controls:** every probe also runs from the host frame, where it must succeed.
- **Probes, from both the view and the proxy:**
  - parent and top document access, and parent and top navigation;
  - self-navigation, immediate and with a stuck subresource, with zero hits;
  - `fetch` and `<img>` to a sink;
  - `invoke` through `__TAURI_INTERNALS__`, `window.ipc`, `chrome.webview.postMessage` and `http://ipc.localhost`, asserting refusal and that `auth_session` and `open_external` never ran;
  - storage, cookies and IndexedDB;
  - anchor click;
  - top-level navigation to the scheme.

## File ownership

**Desktop lane**
- New:
  - `apps/desktop/src-tauri/src/app_view_scheme.rs`
  - `apps/desktop/src-tauri/tauri.windows.conf.json`
  - a permission entry for the new command
  - `tests/e2e/desktop-escape/`
  - `.github/workflows/desktop-escape.yml`
- Edit:
  - `lib.rs`: one module line and two builder calls; rebase after #107
  - `build.rs`
  - `capabilities/default.json`
  - `native.ts`
  - `desktop-session.ts`
  - `main.tsx`
  - `plans/EVIDENCE.md`

**Requests to the #93 lane**
1. Make the proxy document one embeddable source with a host-origin placeholder.
2. Export the baseline policy with `frame-ancestors` as a parameter, and put shared test vectors under `contracts/`.
3. The bridge compares the sandbox origin as an exact string, with no assumption of `https`.
4. `panel-body.tsx` shows the off notice when no sandbox origin exists, instead of branching on `platform === "desktop"`.
5. Keep the proxy's host origin templated, with no reliance on `document.referrer`.
6. Add the desktop sentence to the reworded `docs/MCP.md` gate.

## Decisions taken (coordinator, under the owner's delegation)

1. **The Windows `frame-src` change is approved,** limited to the `dewee-app` scheme. Security QA reviews it before merge. This follows the #85 decision for option 2.
2. **"No `__TAURI__`" is accepted as "invoke from the proxy and the view is refused and no command handler runs".** The escape test also records whether the globals are present. If they are, Security QA judges it before enablement.
3. **Windows is enabled first.** macOS and Linux each get a tracked issue and need their own evidence before they are switched on. The owner's "keep everything" decision means they are not dropped.
4. **The hot-reload source is an environment variable,** in development builds only. No file dialog plugin is added.
5. **X28 and X29 get separate issues.** X28 also needs an upstream Gateway route for signed and reviewed package entries.

## Assumptions

- WebView2 reports the frame's own URL on postMessage IPC (medium confidence). If it does not, enablement is held for a Security QA call.
- The scheme has a tuple origin on Windows (high confidence).
- Tauri 2.13 matches the dev-branch source that was read (medium confidence).
