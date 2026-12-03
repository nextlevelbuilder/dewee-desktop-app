/**
 * Session keys in a URL path. This module has no imports, so the web Worker can check a key
 * with the same rule as the clients without bundling the rest of the core package.
 */

/** The longest session key the relay takes, in a body or a path. */
export const SESSION_KEY_MAX = 512;

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what this refuses
const KEY_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * A session key as one encoded path segment, or null when it cannot be one. Keys hold
 * colons (`agent:<agent>:app:direct:<user>`), so a key is always percent-encoded; a slash or
 * backslash, a dot segment, a control character or an over-long key is refused rather than
 * escaped, because it could only ever name another path.
 */
export function sessionKeySegment(key: unknown): string | null {
  if (typeof key !== "string" || key.length === 0 || key.length > SESSION_KEY_MAX) return null;
  if (key === "." || key === ".." || /[/\\]/.test(key) || KEY_CONTROL.test(key)) return null;
  return encodeURIComponent(key);
}
