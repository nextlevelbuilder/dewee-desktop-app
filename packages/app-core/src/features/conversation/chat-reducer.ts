import { type AgentEvent, type HistoryAttachment, historyAttachments, isRunId, type MediaRef } from "@dewee/core";
import { contentText, parseWidget } from "./parse";
import { type ListedCard, parseSetupCard, type SetupCard } from "./setup-card";
import type { Author, ChatMessage, DeliveryState } from "./types";

/** How a run ended, as the status read reports it. */
export type RunOutcome = "completed" | "failed" | "cancelled";

export type RunStatus = "running" | "stopping" | "retrying" | "failed" | "cancelled";

/** A tool the agent used; its identifier is internal and never shown. */
export interface ToolStep {
  id: string;
  done: boolean;
}

/** The agent run currently streaming into this conversation (at most one per session). */
export interface RunState {
  runId?: string;
  /** Agent answering in this run (rooms may route to several agents). */
  agentName?: string;
  agentId?: string;
  status: RunStatus;
  /** Local Stop request, kept as chunks arrive and the run acquires an id. A new run starts without it. */
  stop?: symbol | "failed";
  /** Streamed text not yet committed as a message. */
  text: string;
  /** The agent is reasoning; its private reasoning is never stored or shown. */
  thinking: boolean;
  tools: ToolStep[];
  attempt?: number;
  error?: string;
  /** The server's machine-readable reason for a failed run, such as `usage_cap_exceeded`. */
  code?: string;
  /**
   * The server reported this run in flight, and this page did not start it: no events of it
   * reach this page, so its end is learnt from the status read and its answer from history.
   */
  resumed?: boolean;
  /**
   * This page joined the run after its start (a conversation opened while its first turn was
   * already answering): the streamed text lacks its beginning, so the full answer the run
   * ends with is preferred over it.
   */
  joinedLate?: boolean;
  /** The message typed here that the run answers, as of its start; a setup card it shows goes below it. */
  question?: AskedHere;
  /** Failed only as far as this page can tell: its stream was cut, and the server may still be answering. */
  cut?: boolean;
  /**
   * Set when the outcome was read back from the server: the message to ask again with, or null
   * when it is not known, and then asking again is not offered.
   */
  ask?: string | null;
}

/** A message typed here. `before`: the own copies of its words sent earlier (`ownBefore`). */
interface AskedHere {
  id: string;
  words: string;
  before: number;
}

/**
 * Earlier pages of the conversation, read when the person asks for them. They are shown
 * only, never used to tell whether a message of this device landed: that is decided on
 * `history` alone, as before any page was read.
 */
export interface OlderPages {
  /** Oldest first. */
  messages: ChatMessage[];
  /** Reads the page before `messages`; absent once the conversation's first message is shown. */
  before?: string;
  /** Where the newest read starts while earlier pages are shown, so the two never drift apart. */
  floor: string;
}

export interface ChatState {
  /** Server-confirmed history: the newest read. */
  history: ChatMessage[];
  /**
   * A history read has been applied since the last reset, so `history` is what the server
   * holds rather than "not read yet" (still loading, or the read failed).
   */
  historyRead?: boolean;
  older?: OlderPages;
  /** Messages typed or streamed on this device since the last history load. */
  local: ChatMessage[];
  run: RunState | null;
  /** Conversation and identity this state belongs to (set on reset). */
  owner?: string;
  /** True when `owner` is a verified key, so unsettled messages are kept for the app session. */
  keep?: boolean;
  /**
   * The verified key this state was last kept under: `owner`, or the one before it while the same
   * conversation waits to be verified again. Its account signing out on purpose ends this state.
   */
  verified?: string;
  /** `signOutCount(verified)` when this state was read. */
  signOuts?: number;
  /**
   * The file names of own messages with files that history took over, newest last, so the
   * history copy still lists them (`visibleMessages`). Memory only; a reset forgets them.
   */
  sentFiles?: SentFiles[];
  /**
   * The run ids of agent replies streamed here that history took over, newest last, so the
   * history copy still opens its steps (`visibleMessages`). Memory only; a reset forgets them.
   */
  replyRuns?: ReplyRun[];
  /** The history rows that took over an own message of this device, both by `copyKey`, oldest first. Memory only. */
  taken?: { row: string; local: string }[];
  /** Setup cards streamed here, oldest first. History lists none; a verified owner's are kept across resets (`kept-cards.ts`). */
  cards?: PlacedCard[];
}

/**
 * A setup card's row and where it goes: right below the message that asked for it. That is
 * `question` while this device shows it, then the history row that took it over (`copy`), and,
 * with no question known, the history row `after` (both `copyKey`; undefined: from the start).
 */
