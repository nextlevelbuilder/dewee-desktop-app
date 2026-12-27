/** Longest return path accepted; real app paths are far shorter. */
const MAX_LENGTH = 512;

/**
 * A `from` value that is safe to navigate back to: an internal app path with a
 * single leading "/", no "//" anywhere, no scheme, no backslash, and no control or
 * whitespace characters (browsers drop some of those, which could turn "/\t/x"
 * into "//x"). Anything else returns null, so the caller falls back to its own view.
 */
export function safeReturnPath(value: string | null | undefined): string | null {
  if (!value || value.length > MAX_LENGTH) return null;
  if (!value.startsWith("/") || value.includes("//") || value.includes("\\")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f || /\s/u.test(ch)) return null;
  }
  return value;
}

/**
 * History state for an Inbox review link, naming the session that opened it. A link
 * and its return path count only for that session; see the Inbox for the rule.
 */
export interface ReviewLinkState {
  workScope: string;
  /** The agent's request open in the Inbox, so Back to this entry opens it again. */
  openCase?: string;
}

export const reviewLinkState = (scope: string): ReviewLinkState => ({ workScope: scope });

/** The session a review link was opened in, or undefined when the entry carries none. */
export function reviewLinkScope(state: unknown): string | undefined {
  const scope = (state as Partial<ReviewLinkState> | null | undefined)?.workScope;
  return typeof scope === "string" ? scope : undefined;
}

/** The agent's request that was open on this entry, if any. It counts only for the entry's own session. */
export function openCaseId(state: unknown): string | undefined {
  const id = (state as Partial<ReviewLinkState> | null | undefined)?.openCase;
  return typeof id === "string" ? id : undefined;
}
