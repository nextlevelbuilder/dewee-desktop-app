import { CONSOLE_REQUIRED, isSetupActionId, RpcError, relayCodeOf, type SetupResponse, type Transport } from "@dewee/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAvailability, useRuntime } from "../../runtime";
import { classifyEffect } from "../../shared/effect-failure";
import { HELD_RECHECK_MS, useWithdrawal, withdraws } from "../../shared/held-read";
import { readFailure } from "../../shared/read-failure";
import { clampRetryAfter } from "../../shell/app-status";
import { forgetDone, handOversOf, type KeptHandOver, keepHandOver, settleHandOver, useHandOvers } from "./hand-overs";
import { isOpenCard, type ListedCard, parseListedCard, parseSetupList } from "./setup-card";
import { signOutCount } from "./verified-key";

/** How often the cards are read again while one waits for an answer that may come from elsewhere. */
export const OPEN_CARD_RECHECK_MS = 15_000;

/** Why an answer was not taken, or not here. */
export type AnswerProblem =
  /** The card changed or is being answered elsewhere; it was read again. */
  | "changed"
  /** Only an owner or admin may answer it. */
  | "forbidden"
  /** The sign-in lacks the permission: signing in again asks for it. */
  | "scope"
  | "gone"
  /** Answering here is off for this workspace. */
  | "off"
  /** Nothing was sent: the workspace is still being confirmed. */
  | "held"
  | "signed-out"
  | "limited"
  | "too-long"
  | "refused";

/** How the last answer to a card went; absent once nothing is left to say. */
export type AnswerState =
  | { phase: "sending" }
  /** The card is being read again before anything is said about the answer. */
  | { phase: "checking" }
  /** Whether the answer was taken is not known, and the card, read since, is still open. */
  | { phase: "unknown" }
  /** Whether the answer was taken is not known, and the card could not be read since. */
  | { phase: "unverified" }
  | { phase: "problem"; problem: AnswerProblem; retryAt?: number }
  /** The server says this one is finished in the console; `url` is its word, checked before use. */
  | { phase: "console"; url: unknown };

export interface SetupAnswering {
  cards: ListedCard[];
  /** The conversation's cards are being read and no read has answered yet. */
  loading: boolean;
  answers: Readonly<Record<string, AnswerState>>;
  handOvers: Readonly<Record<string, KeptHandOver>>;
  /** A run is in flight. */
  running: boolean;
  respond(id: string, response: SetupResponse): void;
  /** Reads the cards again after an answer whose outcome is not known. */
  check(id: string): void;
  handOver(id: string): void;
}

const NO_CARDS: ListedCard[] = [];
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** How many cards the server's list holds at most, the newest ones; it does not always say it left some out. */
const LIST_PAGE = 50;

/**
 * The newest cards of the conversation. When the server may have left some out, two kinds that must
 * not be lost are asked for by themselves: the open ones, and the answered ones whose answer the
 * agent has not got (only those are taken from the answered list, which may be long).
 */
async function readCards(transport: Transport, sessionKey: string, signal: AbortSignal): Promise<ListedCard[]> {
  const read = async (status?: "pending" | "resolved") =>
    parseSetupList(
      await transport.request("setup.actions.list", { sessionKey, ...(status ? { status } : {}) }, { signal, background: true }),
      sessionKey,
    );
  const newest = await read();
  if (!newest.truncated && newest.size < LIST_PAGE) return newest.cards;
  const [open, answered] = await Promise.all([read("pending"), read("resolved")]);
  const cards = new Map(open.cards.map((c) => [c.card.id, c]));
  const owed = answered.cards.filter((c) => c.card.supported && c.card.owed);
  for (const c of [...newest.cards, ...owed]) if (!cards.has(c.card.id)) cards.set(c.card.id, c);
  return [...cards.values()];
}

/** The wait a failed read's server asked for, until when (epoch ms); 0 when none. */
const heldUntil = (state: { error: unknown; errorUpdatedAt: number }): number =>
  state.error instanceof RpcError && state.error.retryAfterMs !== undefined
    ? state.errorUpdatedAt + clampRetryAfter(state.error.retryAfterMs)
    : 0;

const PROBLEM_OF_CODE: Readonly<Record<string, AnswerProblem>> = {
  action_closed: "changed",
  conflict: "changed",
  response_conflict: "changed",
  action_in_progress: "changed",
  forbidden: "forbidden",
  scope_required: "scope",
  not_found: "gone",
  client_unavailable: "off",
  unsupported: "off",
};

