import { CONSOLE_REQUIRED, isSetupActionId, RpcError, relayCodeOf, type SetupResponse, type Transport } from "@dewee/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAvailability, useRuntime } from "../../runtime";
import { classifyEffect } from "../../shared/effect-failure";
import { HELD_RECHECK_MS, useWithdrawal, withdraws } from "../../shared/held-read";
import { readFailure } from "../../shared/read-failure";
import { clampRetryAfter } from "../../shell/app-status";
import { isOpenCard, type ListedCard, parseListedCard, parseSetupList } from "./setup-card";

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

/** Handing a stored answer to the agent, in a turn of its own. */
export type HandOver =
  /** Waiting for the run in flight, or for the connection. */
  | "queued"
  | "sending"
  /** The agent may not have it yet; a person can hand it over again. */
  | "offered"
  /** The agent has it, but its reply did not finish. */
  | "unanswered";

export interface SetupAnswering {
  cards: ListedCard[];
  /** The conversation's cards are being read and no read has answered yet. */
  loading: boolean;
  answers: Readonly<Record<string, AnswerState>>;
  handOvers: Readonly<Record<string, HandOver>>;
  respond(id: string, response: SetupResponse): void;
  /** Reads the cards again after an answer whose outcome is not known. */
  check(id: string): void;
  handOver(id: string): void;
}

