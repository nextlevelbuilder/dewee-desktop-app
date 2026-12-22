import { searchQuery } from "@dewee/core";
import { useCallback, useSyncExternalStore } from "react";
import { keepUntilSignOut, useVerifiedKey } from "../../features/conversation/verified-key";

/**
 * What a person searched for lately, offered again while the search box is empty.
 *
 * Kept in memory for the app session only: search text can name customers, deals or a pasted
 * secret, so it is never written to storage, logged or sent anywhere. Each list belongs to one
 * verified identity (server, account, user and workspace; see `useVerifiedKey`) and is shown under
 * no other; without one, nothing is kept. Signing the account out on purpose, here or in another
 * window, drops its lists. A session that expires keeps them hidden until the same identity signs
 * in again, as drafts are.
 */

/** Most searches kept for one identity; the oldest goes first. */
export const MAX_RECENT_SEARCHES = 6;
/** Most identities (account and workspace) with a list; the one written longest ago goes first. */
export const MAX_RECENT_LISTS = 20;

/** The `part` of the verified key the lists are kept under. */
export const RECENT_SEARCHES_PART = "recent-searches";

const NONE: readonly string[] = [];
const lists = new Map<string, readonly string[]>();
const listeners = new Set<() => void>();

function changed(): void {
  for (const l of listeners) l();
}

keepUntilSignOut({
  keys: () => lists.keys(),
  discard(keys) {
    for (const key of keys) lists.delete(key);
    changed();
  },
});

const KNOWN_SECRET = /^(?:sk|pk|rk|gh[a-z]|github_pat|glpat|xox[a-z]|AKIA|AIza|eyJ)[-_A-Za-z0-9]{12,}/;

/**
 * Whether `text` holds a word shaped like a key or token (a known prefix, or a long run mixing
 * letters and digits), pasted into the search box by mistake. A best effort that keeps it off the
 * screen later, not a guarantee: a short password looks like any other word.
 */
function holdsSecret(text: string): boolean {
  return text.split(/[\s"'=:,;]+/).some((w) => KNOWN_SECRET.test(w) || (w.length >= 20 && /[A-Za-z]/.test(w) && /\d/.test(w)));
}

/** The searches kept under `owner` (a verified key), newest first. */
export function recentSearches(owner: string | null): readonly string[] {
  return (owner && lists.get(owner)) || NONE;
}

/** Puts `text` first in the list of `owner`; the same search in another letter case moves up instead of repeating. */
export function rememberSearch(owner: string | null, text: string): void {
  const q = searchQuery(text);
  if (!owner || q === null || holdsSecret(q)) return;
  const same = q.toLowerCase();
  const next = [q, ...recentSearches(owner).filter((r) => r.toLowerCase() !== same)].slice(0, MAX_RECENT_SEARCHES);
  // Delete first so the entry moves to the end: Map order is the order of last write.
  lists.delete(owner);
  lists.set(owner, next);
  for (const key of lists.keys()) {
    if (lists.size <= MAX_RECENT_LISTS) break;
    lists.delete(key);
  }
  changed();
}

export function clearRecentSearches(owner: string | null): void {
  if (owner && lists.delete(owner)) changed();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The signed-in person's recent searches in the open workspace, and how to add to and clear them. */
export function useRecentSearches() {
  const owner = useVerifiedKey(RECENT_SEARCHES_PART);
  const recent = useSyncExternalStore(subscribe, () => recentSearches(owner));
  return {
    recent,
    remember: useCallback((text: string) => rememberSearch(owner, text), [owner]),
    clear: useCallback(() => clearRecentSearches(owner), [owner]),
  };
}