export interface PlacedCard {
  row: ChatMessage;
  /** The message typed here that the turn answers. */
  question?: AskedHere;
  copy?: string;
  after?: string;
  /** It came before history was read, so rows of any age may be new to this state. */
  unread?: boolean;
  /** The question was typed elsewhere and history did not show it yet: the next read that does places the card. */
  seeking?: boolean;
}

/**
 * The run and delivered files of one streamed agent reply that history took over, matched to its
 * copy by its words. A server that lists no files in history leaves the copy without them.
 */
export interface ReplyRun {
  words: string;
  /** The streamed reply (`copyKey`). */
  local: string;
  runId?: string;
  files?: HistoryAttachment[];
  /** The agent rows with these words history held when the reply was streamed (`copyKey`). */
  held: string[];
}

/** The files of one own message that history now holds, matched to it by its words. */
export interface SentFiles {
  words: string;
  names: string[];
  /** The upload reference of each file, by position, so a preview this device holds stays. */
  refs: string[];
}

export type ChatAction =
  /** A new conversation or identity: start clean, with any unsettled messages kept for it. */
  | { type: "reset"; owner?: string; keep?: boolean; verified?: string; signOuts?: number; local?: ChatMessage[]; cards?: PlacedCard[] }
  /**
   * Same conversation and account, but whether it has a verified key changed (the sign-in
   * adapter finished loading, say): keep everything and adopt any kept messages for the key.
   */
  | { type: "retag"; owner?: string; keep?: boolean; verified?: string; signOuts?: number; local?: ChatMessage[]; cards?: PlacedCard[] }
  | { type: "history"; messages: ChatMessage[] }
  /** An earlier page is being read from `floor`: the newest read keeps starting there from now on. */
  | { type: "pin"; floor: string }
  /** An earlier page, read from `from`; ignored unless `from` is still where the next page starts. */
  | { type: "older"; from: string; messages: ChatMessage[]; before?: string }
  /** Earlier pages no longer fit the conversation (its log was reset). */
  | { type: "dropOlder" }
  /** The server reports a run already in flight when the conversation opens (reload, second device). */
  | { type: "resume"; runId?: string }
  | { type: "send"; id: string; text: string; at: number; author: Author; queued: boolean; toAgentId?: string; media?: MediaRef[] }
  | {
      type: "delivery";
      id: string;
      delivery: DeliveryState;
      failure?: ChatMessage["failure"];
      checkFailed?: boolean;
      afterUnknown?: true;
    }
  | { type: "remove"; id: string }
  | { type: "event"; event: AgentEvent; sessionKey: string; agentName: string; at: number }
  | { type: "stopRequested"; request: symbol }
  | { type: "stopFailed"; request: symbol }
  | { type: "dismissRun" }
  /** The server reports no run in flight (after reconnect): an active run lost its end event. */
  | { type: "serverIdle" }
  /**
   * The server told how the run ended while no event of it reached this page. It shows as if seen
   * live, unless something newer is on screen; `completed` only clears a failure assumed here.
   */
  | { type: "settled"; runId: string; outcome: RunOutcome; ask: string | null };

export const initialChatState: ChatState = { history: [], local: [], run: null };

const emptyRun = (runId?: string): RunState => ({ runId, status: "running", text: "", thinking: false, tools: [] });

/** What a run starting now answers: the newest message that left this device. One waiting or refused started none. */
function askedHere(local: ChatMessage[]): Pick<RunState, "question"> {
  const q = local.findLast((m) => m.author.kind !== "agent" && m.delivery !== "failed" && m.delivery !== "queued");
  return q ? { question: { id: q.id, words: q.text, before: q.ownBefore ?? 0 } } : {};
}

function commit(state: ChatState, text: string, agentName: string, at: number, extra: Partial<ChatMessage> = {}): ChatMessage[] {
  // A reply that only delivered files is still a reply.
  if (!text.trim() && !extra.widget && !extra.attachments?.length) return state.local;
  const runId = state.run?.runId;
  const id = `${runId ?? "run"}-${state.local.length}-${at}`;
  // Only a run id the server named and every host would carry; never one made up here. Which agent
  // rows with the same words history already holds tells its own copy apart later; before the first
  // history read that is unknown, and the reply keeps its run only while streamed.
  // A reply that delivered files needs the same, to carry them onto its copy.
  const held = state.historyRead ? { heldCopies: agentCopies(state.history, text) } : {};
  const files = extra.attachments?.some((a) => a.path) ? held : {};
  const run = isRunId(runId) ? { runId, ...held } : files;
  return [...state.local, { id, author: { kind: "agent", name: agentName }, text, at, ...run, ...extra }];
}

