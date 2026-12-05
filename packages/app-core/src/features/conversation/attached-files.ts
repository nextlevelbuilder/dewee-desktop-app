import type { SignedInAccount } from "../start/sign-in-flow";
import { keyBelongsTo } from "./verified-key";

/**
 * Files attached in each open composer and not sent yet, for the warnings about unsent work
 * (`unsent.ts`). Files live in memory only, like drafts, so closing the window, reloading
 * or signing out loses them. Each composer reports its own count under its own slot.
 */
const attached = new Map<string, { verified: string | null; count: number }>();
const listeners = new Set<() => void>();

/** Records that the composer `slot` holds `count` files, under its verified key if it has one. */
export function reportAttached(slot: string, verified: string | null, count: number): void {
  const before = attached.get(slot);
  if (before?.count === count && before.verified === verified) return;
  if (count > 0) attached.set(slot, { verified, count });
  else if (!attached.delete(slot)) return;
  for (const l of listeners) l();
}

/**
 * Attached files a warning counts. Without an account: every one, since a reload or a
 * closed window loses them all. With one: those of that account's conversations, and those
 * of a composer not yet verified (the current session's).
 */
export function attachedCount(account?: SignedInAccount): number {
  let n = 0;
  for (const { verified, count } of attached.values()) {
    if (!account || verified === null || keyBelongsTo(verified, account)) n += count;
  }
  return n;
}

/** Runs `listener` after every change to the counts. */
export function onAttachedChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
