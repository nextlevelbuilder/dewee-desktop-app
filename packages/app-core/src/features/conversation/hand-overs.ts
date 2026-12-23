import { RpcError, relayCodeOf } from "@dewee/core";
import { useCallback, useSyncExternalStore } from "react";
import { clampRetryAfter } from "../../shell/app-status";
import { keepUntilSignOut, signOutsSettled } from "./verified-key";

/**
 * Handing the answers of setup cards to the agent, each in a turn of its own.
 *
 * An answer is stored by the server when it is given; the agent hears of it only through this
 * second step. What is left to hand over is therefore kept for the app session, outside the
 * screen, so that leaving the conversation does not lose it: a request already out finishes under
 * its own conversation, and one still waiting goes out once that conversation is open again. It is
 * not started while another conversation is open, because whether a run is in flight there is only
 * followed on screen, and the reply it starts would not be shown.
 *
 * Memory only, like unsettled messages (`unsettled.ts`), and only under a verified identity key,
 * so it never reaches another account or workspace; signing the account out on purpose discards
 * it. A reload ends it too: the server's list then says which answers the agent still waits for.
 */
export type HandOver =
  /** The answer itself is on its way to the server: nothing to hand over yet. */
  | "answering"
  /** Waiting for its turn: a run in flight, the connection, or a message being sent. */
  | "queued"
  /** Refused because a run is in flight, maybe another window's with this very answer; tried again later. */
  | "busy"
  | "sending"
  /** The agent may not have it; a person can hand it over again. */
  | "offered"
  /** The agent has it, but its reply did not finish. */
  | "unanswered"
  /** The agent has it. */
  | "done";

export interface KeptHandOver {
  state: HandOver;
  /** How often it was refused for a run in flight. */
  refused?: number;
  /** When a busy one is tried again (epoch ms). */
  until?: number;
}

type Kept = Readonly<Record<string, KeptHandOver>>;
const NONE: Kept = {};
/** What is kept, by conversation and then by card id. */
const kept = new Map<string, Kept>();
const listeners = new Set<() => void>();

/** How often a hand-over refused for a run in flight is tried before a person is asked. */
const MAX_REFUSED = 5;
const RETRY_FIRST_MS = 5_000;
const RETRY_MAX_MS = 30_000;

function put(owner: string, cards: Kept): void {
  if (Object.keys(cards).length) kept.set(owner, cards);
  else kept.delete(owner);
  for (const l of listeners) l();
}

const without = (cards: Kept, id: string): Kept => Object.fromEntries(Object.entries(cards).filter(([k]) => k !== id));

export function handOversOf(owner: string | undefined): Kept {
  return (owner && kept.get(owner)) || NONE;
}

export function useHandOvers(owner: string | undefined): Kept {
  const now = useCallback(() => handOversOf(owner), [owner]);
  return useSyncExternalStore(subscribe, now, now);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Keeps `next` for one card, replacing what was kept, and returns it for `settleHandOver`. */
export function keepHandOver(owner: string, id: string, next: KeptHandOver): KeptHandOver {
  put(owner, { ...handOversOf(owner), [id]: next });
  return next;
}

/**
 * Replaces `was` with `next` (undefined: nothing is left to say) wherever it is kept now. It does
 * nothing once `was` is gone: replaced by a newer step, or discarded with its account.
 */
export function settleHandOver(was: KeptHandOver, next: KeptHandOver | undefined): void {
  for (const [owner, cards] of kept) {
    const id = Object.keys(cards).find((k) => cards[k] === was);
    if (!id) continue;
    put(owner, next ? { ...cards, [id]: next } : without(cards, id));
    return;
  }
}

const isKept = (was: KeptHandOver) => [...kept.values()].some((cards) => Object.values(cards).includes(was));

/** Forgets the cards the agent is known to have, once a newer list speaks for them. */
export function forgetDone(owner: string): void {
  const cards = handOversOf(owner);
  const left = Object.fromEntries(Object.entries(cards).filter(([, c]) => c.state !== "done"));
  if (Object.keys(left).length < Object.keys(cards).length) put(owner, left);
}

/** The same conversation moved to another key, as verification finished: what is kept moves along. */
export function moveHandOvers(from: string, to: string): void {
  // What `to` says of an earlier opening is the list's to tell again.
  forgetDone(to);
  const cards = kept.get(from);
  if (!cards) return;
  kept.delete(from);
  put(to, { ...cards, ...handOversOf(to) });
}

/** A conversation without a verified key closed: what is left goes with it. */
export function forgetHandOvers(owner: string): void {
  if (kept.has(owner)) put(owner, NONE);
}

/** Drops everything this device holds, as a fresh app start does (tests start from it). */
export function discardHandOvers(): void {
  kept.clear();
  for (const l of listeners) l();
}

keepUntilSignOut({ keys: () => kept.keys(), discard: (keys) => keys.forEach(forgetHandOvers) });

/** One of this conversation's answers is being handed over right now: a message waits for it. */
export function isHandingOver(owner: string | undefined): boolean {
  return Object.values(handOversOf(owner)).some((c) => c.state === "sending");
}

/**
 * What a refused hand-over leaves, by the server's code. Only a code that says the agent has the
 * answer ends it. Refused for a run in flight, nothing was started and it is tried again: the
 * server takes each card's answer once, so an answer another window handed over is then refused as sent.
 */
function afterRefusal(error: unknown, refused = 0): KeptHandOver {
  const code = relayCodeOf(error);
  if (code === "continuation_sent") return { state: "done" };
  if (code === "setup_result_delivered") return { state: "unanswered" };
  if ((code === "run_in_progress" || code === "continuation_in_progress") && refused + 1 < MAX_REFUSED) {
    const asked = error instanceof RpcError && error.retryAfterMs !== undefined ? clampRetryAfter(error.retryAfterMs) : 0;
    const wait = Math.max(asked, Math.min(RETRY_FIRST_MS * 2 ** refused, RETRY_MAX_MS));
    return { state: "busy", refused: refused + 1, until: Date.now() + wait };
  }
  return { state: "offered" };
}

/**
 * Hands the next waiting answer of `owner` over with `send`. True while one is on its way or waits
 * for its turn, so that messages waiting on this device go after it and never beside it.
 * `free`: no message is being sent. `here`: this conversation is still the one on screen.
 */
export function handOverNext(
  owner: string,
  { free, here, send }: { free: boolean; here: () => boolean; send: (id: string) => Promise<unknown> },
): boolean {
  if (isHandingOver(owner)) return true;
  const [id, waiting] = Object.entries(handOversOf(owner)).find(([, c]) => c.state === "queued") ?? [];
  if (!id || !waiting) return false;
  if (!free) return true;
  const sending = keepHandOver(owner, id, { ...waiting, state: "sending" });
  void (async () => {
    // A sign-out being confirmed now may discard it: let that finish first.
    await signOutsSettled();
    if (!isKept(sending)) return;
    if (!here()) return settleHandOver(sending, waiting);
    try {
      await send(id);
      settleHandOver(sending, { state: "done" });
    } catch (error) {
      settleHandOver(sending, afterRefusal(error, waiting.refused));
    }
  })();
  return true;
}
