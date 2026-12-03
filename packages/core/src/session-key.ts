/**
 * Session keys in a URL path. This module has no imports, so the web Worker can check a key
 * with the same rule as the clients without bundling the rest of the core package.
 */

/** The longest session key the relay takes, in a body or a path. */
export const SESSION_KEY_MAX = 512;

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what this refuses
const KEY_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** A `%` that does not begin an escape of two hex digits. */
const BARE_PERCENT = /%(?![0-9A-Fa-f]{2})/;

/** The key percent-encoded: every byte outside `A-Z a-z 0-9 - . _ ~`. Throws on a lone surrogate. */
const encodeKey = (key: string) => encodeURIComponent(key).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * A session key as one encoded path segment, or null when it is not a key. This is the one
 * session-key rule, for a key in a body (send, history, stop) or a path (the status read), on
 * every host (the desktop host applies it in Rust): at most 512 characters, counted as code
 * points; no slash or backslash, dot segment, control character, `%` that does not begin a
 * valid escape, or lone surrogate. Each is refused rather than escaped, because it could only
 * ever name another path. Keys hold colons (`agent:<agent>:app:direct:<user>`), so a key in a
 * path is always percent-encoded.
 */
export function sessionKeySegment(key: unknown): string | null {
  if (typeof key !== "string" || key.length === 0 || [...key].length > SESSION_KEY_MAX) return null;
  if (key === "." || key === ".." || /[/\\]/.test(key) || KEY_CONTROL.test(key) || BARE_PERCENT.test(key)) return null;
  try {
    return encodeKey(key);
  } catch {
    // A lone surrogate has no UTF-8 form.
    return null;
  }
}

/** Whether `key` is a session key under the one rule (`sessionKeySegment`). */
export function isSessionKey(key: unknown): key is string {
  return sessionKeySegment(key) !== null;
}
