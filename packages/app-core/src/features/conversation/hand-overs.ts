import { type AgentEvent, HAND_OVER_CONFLICT, RpcError, relayCodeOf } from "@dewee/core";
import { useCallback, useSyncExternalStore } from "react";
import { clampRetryAfter } from "../../shell/app-status";
import type { RunOutcome } from "./chat-reducer";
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
  /** The server accepted it and its run has not been seen to end: the agent may still not get it. */
  | "taking"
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
  /** The run it started, once known. */
  runId?: string;
  /** That run's stream was cut: only the server can still tell how it ended (`settleTaken`). */
  cut?: boolean;
  /** When it was refused because the card is closed (epoch ms): the list read after that says what is left. */
  closed?: number;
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
/**
 * How long a hand-over may wait for the server's first word. The web relay sets no bound on a
 * streamed turn, and messages wait meanwhile; past this a person is asked. The desktop host gives
 * up after the same time.
 */
export const HAND_OVER_WAIT_MS = 90_000;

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

/** The one taken by `runId` whose end the server could not tell, and which nobody handed over again. */
const untoldOf = (runId: string | undefined) =>
  runId ? [...kept.values()].flatMap((cards) => Object.values(cards)).find((h) => h.state === "offered" && h.runId === runId) : undefined;

/** The runs hand-overs started since the app did: ids only, for a run's origin outlives what is kept of the card. */
const runs = new Set<string>();

/** Whether a setup card's answer, and no message, started this run, as far as this page saw. */
export const isHandOverRun = (runId: string | undefined): boolean => !!runId && runs.has(runId);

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
  runs.clear();
  for (const l of listeners) l();
}

keepUntilSignOut({ keys: () => kept.keys(), discard: (keys) => keys.forEach(forgetHandOvers) });

/** One of this conversation's answers is being handed over right now: a message waits for it. */
export function isHandingOver(owner: string | undefined): boolean {
  return Object.values(handOversOf(owner)).some((c) => c.state === "sending");
}

/** The server's reason for refusing a hand-over: its code, or what a general conflict says beside it. */
function reasonOf(error: unknown): string | undefined {
  const code = relayCodeOf(error);
  if (code !== HAND_OVER_CONFLICT || !(error instanceof RpcError)) return code;
  const { reason } = (error.details ?? {}) as { reason?: unknown };
  return typeof reason === "string" ? reason : code;
}

/**
 * What a refused hand-over leaves, by the server's reason. Only a code that says the agent has the
 * answer ends it. Refused for a run in flight, nothing was started and it is tried again: the
 * server takes each card's answer once, so an answer another window handed over is then refused as sent.
 */
function afterRefusal(error: unknown, refused = 0): KeptHandOver {
  const code = reasonOf(error);
  // The card is not offered by this; as a bare code the words say less.
  const closed = code === "action_closed" && relayCodeOf(error) === HAND_OVER_CONFLICT;
  if (closed) return { state: "done", closed: Date.now() };
  if (code === "continuation_sent") return { state: "done" };
  if (code === "setup_result_delivered") return { state: "unanswered" };
  if ((code === "run_in_progress" || code === "continuation_in_progress") && refused + 1 < MAX_REFUSED) {
    const asked = error instanceof RpcError && error.retryAfterMs !== undefined ? clampRetryAfter(error.retryAfterMs) : 0;
    const wait = Math.max(asked, Math.min(RETRY_FIRST_MS * 2 ** refused, RETRY_MAX_MS));
    return { state: "busy", refused: refused + 1, until: Date.now() + wait };
  }
  return { state: "offered" };
}

/** What the end of the run that took an answer leaves. A failed run may have ended before the agent had it. */
function afterRun(event: AgentEvent): KeptHandOver {
  const code = event.type === "run.failed" ? event.payload?.code : undefined;
  if (event.type === "run.completed" || code === "continuation_sent") return { state: "done" };
  return { state: code === "setup_result_delivered" ? "unanswered" : "offered" };
}

/**
 * The server says that no run is in flight in `owner`'s conversation, and how the last one ended
 * (`last`), or it does not tell at all. An answer accepted there whose run ended unseen follows
 * that; when nothing speaks of its run it is offered again, which is safe: the server takes each
 * card's answer once. `asked`: what was kept when the server was asked. One accepted since may
 * have started its run after that, and without an answer one whose stream still runs is told by it.
 */
export function settleTaken(owner: string, last?: { runId: string; outcome: RunOutcome }, asked: KeptHandOver[] = []): void {
  for (const h of Object.values(handOversOf(owner))) {
    if (h.state !== "taking") continue;
    const told = !!h.runId && last?.runId === h.runId;
    if (told || h.cut || asked.includes(h)) {
      // Its run is still named, for its end may only be on its way here.
      settleHandOver(h, told && last?.outcome === "completed" ? { state: "done" } : { state: "offered", runId: h.runId });
    }
  }
}

/**
 * Hands the next waiting answer of `owner` over with `send`, one at a time. It counts as being
 * handed over (`isHandingOver`) at once, until the server accepts it. That does not mean the agent
 * has it: its run is followed to its end with `watch`, also while another conversation is open.
 * `free`: no message is being sent. `here`: this conversation is still the one on screen.
 * True while an answer is on its way or waits its turn, so the messages waiting go after it.
 */
export function handOverNext(
  owner: string,
  {
    free,
    here,
    send,
    watch,
  }: {
    free: boolean;
    here: () => boolean;
    send: (id: string) => Promise<string | undefined>;
    watch: (listener: (event: AgentEvent) => void) => () => void;
  },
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
    let now = sending;
    const step = (next: KeptHandOver) => {
      settleHandOver(now, next);
      now = next;
    };
    let runId: string | undefined;
    const ran = (id: string | undefined) => {
      runId ??= id;
      if (runId) runs.add(runId);
    };
    let accepted = false;
    /** How its run ended, which may be told before the request itself is answered. */
    let ended: KeptHandOver | undefined;
    const stop = watch((event) => {
      if (!isKept(now)) {
        // Offered since, only because the server did not tell of its run: its end still counts.
        const untold = untoldOf(runId);
        if (!untold) return stop();
        now = untold;
      }
      // Past the wait below, a run that starts may be a message's.
      if (event.type === "run.started" && now.state !== "offered") ran(event.runId);
      // Until its own run is known, an end is another one's.
      if (!runId || (event.runId && event.runId !== runId)) return;
      if (event.type !== "run.completed" && event.type !== "run.failed" && event.type !== "run.cancelled") return;
      stop();
      ended = event.payload?.interrupted === true ? { state: "taking", runId, cut: true } : afterRun(event);
      if (accepted) step(ended);
    });
    const wait = setTimeout(() => step({ state: "offered" }), HAND_OVER_WAIT_MS);
    try {
      const started = await send(id);
      ran(started);
      accepted = true;
      step(ended ?? { state: "taking", runId });
    } catch (error) {
      stop();
      const known = ended?.state === "done" || ended?.state === "unanswered";
      step(ended && known ? ended : afterRefusal(error, waiting.refused));
    } finally {
      clearTimeout(wait);
    }
  })();
  return true;
}