/** `state.local` once the server still runs `runId`: what a cut stream left of its answer was not interrupted after all. */
function uncut({ local, run }: ChatState, runId?: string): ChatMessage[] {
  if (!run?.cut || !run.runId || (runId && runId !== run.runId)) return local;
  return local.map((m) => (m.interrupted === "failed" && m.id.startsWith(`${run.runId}-`) ? { ...m, interrupted: undefined } : m));
}

function onEvent(state: ChatState, a: Extract<ChatAction, { type: "event" }>): ChatState {
  const { event, agentName, at } = a;
  // Events for other conversations, or without a session, never bleed into this one.
  if (event.sessionKey !== a.sessionKey) return state;
  const run = state.run;
  const ended = !!run && (run.status === "failed" || run.status === "cancelled");
  // A run that already ended never restarts from its own late events.
  if (ended && event.type !== "run.started" && event.runId && event.runId === run?.runId) return state;
  const active = ended ? null : run;
  // Late events from an older run are ignored once a newer run is known.
  if (event.type !== "run.started" && active?.runId && event.runId && event.runId !== active.runId) return state;
  const agentId = event.agentId ?? active?.agentId;
  const cur = { ...(active ?? { ...emptyRun(event.runId), ...askedHere(state.local), joinedLate: true }), agentName, agentId };
  const content = contentText(event.payload?.content);

  switch (event.type) {
    case "run.started": {
      // Told again of the run in flight: it still answers the message it began with.
      const again = isRunActive(run) && !!run?.runId && run.runId === event.runId;
      const asked = again && run.question ? { question: run.question } : askedHere(state.local);
      return { ...state, run: { ...emptyRun(event.runId), ...asked, agentName, agentId } };
    }
    case "chunk":
      return { ...state, run: { ...cur, text: cur.text + content, thinking: false, runId: cur.runId ?? event.runId } };
    case "thinking":
      return { ...state, run: { ...cur, thinking: true } };
    case "activity":
      return { ...state, run: cur };
    case "tool.call": {
      const id = String(event.payload?.id ?? `t${cur.tools.length}`);
      return { ...state, run: { ...cur, thinking: false, tools: [...cur.tools, { id, done: false }] } };
    }
    case "tool.result": {
      const id = event.payload?.id === undefined ? undefined : String(event.payload.id);
      const idx = id ? cur.tools.findIndex((t) => t.id === id) : cur.tools.findIndex((t) => !t.done);
      const tools = cur.tools.map((t, i) => (i === idx ? { ...t, done: true } : t));
      return { ...withCard(state, a, cur.question), run: { ...cur, tools } };
    }
    case "block.reply":
    case "message": {
      const widget = parseWidget(event.payload?.widget) ?? undefined;
      const text = content || cur.text;
      return { ...state, local: commit({ ...state, run: cur }, text, agentName, at, { widget }), run: { ...cur, text: "" } };
    }
    case "run.retrying": {
      const attempt = typeof event.payload?.attempt === "number" ? event.payload.attempt : (cur.attempt ?? 1) + 1;
      return { ...state, run: { ...cur, status: "retrying", attempt, text: "", thinking: false } };
    }
    case "run.completed": {
      const text = cur.joinedLate || cur.resumed ? content || cur.text : cur.text || content;
      // The files the run delivered, checked again: only their names, kinds and token-free paths.
      const attachments = historyAttachments(event.payload?.attachments, true);
      const extra = attachments.length ? { attachments } : {};
      return { ...state, local: commit({ ...state, run: cur }, text, agentName, at, extra), run: null };
    }
    case "run.failed": {
      const err = event.payload?.error;
      const error = typeof err === "string" ? err : typeof event.payload?.message === "string" ? event.payload.message : undefined;
      return {
        ...state,
        local: commit({ ...state, run: cur }, cur.text, agentName, at, { interrupted: "failed" }),
        run: {
          ...emptyRun(cur.runId ?? event.runId),
          agentName,
          agentId,
          status: "failed",
          error,
          ...(typeof event.payload?.code === "string" && event.payload.code ? { code: event.payload.code } : {}),
          ...(event.payload?.interrupted === true ? { cut: true } : {}),
        },
      };
    }
    case "run.cancelled":
      return {
        ...state,
        local: commit({ ...state, run: cur }, cur.text, agentName, at, { interrupted: "stopped" }),
        run: { ...emptyRun(cur.runId), agentName, agentId, status: "cancelled" },
      };
    default:
      return state;
  }
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case "reset":
      return {
        ...initialChatState,
        owner: action.owner,
        keep: action.keep,
        verified: action.verified,
        signOuts: action.signOuts,
        local: action.local ?? [],
        ...(action.cards?.length ? { cards: action.cards } : {}),
      };
    case "retag": {
      const extra = (action.local ?? []).filter((k) => !state.local.some((m) => m.id === k.id));
      const cards = (action.cards ?? []).filter((k) => !state.cards?.some((c) => c.row.id === k.row.id));
      const { owner, keep, verified, signOuts } = action;
      const next = { ...state, owner, keep, verified, signOuts, local: extra.length ? [...state.local, ...extra] : state.local };
      return cards.length ? settleCards({ ...next, cards: [...cards, ...(state.cards ?? [])] }) : next;
    }
    case "resume":
      // A finished run on screen (failed, interrupted, stopped) gives way to the one the server reports.
      return isRunActive(state.run)
        ? state
        : { ...state, local: uncut(state, action.runId), run: { ...emptyRun(action.runId), ...askedHere(state.local), resumed: true } };
    case "history": {
      // Agent replies streamed on this device are in history now; own messages follow the rule.
      const retired: ChatMessage[] = [];
      const local = state.local.flatMap((m, i) => {
        const last = i === state.local.length - 1;
        const kept = m.delivery ? reconcileLocal(m, action.messages) : last ? fileOnlyReply(m, action.messages) : null;
        if (!kept) retired.push(m);
        return kept ? [kept] : [];
      });
      const read = settleCards({ ...state, history: action.messages, historyRead: true, local }, true);
      return withReplyRuns(withTaken(withSentFiles(read, retired), retired), retired);
    }
    case "pin":
      return state.older ? state : { ...state, older: { messages: [], before: action.floor, floor: action.floor } };
    case "older": {
      const older = state.older;
      if (!older || older.before === undefined || older.before !== action.from) return state;
      const seen = new Set(older.messages.map((m) => m.id));
      const added = action.messages.filter((m) => !seen.has(m.id));
      return { ...state, older: { ...older, messages: [...markTaken(added, state.taken), ...older.messages], before: action.before } };
    }
    case "dropOlder":
      return state.older ? { ...state, older: undefined } : state;
    case "send":
      return {
        ...state,
        local: [
          ...state.local,
          {
            id: action.id,
            author: action.author,
            text: action.text,
            at: action.at,
            delivery: action.queued ? "queued" : "sending",
            toAgentId: action.toAgentId,
            ...(action.media?.length ? { media: action.media } : {}),
            ...(state.historyRead ? { ownHeld: ownCopies(state.history, action.text).map(copyKey) } : {}),
            // Earlier identical messages still on their way (queued included) will land first;
            // one already counted in history is not counted twice.
            ownBefore:
              ownCount(state.history, action.text) +
              state.local.filter(
                (m) =>
                  sameWords(m.text) === sameWords(action.text) &&
                  !m.landed &&
                  !m.unconfirmed &&
                  (m.delivery === "queued" || m.delivery === "sending" || m.delivery === "unknown" || m.delivery === "sent"),
              ).length,
          },
        ],
      };
    case "delivery": {
      // The same rule as a history load, against the history this state already holds.
      const retired: ChatMessage[] = [];
      const local = state.local.flatMap((m) => {
        if (m.id !== action.id) return [m];
        const kept = reconcileLocal(
          {
            ...m,
            delivery: action.delivery,
            failure: action.failure,
            checkFailed: action.checkFailed,
            ...(action.afterUnknown ? { afterUnknown: true } : {}),
          },
          state.history,
        );
        if (!kept) retired.push(m);
        return kept ? [kept] : [];
      });
      return withTaken(withSentFiles(settleCards({ ...state, local }), retired), retired);
    }
    case "serverIdle":
      return isRunActive(state.run) ? { ...state, run: null } : state;
    case "settled": {
      const run = state.run;
      if (run && (isRunActive(run) || run.runId !== action.runId)) return state;
      if (action.outcome === "completed") return run ? { ...state, run: null } : state;
      const { agentName, agentId, cut } = run ?? {};
      // A run cut off here was this page's own, so its question is the last one asked here.
      const ask = cut ? {} : { ask: action.ask };
      return { ...state, run: { ...emptyRun(action.runId), agentName, agentId, status: action.outcome, ...ask } };
    }
    case "remove": {
      // A check found the message in history: its files are listed there from now on.
      const gone = state.local.filter((m) => m.id === action.id);
      const left = settleCards({ ...state, local: state.local.filter((m) => m.id !== action.id) });
      return withTaken(withSentFiles(left, gone), gone);
    }
    case "event":
      return onEvent(state, action);
    case "stopRequested":
      return state.run && isRunActive(state.run) ? { ...state, run: { ...state.run, status: "stopping", stop: action.request } } : state;
    case "stopFailed":
      return state.run?.status === "stopping" && state.run.stop === action.request
        ? { ...state, run: { ...state.run, status: "running", stop: "failed" } }
        : state;
    case "dismissRun":
      return state.run && (state.run.status === "failed" || state.run.status === "cancelled") ? { ...state, run: null } : state;
  }
}