/**
 * What a failed answer means. Only an answer the server clearly refused, or one that never left,
 * is a problem to name; anything else may have been taken ("unknown").
 */
function problemOf(error: unknown, transport: Transport): { problem: AnswerProblem; retryAt?: number } | "unknown" {
  const known = PROBLEM_OF_CODE[relayCodeOf(error) ?? ""];
  if (known) return { problem: known };
  const f = classifyEffect(error, transport.state());
  if (f.held) return { problem: "held" };
  if (f.kind === "rate-limited") {
    return { problem: "limited", retryAt: Date.now() + clampRetryAfter(error instanceof RpcError ? error.retryAfterMs : undefined) };
  }
  if (f.mayHaveRun || !(error instanceof RpcError)) return "unknown";
  if (error.code === "REQUEST_TOO_LARGE") return { problem: "too-long" };
  if (error.code === "INVALID_REQUEST") return { problem: "refused" };
  if (f.kind === "signed-out") return { problem: "signed-out" };
  return f.kind === "denied" || f.kind === "not-member" ? { problem: "forbidden" } : "unknown";
}

/**
 * The setup cards of the person's own conversation, as the workspace holds them, and answering
 * them. Null while the server, the sign-in or the workspace does not offer it: cards are then only
 * shown, as they were streamed.
 *
 * The server's list is the one truth. It is read when the conversation opens, when a run ends or
 * shows a card, on reconnecting, when the page comes back, after every answer, and on a timer
 * (sooner while a card waits), never while hidden and never within a rate limit's wait. Nothing of
 * it, nor any answer, is stored. An answer is sent once per press and never again on its own: when
 * its outcome is not known the card is read again before the person may decide. What an answer
 * leaves to hand over is kept outside the screen (`hand-overs.ts`), and nothing else is.
 */
