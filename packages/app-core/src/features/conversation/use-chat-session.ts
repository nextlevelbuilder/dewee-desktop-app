import {
  type AgentEvent,
  classifyError,
  type MediaRef,
  type RequestOptions,
  RpcError,
  relayCodeOf,
  routeMissing,
  type Transport,
} from "@dewee/core";
import { type QueryFunctionContext, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useAvailability, useConnectionState, useGateReason, useRuntime } from "../../runtime";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { useRetryInPlace } from "../../shared/retry-action";
import { clampRetryAfter } from "../../shell/app-status";
import { useSession } from "../../shell/session";
import {
  type ChatState,
  chatReducer,
  hasLanded,
  initialChatState,
  isRunActive,
  messageRows,
  type RunOutcome,
  type RunState,
  visibleMessages,
  withListedCards,
} from "./chat-reducer";
import { clearDeliveredImages } from "./delivered-image-store";
import { sendFailure } from "./errors";
import {
  askedSince,
  type FollowedRun,
  firstRun,
  followedRun,
  followRun,
  questionAnswered,
  questionOf,
  replyStored,
  rowBeforeRun,
  seeFirstRun,
  startedRun,
  unseenFirstRun,
} from "./followed-run";
import {
  forgetHandOvers,
  handOverNext,
  handOversOf,
  isHandingOver,
  isHandOverRun,
  moveHandOvers,
  settleTaken,
  useHandOvers,
} from "./hand-overs";
import { keepCards, keptCards } from "./kept-cards";
import { clearLocalPreviews } from "./local-image-previews";
import { type HistoryPage, parseAgentEvent, parseHistoryPage } from "./parse";
import { scopeOf, useConversationScope } from "./scope";
import type { ChatMessage } from "./types";
import {
  checksInFlight,
  forgetUnkept,
  isUnsettled,
  keptUnsettled,
  onSendSettled,
  recordUnsettled,
  sendsInFlight,
  settleSend,
} from "./unsettled";
import { typeRefusal } from "./use-attachments";
import { useSetupActions } from "./use-setup-actions";
import { signOutCount, signOutsSettled, useSignOutCount, useVerifiedKey } from "./verified-key";

/** A message sent from here: the run chat.send named for it, or else the one seen to start meanwhile, which is a guess. */
type Asked = { id: string; text: string; to: string; runId?: string; seen?: string };

/** How long after a turn the conversation list is read again for the name the Gateway gives it. */
const TITLE_SETTLE_MS = 8_000;

type HistoryTarget = {
  scope: string;
  agentId?: string;
  sessionKey?: string;
  meId?: string;
  ownSession: boolean;
  /** Earlier pages are shown: the newest read keeps starting here (`OlderPages.floor`). */
  since?: string;
};

/** One read of a conversation's newest history, cancelled only through `options.signal`. */
async function readHistory(transport: Transport, c: HistoryTarget, options?: RequestOptions): Promise<HistoryPage> {
  const target = { agentId: c.agentId, sessionKey: c.sessionKey };
  const raw = await transport.request("chat.history", c.since === undefined ? target : { ...target, since: c.since }, options);
  return parseHistoryPage(raw, { meId: c.meId, ownSession: c.ownSession });
}

/**
 * One conversation's history query for the screen. Its read hands over the query's signal
 * (`readRequest`), so leaving the conversation cancels it. A "Check and retry" never goes
 * through it: TanStack Query would join a screen fetch already in flight, and cancel it
 * with the screen.
 */
function historyQuery(transport: Transport, c: HistoryTarget) {
  return {
    queryKey: ["conversation", c.scope, "chat.history", c.agentId, c.sessionKey],
    queryFn: async (ctx: QueryFunctionContext) => readHistory(transport, c, readRequest(ctx)),
  };
}

export interface ChatTarget {
  agentId: string;
  sessionKey: string;
  /** Display name for replies from `agentId`. */
  agentName: string;
  /** Names for other agents that may reply in the same conversation (rooms). */
  agentNames?: Record<string, string>;
  /**
   * The caller's own agent session (from their `sessions.list`): user-role messages in its
   * history are theirs even without an author. Shared rooms leave this off.
   */
  ownSession?: boolean;
  /**
   * The conversation may address another agent in the same session (demo rooms only).
   * Without it every message goes to `agentId`; the client never invents routing.
   */
  routing?: boolean;
}

const NO_MESSAGES: ChatMessage[] = [];

/** True when a message read before comes back under the same id with other words. */
function rewritten(before: ChatMessage[], after: ChatMessage[]): boolean {
  const text = new Map(before.map((m) => [m.id, m.text]));
  return after.some((m) => text.has(m.id) && text.get(m.id) !== m.text);
}