const cardRow = (card: SetupCard, name: string, at?: number): ChatMessage => ({
  id: `card:${card.id}`,
  author: { kind: "agent", name },
  text: "",
  at,
  setupCard: card,
});

/** `state` with the setup card a tool result carries, if any. A card shown again updates in place. */
function withCard(state: ChatState, a: Extract<ChatAction, { type: "event" }>, question?: AskedHere): ChatState {
  const card = parseSetupCard(a.event.payload, a.sessionKey);
  if (!card) return state;
  const cards = state.cards ?? [];
  const row = cardRow(card, a.agentName, a.at);
  const { id } = row;
  if (cards.some((c) => c.row.id === id)) {
    return { ...state, cards: cards.map((c) => (c.row.id === id ? { ...c, row: { ...row, at: c.row.at } } : c)) };
  }
  const last = state.history.at(-1);
  const placed: PlacedCard = {
    row,
    ...(question ? { question } : {}),
    ...(last ? { after: copyKey(last) } : {}),
    ...(state.historyRead ? {} : { unread: true }),
    ...(!question && (!last || last.author.kind === "agent") ? { seeking: true } : {}),
  };
  return settleCards({ ...state, cards: [...cards, placed] });
}

/**
 * `state` with each setup card tied to the history row that holds its question, once one does. The
 * row is found by the rule that retires the question (`hasLanded`), and stays the card's from then on.
 * `read`: the history was just read.
 */