export function useSetupActions(c: {
  scope: string;
  /** The key what is left to hand over is kept under. */
  owner?: string;
  /** A key of the account whose view this is, and how often it had signed out on purpose at this render. */
  account?: string;
  signOuts: number;
  agentId?: string;
  /** The person's own conversation; undefined for any other. */
  sessionKey?: string;
  connected: boolean;
  /** A run is in flight: the agent may be taking an answer right now. */
  running: boolean;
  /** How many cards were streamed here. */
  streamed: number;
}): SetupAnswering | undefined {
  const { owner, account, signOuts, agentId, sessionKey, connected, running } = c;
  const { transport } = useRuntime();
  const queryClient = useQueryClient();
  const live = useAvailability("setup-actions") === "live" && !!sessionKey && !!agentId;
  const queryKey = useMemo(() => ["conversation", c.scope, "setup.actions", sessionKey], [c.scope, sessionKey]);
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => readCards(transport, sessionKey ?? "", signal),
    enabled: live,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    networkMode: "always",
    refetchOnWindowFocus: (q) => Date.now() >= heldUntil(q.state),
    refetchInterval: (q) => {
      const { data, error, errorUpdatedAt } = q.state;
      if (error && withdraws(readFailure(error, transport.state()))) return false;
      const every =
        !error && data?.some((l) => l.card.supported && l.card.ask && isOpenCard(l.card)) ? OPEN_CARD_RECHECK_MS : HELD_RECHECK_MS;
      return Math.max(every, heldUntil({ error, errorUpdatedAt }) - Date.now());
    },
  });
  const withdrawn = withdraws(useWithdrawal(query, queryKey)) && query.isError;

  const [answers, setAnswers] = useState<Record<string, AnswerState>>({});
  const handOvers = useHandOvers(owner);
  /** Cards with an answer on its way or being checked, so a second press sends nothing. */
  const busy = useRef(new Set<string>());
  /** Changes with the account, workspace or conversation, and once the account signs out on purpose, so a late reply finds another one and is dropped. */
  const visit = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another conversation, account or workspace, or a sign-out on purpose, is exactly what starts over
  useEffect(() => {
    setAnswers({});
    return () => {
      visit.current += 1;
      busy.current.clear();
    };
  }, [queryKey, agentId, transport, live, signOuts]);
  // What was handed over before this opening is the coming list's to tell.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only an opening, not the key that verification changes
  useEffect(() => {
    if (owner) forgetDone(owner);
  }, [queryKey]);
  // An answer of unknown outcome whose card is read again as still open left nothing to hand over.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new read says so, not one from before the answer
  useEffect(() => {
    for (const { card } of query.data ?? []) {
      const held = handOvers[card.id];
      if (held?.state === "offered" && isOpenCard(card) && !busy.current.has(card.id)) settleHandOver(held, undefined);
    }
  }, [query.dataUpdatedAt]);
  // A card the list no longer holds has no hand-over left to follow.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new read says so, not one from before the answer
  useEffect(() => {
    const listed = query.data;
    if (!listed) return;
    for (const [id, h] of Object.entries(handOvers))
      if (h.state === "taking" && !listed.some((l) => l.card.id === id)) settleHandOver(h, undefined);
  }, [query.dataUpdatedAt]);
  // The list read after a card was found closed says whether its answer is still owed.
  useEffect(() => {
    for (const h of Object.values(handOvers)) if (h.closed && query.dataUpdatedAt >= h.closed) settleHandOver(h, undefined);
  }, [query.dataUpdatedAt, handOvers]);

  const say = useCallback((id: string, state: AnswerState | undefined) => {
    setAnswers(({ [id]: _, ...rest }) => (state ? { ...rest, [id]: state } : rest));
  }, []);

  const { refetch } = query;
  /** The cards as the server has them now; null when they could not be read (or may not be asked for yet). */
  const reread = useCallback(async (): Promise<ListedCard[] | null> => {
    const state = queryClient.getQueryState(queryKey);
    if (state && Date.now() < heldUntil(state)) return null;
    const read = await refetch();
    return read.isSuccess ? read.data : null;
  }, [queryClient, queryKey, refetch]);

  // A run that ends, a card it shows and a connection that is back each mean the list may be behind.
  const wasRunning = useRef(running);
  const wasStreamed = useRef(c.streamed);
  const wasConnected = useRef(connected);
  useEffect(() => {
    const ended = wasRunning.current && !running;
    const shown = c.streamed > wasStreamed.current;
    const back = connected && !wasConnected.current;
    wasRunning.current = running;
    wasStreamed.current = c.streamed;
    wasConnected.current = connected;
    // The first read, still out, answers for the opening itself.
    if (!live || !connected || !(ended || shown || back) || queryClient.getQueryState(queryKey)?.fetchStatus === "fetching") return;
    const at = visit.current;
    void reread().then((cards) => {
      // Read after the run that took an answer: the list now says whether the agent has it.
      if (cards && ended && owner && visit.current === at && !wasRunning.current) forgetDone(owner);
    });
  }, [live, running, c.streamed, connected, reread, queryClient, queryKey, owner]);

  // An answer sent before this opening was settled meanwhile: only a new read shows the card as it is.
  const answering = Object.keys(handOvers)
    .filter((id) => handOvers[id]?.state === "answering")
    .join();
  const wasAnswering = useRef({ owner, ids: answering });
  useEffect(() => {
    const was = wasAnswering.current;
    wasAnswering.current = { owner, ids: answering };
    const settled = was.owner === owner && was.ids.split(",").some((id) => id && !busy.current.has(id) && !answering.includes(id));
    if (live && settled) void queryClient.cancelQueries({ queryKey, exact: true }).then(reread);
  }, [live, owner, answering, queryClient, queryKey, reread]);

  // One refused because its card is closed: no read that began before counts, so the list is read anew.
  const closed = Math.max(0, ...Object.values(handOvers).map((h) => h.closed ?? 0));
  useEffect(() => {
    if (live && closed) void queryClient.cancelQueries({ queryKey, exact: true }).then(reread);
  }, [live, closed, queryClient, queryKey, reread]);

  // One refused for a run in flight waits for its next try.
  useEffect(() => {
    const timers = Object.values(handOvers)
      .filter((h) => h.state === "busy")
      .map((h) => setTimeout(() => settleHandOver(h, { ...h, state: "queued" }), Math.max(0, (h.until ?? 0) - Date.now())));
    return () => timers.forEach(clearTimeout);
  }, [handOvers]);

  /** Says what became of an answer whose outcome is not known, from a fresh read. */
  const settleUnknown = useCallback(
    async (id: string, at: number, asked: KeptHandOver | undefined) => {
      say(id, { phase: "checking" });
      const cards = await reread();
      if (visit.current !== at) return;
      const card = cards?.find((l) => l.card.id === id)?.card;
      if (!card) return say(id, { phase: "unverified" });
      if (isOpenCard(card)) {
        if (asked) settleHandOver(asked, undefined);
        return say(id, { phase: "unknown" });
      }
      // It closed, by this answer or another: the card says how. Whether the agent heard is not
      // known, so the hand-over stays offered.
      say(id, undefined);
    },
    [reread, say],
  );

  /** The account signed out on purpose since this was rendered: nothing pressed there counts any more. */
  const signedOut = useCallback(() => signOutCount(account) !== signOuts, [account, signOuts]);

  const respond = useCallback(
    async (id: string, response: SetupResponse) => {
      if (!live || !owner || signedOut() || busy.current.has(id)) return;
      const at = visit.current;
      const here = () => visit.current === at;
      busy.current.add(id);
      say(id, { phase: "sending" });
      // Kept from here on, so that what the reply leaves to hand over is not lost with the screen.
      const answering = keepHandOver(owner, id, { state: "answering" });
      const offered: KeptHandOver = { state: "offered" };
      try {
        let raw: unknown;
        try {
          raw = await transport.request("setup.actions.respond", { actionId: id, response });
        } catch (error) {
          const failed = relayCodeOf(error) === CONSOLE_REQUIRED ? undefined : problemOf(error, transport);
          settleHandOver(answering, failed === "unknown" ? offered : undefined);
          if (!here()) return;
          if (!failed) {
            const details = error instanceof RpcError ? error.details : undefined;
            say(id, { phase: "console", url: isRec(details) ? details.console_url : undefined });
            return;
          }
          if (failed === "unknown") return await settleUnknown(id, at, offered);
          say(id, { phase: "problem", ...failed });
          if (failed.problem !== "held" && failed.problem !== "signed-out") void reread();
          return;
        }
        const taken = isRec(raw) ? parseListedCard(raw.action, sessionKey ?? "") : null;
        const read = isRec(raw) && !!taken?.card.supported && taken.card.id === id;
        const next = isRec(raw) ? raw.continuation : undefined;
        const mine =
          isRec(next) &&
          next.session_key === sessionKey &&
          next.agent_key === agentId &&
          isSetupActionId(next.setup_action_id) &&
          next.setup_action_id.toLowerCase() === id;
        settleHandOver(answering, !read ? offered : mine ? { state: "queued" } : undefined);
        // Another conversation, or this one opened anew: its answers and its read are left alone.
        if (!here()) return;
        if (!taken || !read) return await settleUnknown(id, at, offered);
        // A list read that began before the answer must not bring the open card back.
        await queryClient.cancelQueries({ queryKey, exact: true });
        queryClient.setQueryData<ListedCard[]>(queryKey, (held) => held?.map((l) => (l.card.id === id ? taken : l)));
        say(id, undefined);
        void reread();
      } finally {
        if (here()) busy.current.delete(id);
      }
    },
    [live, owner, signedOut, transport, sessionKey, agentId, queryClient, queryKey, say, reread, settleUnknown],
  );

  const check = useCallback(
    async (id: string) => {
      if (busy.current.has(id)) return;
      const at = visit.current;
      busy.current.add(id);
      try {
        await settleUnknown(id, at, handOversOf(owner)[id]);
      } finally {
        if (visit.current === at) busy.current.delete(id);
      }
    },
    [settleUnknown, owner],
  );

  const handOver = useCallback(
    (id: string) => {
      if (owner && !signedOut()) keepHandOver(owner, id, { state: "queued" });
    },
    [owner, signedOut],
  );
  // An answer sent before this opening is still on its way.
  const shown = useMemo(() => {
    const sent = answering.split(",").filter((id) => id && !answers[id]);
    return sent.length ? { ...answers, ...Object.fromEntries(sent.map((id) => [id, { phase: "sending" } as const])) } : answers;
  }, [answers, answering]);
  const cards = live && !withdrawn ? (query.data ?? NO_CARDS) : NO_CARDS;
  const loading = query.isLoading;
  return useMemo(
    () =>
      live
        ? {
            cards,
            loading,
            answers: shown,
            handOvers,
            running,
            respond: (id, r) => void respond(id, r),
            check: (id) => void check(id),
            handOver,
          }
        : undefined,
    [live, cards, loading, shown, handOvers, running, respond, check, handOver],
  );
}
