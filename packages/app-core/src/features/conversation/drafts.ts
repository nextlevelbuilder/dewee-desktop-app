import { useCallback, useSyncExternalStore } from "react";
import type { SignedInAccount } from "../start/sign-in-flow";
import { onScopeChange } from "./scope";
import { keepUntilSignOut, keyBelongsTo } from "./verified-key";

/**
 * Composer drafts, kept for the app session in memory only; they are never written to storage.
 *
 * - Under a verified identity (`useVerifiedKey`: server, account, user, workspace and the
 *   conversation) a draft is kept across workspace and account switches and comes back
 *   with its own workspace; it is never shown under another. A session that expires or is
 *   revoked keeps them hidden until the same identity signs in again. Only signing the
 *   account out on purpose (here or in another window) drops its drafts.
 * - Without one, drafts are keyed by the shell's workspace and account only, so they are
 *   not kept across a switch: any switch drops them.
 *
 * Each map keeps at most `MAX_DRAFTS` drafts and `MAX_DRAFT_CHARS` characters; the drafts
 * written longest ago go first. The draft written last always stays, whatever its size, so
 * the conversation being typed in never loses its text (it holds no more than the text box).
 */
export const MAX_DRAFTS = 100;
export const MAX_DRAFT_CHARS = 1_000_000;

const kept = new Map<string, string>();
const scoped = new Map<string, string>();
const listeners = new Set<() => void>();
const discardListeners = new Set<(keys: readonly string[]) => void>();

function changed() {
  for (const l of listeners) l();
}

function put(map: Map<string, string>, key: string, text: string): void {
  // Delete first so the entry moves to the end: Map order is the order of last write.
  map.delete(key);
  if (text) {
    map.set(key, text);
    let chars = 0;
    for (const v of map.values()) chars += v.length;
    for (const [k, v] of map) {
      if (map.size <= 1 || (map.size <= MAX_DRAFTS && chars <= MAX_DRAFT_CHARS)) break;
      map.delete(k);
      chars -= v.length;
    }
  }
  changed();
}

keepUntilSignOut({
  keys: () => kept.keys(),
  discard(keys) {
    for (const key of keys) kept.delete(key);
    changed();
    for (const l of discardListeners) l(keys);
  },
});
onScopeChange(() => {
  scoped.clear();
  changed();
});

/** The draft to show first, without changing anything: text typed before verification wins. */
export function peekDraft(verified: string | null, scopedKey: string): string {
  return scoped.get(scopedKey) ?? (verified ? kept.get(verified) : undefined) ?? "";
}

/**
 * The draft for a conversation, once its key is known. When the identity has just become
 * verified (the sign-in adapter finished loading, say), text typed before under the same
 * account, workspace and conversation moves to the verified key: the verified key requires
 * the shell's account and workspace to match, so it is the same identity, and nothing typed
 * is lost. Call it from an effect, never during render.
 */
export function adoptDraft(verified: string | null, scopedKey: string): string {
  if (!verified) return scoped.get(scopedKey) ?? "";
  const earlier = scoped.get(scopedKey);
  if (earlier !== undefined) {
    scoped.delete(scopedKey);
    put(kept, verified, earlier);
  }
  return kept.get(verified) ?? "";
}

/** Keeps `text` as the draft (an empty text removes it). */
export function writeDraft(verified: string | null, scopedKey: string, text: string): void {
  if (verified) {
    scoped.delete(scopedKey);
    put(kept, verified, text);
  } else put(scoped, scopedKey, text);
}

/** Runs `listener` with the keys an explicit sign-out discarded, so open composers clear them. */
export function onDraftsDiscarded(listener: (keys: readonly string[]) => void): () => void {
  discardListeners.add(listener);
  return () => {
    discardListeners.delete(listener);
  };
}

/** Drafts that signing `account` out would discard: its kept drafts and the current session's unverified ones. */
function countFor(account: SignedInAccount | null): number {
  let n = scoped.size;
  if (account) for (const key of kept.keys()) if (keyBelongsTo(key, account)) n++;
  return n;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Live count of the drafts signing `account` out would discard. */
export function useDraftCount(account: SignedInAccount | null): number {
  const snapshot = useCallback(() => countFor(account), [account]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