function settleCards(state: ChatState, read = false): ChatState {
  if (!state.cards?.length) return state;
  const { history, local } = state;
  const cards = state.cards.map((c): PlacedCard => {
    const { copy, unread, seeking, ...rest } = c;
    const still = unread && !read ? { unread } : {};
    if (c.question) {
      const { id, words, before } = c.question;
      const m = local.find((x) => x.id === id);
      if (m && !m.landed) return { ...rest, ...still };
      const copies = ownCopies(history, words);
      // Before the first read nothing earlier was counted: the newest copy is the question.
      const found = copies.length > before ? (unread ? copies.at(-1) : copies[before]) : undefined;
      const key = (m ? undefined : copy) ?? (found && copyKey(found));
      return { ...rest, ...still, ...(key ? { copy: key } : {}) };
    }
    if (!seeking || !read) return c;
    const isPerson = (h: ChatMessage) => h.author.kind !== "agent";
    const known = history.findIndex((h) => copyKey(h) === c.after);
    const asked = unread ? history.findLast(isPerson) : history.slice(known + 1).find(isPerson);
    return asked ? { ...rest, after: copyKey(asked) } : { ...rest, seeking };
  });
  return { ...state, cards };
}

/**
 * `rows` with each setup card right below its question, so the answer that follows it stays below
 * it, streamed or read back. A card with no row left to go by (the log moved on) is shown first
 * rather than lost.
 */
function withCards(rows: ChatMessage[], cards: PlacedCard[] | undefined): ChatMessage[] {
  if (!cards?.length) return rows;
  const slots = cards.map((c) => {
    const asked = c.question ? rows.findIndex((m) => m.id === c.question?.id) : -1;
    if (asked >= 0) return asked + 1;
    const copy = c.copy === undefined ? -1 : rows.findIndex((m) => copyKey(m) === c.copy);
    if (copy >= 0) return copy + 1;
    return c.after === undefined ? 0 : rows.findIndex((m) => copyKey(m) === c.after) + 1;
  });
  const out: ChatMessage[] = [];
  for (let i = 0; i <= rows.length; i++) {
    cards.forEach((c, k) => {
      if (slots[k] === i) out.push(c.row);
    });
    const m = rows[i];
    if (m) out.push(m);
  }
  return out;
}

/** The card to show of a streamed one and the listed one with its id: the list knows more, but a card once closed stays closed. */
function newer(streamed: SetupCard, listed: SetupCard): SetupCard {
  if (!listed.supported) return streamed;
  return streamed.supported && streamed.status !== "pending" && listed.status === "pending" ? streamed : listed;
}

/**
 * `state` as shown with the cards the server lists for this conversation: a streamed card takes the
 * listed one's words in place, and one this device never saw goes by the server's own times, below
 * the last message stored before it was made. A closed card older than the messages read so far
 * waits for them (`more`: there are earlier pages); an open one is always shown. Derived for each
 * render and never kept.
 */