const NO_CARDS: ListedCard[] = [];
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Every card of the conversation; when the server cuts the list, open ones are asked for by themselves. */
async function readCards(transport: Transport, sessionKey: string, signal: AbortSignal): Promise<ListedCard[]> {
  const read = async (status?: "pending") =>
    parseSetupList(
      await transport.request("setup.actions.list", { sessionKey, ...(status ? { status } : {}) }, { signal, background: true }),
      sessionKey,
    );
  const newest = await read();
  if (!newest.truncated) return newest.cards;
  const cards = new Map((await read("pending")).cards.map((c) => [c.card.id, c]));
  for (const c of newest.cards) if (!cards.has(c.card.id)) cards.set(c.card.id, c);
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
 * its outcome is not known the card is read again before the person may decide.
 */
export function useSetupActions(c: {
  scope: string;
  agentId?: string;
  /** The person's own conversation; undefined for any other. */
  sessionKey?: string;
  connected: boolean;
  /** A run is in flight, so an answer waits for its end to be handed over. */
  running: boolean;
  /** How many cards were streamed here. */
  streamed: number;
  onHandOver(): void;
}): SetupAnswering | undefined {
  const { agentId, sessionKey, connected, running, onHandOver } = c;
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
  const [handOvers, setHandOvers] = useState<Record<string, HandOver>>({});
  /** Cards with an answer on its way or being checked, so a second press sends nothing. */
  const busy = useRef(new Set<string>());
  const handing = useRef(false);
  /** Changes with the account, workspace or conversation, so a late reply finds another one and is dropped. */
  const visit = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another conversation, account or workspace is exactly what starts over
  useEffect(() => {
    setAnswers({});
    setHandOvers({});
    return () => {
      visit.current += 1;
      busy.current.clear();
      handing.current = false;
    };
  }, [queryKey, agentId, transport, live]);

  const say = useCallback((id: string, state: AnswerState | undefined) => {
    setAnswers(({ [id]: _, ...rest }) => (state ? { ...rest, [id]: state } : rest));
  }, []);
  const hand = useCallback((id: string, state: HandOver | undefined) => {
    setHandOvers(({ [id]: _, ...rest }) => (state ? { ...rest, [id]: state } : rest));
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
    if (live && connected && (ended || shown || back) && queryClient.getQueryState(queryKey)?.fetchStatus !== "fetching") void reread();
  }, [live, running, c.streamed, connected, reread, queryClient, queryKey]);

  /** Says what became of an answer whose outcome is not known, from a fresh read. */
  const settleUnknown = useCallback(
    async (id: string, at: number) => {
      say(id, { phase: "checking" });
      const cards = await reread();
      if (visit.current !== at) return;
      const card = cards?.find((l) => l.card.id === id)?.card;
      if (!card) return say(id, { phase: "unverified" });
      if (isOpenCard(card)) return say(id, { phase: "unknown" });
      // It closed, by this answer or another: the card says how. Whether the agent heard is not known.
      say(id, undefined);
      if (card.supported && card.status === "resolved") hand(id, "offered");
    },
    [reread, say, hand],
  );

  const respond = useCallback(
    async (id: string, response: SetupResponse) => {
      if (!live || busy.current.has(id)) return;
      const at = visit.current;
      const here = () => visit.current === at;
      busy.current.add(id);
      say(id, { phase: "sending" });
      try {
        let raw: unknown;
        try {
          raw = await transport.request("setup.actions.respond", { actionId: id, response });
        } catch (error) {
          if (!here()) return;
          if (relayCodeOf(error) === CONSOLE_REQUIRED) {
            const details = error instanceof RpcError ? error.details : undefined;
            say(id, { phase: "console", url: isRec(details) ? details.console_url : undefined });
            return;
          }
          const failed = problemOf(error, transport);
          if (failed === "unknown") return await settleUnknown(id, at);
          say(id, { phase: "problem", ...failed });
          if (failed.problem !== "held" && failed.problem !== "signed-out") void reread();
          return;
        }
        if (!here()) return;
        const taken = isRec(raw) ? parseListedCard(raw.action, sessionKey ?? "") : null;
        if (!isRec(raw) || !taken?.card.supported || taken.card.id !== id) return await settleUnknown(id, at);
        // A list read that began before the answer must not bring the open card back.
        await queryClient.cancelQueries({ queryKey, exact: true });
        if (!here()) return;
        queryClient.setQueryData<ListedCard[]>(queryKey, (held) => held?.map((l) => (l.card.id === id ? taken : l)));
        say(id, undefined);
        const next = raw.continuation;
        const mine =
          isRec(next) &&
          next.session_key === sessionKey &&
          next.agent_key === agentId &&
          isSetupActionId(next.setup_action_id) &&
          next.setup_action_id.toLowerCase() === id;
        if (mine) hand(id, "queued");
        void reread();
      } finally {
        if (here()) busy.current.delete(id);
      }
    },
    [live, transport, sessionKey, agentId, queryClient, queryKey, say, hand, reread, settleUnknown],
  );

  const check = useCallback(
    async (id: string) => {
      if (busy.current.has(id)) return;
      const at = visit.current;
      busy.current.add(id);
      try {
        await settleUnknown(id, at);
      } finally {
        if (visit.current === at) busy.current.delete(id);
      }
    },
    [settleUnknown],
  );

  // An answer is handed to the agent once no run is in flight, in one turn of its own. The server
  // takes each card's answer once, so a second hand-over is refused there too.
  const queued = Object.keys(handOvers).find((id) => handOvers[id] === "queued");
  useEffect(() => {
    if (!live || !queued || !connected || running || handing.current) return;
    const at = visit.current;
    handing.current = true;
    hand(queued, "sending");
    onHandOver();
    transport.request("chat.send", { agentId, sessionKey, message: "", stream: true, setupActionId: queued }).then(
      () => {
        if (visit.current !== at) return;
        handing.current = false;
        hand(queued, undefined);
      },
      (error: unknown) => {
        if (visit.current !== at) return;
        handing.current = false;
        const code = relayCodeOf(error);
        // Already handed over, here or in another window.
        if (code === "conflict" || code === "action_closed") hand(queued, undefined);
        else hand(queued, code === "setup_result_delivered" ? "unanswered" : "offered");
      },
    );
  }, [live, queued, connected, running, transport, agentId, sessionKey, hand, onHandOver]);

  const handOver = useCallback((id: string) => hand(id, "queued"), [hand]);
  const cards = live && !withdrawn ? (query.data ?? NO_CARDS) : NO_CARDS;
  const loading = query.isLoading;
  return useMemo(
    () =>
      live
        ? { cards, loading, answers, handOvers, respond: (id, r) => void respond(id, r), check: (id) => void check(id), handOver }
        : undefined,
    [live, cards, loading, answers, handOvers, respond, check, handOver],
  );
}
