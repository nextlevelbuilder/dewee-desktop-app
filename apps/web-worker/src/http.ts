/** Small HTTP helpers shared by the BFF routes. Nothing here ever handles a token value in a log. */

/** Cookie names. `__Host-` pins each cookie to this exact host, path `/` and HTTPS. */
export const SESSION_COOKIE = "__Host-dewee_session";
export const CSRF_COOKIE = "__Host-dewee_csrf";
export const LOGIN_COOKIE = "__Host-dewee_login";
export const CSRF_HEADER = "x-dewee-csrf";

/** Error envelope shared with the upstream relay: `{"error":{"code","message",...}}`. */
export function errorResponse(status: number, code: string, message: string, extra: { retryAfterSeconds?: number } = {}): Response {
  const error: Record<string, unknown> = { code, message };
  const headers = new Headers({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  if (extra.retryAfterSeconds !== undefined) {
    error.retry_after_seconds = extra.retryAfterSeconds;
    headers.set("retry-after", String(extra.retryAfterSeconds));
  }
  return new Response(JSON.stringify({ error }), { status, headers });
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export function redirect(location: string, status: 302 | 303 = 302): Response {
  return new Response(null, { status, headers: { location, "cache-control": "no-store" } });
}

/** Parses the Cookie header. Later duplicates never override the first value, as browsers send the most specific first. */
export function readCookies(request: Request): Map<string, string> {
  const out = new Map<string, string>();
  const header = request.headers.get("cookie");
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 1) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name && !out.has(name)) out.set(name, value);
  }
  return out;
}

export interface CookieOptions {
  /** Seconds; 0 deletes the cookie. */
  maxAge: number;
  httpOnly: boolean;
  sameSite: "Lax" | "Strict";
}

/** Every cookie is `Secure` with `Path=/` and no `Domain`, as the `__Host-` prefix requires. */
export function serializeCookie(name: string, value: string, opts: CookieOptions): string {
  const parts = [`${name}=${value}`, "Path=/", "Secure", `SameSite=${opts.sameSite}`, `Max-Age=${Math.max(0, Math.floor(opts.maxAge))}`];
  if (opts.httpOnly) parts.push("HttpOnly");
  return parts.join("; ");
}

export function sessionCookie(id: string, maxAge: number): string {
  return serializeCookie(SESSION_COOKIE, id, { maxAge, httpOnly: true, sameSite: "Lax" });
}

/** The CSRF cookie is the double-submit half; it is not a credential and the page never needs to read it. */
export function csrfCookie(token: string, maxAge: number): string {
  return serializeCookie(CSRF_COOKIE, token, { maxAge, httpOnly: true, sameSite: "Strict" });
}

export function clearSessionCookies(): string[] {
  return [
    serializeCookie(SESSION_COOKIE, "", { maxAge: 0, httpOnly: true, sameSite: "Lax" }),
    serializeCookie(CSRF_COOKIE, "", { maxAge: 0, httpOnly: true, sameSite: "Strict" }),
  ];
}

export function withCookies(response: Response, cookies: readonly string[]): Response {
  const out = new Response(response.body, response);
  for (const c of cookies) out.headers.append("set-cookie", c);
  return out;
}

/** 32 random bytes in base64url (43 characters): session ids, CSRF tokens, state and login ids. */
export function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function base64url(data: Uint8Array): string {
  let bin = "";
  for (const b of data) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Shape of the opaque random ids this Worker mints; anything else in a cookie is ignored. */
export const OPAQUE_ID = /^[A-Za-z0-9_-]{43}$/;

/** Compares two strings in time independent of where they first differ. */
export function safeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
