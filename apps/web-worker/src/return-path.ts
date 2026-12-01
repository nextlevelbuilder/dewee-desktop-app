/** Longest return path accepted; real app paths are far shorter. */
const MAX_LENGTH = 512;

const BASE = "https://app.invalid";

/** RFC 3986 unreserved characters: an escape of one of these means the same as the character. */
const UNRESERVED = /^[A-Za-z0-9._~-]$/;

/** True when the path percent-encodes an unreserved character (`%62` for `b`, `%2e` for `.`). */
function hasUnreservedEscape(path: string): boolean {
  for (const [, hex] of path.matchAll(/%([0-9a-f]{2})/gi)) {
    if (UNRESERVED.test(String.fromCharCode(Number.parseInt(hex ?? "", 16)))) return true;
  }
  return false;
}

/**
 * Where sign-in may return to: a same-origin app path, or `/` for anything else.
 *
 * The raw value is refused rather than repaired when it could mean something else after
 * URL normalization or decoding: any `//` or backslash, a control or whitespace character,
 * a dot segment (`.` or `..`), or in the path an encoded slash, backslash or `%` (so double
 * encoding such as `%252e` cannot be decoded into one later) or an encoded unreserved
 * character (a letter, digit, `.`, `_`, `~` or `-`, which an edge may decode, so `/%62ff`
 * could become `/bff`). The value that will be sent in `Location` is then checked again: it
 * must start with exactly one `/` and must not reach the BFF itself.
 *
 * Shared by the Worker (the boundary) and the web app (which sends `return_to`).
 */
export function safeReturnPath(raw: string | null | undefined): string {
  if (!raw || raw.length > MAX_LENGTH || !raw.startsWith("/")) return "/";
  if (raw.includes("//") || raw.includes("\\")) return "/";
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f || /\s/u.test(ch)) return "/";
  }
  const path = raw.split(/[?#]/, 1)[0] ?? "";
  if (/%(2f|5c|25)/i.test(path) || hasUnreservedEscape(path)) return "/";
  if (path.split("/").some((segment) => segment === "." || segment === "..")) return "/";
  let out: string;
  try {
    const url = new URL(raw, BASE);
    if (url.origin !== BASE || url.pathname.startsWith("/bff")) return "/";
    out = `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return "/";
  }
  // The value that leaves in `Location`, checked as it is sent.
  return out.startsWith("/") && !out.startsWith("//") && !out.includes("\\") ? out : "/";
}
