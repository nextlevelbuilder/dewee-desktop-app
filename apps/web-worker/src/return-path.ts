/** Longest return path accepted; real app paths are far shorter. */
const MAX_LENGTH = 512;

const BASE = "https://app.invalid";

/**
 * Where sign-in may return to: a same-origin app path, or `/` for anything else.
 *
 * The raw value is refused rather than repaired when it could mean something else after
 * URL normalization or decoding: any `//` or backslash, a control or whitespace character,
 * a dot segment (`.` or `..`, also percent-encoded), or an encoded slash, backslash or `%`
 * in the path (so double encoding such as `%252e` cannot be decoded into one later). The
 * value that will be sent in `Location` is then checked again: it must start with exactly
 * one `/` and must not reach the BFF itself.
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
  if (/%(2e|2f|5c|25)/i.test(path)) return "/";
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
