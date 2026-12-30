import type { SignedInAccount } from "../start/sign-in-flow";
import { onScopeChange } from "./scope";
import { keepUntilSignOut, keyBelongsTo } from "./verified-key";

/**
 * Composer drafts, held in memory. Where the host has a draft store, `draft-persistence.ts` also
 * keeps the verified ones on the device so they survive a restart; this module writes nothing.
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
/** Verified keys written or removed here since the app started: what a late load never overwrites. */
const written = new Set<string>();
/** What goes with a kept draft and must come back with it (the agent of a first message). */
const notes = new Map<string, string>();
/** Verified keys whose draft must not be saved for now, such as a first message being sent. */
const held = new Set<string>();
let isSaved: (key: string) => boolean = () => false;
const listeners = new Set<() => void>();
const discardListeners = new Set<(keys: readonly string[]) => void>();
const restoreListeners = new Set<(key: string) => void>();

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
    for (const key of keys) {
      kept.delete(key);
      written.delete(key);
      notes.delete(key);
      held.delete(key);
    }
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
    written.add(verified);
    put(kept, verified, earlier);
  }
  return kept.get(verified) ?? "";
}

/** Keeps `text` as the draft (an empty text removes it). */
export function writeDraft(verified: string | null, scopedKey: string, text: string): void {
  if (verified) {
    scoped.delete(scopedKey);
    // A composer that opens empty writes nothing: it must not stand in for a draft still loading.
    if (text || kept.has(verified)) written.add(verified);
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

/**
 * Drafts a warning counts (see `unsent.ts`). Without an account: every draft a reload or a closed
 * window would lose, so not the ones saved on the device. With one: what signing that account out
 * discards (its kept drafts, saved or not, and the current session's unverified ones).
 */
export function draftCount(account?: SignedInAccount): number {
  let n = scoped.size;
  if (!account) {
    for (const key of kept.keys()) if (!isSaved(key)) n++;
    return n;
  }
  for (const key of kept.keys()) if (keyBelongsTo(key, account)) n++;
  return n;
}

/** Runs `listener` after every change to the drafts. */
export function onDraftsChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The verified drafts held now, oldest write first. */
export function keptDrafts(): Iterable<[string, string]> {
  return kept.entries();
}

/** Runs `listener` when a saved draft is put back, so a composer already open and untouched can show it. */
export function onDraftRestored(listener: (key: string) => void): () => void {
  restoreListeners.add(listener);
  return () => {
    restoreListeners.delete(listener);
  };
}

/** Puts a saved draft back, unless something was written under `key` since the app started. */
export function restoreDraft(key: string, text: string, note: string): boolean {
  if (written.has(key)) return false;
  if (note) notes.set(key, note);
  put(kept, key, text);
  for (const l of restoreListeners) l(key);
  return true;
}

export const draftNote = (key: string): string => notes.get(key) ?? "";

export function writeDraftNote(key: string, note: string): void {
  if (draftNote(key) === note) return;
  if (note) notes.set(key, note);
  else notes.delete(key);
  changed();
}

export const isDraftHeld = (key: string): boolean => held.has(key);

export function holdDraft(key: string, hold: boolean): void {
  if (held.has(key) === hold) return;
  if (hold) held.add(key);
  else held.delete(key);
  changed();
}

/** Lets the persistence say which drafts are on the device as they read now. */
export function setSavedDraftCheck(check: (key: string) => boolean): void {
  isSaved = check;
}

/** Tells the listeners that what is saved changed, though no draft did. */
export function savedDraftsChanged(): void {
  changed();
}