function newClientId(): string {
  return `c-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
}

/** How the server says a run ended. */
export interface LastRun {
  runId: string;
  outcome: RunOutcome;
}

const OUTCOMES: ReadonlySet<unknown> = new Set<RunOutcome>(["completed", "failed", "cancelled"]);

/** The status answer's `last_run`, or undefined for one that is missing or not understood: the outcome is then unknown. */
function parseLastRun(v: unknown): LastRun | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const { run_id: runId, outcome } = v as Record<string, unknown>;
  return typeof runId === "string" && runId && OUTCOMES.has(outcome) ? { runId, outcome: outcome as RunOutcome } : undefined;
}

/**
 * Reads `chat.session.status` defensively. A run is in flight for `{status:"running"}`, or for
 * `running` or `isRunning` set to `true`; it is ended for a status that names an outcome, or for
 * either flag set to `false`. Only a boolean flag counts, and anything else is unknown (null),
 * which never clears a run: so is any other status, whatever the flag beside it says. The run id
 * is `runId` or the relay's `run_id`; how an ended run ended is `last_run`.
 */
export function parseRunStatus(v: unknown): { running: true; runId?: string } | { running: false; lastRun?: LastRun } | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  const flag = typeof r.running === "boolean" ? r.running : typeof r.isRunning === "boolean" ? r.isRunning : undefined;
  if (r.status === "running" || flag === true) {
    const runId = typeof r.runId === "string" ? r.runId : typeof r.run_id === "string" ? r.run_id : undefined;
    return runId ? { running: true, runId } : { running: true };
  }
  if (typeof r.status === "string" ? !OUTCOMES.has(r.status) : flag !== false) return null;
  const lastRun = parseLastRun(r.last_run);
  return lastRun ? { running: false, lastRun } : { running: false };
}

/** The first re-check of a run this page did not start; each later one waits twice as long, up to the cap. */
export const RUN_RECHECK_FIRST_MS = 5_000;
export const RUN_RECHECK_MAX_MS = 30_000;
/**
 * How long messages waiting for a connection are held for the run-status read that a reconnect
 * or an opening asks. Past it they go out as before, and the server's refusal of a turn beside a
 * run in flight stays the backstop.
 */
export const OUTBOX_STATUS_WAIT_MS = 5_000;
/**
 * How long messages waiting for a connection wait for a run in flight whose status reads all
 * fail. A run whose status cannot be read is never taken for ended, so without this bound they
 * would wait as long as the reads keep failing; past it they go out, as with no read at all.
 */
export const OUTBOX_RUN_UNKNOWN_MS = 30_000;

/**
 * Answers that say this member cannot have the conversation's run status: the server keeps none
 * for it, the flag is off, or this member's role, membership or sign-in does not allow it. Off
 * for the conversation, failing closed; asking again would only be refused again.
 */
const STATUS_OFF_CODES: ReadonlySet<string> = new Set([
  "unsupported",
  "not_found",
  "client_unavailable",
  "forbidden",
  "membership_suspended",
  "scope_required",
]);
/** A host or web build without the status method, or a denial without a relay code. */
const STATUS_ABSENT_CODES: ReadonlySet<string> = new Set(["METHOD_NOT_FOUND", "NOT_IMPLEMENTED", "PERMISSION_DENIED"]);

function statusOff(error: unknown): boolean {
  const code = relayCodeOf(error);
  if (code && STATUS_OFF_CODES.has(code)) return true;
  return routeMissing(error) || (error instanceof RpcError && STATUS_ABSENT_CODES.has(error.code));
}

/**
 * What one status read decided: the run is in flight or ended; the server refused the read for
 * this conversation; the answer could not be had or read (ask again later); the answer is about
 * a run or conversation no longer on screen; or ask again after a rate limit's wait.
 */
type RunCheck = "running" | "ended" | "refused" | "unknown" | "stale" | { waitMs: number };

/** The run a status answer is about: the active run's id and whether this page started it, or null for none. */
function activeRunKey(run: RunState | null): string | null {
  return run && isRunActive(run) ? JSON.stringify([run.runId ?? null, !!run.resumed]) : null;
}

/** The account of `verified` signed out on purpose after `signOuts` was read: what was read with it may not be kept or sent any more. */
function signedOutSince(verified: string | undefined, signOuts = 0): boolean {
  return signOutCount(verified) !== signOuts;
}

/**
 * One agent conversation over Gateway RPC v3: history through TanStack Query, streaming
 * through the `agent` event channel, plus an on-device outbox. Messages typed while
 * offline are queued and sent once connected; a send whose outcome is unknown is
 * reconciled against history before it is ever sent again, and never resent when that
 * check itself cannot complete.
 */
export function useChatSession(target: ChatTarget | null) {
  const { transport } = useRuntime();
  const me = useSession((s) => s.user);
  const scope = useConversationScope();
  const connection = useConnectionState();
  const runStatus = useAvailability("run-status");
  /** The server reports the run status read for this workspace; without it nothing asks. */
  const statusOn = runStatus === "live" || runStatus === "demo";
  const statusOnRef = useRef(statusOn);
  statusOnRef.current = statusOn;
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const stateRef = useRef<ChatState>(state);
  stateRef.current = state;
  /**
   * What was sent in the conversation on screen, so "Ask again" repeats the question of the run
   * that failed: `last` the message that was the last turn, null when a setup card's answer was,
   * and `named` every message by the run the server says it started. `waiting`: how many the server
   * has not answered yet.
   */
  const asked = useRef<{ last: Asked | null; named: Map<string, Asked>; waiting: number }>({ last: null, named: new Map(), waiting: 0 });
  const agentId = target?.agentId;
  const sessionKey = target?.sessionKey;
  const ownSession = !!target?.ownSession;
  const routing = !!target?.routing;
  const conversation = agentId && sessionKey ? JSON.stringify([agentId, sessionKey]) : null;
  // Unsettled messages are kept across switches only under a verified identity key.
  const keepKey = useVerifiedKey(conversation);
  const owner = keepKey ?? (conversation ? JSON.stringify(["unverified", scope, conversation]) : undefined);
  // Also while the view is unverified for now: what it shows still belongs to that account.
  const account = keepKey ?? state.verified;
  const signOuts = useSignOutCount(account ?? null);
  /** What is left to hand over here, also while the setup cards are switched off. */
  const handOvers = useHandOvers(owner);
  /** The owner on screen now, read after an await to tell whether the user switched away meanwhile. */
  const ownerNow = useRef(owner);
  ownerNow.current = owner;
  const queryClient = useQueryClient();
  // The Gateway names a conversation from its first exchange, after the turn ends and off the
  // turn's path. The list is read again once the turn is sent and once more a little later, so
  // a new name reaches the sidebar, header and composer without a reload. Both reads are
  // ordinary list reads under this account and workspace; a switch meanwhile reads the new one.
  const titleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(titleTimer.current), []);
  const refreshTitles = useCallback(() => {
    const key = ["conversation", scope, "sessions.list"];
    void queryClient.invalidateQueries({ queryKey: key });
    clearTimeout(titleTimer.current);
    titleTimer.current = setTimeout(() => void queryClient.invalidateQueries({ queryKey: key }), TITLE_SETTLE_MS);
  }, [queryClient, scope]);
  /** The conversation under the shell's account and workspace; the owner may change within it as verification does. */
  const base = conversation ? JSON.stringify([scope, conversation]) : undefined;
  const lastBase = useRef<string | undefined>(undefined);
  /** What the state has, or gets in the commit under way. */
  const loaded = useRef<Pick<ChatState, "owner" | "verified" | "signOuts">>({});
  /** Earlier owners of the conversation on screen, so a send outcome under one still reaches it. */
  const aliases = useRef(new Set<string>());
  // The run in flight here, remembered so its outcome can be told from another run's after its
  // events stop reaching this page. Under a verified key it is remembered across a reload too.
  const following = useRef<{ owner: string; run: FollowedRun } | null>(null);
  const followedBy = useCallback((from: string): FollowedRun | undefined => {
    if (following.current?.owner === from) return following.current.run;
    return stateRef.current.keep && stateRef.current.owner === from ? followedRun(from) : undefined;
  }, []);
  /** The run followed last, so that a failure on screen can still be told apart once nothing is left to follow. */
  const lastFollowed = useRef<FollowedRun | undefined>(undefined);
  /** Whether the last message sent from here is known to have started another run than `runId`. */
  const askedOther = useCallback((runId: string | undefined) => {
    const known = asked.current.last?.runId ?? asked.current.last?.seen;
    return !!known && !!runId && known !== runId;
  }, []);
  /** Whether a run the server named no message for may be any of several messages sent from here. */
  const askedSeveral = useCallback(() => asked.current.waiting > 1, []);
  /** The message sent from here that started `run`: the one the server named it for, or else the last one, unless that started another. */
  const askedBy = useCallback(
    ({ runId, resumed }: Pick<RunState, "runId" | "resumed">): Asked | null => {
      const named = runId ? asked.current.named.get(runId) : undefined;
      if (named) return named;
      const mine = asked.current.last;
      if (!mine || isHandOverRun(runId) || firstRun(runId) || askedOther(runId) || askedSeveral()) return null;
      return (runId && mine.seen === runId) || !resumed ? mine : null;
    },
    [askedOther, askedSeveral],
  );
  /** Only this owner's state is ever shown, so nothing from a previous conversation or identity flashes by. */
  const current = state.owner === owner;

  // While earlier pages are shown, the newest read keeps starting where they end.
  const since = current ? state.older?.floor : undefined;
  const historyOptions = historyQuery(transport, { scope, agentId, sessionKey, meId: me?.id, ownSession, since });
  const history = useQuery({
    ...historyOptions,
    enabled: !!agentId && !!sessionKey,
    ...useReadRetry(historyOptions.queryKey),
    // The transport, not the browser's online flag, knows whether the Gateway is reachable.
    networkMode: "always",
  });
  const headRef = useRef(history.data);
  headRef.current = history.data;
  const refetchedFor = useRef<HistoryPage | undefined>(undefined);

  const historyShown = useRetryInPlace({ ...history, queryKey: historyOptions.queryKey });

  /** The read of an earlier page in flight, stopped when the conversation, account or workspace changes. */
  const olderRead = useRef<AbortController | null>(null);
  const [olderFailure, setOlderFailure] = useState<{ error: unknown } | null>(null);
  const [olderBusy, setOlderBusy] = useState(false);
  /** Conversations (under their account and workspace) whose status read said "not here", while open. */
  const statusRefused = useRef(new Set<string>());
  /** Cancels this conversation's status reads that no effect owns (on reconnect, after a stop). */
  const statusReads = useRef<AbortController | null>(null);
  useEffect(() => {
    // `base` is the dependency: each conversation (under its account and workspace) reads its own pages.
    const open = base;
    const reads = new AbortController();
    statusReads.current = reads;
    return () => {
      olderRead.current?.abort();
      olderRead.current = null;
      setOlderBusy(false);
      setOlderFailure(null);
      reads.abort();
      // Reopening the conversation asks again: a refusal holds only while it stays open.
      if (open) statusRefused.current.delete(open);
    };
  }, [base]);

  // Keep the store in step with this conversation, under the owner the state belongs to.
  // This runs before the effect below: when one commit brings both a change here and a new owner,
  // that effect clears the old owner last, and nothing is left under both.
  // A state from before its account signed out on purpose is never written back.
  useEffect(() => {
    if (state.owner && !signedOutSince(state.verified, state.signOuts)) recordUnsettled(state.owner, state.local, !!state.keep);
  }, [state.owner, state.keep, state.verified, state.signOuts, state.local]);
  useEffect(() => {
    if (state.owner && state.keep && state.cards && !signedOutSince(state.verified, state.signOuts)) keepCards(state.owner, state.cards);
  }, [state.owner, state.keep, state.verified, state.signOuts, state.cards]);

  // A new conversation or identity starts clean, apart from its own kept unsettled messages.
  // When only verification changed (the sign-in adapter finished loading, say), the same
  // conversation under the same account keeps what it shows and moves to the new owner.
  // Without a conversation (its entry is gone from the list, say) the state is held, not
  // shown, so nothing unverified is dropped without the leave prompt.
  // Once its account signed out on purpose, the conversation starts clean as well, even when the
  // same person is already signed in again: what it held was discarded.
  useEffect(() => {
    if (!owner) return;
    const keep = !!keepKey && keepKey === owner;
    const local = keep ? keptUnsettled(owner) : [];
    const cards = keep ? keptCards(owner) : undefined;
    const prev = stateRef.current;
    const verified = keepKey ?? (base === lastBase.current ? prev.verified : undefined);
    const noted = { owner, verified, signOuts: verified ? signOuts : 0 };
    loaded.current = noted;
    const signedOut = signedOutSince(prev.verified, prev.signOuts);
    // What was left to hand over goes too, also what was noted while the view was unverified.
    if (signedOut && prev.owner && !prev.keep) forgetHandOvers(prev.owner);
    const followed = prev.owner && prev.owner !== owner ? followedBy(prev.owner) : undefined;
    if (prev.owner && prev.owner !== owner) {
      // Without a verified key nothing is kept: leaving the conversation ends its messages
      // (the leave prompt asked first). A kept entry stays, unless the state moves with it.
      // What is left to hand over follows the same rule, and a kept one waits under its own key.
      if (!prev.keep) {
        forgetUnkept(prev.owner);
        if (base === lastBase.current) moveHandOvers(prev.owner, owner);
        else forgetHandOvers(prev.owner);
      } else if (base === lastBase.current) {
        recordUnsettled(prev.owner, [], true);
        keepCards(prev.owner, undefined);
        followRun(prev.owner, undefined);
      }
    }
    if (base === lastBase.current && !signedOut) {
      if (prev.owner && prev.owner !== owner) aliases.current.add(prev.owner);
      if (followed) {
        following.current = { owner, run: followed };
        if (keep) followRun(owner, followed);
      }
      dispatch({ type: "retag", ...noted, keep, local, cards });
    } else {
      aliases.current.clear();
      // Another conversation, account or workspace: the previews of images sent here go, and so
      // do the images agents delivered.
      clearLocalPreviews();
      clearDeliveredImages();
      dispatch({ type: "reset", ...noted, keep, local, cards });
      // The run on screen went too, so the server is asked again whether one is in flight.
      openedFor.current = null;
      if (signedOut) following.current = null;
      asked.current = { last: null, named: new Map(), waiting: 0 };
    }
    lastBase.current = base;
  }, [owner, keepKey, base, signOuts, followedBy]);

  // Closing the screen ends a conversation without a verified key; a kept one stays.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const s = stateRef.current;
      if (!s.owner || s.keep) return;
      forgetUnkept(s.owner);
      forgetHandOvers(s.owner);
    };
  }, []);

  // A send or check outcome reaches the conversation it belongs to, even after a switch and back,
  // and while that conversation is still opening with a copy older than the outcome.
  useEffect(
    () =>
      onSendSettled((from, id, outcome) => {
        if (from !== loaded.current.owner && !aliases.current.has(from)) return;
        dispatch("retired" in outcome ? { type: "remove", id } : { type: "delivery", id, ...outcome });
      }),
    [],
  );

  // Re-applied after every reset too: the query key may not change when the owner does, and
  // neither changes when the account signs out and the same person is signed in again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: state.signOuts tells such a reset apart
  useEffect(() => {
    const data = history.data;
    if (!data || !state.owner) return;
    // A log is only ever added to, so a message at the same position with other words means it
    // was cut and grew back (a server may keep only its last turns): earlier pages no longer fit.
    const prev = stateRef.current;
    if (prev.older && rewritten(prev.history, data.messages)) dispatch({ type: "dropOlder" });
    dispatch({ type: "history", messages: data.messages });
  }, [history.data, state.owner, state.signOuts]);

  // A read that says the log started over drops earlier pages, once: pages read after it fit.
  useEffect(() => {
    if (history.data?.reset) dispatch({ type: "dropOlder" });
  }, [history.data]);

  // A newest read that does not start where earlier pages end (it began before they were
  // asked for) is read again from there, once per answer, so no message falls between them.
  const floor = current ? state.older?.floor : undefined;
  useEffect(() => {
    const data = history.data;
    if (!floor || !data || data.reset || data.before === floor || history.isFetching || refetchedFor.current === data) return;
    refetchedFor.current = data;
    void history.refetch();
  }, [floor, history.data, history.isFetching, history.refetch]);

  /**
   * Once the status read is refused or no longer reported, a run this page did not start can
   * never be seen to end, so its placeholder goes and history shows what the run wrote. A run
   * this page started keeps its own stream; nothing is sent again either way.
   */
  const dropResumed = useCallback(() => {
    const run = stateRef.current.run;
    if (!run?.resumed || !isRunActive(run)) return;
    dispatch({ type: "serverIdle" });
    void history.refetch();
  }, [history.refetch]);

  useEffect(() => {
    if (!statusOn) dropResumed();
  }, [statusOn, dropResumed]);

  /**
   * Asks the server whether a run is in flight: resume it, or clear one that lost its end event
   * and read history for its answer. Nothing is ever sent again. An answer counts only for the
   * conversation and the run it was asked about; one that arrives after either changed, or that
   * cannot be read, changes nothing.
   */
  // Messages waiting for a connection are held while a status read asked on opening or on
  // reconnecting is unanswered, at most `OUTBOX_STATUS_WAIT_MS`, so they are not sent beside a
  // run the server still has. A ref, so the effect that sends them, declared below, sees a hold
  // taken in the same commit; the tick re-runs that effect once a hold ends.
  const outboxHolds = useRef(0);
  const [outboxTick, outboxReleased] = useReducer((n: number) => n + 1, 0);
  // Since when every status read of the run in flight has failed (null once one answered), so the
  // outbox stops waiting for such a run after `OUTBOX_RUN_UNKNOWN_MS`.
  const readsFailingSince = useRef<number | null>(null);
  const readsFailingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const readAnswered = useCallback((failed: boolean) => {
    if (!failed) {
      readsFailingSince.current = null;
      clearTimeout(readsFailingTimer.current);
      return;
    }
    if (readsFailingSince.current !== null) return;
    readsFailingSince.current = Date.now();
    readsFailingTimer.current = setTimeout(outboxReleased, OUTBOX_RUN_UNKNOWN_MS);
  }, []);
  useEffect(() => () => clearTimeout(readsFailingTimer.current), []);

  const forgetFollowed = useCallback(() => {
    const from = stateRef.current.owner;
    lastFollowed.current = (from && followedBy(from)) || lastFollowed.current;
    following.current = null;
    if (stateRef.current.owner && stateRef.current.keep) followRun(stateRef.current.owner, undefined);
  }, [followedBy]);
  const inFlightId = isRunActive(state.run) ? state.run?.runId : undefined;
  /** The read that places a run's turn, while it is out. */
  const placing = useRef<{ runId: string; done: Promise<void> } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a turn is placed once, as the run is first seen
  useEffect(() => {
    if (!state.owner || !inFlightId) return;
    const { owner: from, keep, verified, signOuts } = state;
    const known = followedBy(from);
    const run: FollowedRun = known?.runId === inFlightId ? { ...known } : (firstRun(inFlightId) ?? { runId: inFlightId });
    if (isHandOverRun(inFlightId)) run.by = "card";
    else if (!run.by && state.run) {
      // The turn is placed by the newest message sent from here, which may not be the one that started the run.
      const placedBy = state.run.question?.id;
      const mine = askedBy(state.run);
      // Not named for this run yet, it is a guess the server's answer may still undo.
      if (mine && !mine.runId) mine.seen ??= inFlightId;
      if (mine) run.by = placedBy && placedBy !== mine.id ? "other" : "message";
      else if (askedSeveral() || (placedBy && placedBy === asked.current.last?.id && askedOther(inFlightId))) run.by = "other";
    }
    const placed = state.run;
    /** The stream of this run was cut and it is off the screen as running: its turn still has to be placed. */
    const cutOff = () => {
      const { owner: shownBy, run: shown } = stateRef.current;
      return shownBy === from && !!shown?.cut && shown.runId === inFlightId && !isRunActive(shown);
    };
    /** Its stream was cut: the read, however late, places this run's turn and is not one to follow. */
    let wasCut = false;
    const follow = (messages?: ChatMessage[]) => {
      if (signedOutSince(verified, signOuts)) return;
      // Cut just now, before the cleanup below could note it, or noted by it: the screen may have moved on since.
      if (messages && (wasCut || cutOff())) {
        // Placed by the run as it was while running. What the server said about it meanwhile stands:
        // a run already forgotten is not remembered again.
        if (placed) run.after = rowBeforeRun(messages, placed, run.by === "card");
        if (keep && followedRun(from)?.runId === run.runId) followRun(from, run);
        return;
      }
      const now = stateRef.current.run;
      if (messages && now) run.after = rowBeforeRun(messages, now, run.by === "card");
      following.current = { owner: from, run };
      if (keep) followRun(from, run);
    };
    if (run.after !== undefined || !state.historyRead) return follow();
    follow();
    if (!agentId || !sessionKey) return;
    let over = false;
    // The screen's history may lack rows stored before this turn: another device's, or a turn that
    // just ended here. Read beside it, so that it keeps the replies streamed here as they are.
    // Nobody asked for this read, so one refused is not tried again and raises no app-wide banner.
    const conversation = { scope, agentId, sessionKey, meId: me?.id, ownSession, since };
    const read = readHistory(transport, conversation, { fresh: true, background: true });
    const done = read.then(
      ({ messages }) => {
        if (!over) follow(messages);
      },
      // Where the turn begins stays unknown, and little is claimed about it.
      () => {},
    );
    placing.current = { runId: inFlightId, done };
    // The run ended, or its conversation or page was left. What only moves it to another owner reads
    // again. A cut stream is no end, so the read still places the turn.
    return () => {
      wasCut = cutOff();
      over = !wasCut;
    };
  }, [state.owner, state.keep, state.historyRead, inFlightId, followedBy]);

  /** History read from now on, or undefined when it could not be read. */
  const readAfresh = useCallback(async () => {
    // A refetch joins a first read still out, which may have begun before now.
    if (!headRef.current) await history.refetch();
    const read = await history.refetch();
    // A failed read still carries what was read before.
    return read.isError ? undefined : read.data?.messages;
  }, [history.refetch]);

  /**
   * Shows how the followed run ended, or a conversation's first one whose end was not shown yet,
   * once history is read: a reply it already holds is never contradicted. Nothing is shown
   * when anything newer began meanwhile. Once the person left, the run is still to be told when they
   * come back. False when history could not be read: it is asked about again.
   */
  const settleRun = useCallback(
    async (from: string, last: LastRun): Promise<boolean> => {
      const left = () =>
        stateRef.current.local.filter((m) => m.author.kind !== "agent" && m.delivery !== "queued" && m.delivery !== "failed");
      const before = new Set(left().map((m) => m.id));
      const opening = statusReads.current?.signal;
      const messages = await readAfresh();
      if (opening?.aborted) return true;
      const run = ownerNow.current === from ? (followedBy(from) ?? unseenFirstRun(last.runId)) : undefined;
      if (run?.runId !== last.runId) return true;
      const shown = stateRef.current.run;
      const active = isRunActive(shown) && shown?.runId === last.runId;
      if (!messages) {
        // One this page started has no re-check of its own: from here on it is followed like any other.
        if (active && !shown?.resumed) {
          dispatch({ type: "serverIdle" });
          dispatch({ type: "resume", runId: last.runId });
        }
        return false;
      }
      if (active) dispatch({ type: "serverIdle" });
      if (left().some((m) => m.delivery === "sending" || !before.has(m.id))) return true;
      // Seen to be cut here, a failure is not taken back for a reply that may be an earlier turn's.
      const unsure = !!shown?.cut && run.after === undefined;
      const answered = last.outcome === "failed" && !unsure && replyStored(messages, run);
      const outcome = answered || askedSince(messages, run) ? "completed" : last.outcome;
      const ask = questionOf(messageRows({ ...stateRef.current, history: messages }), run);
      forgetFollowed();
      seeFirstRun(last.runId);
      dispatch({ type: "settled", runId: last.runId, outcome, ask });
      return true;
    },
    [readAfresh, followedBy, forgetFollowed],
  );

  /** A run whose failure was left by a cut stream, to be taken back once any history read holds its reply. */
  const unanswered = useRef<{ followed: FollowedRun; words: string | undefined } | null>(null);
  const takeBack = useCallback((messages: ChatMessage[]) => {
    const left = unanswered.current;
    const { owner: shownBy, run } = stateRef.current;
    // Only this run's own failure goes, in its own conversation: not another run, nor one going on again.
    if (!left || shownBy !== ownerNow.current || !run?.cut || isRunActive(run) || run.runId !== left.followed.runId) return;
    if (!questionAnswered(messages, left.followed, left.words)) return;
    unanswered.current = null;
    dispatch({ type: "settled", runId: left.followed.runId, outcome: "completed", ask: null });
  }, []);
  // The reply may be stored late, or the read made after the cut may fail: every later read counts.
  useEffect(() => {
    if (history.data) takeBack(history.data.messages);
  }, [history.data, takeBack]);

  /**
   * The server no longer runs `cut`, whose stream was cut here, and does not say how it ended: it is
   * shown as failed until history, read afresh or later, surely holds the reply to its question.
   */
  const clearAnswered = useCallback(
    async (cut: RunState, followed: FollowedRun) => {
      unanswered.current = { followed, words: askedBy(cut)?.text };
      const placed = placing.current?.runId === followed.runId ? placing.current.done : undefined;
      const [messages] = await Promise.all([readAfresh(), placed]);
      if (messages) takeBack(messages);
    },
    [readAfresh, askedBy, takeBack],
  );

  const checkRun = useCallback(
    async (signal?: AbortSignal): Promise<RunCheck> => {
      const from = ownerNow.current;
      if (!agentId || !sessionKey || !base || !statusOnRef.current || statusRefused.current.has(base)) {
        if (from) settleTaken(from);
        return "refused";
      }
      const asked = activeRunKey(stateRef.current.run);
      const taking = Object.values(handOversOf(from));
      const cancel = signal ?? statusReads.current?.signal;
      let raw: unknown;
      try {
        // A background read: the backoff here is the only wait, and no app-wide banner follows it.
        raw = await transport.request("chat.session.status", { agentId, sessionKey }, { signal: cancel, background: true });
      } catch (error) {
        if (cancel?.aborted) return "stale";
        if (statusOff(error)) {
          statusRefused.current.add(base);
          if (from) settleTaken(from);
          if (ownerNow.current === from) dropResumed();
          return "refused";
        }
        if (classifyError(error).kind === "rate-limited")
          return { waitMs: clampRetryAfter(error instanceof RpcError ? error.retryAfterMs : undefined) };
        // A failed read never ends a run on screen; a followed run is asked about again later.
        readAnswered(true);
        return "unknown";
      }
      const run = stateRef.current.run;
      if (ownerNow.current !== from || activeRunKey(run) !== asked) return "stale";
      const status = parseRunStatus(raw);
      // Unknown is never idle.
      if (!status) {
        readAnswered(true);
        return "unknown";
      }
      if (status.running) {
        readAnswered(false);
        if (!run || !isRunActive(run)) {
          dispatch({ type: "resume", runId: status.runId });
          // What a cut stream left on screen is marked as failed; history shows the run as it is.
          if (run?.cut) void history.refetch();
        } else if (run.resumed && status.runId && run.runId && status.runId !== run.runId) {
          // The run followed here ended and another began: the first one's answer is in history.
          dispatch({ type: "serverIdle" });
          dispatch({ type: "resume", runId: status.runId });
          void history.refetch();
        }
        return "running";
      }
      if (from) settleTaken(from, status.lastRun, taking);
      const active = isRunActive(run);
      // Only the outcome of the run followed here counts, never one whose id this page does not know.
      const followed = from && (!active || run?.runId) ? followedBy(from) : undefined;
      const known = followed?.runId ?? (run ? undefined : unseenFirstRun(status.lastRun?.runId)?.runId);
      if (from && known && status.lastRun?.runId === known) {
        const told = await settleRun(from, status.lastRun);
        readAnswered(!told);
        return told ? "ended" : "unknown";
      }
      readAnswered(false);
      if (followed) forgetFollowed();
      // Over, and shown as failed since its stream was cut: that was its end.
      if (run?.cut) seeFirstRun(run.runId);
      if (followed && run?.cut && !status.lastRun) void clearAnswered(run, followed);
      if (active) {
        dispatch({ type: "serverIdle" });
        void history.refetch();
      }
      return "ended";
    },
    [
      transport,
      agentId,
      sessionKey,
      base,
      history.refetch,
      dropResumed,
      readAnswered,
      followedBy,
      forgetFollowed,
      settleRun,
      clearAnswered,
    ],
  );

  // Once per opening of a conversation, and again once the server reports the status read. A
  // read that could not be had, or whose answer came after a run began here, is asked again
  // under the follow backoff (5 s, doubling to 30 s) while no run is on screen, and a rate
  // limit's wait is honoured. Leaving the conversation cancels the read in flight; going offline
  // before an answer pauses it, and it asks again once back online.
  const openedFor = useRef<string | null>(null);
  /** The opening read goes on asking: what it learns settles a card's answer too, so nothing else asks for one. */
  const openAsking = useRef(false);
  const [openTick, openAsked] = useReducer((n: number) => n + 1, 0);
  /** The opening read is still to be answered: coming back online leaves the asking to it. */
  const openPending = useRef(false);
  const online = connection === "connected";

  const holdOutbox = useCallback((answered: Promise<unknown>) => {
    outboxHolds.current += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      outboxHolds.current -= 1;
      outboxReleased();
    };
    const timer = setTimeout(release, OUTBOX_STATUS_WAIT_MS);
    void answered.finally(release);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: state.signOuts tells a clean start after a sign-out apart
  useEffect(() => {
    if (!statusOn) openedFor.current = null;
    if (!current || !statusOn || !online || !base) return;
    // A run remembered under a key verified only after the first answer is asked about once more.
    const left = keepKey && !isRunActive(stateRef.current.run) ? followedRun(keepKey) : undefined;
    const opening = left ? `${base} ${left.runId}` : base;
    if (openedFor.current === opening) return;
    openedFor.current = opening;
    openPending.current = true;
    openAsking.current = true;
    const reads = new AbortController();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let first = true;
    const ask = async (delay: number) => {
      const answer = checkRun(reads.signal);
      // Only the first answer holds the outbox: a read asked again later is the backoff's business.
      if (first) holdOutbox(answer);
      first = false;
      const result = await answer;
      if (reads.signal.aborted) return;
      const again = result === "unknown" || result === "stale" || typeof result === "object";
      if (!again || isRunActive(stateRef.current.run)) {
        settled = true;
        openAsking.current = false;
        openAsked();
        return;
      }
      const wait = typeof result === "object" ? Math.max(delay, result.waitMs) : delay;
      timer = setTimeout(() => void ask(Math.min(wait * 2, RUN_RECHECK_MAX_MS)), wait);
    };
    void ask(RUN_RECHECK_FIRST_MS);
    return () => {
      reads.abort();
      clearTimeout(timer);
      openPending.current = false;
      openAsking.current = false;
      // Cut short (the owner was retagged, the connection dropped): this conversation asks again.
      if (!settled) openedFor.current = null;
    };
  }, [current, statusOn, online, base, keepKey, checkRun, holdOutbox, state.signOuts]);

  // A run this page did not start sends it no events, so the status read is asked again until
  // it ends: 5 s, then twice as long each time, at most 30 s apart, also after an answer that
  // could not be had or read. One timer, stopped when the conversation, account or workspace
  // changes, the connection drops, the status read is refused or no longer reported, or the page
  // closes. A run whose stream was cut is asked about the same way, at once the first time: the
  // server may still be answering, or know that it ended otherwise. So is a run that took a card's
  // answer, once it was cut or is off the screen, unless the opening read is still asking: whether
  // the agent has the answer hangs on it.
  const taken = Object.values(handOvers).find((h) => h.state === "taking" && (h.cut || !isRunActive(state.run)));
  const cut = !!state.run?.cut || !!taken?.cut;
  const followed =
    current && statusOn && connection === "connected" && (cut || taken || (state.run?.resumed && isRunActive(state.run)))
      ? (state.run?.runId ?? taken?.runId ?? "")
      : null;
  useEffect(() => {
    if (owner && taken && !statusOn) settleTaken(owner);
  }, [owner, taken, statusOn]);
  const onlyTaken = !!taken && !state.run?.cut && !isRunActive(state.run);
  // biome-ignore lint/correctness/useExhaustiveDependencies: openTick re-runs this once the opening read is through
  useEffect(() => {
    if (followed === null || (onlyTaken && openAsking.current)) return;
    // The conversation is part of what is followed, not only the run's id.
    void owner;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reads = new AbortController();
    const after = (delay: number) => {
      timer = setTimeout(async () => {
        const result = await checkRun(reads.signal);
        if (stopped) return;
        // Another read put the run on screen meanwhile: what is followed is the same, so go on.
        const again = result === "running" || result === "unknown" || result === "stale";
        if (again) after(Math.min(Math.max(delay * 2, RUN_RECHECK_FIRST_MS), RUN_RECHECK_MAX_MS));
        else if (typeof result === "object") after(Math.max(delay, result.waitMs));
      }, delay);
    };
    after(cut ? 0 : RUN_RECHECK_FIRST_MS);
    return () => {
      stopped = true;
      reads.abort();
      clearTimeout(timer);
    };
  }, [followed, cut, owner, checkRun, onlyTaken, openTick]);

  const nameFor = useRef<(id?: string) => string>(() => "");
  nameFor.current = (id?: string) => {
    if (!id || id === target?.agentId) return target?.agentName ?? "";
    // Another agent's events never borrow this conversation's agent name.
    return target?.agentNames?.[id] ?? "";
  };

  const refetchHistory = useRef(history.refetch);
  refetchHistory.current = history.refetch;
  useEffect(() => {
    if (!sessionKey) return;
    return transport.subscribe("agent", (raw) => {
      const event = parseAgentEvent(raw);
      if (!event) return;
      // Whether this page saw the run start: a run it joined late has no start on screen.
      const seen = stateRef.current.run;
      const late = !seen || !!seen.joinedLate || !!seen.resumed || (!!event.runId && !!seen.runId && seen.runId !== event.runId);
      dispatch({ type: "event", event, sessionKey, agentName: nameFor.current(event.agentId), at: Date.now() });
      // Seen to end here: there is nothing left to learn about it. A cut stream is no end.
      const ends = event.type === "run.completed" || event.type === "run.cancelled" || event.type === "run.failed";
      if (ends && event.payload?.interrupted !== true && event.sessionKey === sessionKey) {
        seeFirstRun(event.runId ?? seen?.runId);
        const known = ownerNow.current && followedBy(ownerNow.current);
        if (known && (!event.runId || event.runId === known.runId)) forgetFollowed();
      }
      // A history read still out when the run ended (the first one, made as the conversation
      // opened) may predate the reply, and applying it retires the streamed reply. A refetch
      // joins a first read still out instead of replacing it, so once that one settles the
      // history is read once more, after the run ended, and the stored reply arrives. Only for
      // a run this page joined late; turns it sent itself keep their own path.
      if (event.type === "run.completed" && event.sessionKey === sessionKey && late) {
        const refetch = refetchHistory.current;
        void refetch().then(() => refetch());
      }
    });
  }, [transport, sessionKey, followedBy, forgetFollowed]);

  /** `runId` was taken for a message's that did not start it, and placed by that message, which is not its question. */
  const misplaced = useCallback((from: string, runId: string | undefined) => {
    const known = following.current?.owner === from ? following.current.run : undefined;
    if (runId && known?.runId === runId) known.by = "other";
    const stored = followedRun(from);
    if (runId && stored?.runId === runId) followRun(from, { ...stored, by: "other" });
  }, []);

  // A switch can render the next target while the reducer still holds the previous room.
  // Both the message's owner and the callback's target must still be on screen. Only an
  // outcome already in flight can follow the same conversation through verification.
  const targetsHere = useCallback(
    (from: string | undefined, allowRetag = false): from is string =>
      !!from &&
      from === owner &&
      (ownerNow.current === from || (allowRetag && aliases.current.has(from))) &&
      mounted.current &&
      scopeOf(useSession.getState()) === scope &&
      !signedOutSince(account, signOuts),
    [owner, scope, account, signOuts],
  );

  /**
   * Sends one message of the conversation this callback was made for. `from` is the owner
   * the message belongs to, captured by the caller before any await; every outcome is
   * applied under it, never under whatever is open by then. `afterUnknown`: a resend after
   * an attempt whose outcome was unknown, which may have used the message's files.
   */
  const dispatchSend = useCallback(
    async (from: string | undefined, id: string, text: string, toAgentId?: string, media?: MediaRef[], afterUnknown = false) => {
      const to = (routing && toAgentId) || agentId;
      if (!to || !sessionKey || !from || sendsInFlight.has(id)) return;
      // A card's answer is being handed over: the message goes after it.
      if (isHandingOver(from)) return settleSend(from, id, { delivery: "queued", ...(afterUnknown ? { afterUnknown } : {}) });
      sendsInFlight.add(id);
      const mine: Asked = { id, text, to };
      asked.current.last = mine;
      const here = asked.current;
      here.waiting += 1;
      settleSend(from, id, { delivery: "sending" });
      try {
        // A plain turn never names `media`: a server without attachments refuses the key.
        const files = media?.length ? { media } : {};
        const answer = await transport.request("chat.send", { agentId: to, sessionKey, message: text, stream: true, ...files });
        const runId = startedRun(answer);
        if (runId) {
          mine.runId = runId;
          here.named.set(runId, mine);
          if (mine.seen !== runId) misplaced(from, mine.seen);
          if (here.last !== mine && here.last?.seen === runId) {
            misplaced(from, runId);
            here.last.seen = undefined;
          }
        }
        settleSend(from, id, { delivery: "sent" });
        refreshTitles();
      } catch (err) {
        const f = sendFailure(err, transport.state());
        // Refused, it started no run.
        if (f.delivery === "failed") {
          misplaced(from, mine.seen);
          if (here.last === mine) here.last = null;
        }
        // A rate limit's wait, bounded as for every other request (`clampRetryAfter`). It holds
        // whether the message was refused or its outcome is unknown: neither Retry nor
        // "Check and retry" sends it again before then.
        const wait = f.retryAfterMs === undefined ? {} : { retryAt: Date.now() + clampRetryAfter(f.retryAfterMs) };
        // The server refused the type of a file the turn names: explained by its reason code,
        // never in the server's words, and sending again cannot help. It is only final on a live
        // connection, like any refusal (`sendFailure`). It is said first, before the files-used
        // reading below, which also matches an invalid request.
        const fileRefusal = f.delivery === "failed" ? typeRefusal(err) : undefined;
        // A file reference is good for one turn: the server removes the file once a turn used
        // it. Only a resend after an unknown outcome can name files a turn already took, and the
        // server then refuses the turn as an invalid request (it has no code of its own for it):
        // sending again cannot work, so the person is told to attach the files again. Any other
        // refusal keeps its usual explanation.
        const filesUsed =
          afterUnknown && f.delivery === "failed" && !!media?.length && err instanceof RpcError && err.code === "INVALID_REQUEST";
        const failure: ChatMessage["failure"] = fileRefusal
          ? { retryable: false, fileRefusal }
          : filesUsed
            ? { retryable: false, clientReason: "files-used" }
            : f.delivery === "failed"
              ? { retryable: f.retryable, refused: f.refused, clientReason: f.clientReason, ...wait }
              : "retryAt" in wait
                ? { retryable: true, ...wait }
                : undefined;
        settleSend(from, id, { delivery: f.delivery, failure });
      } finally {
        here.waiting -= 1;
        sendsInFlight.delete(id);
      }
    },
    [transport, agentId, sessionKey, routing, refreshTitles, misplaced],
  );

  /**
   * Sends a message, with the files already uploaded for it (`media`). A message with files
   * waiting for a connection keeps them in memory and names them when it goes out.
   */
  const send = useCallback(
    (raw: string, toAgentId?: string, media?: MediaRef[]) => {
      const text = raw.trim();
      // Signed out on purpose, and the view has not started clean yet: what was written goes with it.
      const { owner: from, verified, signOuts } = loaded.current;
      if (!text || !agentId || !targetsHere(from) || signedOutSince(verified, signOuts)) return;
      const id = newClientId();
      const to = routing ? toAgentId : undefined;
      const queued = transport.state() !== "connected";
      const files = media?.length ? media : undefined;
      dispatch({
        type: "send",
        id,
        text,
        at: Date.now(),
        author: { kind: "me", name: me?.name ?? "" },
        queued,
        toAgentId: to,
        media: files,
      });
      if (!queued) void dispatchSend(from, id, text, to, files);
    },
    [transport, agentId, me?.name, dispatchSend, routing, targetsHere],
  );

  // Back online: re-check the run, refresh history, then send what never left this device.
  const wasConnected = useRef(connection === "connected");
  useEffect(() => {
    const now = connection === "connected";
    if (now && !wasConnected.current) {
      // Unless the opening read, paused while offline, is asking again now. Messages waiting for
      // the connection wait for this answer too (see the effect below), when there is one to ask.
      if (!openPending.current) {
        const read = base && statusOnRef.current && !statusRefused.current.has(base);
        const answer = checkRun();
        if (read) holdOutbox(answer);
      }
      void history.refetch();
    }
    wasConnected.current = now;
  }, [connection, history.refetch, checkRun, base, holdOutbox]);

  // What never left this device goes out once its conversation is open on a live connection, no
  // status read asked on opening or reconnecting is still unanswered (bounded, see `holdOutbox`)
  // and no run is in flight: a run the server reports is followed to its end first, unless every
  // read of it has failed for `OUTBOX_RUN_UNKNOWN_MS`. Only the current identity's messages ever
  // reach this transport; a message already being sent is never sent twice (`dispatchSend`).
  const runInFlight = isRunActive(state.run);
  const setup = useSetupActions({
    scope,
    owner,
    account,
    signOuts,
    agentId,
    sessionKey: ownSession ? sessionKey : undefined,
    connected: connection === "connected",
    // Until this conversation's own state is on screen, whether a run is in flight is not known.
    running: !current || runInFlight,
    streamed: current ? (state.cards?.length ?? 0) : 0,
  });
  // Refused for a run in flight, which another window may have started: it is followed to its end.
  const refusals = Object.values(handOvers)
    .filter((h) => h.state === "busy")
    .map((h) => h.until)
    .join();
  useEffect(() => {
    if (refusals) void checkRun();
  }, [refusals, checkRun]);
  const answersHere = !!setup;
  /**
   * What "Ask again" repeats: only the question known to have started the run that ended. That is the
   * message sent from here for it, or else the one its turn begins with, by where that turn begins.
   */
  const askAgain = (): { text: string; to?: string } | undefined => {
    const run = state.run;
    if (!run || isRunActive(run) || isHandOverRun(run.runId)) return;
    const mine = askedBy(run);
    if (mine && (run.ask === undefined || (run.runId && mine.runId === run.runId))) return { text: mine.text, to: run.agentId ?? mine.to };
    // The place in history is no answer for a run known not to be the last message's.
    if (askedOther(run.runId) || askedSeveral()) return;
    const turn =
      [owner && followedBy(owner), lastFollowed.current].find((r) => r && !!r.runId && r.runId === run.runId) || firstRun(run.runId);
    const rows = messageRows(state);
    const text = run.ask !== undefined ? run.ask : turn && !askedSince(rows, turn) ? questionOf(rows, turn) : null;
    if (!text) return;
    if (turn?.by !== "message" || turn.after === undefined) {
      // Only the place says so. A card answered since may have started the run, in a turn the server did not store.
      const at = rows.findLast((m) => m.author.kind === "me" && m.text === text)?.at ?? 0;
      if (setup && (setup.loading || setup.cards.some((l) => l.answeredAt !== undefined && l.answeredAt > at))) return;
    }
    return { text, to: run.agentId };
  };
  const again = current ? askAgain() : undefined;
  const sending = state.local.some((m) => m.delivery === "sending");
  /** Hands a card's stored answer to the agent: a turn without words that names the card. */
  const sendHandOver = useCallback(
    async (id: string) => {
      asked.current.last = null;
      const answer = await transport.request("chat.send", { agentId, sessionKey, message: "", stream: true, setupActionId: id });
      refreshTitles();
      return startedRun(answer);
    },
    [transport, agentId, sessionKey, refreshTitles],
  );
  /** This conversation's agent events, whichever conversation is open. */
  const watchRuns = useCallback(
    (listener: (event: AgentEvent) => void) =>
      transport.subscribe("agent", (raw) => {
        const event = parseAgentEvent(raw);
        if (event && event.sessionKey === sessionKey) listener(event);
      }),
    [transport, sessionKey],
  );
  /**
   * Sends a message whose last attempt had an unknown outcome, once a check shows it did not land.
   * The check captures the message's owner and conversation first, reads that
   * conversation's history (never whatever is open once it returns), applies every outcome
   * under that owner, and never resends once the user has switched away meanwhile.
   */
  const checkAndSend = useCallback(
    async (m: ChatMessage) => {
      const { id } = m;
      const { owner: from, verified, signOuts } = stateRef.current;
      const kept = !!stateRef.current.keep;
      if (!from || !agentId || !sessionKey || checksInFlight.has(id)) return;
      // Never replay an uncertain side effect: only a successful history check may lead to a resend.
      if (transport.state() !== "connected") return settleSend(from, id, { delivery: "unknown", checkFailed: true });
      // Read the same window the screen shows, so the answer can stand in for its newest read.
      const conversation: HistoryTarget = { scope, agentId, sessionKey, meId: me?.id, ownSession, since: stateRef.current.older?.floor };
      checksInFlight.add(id);
      settleSend(from, id, { delivery: "sending" });
      let fresh: HistoryPage | null = null;
      try {
        // The check's own read, with no signal: bound to this outcome, not to the screen, so
        // it finishes even after the person switches away (and never joins a screen fetch
        // that leaving would cancel). A person pressed it, so it asks for a fresh answer.
        fresh = await readHistory(transport, conversation, { fresh: true });
        // Its answer also refreshes the screen's history, but only under the account and
        // workspace it was read for: a sign-out meanwhile cleared that cache for good.
        if (scopeOf(useSession.getState()) === conversation.scope) {
          queryClient.setQueryData(historyQuery(transport, conversation).queryKey, fresh);
        }
      } catch {
        fresh = null;
      } finally {
        checksInFlight.delete(id);
      }
      if (!fresh) return settleSend(from, id, { delivery: "unknown", checkFailed: true });
      if (hasLanded(fresh.messages, m)) return settleSend(from, id, { retired: true });
      // A sign-out being confirmed now (here or heard from another window) may discard it:
      // let that finish, then check again right before sending.
      await signOutsSettled();
      // Switched away while checking: the result stays with its own conversation, unsent.
      if (!targetsHere(from)) return settleSend(from, id, { delivery: "unknown", checkFailed: true });
      // Discarded while checking (its account signed out on purpose, here or in another window): nothing to send.
      if (signedOutSince(verified, signOuts) || (kept && !keptUnsettled(from).some((x) => x.id === id))) return;
      await dispatchSend(from, id, m.text, m.toAgentId, m.media, true);
    },
    [transport, queryClient, scope, agentId, sessionKey, me?.id, ownSession, dispatchSend, targetsHere],
  );

  /** "Retry" for a refused message, "Check and retry" for one whose outcome is unknown. */
  const retry = useCallback(
    async (id: string) => {
      const { owner: from, verified, signOuts } = stateRef.current;
      const m = stateRef.current.local.find((x) => x.id === id);
      if (!m || !targetsHere(from) || signedOutSince(verified, signOuts)) return;
      // Not before the wait a rate limit asked for, whether the message was refused or its
      // outcome is unknown. Checked before anything settles, which would clear the wait.
      if (m.failure?.retryAt !== undefined && Date.now() < m.failure.retryAt) return;
      if (m.delivery === "unknown") return checkAndSend(m);
      if (m.delivery === "failed" && m.failure?.retryable !== false) return dispatchSend(from, id, m.text, m.toAgentId, m.media);
    },
    [checkAndSend, dispatchSend, targetsHere],
  );

  // Answers waiting to be handed over go in the same queue, first and one at a time: never beside
  // a message being sent, and the waiting messages follow once none is left. While the setup cards
  // are switched off no answer starts, and none holds the messages.
  // biome-ignore lint/correctness/useExhaustiveDependencies: outboxTick re-runs this once a hold ends, handOvers once one is queued or through
  useEffect(() => {
    if (!runInFlight) readAnswered(false);
    const failingSince = readsFailingSince.current;
    const runUnreadable = failingSince !== null && Date.now() - failingSince >= OUTBOX_RUN_UNKNOWN_MS;
    if (!targetsHere(state.owner) || signedOutSince(state.verified, state.signOuts)) return;
    if (connection !== "connected" || (runInFlight && !runUnreadable) || outboxHolds.current > 0) return;
    const from = state.owner;
    const here = () => targetsHere(from);
    if (answersHere && handOverNext(from, { free: !sending, here, send: sendHandOver, watch: watchRuns })) return;
    for (const m of stateRef.current.local) {
      if (m.delivery !== "queued") continue;
      // Its earlier attempt may have reached the server: looked for again right before it goes out.
      if (m.afterUnknown) void checkAndSend(m);
      else void dispatchSend(from, m.id, m.text, m.toAgentId, m.media);
    }
  }, [
    state.owner,
    state.verified,
    state.signOuts,
    targetsHere,
    connection,
    runInFlight,
    outboxTick,
    dispatchSend,
    answersHere,
    handOvers,
    sending,
    sendHandOver,
    watchRuns,
    checkAndSend,
  ]);

  const stop = useCallback(async () => {
    const { owner: from, run } = stateRef.current;
    if (!agentId || !sessionKey || !targetsHere(from) || !run || !isRunActive(run)) return;
    const opening = statusReads.current?.signal;
    const request = Symbol();
    dispatch({ type: "stopRequested", request });
    try {
      await transport.request("chat.abort", { agentId, sessionKey });
    } catch {
      dispatch({ type: "stopFailed", request });
      return;
    }
    // A run this page did not start reports no end event: ask at once rather than at the next re-check.
    // A quick answer may arrive before the reducer has applied stopRequested.
    const now = stateRef.current.run;
    if (!opening?.aborted && targetsHere(from, true) && now?.resumed && (now === run || now.stop === request)) void checkRun();
  }, [transport, agentId, sessionKey, checkRun, targetsHere]);

  const dismissRun = useCallback(() => {
    // Read and put away: an answer about it still on its way does not bring it back.
    if (!isRunActive(stateRef.current.run)) {
      forgetFollowed();
      seeFirstRun(stateRef.current.run?.runId);
    }
    dispatch({ type: "dismissRun" });
  }, [forgetFollowed]);

  /**
   * After a failed run: ask the agent that failed again, with the question of that run. The
   * words only: files sent with it were used by the run that failed, so they are not attached
   * again (a file reference is good for one turn).
   */
  const { text: againText, to: againTo } = again ?? {};
  const retryRun = useCallback(() => {
    if (!targetsHere(stateRef.current.owner)) return;
    dismissRun();
    if (againText) send(againText, againTo && againTo !== agentId ? againTo : undefined);
  }, [send, agentId, dismissRun, againText, againTo, targetsHere]);

  /**
   * Reads the page before the earliest message shown. The first read pins where the newest
   * read starts. Its answer applies only to the conversation it was read for, and only where
   * the next page still starts; a switch meanwhile stops it.
   */
  const loadOlder = useCallback(async () => {
    const s = stateRef.current;
    const from = s.older ? s.older.before : headRef.current?.before;
    if (!from || !agentId || !sessionKey || !s.owner || olderRead.current) return;
    if (!s.older) dispatch({ type: "pin", floor: from });
    const controller = new AbortController();
    olderRead.current = controller;
    setOlderBusy(true);
    setOlderFailure(null);
    try {
      const raw = await transport.request("chat.history", { agentId, sessionKey, before: from }, { signal: controller.signal });
      if (controller.signal.aborted) return;
      const page = parseHistoryPage(raw, { meId: me?.id, ownSession });
      if (page.reset) {
        // The log started over: what is shown no longer fits; read the newest page again.
        dispatch({ type: "dropOlder" });
        void history.refetch();
      } else dispatch({ type: "older", from, messages: page.messages, before: page.before });
    } catch (error) {
      if (!controller.signal.aborted) setOlderFailure({ error });
    } finally {
      if (olderRead.current === controller) {
        olderRead.current = null;
        setOlderBusy(false);
      }
    }
  }, [transport, agentId, sessionKey, me?.id, ownSession, history.refetch]);

  const hasOlder = current && (state.older ? state.older.before !== undefined : !!history.data?.before);

  const signInForSetup = useGateReason("setup-actions") === "scope-required" && ownSession;
  const agentName = target?.agentName ?? "";
  const messages = useMemo(
    () => (current ? visibleMessages(withListedCards(state, setup?.cards ?? [], agentName, hasOlder)) : NO_MESSAGES),
    [state, current, setup?.cards, agentName, hasOlder],
  );
  /** Unsettled messages that leaving this conversation would discard: none once a verified key keeps them. */
  const unkept = useMemo(() => (state.keep ? 0 : state.local.filter(isUnsettled).length), [state.keep, state.local]);
  /** The user chose to leave without them ("Discard and leave"): the only path that drops them. */
  const discardUnkept = useCallback(() => {
    const s = stateRef.current;
    if (s.keep) return;
    for (const m of s.local) if (isUnsettled(m)) dispatch({ type: "remove", id: m.id });
  }, []);
  const discard = useCallback((id: string) => dispatch({ type: "remove", id }), []);

  return {
    messages,
    run: current ? state.run : null,
    connection,
    // Agent file links open only in the person's own conversation; a shared room keeps them text.
    ownSessionKey: ownSession ? sessionKey : undefined,
    // A failed read stays explained, with its Try again in place, while that retry runs.
    historyStatus: historyShown.failed ? "error" : history.status,
    historyError: historyShown.error,
    historyBusy: historyShown.busy,
    // After a failure, Try again keeps the notice in place; with history on screen it is a plain reload.
    reloadHistory: async () => {
      if (historyShown.failed) historyShown.retry();
      else await history.refetch();
    },
    // Earlier messages: offered only while the transport says there are some.
    older: hasOlder ? { loading: olderBusy, error: olderFailure?.error, failed: !!olderFailure, load: loadOlder } : undefined,
    stopError: current && state.run?.stop === "failed",
    unkept,
    discardUnkept,
    send,
    retry,
    discard,
    stop,
    retryRun: again ? retryRun : undefined,
    dismissRun,
    setup,
    signInForSetup,
  };
}

export type ChatSession = ReturnType<typeof useChatSession>;
