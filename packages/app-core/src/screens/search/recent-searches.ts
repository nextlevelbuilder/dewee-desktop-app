import { searchQuery } from "@dewee/core";
import { useCallback, useSyncExternalStore } from "react";
import { keepUntilSignOut, useSignedOutCheck, useVerifiedKey } from "../../features/conversation/verified-key";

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

/**
 * Known key shapes, wherever they start in the text. The separator is required, so "skincare" is
 * no key, and `sk-`, `pk-` and `rk-` need a long unbroken run too, so "sk-hynix-prices" is none.
 */
const KNOWN_SECRET =
  /(?:^|[^A-Za-z0-9])(?:(?:sk|pk|rk)[-_][-_A-Za-z0-9]*[A-Za-z0-9]{16}|(?:gh[a-z]_|github_pat_|glpat-|xox[a-z]-|AKIA|AIza|eyJ)[-_A-Za-z0-9]{12})/;
/** Unbroken runs only: the words of a slug, an email address or a link are not one long key. */
const LONG_RUN = /[A-Za-z0-9]{20,}/g;
/** Runs that `/`, `+` or `_` may divide: a path, or a base64 key those characters happen to fall in. */
const DIVIDED_RUN = /[A-Za-z0-9/+_]{20,}/g;
/** The pieces a reader sees in a run: a word (capitalized or not), capitals, or a number. */
const PIECE = /[A-Z]?[a-z]+|[A-Z]+|\d+/g;
/**
 * Pieces of one or two characters that make a divided run a key. A 40-character random key has
 * about 17; a path, even one ending in an 11-character video id, seldom has 10.
 */
const KEY_SHORT_PIECES = 10;

const mixesLettersAndDigits = (run: string) => /[A-Za-z]/.test(run) && /\d/.test(run);
const looksShuffled = (run: string) => (run.match(PIECE) ?? []).filter((p) => p.length <= 2).length >= KEY_SHORT_PIECES;

/**
 * Whether `text` holds something shaped like a key or token (a known shape, a long unbroken run
 * mixing letters and digits, or a divided run of mostly tiny pieces), pasted into the search box by
 * mistake. A best effort that keeps it off the screen later, not a guarantee. It misses a short
 * password, a random value divided by hyphens (a UUID, for example) and a few short divided keys.
 * It also leaves out a link holding a long document id, which cannot be told from a key.
 */
function holdsSecret(text: string): boolean {
  return (
    KNOWN_SECRET.test(text) ||
    (text.match(LONG_RUN) ?? []).some(mixesLettersAndDigits) ||
    (text.match(DIVIDED_RUN) ?? []).some(looksShuffled)
  );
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
  const signedOut = useSignedOutCheck(owner);
  const recent = useSyncExternalStore(subscribe, () => recentSearches(owner));
  return {
    recent,
    remember: useCallback(
      (text: string) => {
        if (!signedOut()) rememberSearch(owner, text);
      },
      [owner, signedOut],
    ),
    clear: useCallback(() => clearRecentSearches(owner), [owner]),
  };
}