export function withListedCards(state: ChatState, listed: readonly ListedCard[], agentName: string, more: boolean): ChatState {
  if (!listed.length) return state;
  const byId = new Map(listed.map((l) => [l.card.id, l]));
  const placed = (state.cards ?? []).map((c): PlacedCard => {
    const match = c.row.setupCard && byId.get(c.row.setupCard.id);
    if (!match || !c.row.setupCard) return c;
    byId.delete(match.card.id);
    return { ...c, row: { ...c.row, setupCard: newer(c.row.setupCard, match.card) } };
  });
  const rows = messageRows(state).filter((m) => !m.delivery);
  const timed = rows.some((m) => m.at !== undefined);
  const added = [...byId.values()]
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    .flatMap(({ card, at, open }): PlacedCard[] => {
      const row = cardRow(card, agentName, at);
      const before = at === undefined || !timed ? rows.at(-1) : rows.findLast((m) => m.at !== undefined && m.at <= at);
      if (!before && rows.length && more && !open) return [];
      return [{ row, ...(before ? { after: copyKey(before) } : {}) }];
    });
  return { ...state, cards: [...placed, ...added] };
}

/**
 * The one reconciliation rule for a message typed on this device, given its own delivery
 * state and the history currently known. It depends only on those two, never on which of
 * them arrived first, so a history load and a send reply give the same result in either order.
 *
 * A history match is evidence, not proof: it is counted (see `hasLanded`), and a message
 * from someone else with the same words can look the same.
 * - `sent`: the server acknowledged it. Retired once history holds it (compared with
 *   `sameWords`), shown until then.
 * - `sending`: hidden while history appears to hold it (no duplicate on screen); its own
 *   reply still decides, so it can reappear.
 * - `unknown`: always shown and never resent on its own. Marked "Couldn't confirm" while
 *   history appears to hold it. Only the user's check retires it (`hasLanded` in `retry`).
 * - `queued`, `failed`: always shown. A queued message has not left this device; a refusal
 *   outranks any match.
 * Returns null when the message is retired.
 */
export function reconcileLocal(m: ChatMessage, history: ChatMessage[]): ChatMessage | null {
  const clean = { ...m, landed: undefined, unconfirmed: undefined };
  switch (m.delivery) {
    case "sent":
      return hasLanded(history, m) ? null : clean;
    case "sending":
      return { ...clean, landed: hasLanded(history, m) || undefined };
    case "unknown":
      return { ...clean, unconfirmed: hasLanded(history, m) || undefined };
    default:
      return clean;
  }
}

/** The paths of the files an agent's message delivered (`HistoryAttachment.path`). */
function deliveredPaths(m: ChatMessage): string[] {
  return m.author.kind === "agent" ? (m.attachments ?? []).flatMap((a) => (a.path ? [a.path] : [])) : [];
}

/**
 * An agent reply streamed here that delivered files and said nothing, kept while history holds
 * no agent turn with any of its files: such a turn has no words to find its copy by, and a server
 * that does not list a turn's files in history would otherwise lose them at the next read. It is
 * kept only while it is the newest message of this device (the caller checks), so it never sits
 * below a newer one: once anything follows it, the next read retires it, and with a server that
 * lists no files in history, its files go with it until a reload shows them from history. Any
 * other agent reply is retired: history holds it now. Returns null when it is retired.
 */
function fileOnlyReply(m: ChatMessage, history: ChatMessage[]): ChatMessage | null {
  if (m.author.kind !== "agent" || m.text.trim() || m.widget) return null;
  const paths = deliveredPaths(m);
  if (!paths.length) return null;
  const held = new Set(history.flatMap(deliveredPaths));
  return paths.some((p) => held.has(p)) ? null : m;
}

/** `state` remembering the file names of `retired` own messages that history took over. */
function withSentFiles(state: ChatState, retired: ChatMessage[]): ChatState {
  const added = filesOf(retired);
  return added.length ? { ...state, sentFiles: [...(state.sentFiles ?? []), ...added] } : state;
}

/**
 * The history row that is the copy of own message `m`, or undefined when that is a guess. Words
 * alone never decide: it must be the only own row with them that is new since `m` was sent, and
 * no other message of this device with the same words may be waiting for a copy.
 */
function copyOf(m: ChatMessage, history: ChatMessage[], waiting: ChatMessage[], taken: ChatState["taken"]): string | undefined {
  if (!m.ownHeld || m.delivery === "queued" || m.delivery === "failed") return undefined;
  const words = sameWords(m.text);
  if (waiting.some((x) => x.id !== m.id && x.author.kind !== "agent" && sameWords(x.text) === words)) return undefined;
  const known = new Set([...m.ownHeld, ...(taken ?? []).map((x) => x.row)]);
  const fresh = ownCopies(history, m.text).filter((h) => !known.has(copyKey(h)));
  const only = fresh.length === 1 ? fresh[0] : undefined;
  return only?.author.kind === "me" ? copyKey(only) : undefined;
}

/** `rows`, those that took over a message of this device naming it. Rows already right stay the same objects. */
function markTaken(rows: ChatMessage[], taken: ChatState["taken"]): ChatMessage[] {
  if (!taken?.length) return rows;
  const by = new Map(taken.map((x) => [x.row, x.local]));
  return rows.map((h) => {
    const tookOver = by.get(copyKey(h));
    return tookOver === undefined || tookOver === h.tookOver ? h : { ...h, tookOver };
  });
}

