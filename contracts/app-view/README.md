# MCP Apps view proxy

Hosts render MCP Apps views (`io.modelcontextprotocol/ui`) through one sandbox proxy, following the specification's sandbox proxy pattern. The host page frames the proxy, which is served from a separate origin. The proxy then renders the view in an inner `srcdoc` frame with `sandbox="allow-scripts"` only, so the view has an opaque origin and inherits the proxy's header policy, which it cannot change.

Every host serves the same bytes:

- **Web Worker** (`apps/web-worker/src/app-view.ts`): serves it on the origin named by `DEWEE_CHAT_APP_VIEW_ORIGIN`, told apart by Host. That setting is unset on staging and production, which have no route for a sandbox host yet, so deployed views stay off.
- **Web dev server** (`apps/web/dev/app-view-sandbox.ts`): serves it on `http://dewee-app-view.localhost:<port>`.
- **Desktop app:** pending; it will embed the same file.

A host that does not serve the proxy supplies no sandbox origin, and its views stay off.

| File | Purpose |
| --- | --- |
| `proxy.html` | The proxy document, with one placeholder for the host page's origin |
| `vectors.json` | Test vectors for the policy header and the origin rules |

`packages/core/src/app-view.ts` holds the TypeScript side: the placeholder, the policy, the response headers, what the sandbox origin answers, and the origin rules.

## Serving the proxy

- **What to serve:** serve `proxy.html` as the only document of the sandbox origin, at `/`, for `GET` and `HEAD`. Answer any other method on `/` with 405 and every other path with 404, and set no cookies. `appViewSandboxResponse` in `packages/core` makes this decision for TypeScript hosts.
- **Placeholder:** replace `__DEWEE_APP_VIEW_HOST_ORIGIN__` with the host page's exact origin. It appears exactly once.
  - The proxy accepts messages only from that origin and posts only to it.
  - It never reads `document.referrer` or `location.ancestorOrigins`.
- **Response headers:**
  - `content-security-policy`: the view policy with `frame-ancestors <host origin>` (see `vectors.json`). It must be a header, not a `<meta>` element. Its `frame-src 'none'` is what stops a view from navigating itself: the browser refuses before any request leaves.
  - `cache-control: no-store`
  - `x-content-type-options: nosniff`
  - `referrer-policy: no-referrer`
  - a deny-all `permissions-policy`
  - no `x-frame-options`

## Origins

An origin is compared as an exact string, `scheme://host[:port]`, in lowercase with no path:

- `https` is allowed on any host.
- Plain `http` is allowed only on a loopback host: `localhost`, `*.localhost`, `127.0.0.1` or `[::1]`. This covers local development and the desktop scheme on Windows (`http://dewee-app.localhost`).
- A custom scheme is allowed only as `scheme://localhost`, as on macOS and Linux.
- The sandbox origin must differ from the app's own origin.

## Wire protocol

All messages use `postMessage`. Each side checks the other's window and exact origin.

1. **Proxy ready:** the proxy sends this to the host once per proxy document.
   ```json
   { "jsonrpc": "2.0", "method": "ui/notifications/sandbox-proxy-ready", "params": {} }
   ```
2. **Resource ready:** the host answers once, to the first ready message of this frame.
   ```json
   { "session": "<43 characters>", "message": { "jsonrpc": "2.0", "method": "ui/notifications/sandbox-resource-ready", "params": { "html": "…", "title": "…" } } }
   ```
   The `session` is a fresh value of 32 random bytes, base64url, minted by the host for this frame.
3. **After that, both ways:** `{ "session": "…", "message": <JSON-RPC message> }`. The view's and the host's messages travel unchanged inside the envelope.
4. **Second load:** when the view frame loads a second document, the proxy removes that frame and sends `{ "session": "…", "stopped": "navigated" }`.

Rules:

- **The session stays with the proxy.** It lives in the proxy's own script, which the opaque-origin view cannot read. It never appears in a URL, the document, storage or `window.name`.
- **The host:**
  - refuses any envelope with a different session, and sends nothing in reply;
  - treats a second "ready" from the same frame as a new document, and ends the session.
- **The proxy:**
  - relays only messages from the view frame's own window, with origin `null`;
  - drops any view message whose method starts with `ui/notifications/sandbox-`.
- **Method allowlist:** the host alone decides which JSON-RPC methods are allowed. The proxy does not filter them.
