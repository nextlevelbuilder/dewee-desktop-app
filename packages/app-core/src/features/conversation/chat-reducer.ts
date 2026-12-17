import { type AgentEvent, type HistoryAttachment, historyAttachments, isRunId, type MediaRef } from "@dewee/core";
import { contentText, parseWidget } from "./parse";
import type { Author, ChatMessage, DeliveryState } from "./types";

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
  /** Streamed text not yet committed as a message. */
  text: string;
  /** The agent is reasoning; its private reasoning is never stored or shown. */
  thinking: boolean;
  tools: ToolStep[];
  attempt?: number;
  error?: string;
  /**
   * The server reported this run in flight, and this page did not start it: no events of it
   * reach this page, so its end is learnt from the status read and its answer from history.
   */
  resumed?: boolean;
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
   * The file names of own messages with files that history took over, newest last, so the
   * history copy still lists them (`visibleMessages`). Memory only; a reset forgets them.
   */
  sentFiles?: SentFiles[];
  /**
   * The run ids of agent replies streamed here that history took over, newest last, so the
   * history copy still opens its steps (`visibleMessages`). Memory only; a reset forgets them.
   */
  replyRuns?: ReplyRun[];
}

/**
 * The run and delivered files of one streamed agent reply that history took over, matched to its
 * copy by its words. A server that lists no files in history leaves the copy without them.
 */
export interface ReplyRun {
  words: string;
  runId?: string;
  files?: HistoryAttachment[];
  /** The agent rows with these words history held when the reply was streamed (`copyKey`). */
  held: string[];
  /**
   * The row (`copyKey`) the newest history read that matched this reply gave its run. A later read
   * that no longer holds it has moved its window past this reply, so the reply is set aside: it
   * takes no row, and counts only against later replies with its words that hold no row yet.
   */
  copy?: string;
}

/** The files of one own message that history now holds, matched to it by its words. */
export interface SentFiles {
  words: string;
  names: string[];
}

export type ChatAction =
  /** A new conversation or identity: start clean, with any unsettled messages kept for it. */
  | { type: "reset"; owner?: string; keep?: boolean; local?: ChatMessage[] }
  /**
   * Same conversation and account, but whether it has a verified key changed (the sign-in
   * adapter finished loading, say): keep everything and adopt any kept messages for the key.
   */
  | { type: "retag"; owner?: string; keep?: boolean; local?: ChatMessage[] }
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
    }
  | { type: "remove"; id: string }
  | { type: "event"; event: AgentEvent; sessionKey: string; agentName: string; at: number }
  | { type: "stopRequested" }
  | { type: "stopFailed" }
  | { type: "dismissRun" }
  /** The server reports no run in flight (after reconnect): an active run lost its end event. */
  | { type: "serverIdle" };

export const initialChatState: ChatState = { history: [], local: [], run: null };