/** `state` with the history rows that took over `retired` own messages naming them, now and after later reads. */
function withTaken(state: ChatState, retired: ChatMessage[]): ChatState {
  const added = retired.flatMap((m) => {
    const row = m.author.kind === "agent" ? undefined : copyOf(m, state.history, [...state.local, ...retired], state.taken);
    return row === undefined ? [] : [{ row, local: copyKey(m) }];
  });
  const taken = added.length ? [...(state.taken ?? []), ...added] : state.taken;
  return taken ? { ...state, taken, history: markTaken(state.history, taken) } : state;
}

/** The files each of `messages` sent from this device, by its words. */
function filesOf(messages: ChatMessage[]): SentFiles[] {
  return messages.flatMap((m) =>
    m.media?.length ? [{ words: sameWords(m.text), names: m.media.map((f) => f.filename), refs: m.media.map((f) => f.path) }] : [],
  );
}

/**
 * `state` remembering the run ids and delivered files of `retired` agent replies that history
 * took over. A reply streamed before history was first read has no count to tell its copy
 * apart, so its run is not carried over: its copy offers no steps rather than risk an earlier
 * reply's. Its files are, under the stricter count below. A reply with no words carries nothing.
 */
function withReplyRuns(state: ChatState, retired: ChatMessage[]): ChatState {
  const added = retired.flatMap((m): ReplyRun[] => {
    const files = sameWords(m.text) ? m.attachments?.filter((a) => a.path) : undefined;
    const runId = m.heldCopies ? m.runId : undefined;
    if (m.author.kind !== "agent" || (!runId && !files?.length)) return [];
    // Files go to a copy even when history was not read before the reply (a new conversation):
    // counted from nothing, any earlier reply with the same words makes the copies outnumber the
    // replies, and then no copy gets them.
    return [
      {
        words: sameWords(m.text),
        local: copyKey(m),
        held: m.heldCopies ?? [],
        ...(runId ? { runId } : {}),
        ...(files?.length ? { files } : {}),
      },
    ];
  });
  return added.length ? { ...state, replyRuns: [...(state.replyRuns ?? []), ...added] } : state;
}

/**
 * A history row as one stored message: its id (its position in the conversation's log) and its
 * stored time, so a row at the same position after the log started over is not taken for it.
 */
export function copyKey(m: ChatMessage): string {
  return `${m.id}@${m.at ?? ""}`;
}

/** The agent rows in `history` with the same words as `text`. */
function agentCopies(history: ChatMessage[], text: string): string[] {
  const words = sameWords(text);
  return history.flatMap((h) => (h.author.kind === "agent" && sameWords(h.text) === words ? [copyKey(h)] : []));
}

/**
 * History with the run ids (and the files they delivered, where history does not list them) of
 * agent replies streamed on this device: each remembered run goes
 * to the newest agent copy of its words that has none yet and that history did not hold when
 * the reply was streamed, newest run first, so two replies with the same words keep their own
 * runs. History rows carry no run id and the stream names no stored message, so a copy is
 * matched by its words and by which rows are new since the reply was streamed. Rows are told
 * apart by id, not by counting, so a read whose window no longer holds an earlier reply with
 * the same words still finds this one. The match attaches nothing rather than guess:
 * - A row history held when the reply was streamed is never its copy, so an earlier reply with
 *   the same words never gets its run.
 * - When more new copies of these words arrived than this device streamed replies with them,
 *   another reply with the same words (a room member's, another device's) landed too, and which
 *   copy is whose cannot be told: none of them gets a run id.
 * - When fewer new copies arrived than replies, some reply is not stored yet (or never will be,
 *   if it was stopped or failed first): a copy new to more than one of them could be any of
 *   theirs, so it gets no run id until the copies match the replies.
 * - One other reply with the same words that lands while this one is not stored yet (or never
 *   is) still looks like this reply's copy and gets its run id, until this reply's own copy
 *   lands and the copies outnumber the runs; if it never lands, for as long as this state lasts.
 *   Its steps are this person's own run's: the server shows only runs the person may see.
 */
