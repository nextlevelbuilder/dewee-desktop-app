/**
 * Static web/PWA assets with SPA fallback, served through this Worker so every response
 * gets the security headers and a cache policy:
 * - `/assets/*` (content-hashed by Vite): cached for a year, immutable.
 * - everything else, including `index.html`, `sw.js`, `registerSW.js` and the web
 *   manifest: revalidated on every load, so a PWA update is picked up at once.
 */

/**
 * Security headers for every response of this origin. The app may frame only the mini-app
 * view sandbox origin, and only while one is configured (`appViewOrigin`); otherwise no frame.
 */
export function securityHeaders(appViewOrigin: string | null): Record<string, string> {
  return {
    "content-security-policy": [
      "default-src 'self'",
      "script-src 'self'",
      // No inline styles: React applies `style` props through the CSSOM, which CSP does not
      // restrict, and the build ships no <style> element or style attribute markup. Fonts
      // are self-hosted (`@dewee/ui` fonts), so no font CDN is allowed.
      "style-src 'self'",
      "font-src 'self'",
      "img-src 'self' data: blob:",
      "media-src blob:",
      "connect-src 'self' https://*.livekit.cloud wss://*.livekit.cloud",
      "worker-src 'self'",
      "manifest-src 'self'",
      `frame-src ${appViewOrigin ?? "'none'"}`,
      "frame-ancestors 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "upgrade-insecure-requests",
    ].join("; "),
    "strict-transport-security": "max-age=31536000; includeSubDomains",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    "cross-origin-opener-policy": "same-origin",
    "permissions-policy": "camera=(), microphone=(self), geolocation=(), payment=(), usb=()",
  };
}

export function applySecurityHeaders(response: Response, appViewOrigin: string | null): Response {
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(securityHeaders(appViewOrigin))) out.headers.set(k, v);
  return out;
}

export const IMMUTABLE = "public, max-age=31536000, immutable";
export const REVALIDATE = "no-cache";

/** Files a missing build output would be asked for; app routes such as `/apps/com.example.crm` are not. */
const STATIC_FILE = /\.(?:m?js|css|map|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|json|webmanifest|txt|xml|wasm)$/i;

export interface AssetFetcher {
  fetch(request: Request): Promise<Response>;
}

export async function serveAsset(request: Request, assets: AssetFetcher, appViewOrigin: string | null): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return applySecurityHeaders(new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } }), appViewOrigin);
  }
  const { pathname } = new URL(request.url);
  const upstream = await assets.fetch(request);
  const html = (upstream.headers.get("content-type") ?? "").startsWith("text/html");
  // The SPA fallback answers unknown paths with index.html. A missing file (a stale
  // chunk, a typo) must stay a 404, or the browser would run HTML as a script.
  if (html && (pathname.startsWith("/assets/") || STATIC_FILE.test(pathname))) {
    return applySecurityHeaders(new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } }), appViewOrigin);
  }
  const res = new Response(upstream.body, upstream);
  const hashed = pathname.startsWith("/assets/") && upstream.status === 200 && !html;
  res.headers.set("cache-control", hashed ? IMMUTABLE : REVALIDATE);
  return applySecurityHeaders(res, appViewOrigin);
}
