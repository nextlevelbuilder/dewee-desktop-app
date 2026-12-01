import { useCallback, useSyncExternalStore } from "react";
import type { SignedInAccount } from "../start/sign-in-flow";
import type { ChatMessage, DeliveryState } from "./types";
import { keepUntilSignOut, keyBelongsTo } from "./verified-key";

/**
 * Messages typed on this device whose delivery is not settled yet (queued, sending,
 * unknown including "Couldn't confirm", or failed), kept for the app session so that
 * switching conversation, workspace or account does not lose them.
 *
 * Memory only: nothing here is ever written to localStorage, IndexedDB or any other
 * persistent store, so a reload or a closed window ends them. That is why the page and
 * the desktop window warn before closing, and sign-out warns before it discards them.
 *
 * Messages are kept only under a verified identity key (`useVerifiedKey` plus the
 * conversation). They are never shown under another identity. A session that expires or
 * is revoked keeps them hidden until the same identity signs in again; only signing
 * their account out on purpose discards them. A conversation without a verified key
 * still counts toward the warnings but is not kept (leaving it asks first).
 */

export function isUnsettled(m: ChatMessage): boolean {
  return m.delivery !== undefined && m.delivery !== "sent";
}

export interface DeliveryPatch {
  delivery: DeliveryState;
  failure?: ChatMessage["failure"];
  checkFailed?: boolean;
}

/** The outcome of a send or a check: a new delivery state, or retired (history holds it, or its account signed out). */
export type Settlement = DeliveryPatch | { retired: true };

type Listener = () => void;
type SettleListener = (owner: string, id: string, outcome: Settlement) => void;

/** Kept messages by verified key. */
const kept = new Map<string, ChatMessage[]>();
/** Unsettled counts of open conversations without a verified key, by owner. */
const unkept = new Map<string, number>();
const listeners = new Set<Listener>();
const settleListeners = new Set<SettleListener>();
/** Message ids whose `chat.send` is in flight, across hook instances and remounts. */
export const sendsInFlight = new Set<string>();
/** Message ids whose "Check and retry" history check is in flight. */
export const checksInFlight = new Set<string>();

function countKept(account?: SignedInAccount | null): number {
  let n = 0;
  for (const [key, msgs] of kept) if (!account || keyBelongsTo(key, account)) n += msgs.length;
  return n;
}

function total(): number {
  let n = countKept();
  for (const c of unkept.values()) n += c;
  return n;
}

function onBeforeUnload(e: BeforeUnloadEvent) {
  e.preventDefault();
  // Older engines show the prompt only when returnValue is set.
  e.returnValue = "";
}

let guarding = false;
function changed() {
  // Listen only while something would be lost, so the page stays eligible for the back/forward cache.
  const need = total() > 0;
  if (typeof window !== "undefined" && need !== guarding) {
    if (need) window.addEventListener("beforeunload", onBeforeUnload);
    else window.removeEventListener("beforeunload", onBeforeUnload);
    guarding = need;
  }
  for (const l of listeners) l();
}

/** Records the unsettled messages of one conversation (the full set, replacing the last). */
export function recordUnsettled(owner: string, messages: ChatMessage[], keep: boolean): void {
  const unsettled = messages.filter(isUnsettled);
  if (keep) {
    if (unsettled.length) kept.set(owner, unsettled);
    else kept.delete(owner);
  } else if (unsettled.length) unkept.set(owner, unsettled.length);
  else unkept.delete(owner);
  changed();
}

/** A conversation without a verified key closed: its messages are gone with it. */
export function forgetUnkept(owner: string): void {
  if (unkept.delete(owner)) changed();
}

/**
 * Kept messages for a verified key; empty for any other key. A message kept as "Sending…"
 * with no send or check still running (its outcome was lost with the screen that started
 * it) comes back as unknown, so the user can check it; it is never resent on its own.
 */
export function keptUnsettled(owner: string): ChatMessage[] {
  return (kept.get(owner) ?? []).map((m) =>
    m.delivery === "sending" && !sendsInFlight.has(m.id) && !checksInFlight.has(m.id) ? { ...m, delivery: "unknown" } : m,
  );
}

/**
 * Applies a send or check outcome under the key the message belongs to, whether or not
 * that conversation is still open, and tells any open view of it.
 */
export function settleSend(owner: string, id: string, outcome: Settlement): void {
  const msgs = kept.get(owner);
  if (msgs?.some((m) => m.id === id)) {
    recordUnsettled(
      owner,
      "retired" in outcome ? msgs.filter((m) => m.id !== id) : msgs.map((m) => (m.id === id ? { ...m, ...outcome } : m)),
      true,
    );
  }
  for (const l of settleListeners) l(owner, id, outcome);
}

export function onSendSettled(listener: SettleListener): () => void {
  settleListeners.add(listener);
  return () => {
    settleListeners.delete(listener);
  };
}

/** How many messages a reload or a closed window would lose now. */
export function unsettledCount(): number {
  return total();
}

/** Drops everything this device holds, as a fresh app start does (tests start from it). */
export function discardUnsettled(): void {
  kept.clear();
  unkept.clear();
  sendsInFlight.clear();
  checksInFlight.clear();
  changed();
}

// Signed out on purpose (here or in another window): that account's messages go, in all of
// its workspaces, including from any view of them still open. Other accounts' hidden
// messages stay, and an expired or revoked session discards nothing.
keepUntilSignOut({
  keys: () => kept.keys(),
  discard(keys) {
    for (const key of keys) for (const m of kept.get(key) ?? []) settleSend(key, m.id, { retired: true });
  },
});

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Live count for warnings. With an account: what signing that account out would discard
 * (its kept messages plus open conversations without a key). Without: everything.
 */
export function useUnsettledCount(account?: SignedInAccount | null): number {
  const snapshot = useCallback(() => (account ? countKept(account) + total() - countKept() : total()), [account]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