function withRunIds(history: ChatMessage[], runs: ReplyRun[] | undefined): ChatMessage[] {
  if (!runs?.length) return history;
  const out = [...history];
  // Copies already given a reply's run or files: history rows carry neither of their own.
  const claimed = new Set<number>();
  for (const run of [...runs].reverse()) {
    const same = runs.filter((r) => r.words === run.words);
    // Where the agent copies of these words sit in history, oldest first.
    const copies = out.flatMap((h, i) => (h.author.kind === "agent" && sameWords(h.text) === run.words ? [i] : []));
    // Copies new to at least one of these replies: more of them than replies means another landed.
    const fresh = copies.filter((i) => same.some((r) => !r.held.includes(copyKey(out[i] as ChatMessage))));
    if (fresh.length > same.length) continue;
    for (const i of [...copies].reverse()) {
      const h = out[i] as ChatMessage;
      const key = copyKey(h);
      if (claimed.has(i) || run.held.includes(key)) continue;
      // Fewer copies than replies: a copy another of these replies could own too is not told apart.
      if (fresh.length < same.length && same.some((r) => r !== run && !r.held.includes(key))) continue;
      // A copy whose history row lists the files itself keeps that list.
      const files = run.files?.length && !deliveredPaths(h).length ? { attachments: [...(h.attachments ?? []), ...run.files] } : {};
      out[i] = { ...h, tookOver: run.local, ...(run.runId ? { runId: run.runId } : {}), ...files };
      claimed.add(i);
      break;
    }
  }
  return out;
}

/**
 * History with the file names of own messages sent from this device: each remembered list
 * goes to the newest own copy of its words that has none yet, newest list first, so two
 * messages with the same words keep their own files.
 */
function withFileNames(history: ChatMessage[], sent: SentFiles[] | undefined): ChatMessage[] {
  if (!sent?.length) return history;
  const out = [...history];
  for (const files of [...sent].reverse()) {
    for (let i = out.length - 1; i >= 0; i--) {
      const h = out[i];
      if (h && !h.fileNames && h.author.kind !== "agent" && sameWords(h.text) === files.words) {
        out[i] = { ...h, fileNames: files.names, fileRefs: files.refs };
        break;
      }
    }
  }
  return out;
}

/**
 * Messages in display order: earlier pages read on request, confirmed history, then this device's
 * local tail, with setup cards in their turns. A turn that only carried a card's answer is not shown.
 */
export function visibleMessages(state: ChatState): ChatMessage[] {
  return withCards(messageRows(state), state.cards).filter((m) => !m.cardTurn);
}

/** The messages behind `visibleMessages`, with the turns that are not shown and without the cards. */
export function messageRows(state: ChatState): ChatMessage[] {
  const shown = state.local.filter((m) => !m.landed);
  // A send still in flight that history already shows lends that copy its files too, so an
  // image's preview never blinks out while the send settles.
  const landed = filesOf(state.local.filter((m) => m.landed));
  const sent = landed.length ? [...(state.sentFiles ?? []), ...landed] : state.sentFiles;
  // So it does for whatever else the person did to it; if the send is refused, that goes back with it.
  const hidden = state.local.flatMap((m) => {
    const row = m.landed ? copyOf(m, state.history, state.local, state.taken) : undefined;
    return row === undefined ? [] : [{ row, local: copyKey(m) }];
  });
  const history = withRunIds(withFileNames(markTaken(state.history, hidden), sent), state.replyRuns);
  const recent = shown.length ? [...history, ...shown] : history;
  if (!state.older?.messages.length) return recent;
  // A message the newest read also returned is shown once, where that read puts it.
  const ids = new Set(history.map((m) => m.id));
  const earlier = state.older.messages.filter((m) => !ids.has(m.id));
  return earlier.length ? [...earlier, ...recent] : recent;
}

/**
 * The form two copies of the same message are compared in. `chat.send` carries no client
 * message id the server echoes back, so a copy is recognised by its words. The server may
 * store them slightly differently: Unicode composition (Vietnamese text typed as
 * decomposed characters), line endings, and spacing are therefore ignored. Anything else
 * (another word, different case) is a different message.
 */
export function sameWords(text: string): string {
  return text.normalize("NFC").replace(/\s+/g, " ").trim();
}

/**
 * Messages in history that could be this user's copy of `text`. Clocks are never compared
 * (client and server times differ). An unattributed message counts, because when in doubt
 * a message must be treated as landed rather than sent twice; a named other person never does.
 */
export function ownCount(history: ChatMessage[], text: string): number {
  return ownCopies(history, text).length;
}

/** The messages `ownCount` counts, oldest first. */
export function ownCopies(history: ChatMessage[], text: string): ChatMessage[] {
  const words = sameWords(text);
  return history.filter((h) => sameWords(h.text) === words && (h.author.kind === "me" || (h.author.kind === "person" && !h.author.name)));
}

/** True when history holds more copies of the message than it did when it was sent. */
export function hasLanded(history: ChatMessage[], m: ChatMessage): boolean {
  return ownCount(history, m.text) > (m.ownBefore ?? 0);
}

/** True while an agent run is in flight (Stop is available). */
export function isRunActive(run: RunState | null): boolean {
  return !!run && (run.status === "running" || run.status === "retrying" || run.status === "stopping");
}
