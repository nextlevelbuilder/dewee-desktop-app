import { useSyncExternalStore } from "react";
import { useSession } from "../../shell/session";
import { useSignInSession } from "../start/sign-in-adapter";
import type { ChatMessage, DeliveryState } from "./types";

/**
 * Messages typed on this device whose delivery is not settled yet (queued, sending,
 * unknown including "Couldn't confirm", or failed), kept for the app session so that
 * switching conversation does not lose them.
 *
 * Memory only: nothing here is ever written to localStorage, IndexedDB or any other
 * persistent store, so a reload or a closed window ends them. That is why the page
 * warns before unload, and sign-out warns before it discards them.
 *
 * Messages are kept only under a verified identity key (`useUnsettledKey`): server,
 * signed-in account, user and workspace from the sign-in adapter, plus the conversation.
 * A conversation without one still counts toward the warnings but is not kept.
 */

export function isUnsettled(m: ChatMessage): boolean {
  return m.delivery !== undefined && m.delivery !== "sent";
}

export interface DeliveryPatch {
  delivery: DeliveryState;
  failure?: ChatMessage["failure"];
  checkFailed?: boolean;
}

type Listener = () => void;
type SettleListener = (owner: string, id: string, patch: DeliveryPatch) => void;

/** Kept messages by verified key. */
const kept = new Map<string, ChatMessage[]>();
/** Unsettled counts of open conversations without a verified key, by owner. */
const unkept = new Map<string, number>();
const listeners = new Set<Listener>();
const settleListeners = new Set<SettleListener>();
/** Message ids whose `chat.send` is in flight, across hook instances and remounts. */
export const sendsInFlight = new Set<string>();

function total(): number {
  let n = 0;
  for (const msgs of kept.values()) n += msgs.length;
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

/** Kept messages for a verified key; empty for any other key. */
export function keptUnsettled(owner: string): ChatMessage[] {
  return kept.get(owner) ?? [];
}

/**
 * Applies a send outcome under the key the message was sent with, whether or not that
 * conversation is still open, and tells any open view of it.
 */
export function settleSend(owner: string, id: string, patch: DeliveryPatch): void {
  const msgs = kept.get(owner);
  if (msgs?.some((m) => m.id === id)) {
    recordUnsettled(
      owner,
      msgs.map((m) => (m.id === id ? { ...m, ...patch } : m)),
      true,
    );
  }
  for (const l of settleListeners) l(owner, id, patch);
}

export function onSendSettled(listener: SettleListener): () => void {
  settleListeners.add(listener);
  return () => settleListeners.delete(listener);
}

/** How many messages would be lost now by a reload or sign-out. */
export function unsettledCount(): number {
  return total();
}

/** Drops everything, once the session ended. */
export function discardUnsettled(): void {
  kept.clear();
  unkept.clear();
  changed();
}

// The session ended (sign-out, expiry, revocation): nothing typed under it outlives it.
// The shell identity becomes empty only then; an account or workspace switch sets the
// next identity directly, so switching discards nothing.
useSession.subscribe((s, prev) => {
  if (prev.user && !s.user) discardUnsettled();
});

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Live count for warnings (sign-out confirmation). */
export function useUnsettledCount(): number {
  return useSyncExternalStore(subscribe, total, total);
}

/**
 * The verified key for one conversation, or null when there is none. Every identity
 * part comes from the sign-in adapter's signed-in account, and only while the shell
 * session agrees with it, so a key never pairs two identities during a switch.
 */
export function useUnsettledKey(conversation: string | null): string | null {
  const { session } = useSignInSession();
  const user = useSession((s) => s.user);
  const workspace = useSession((s) => s.workspace);
  if (!conversation || session.status !== "signed-in" || !user) return null;
  const a = session.account;
  if (a.user.id !== user.id || (a.workspace?.id ?? null) !== (workspace?.id ?? null)) return null;
  return JSON.stringify([a.server, a.where, a.id, a.user.id, a.workspace?.id ?? null, conversation]);
}