const emptyRun = (runId?: string): RunState => ({ runId, status: "running", text: "", thinking: false, tools: [] });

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
  const cur = { ...(active ?? emptyRun(event.runId)), agentName, agentId };
  const content = contentText(event.payload?.content);

  switch (event.type) {
    case "run.started":
      return { ...state, run: { ...emptyRun(event.runId), agentName, agentId } };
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
      return { ...state, run: { ...cur, tools } };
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
      const text = cur.text || content;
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
        run: { ...emptyRun(cur.runId), agentName, agentId, status: "failed", error },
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
      return { ...initialChatState, owner: action.owner, keep: action.keep, local: action.local ?? [] };
    case "retag": {
      const extra = (action.local ?? []).filter((k) => !state.local.some((m) => m.id === k.id));
      return { ...state, owner: action.owner, keep: action.keep, local: extra.length ? [...state.local, ...extra] : state.local };
    }
    case "resume":
      // A finished run on screen (failed, interrupted, stopped) gives way to the one the server reports.
      return isRunActive(state.run) ? state : { ...state, run: { ...emptyRun(action.runId), resumed: true } };
    case "history": {
      // Agent replies streamed on this device are in history now; own messages follow the rule.
      const retired: ChatMessage[] = [];
      const local = state.local.flatMap((m, i) => {
        const last = i === state.local.length - 1;
        const kept = m.delivery ? reconcileLocal(m, action.messages) : last ? fileOnlyReply(m, action.messages) : null;
        if (!kept) retired.push(m);
        return kept ? [kept] : [];
      });
      return withCopies(withReplyRuns(withSentFiles({ ...state, history: action.messages, historyRead: true, local }, retired), retired));
    }
    case "pin":
      return state.older ? state : { ...state, older: { messages: [], before: action.floor, floor: action.floor } };
    case "older": {
      const older = state.older;
      if (!older || older.before === undefined || older.before !== action.from) return state;
      const seen = new Set(older.messages.map((m) => m.id));
      const added = action.messages.filter((m) => !seen.has(m.id));
      return { ...state, older: { ...older, messages: [...added, ...older.messages], before: action.before } };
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
          { ...m, delivery: action.delivery, failure: action.failure, checkFailed: action.checkFailed },
          state.history,
        );
        if (!kept) retired.push(m);
        return kept ? [kept] : [];
      });
      return withSentFiles({ ...state, local }, retired);
    }
    case "serverIdle":
      return isRunActive(state.run) ? { ...state, run: null } : state;
    case "remove":
      // A check found the message in history: its files are listed there from now on.
      return withSentFiles(
        { ...state, local: state.local.filter((m) => m.id !== action.id) },
        state.local.filter((m) => m.id === action.id),
      );
    case "event":
      return onEvent(state, action);
    case "stopRequested":
      return state.run && (state.run.status === "running" || state.run.status === "retrying")
        ? { ...state, run: { ...state.run, status: "stopping" } }
        : state;
    case "stopFailed":
      return state.run?.status === "stopping" ? { ...state, run: { ...state.run, status: "running" } } : state;
    case "dismissRun":
      return state.run && (state.run.status === "failed" || state.run.status === "cancelled") ? { ...state, run: null } : state;
  }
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
  const added = retired.flatMap((m) => (m.media?.length ? [{ words: sameWords(m.text), names: m.media.map((f) => f.filename) }] : []));
  return added.length ? { ...state, sentFiles: [...(state.sentFiles ?? []), ...added] } : state;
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
    return [{ words: sameWords(m.text), held: m.heldCopies ?? [], ...(runId ? { runId } : {}), ...(files?.length ? { files } : {}) }];
  });
  return added.length ? { ...state, replyRuns: [...(state.replyRuns ?? []), ...added] } : state;
}

/**
 * A history row as one stored message: its id (its position in the conversation's log) and its
 * stored time, so a row at the same position after the log started over is not taken for it.
 */
function copyKey(m: ChatMessage): string {
  return `${m.id}@${m.at ?? ""}`;
}

/** The agent rows in `history` with the same words as `text`. */
function agentCopies(history: ChatMessage[], text: string): string[] {
  const words = sameWords(text);
  return history.flatMap((h) => (h.author.kind === "agent" && sameWords(h.text) === words ? [copyKey(h)] : []));
}

/**
 * `state` with each remembered reply's `copy` brought up to date with the history just read: the
 * row it matched now; none when it matched nothing although its last row is still there (that
 * match no longer holds, say once the reply's own copy landed beside another reply's); unchanged
 * when its last row is gone, since the window moved past it.
 */
function withCopies(state: ChatState): ChatState {
  const runs = state.replyRuns;
  if (!runs?.length) return state;
  const matched = matchRuns(state.history, runs);
  const keys = new Set(state.history.map(copyKey));
  let changed = false;
  const next = runs.map((run, r) => {
    const at = matched.get(r);
    const copy = at === undefined ? (run.copy && !keys.has(run.copy) ? run.copy : undefined) : copyKey(state.history[at] as ChatMessage);
    if (copy === run.copy) return run;
    changed = true;
    const { copy: _last, ...rest } = run;
    return copy ? { ...rest, copy } : rest;
  });
  return changed ? { ...state, replyRuns: next } : state;
}

/**
 * History with the run ids (and the files they delivered, where history does not list them) of
 * agent replies streamed on this device, on the rows `matchRuns` gives them.
 */
function withRunIds(history: ChatMessage[], runs: ReplyRun[] | undefined): ChatMessage[] {
  if (!runs?.length) return history;
  const out = [...history];
  for (const [r, i] of matchRuns(history, runs)) {
    const run = runs[r] as ReplyRun;
    const h = out[i] as ChatMessage;
    // A copy whose history row lists the files itself keeps that list.
    const files = run.files?.length && !deliveredPaths(h).length ? { attachments: [...(h.attachments ?? []), ...run.files] } : {};
    out[i] = { ...h, ...(run.runId ? { runId: run.runId } : {}), ...files };
  }
  return out;
}

