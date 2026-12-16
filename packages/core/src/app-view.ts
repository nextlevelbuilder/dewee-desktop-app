/**
 * The sandbox proxy that MCP Apps views (io.modelcontextprotocol/ui) render through,
 * shared by every host. The proxy document itself is `contracts/app-view/proxy.html`; a
 * host serves it, with its placeholder filled by `fillAppViewProxy`, as the only document
 * of a separate origin, with `appViewProxyHeaders` as its response headers. Every host
 * serves the same bytes: the web dev server (`apps/web/dev/app-view-sandbox.ts`), the
 * chat web Worker (on `DEWEE_CHAT_APP_VIEW_ORIGIN`, when an environment sets it) and, on
 * Windows, the desktop app (`apps/desktop/src-tauri/src/app_view_scheme.rs`). A host
 * that does not serve it supplies no sandbox origin and its views stay off. See
 * `contracts/app-view/README.md` for the wire protocol between the host page and the proxy.
 */

/** The proxy sends this once it is listening: `{ jsonrpc: "2.0", method, params: {} }`. */
export const SANDBOX_PROXY_READY = "ui/notifications/sandbox-proxy-ready";
/** The host answers once with the view: `{ session, message: { jsonrpc: "2.0", method, params: { html, title } } }`. */
export const SANDBOX_RESOURCE_READY = "ui/notifications/sandbox-resource-ready";

/** Stands for the host page's exact origin in `contracts/app-view/proxy.html`; it appears there once. */
export const APP_VIEW_HOST_PLACEHOLDER = "__DEWEE_APP_VIEW_HOST_ORIGIN__";

/**
 * The view's content policy, without `frame-ancestors`. Inline script and style, and
 * `data:` images, media and fonts only: no fetch, subresource or navigation requests
 * (WebRTC and preconnect are outside CSP; only a host that runs views in a browser
 * environment with no network of its own closes them, as the desktop view window does),
 * no frames and no navigation of frames (a view that navigates itself sends no HTTP
 * request, though the refused navigation can still open a connection and a DNS lookup),
 * no workers, plugins, base
 * URL or form targets. `'self'` appears nowhere, so the view cannot load from the proxy's
 * origin either. A view's own policy can only narrow this.
 */
export const APP_VIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "media-src data:",
  "font-src data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "manifest-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

// scheme://host[:port], lowercase, with nothing after it.
const ORIGIN = /^([a-z][a-z0-9+.-]*):\/\/([a-z0-9.-]+|\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/;
const LOOPBACK = /^(localhost|[a-z0-9-]+\.localhost|127\.0\.0\.1|\[::1\])$/;
/** One DNS label: letters, digits and inner hyphens, never empty. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
/** Schemes that name no server a frame could be served from, refused even as `scheme://localhost`. */
const DENIED_SCHEMES = new Set(["javascript", "data", "vbscript", "blob", "file", "about"]);

/**
 * Whether `value` is an exact origin a view proxy may be served from or framed by:
 * `https://host[:port]`; plain `http` only on a loopback host (`localhost`, `*.localhost`,
 * `127.0.0.1`, `[::1]`), as the desktop app's own schemes are on Windows; and a custom
 * scheme only as `scheme://localhost`, as they are on macOS and Linux. Compared as exact
 * strings, so it must already be in the form a browser reports: no default port (443 for
 * `https`, 80 for `http`) and no leading zero, which a browser drops and the value would
 * then never match. A host name is dot-separated labels, none empty and none starting or
 * ending with a hyphen, so no trailing dot either.
 */
export function isAppViewOrigin(value: string): boolean {
  const m = ORIGIN.exec(value);
  if (!m) return false;
  const [, scheme, host, port] = m;
  if (!(host as string).startsWith("[") && !(host as string).split(".").every((label) => LABEL.test(label))) return false;
  if (port !== undefined) {
    const n = Number(port);
    if (port.startsWith("0") || n < 1 || n > 65535) return false;
    if ((scheme === "https" && n === 443) || (scheme === "http" && n === 80)) return false;
  }
  if (scheme === "https") return true;
  if (scheme === "http") return LOOPBACK.test(host as string);
  if (DENIED_SCHEMES.has(scheme as string)) return false;
  return host === "localhost" && port === undefined;
}

/**
 * The sandbox origin to frame views from, or null when views are off: `raw` must be an
 * exact origin (`isAppViewOrigin`) and must differ from the app's own origin, or the proxy,
 * and every message it relays, would sit inside the app. The app's origin must be one the
 * proxy can name as its host (`isAppViewOrigin`) too.
 */
export function appViewOrigin(raw: string | undefined, appOrigin: string): string | null {
  if (!raw || !isAppViewOrigin(raw) || !isAppViewOrigin(appOrigin) || raw === appOrigin) return null;
  return raw;
}

/** The view's content policy with `frame-ancestors` set to the one origin allowed to frame the proxy. */
export function appViewCsp(frameAncestors: string): string {
  if (!isAppViewOrigin(frameAncestors)) throw new Error("frame-ancestors must be one exact origin");
  return `${APP_VIEW_CSP}; frame-ancestors ${frameAncestors}`;
}

/** The proxy's response headers for the host page at `hostOrigin`. The policy must be a header: a view cannot remove one. */
export function appViewProxyHeaders(hostOrigin: string): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": appViewCsp(hostOrigin),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "permissions-policy":
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), display-capture=(), fullscreen=()",
  };
}

/**
 * `template` (`contracts/app-view/proxy.html`) with its one placeholder replaced by the host
 * page's origin. The proxy accepts messages only from that origin and posts only to it; it
 * never reads `document.referrer` or `location.ancestorOrigins`.
 */
export function fillAppViewProxy(template: string, hostOrigin: string): string {
  if (!isAppViewOrigin(hostOrigin)) throw new Error("the host origin must be one exact origin");
  const parts = template.split(APP_VIEW_HOST_PLACEHOLDER);
  if (parts.length !== 2) throw new Error("the proxy template must hold its placeholder exactly once");
  return parts.join(hostOrigin);
}

/** What a sandbox origin answers to one request. */
export interface AppViewSandboxResponse {
  status: 200 | 404 | 405;
  headers: Record<string, string>;
  /** Null for HEAD. */
  body: string | null;
}

const REFUSED_HEADERS = {
  "content-type": "text/plain; charset=utf-8",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

/** The sandbox origin's refusal: 404 with no body for HEAD, and none of the proxy's headers. */
export function appViewRefusal(method: string): AppViewSandboxResponse {
  return { status: 404, headers: { ...REFUSED_HEADERS }, body: method === "HEAD" ? null : "Not found" };
}

/**
 * The sandbox origin's whole surface, for every host that serves it: `GET` or `HEAD` of `/`
 * returns `proxyDocument` (from `fillAppViewProxy`) with `appViewProxyHeaders`; any other
 * method on `/` is 405 and every other path is 404, so the origin serves no app code, API
 * or asset. `pathname` is the request path without its query.
 */
export function appViewSandboxResponse(
  method: string,
  pathname: string,
  proxyDocument: string,
  hostOrigin: string,
): AppViewSandboxResponse {
  if (pathname !== "/") return appViewRefusal(method);
  if (method !== "GET" && method !== "HEAD") {
    return { status: 405, headers: { ...REFUSED_HEADERS, allow: "GET, HEAD" }, body: "Method not allowed" };
  }
  return { status: 200, headers: appViewProxyHeaders(hostOrigin), body: method === "HEAD" ? null : proxyDocument };
}