/**
 * The history row each remembered reply's run goes to, by the reply's index in `runs`: the
 * newest agent copy of its words that has none yet and that history did not hold when the reply
 * was streamed, newest run first, so two replies with the same words keep their own runs.
 * History rows carry no run id and the stream names no stored message, so a copy is matched by
 * its words and by which rows are new since the reply was streamed. Rows are told apart by id,
 * not by counting, so a read whose window no longer holds an earlier reply with the same words
 * still finds this one. The match attaches nothing rather than guess:
 * - A row history held when the reply was streamed is never its copy, so an earlier reply with
 *   the same words never gets its run.
 * - A reply whose matched row (`copy`) this read still holds keeps that row and takes no other,
 *   and no other reply takes it; the counts below can still take it from the reply.
 * - A reply whose matched row (`copy`) this read no longer holds is set aside: its copy left the
 *   window, so it takes no other row. It stops counting against a later reply with the same words
 *   only once that reply's own matched row is in the window. A later reply that holds no row yet
 *   (not stored, or its copy lands in the same read in which the earlier copy leaves) still counts
 *   it, so a copy new to both goes to neither, as when both were in the window.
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
function matchRuns(history: ChatMessage[], runs: ReplyRun[]): Map<number, number> {
  const keys = new Set(history.map(copyKey));
  const inWindow = (run: ReplyRun) => run.copy !== undefined && keys.has(run.copy);
  const live = runs.flatMap((run, r) => (run.copy && !inWindow(run) ? [] : [r]));
  // Rows a live reply matched on an earlier read and this read still holds: each is kept by that
  // reply, so no other reply takes it and that reply takes no other.
  const anchored = new Set(live.flatMap((r) => (inWindow(runs[r] as ReplyRun) ? [runs[r]?.copy as string] : [])));
  const matched = new Map<number, number>();
  // Copies already given a reply's run or files: history rows carry neither of their own.
  const claimed = new Set<number>();
  for (const r of [...live].reverse()) {
    const run = runs[r] as ReplyRun;
    const same = live.map((x) => runs[x] as ReplyRun).filter((x) => x.words === run.words);
    // The replies a copy could still belong to: a reply set aside still counts here unless this
    // reply's own matched row is in the window, so a reply not stored yet never takes a row alone.
    const guard = inWindow(run) ? same : runs.filter((x) => x.words === run.words);
    // Where the agent copies of these words sit in history, oldest first.
    const copies = history.flatMap((h, i) => (h.author.kind === "agent" && sameWords(h.text) === run.words ? [i] : []));
    // Copies new to at least one of these replies: more of them than replies means another landed.
    const fresh = copies.filter((i) => same.some((x) => !x.held.includes(copyKey(history[i] as ChatMessage))));
    if (fresh.length > same.length) continue;
    for (const i of [...copies].reverse()) {
      const key = copyKey(history[i] as ChatMessage);
      if (claimed.has(i) || run.held.includes(key)) continue;
      if (inWindow(run) ? key !== run.copy : anchored.has(key)) continue;
      // Fewer copies than replies: a copy another of these replies could own too is not told apart.
      if (fresh.length < guard.length && guard.some((x) => x !== run && !x.held.includes(key))) continue;
      matched.set(r, i);
      claimed.add(i);
      break;
    }
  }
  return matched;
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
        out[i] = { ...h, fileNames: files.names };
        break;
      }
    }
  }
  return out;
}

/** Messages in display order: earlier pages read on request, confirmed history, then this device's local tail. */
export function visibleMessages(state: ChatState): ChatMessage[] {
  const shown = state.local.filter((m) => !m.landed);
  const history = withRunIds(withFileNames(state.history, state.sentFiles), state.replyRuns);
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
  const words = sameWords(text);
  return history.filter((h) => sameWords(h.text) === words && (h.author.kind === "me" || (h.author.kind === "person" && !h.author.name)))
    .length;
}

/** True when history holds more copies of the message than it did when it was sent. */
export function hasLanded(history: ChatMessage[], m: ChatMessage): boolean {
  return ownCount(history, m.text) > (m.ownBefore ?? 0);
}

/** True while an agent run is in flight (Stop is available). */
export function isRunActive(run: RunState | null): boolean {
  return !!run && (run.status === "running" || run.status === "retrying" || run.status === "stopping");
}
