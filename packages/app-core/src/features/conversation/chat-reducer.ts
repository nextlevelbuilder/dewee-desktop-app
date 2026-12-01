import type { AgentEvent } from "@dewee/core";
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
}

export interface ChatState {
  /** Server-confirmed history. */
  history: ChatMessage[];
  /** Messages typed or streamed on this device since the last history load. */
  local: ChatMessage[];
  run: RunState | null;
}

export type ChatAction =
  | { type: "reset" }
  | { type: "history"; messages: ChatMessage[] }
  /** The server reports a run already in flight when the conversation opens (reload, second device). */
  | { type: "resume"; runId?: string }
  | { type: "send"; id: string; text: string; at: number; author: Author; queued: boolean; toAgentId?: string }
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
  if (!text.trim() && !extra.widget) return state.local;
  const id = `${state.run?.runId ?? "run"}-${state.local.length}-${at}`;
  return [...state.local, { id, author: { kind: "agent", name: agentName }, text, at, ...extra }];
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
      return { ...state, local: commit({ ...state, run: cur }, text, agentName, at), run: null };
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
      return initialChatState;
    case "resume":
      return state.run ? state : { ...state, run: emptyRun(action.runId) };
    case "history":
      // Keep what history cannot contain yet: unconfirmed messages typed on this device.
      // An uncertain one that has landed is done. One still in flight is only hidden: its
      // own outcome decides, so a refusal can never make the message silently disappear.
      return {
        ...state,
        history: action.messages,
        local: state.local.flatMap((m) => {
          if (!m.delivery || m.delivery === "sent") return [];
          if (m.delivery !== "unknown" && m.delivery !== "sending") return [m];
          // A count match already proved ambiguous for this message: only the user's check settles it.
          if (m.unconfirmed && m.delivery === "unknown") return [m];
          const landed = hasLanded(action.messages, m);
          if (m.delivery === "unknown") return landed ? [] : [{ ...m, landed: undefined }];
          return [{ ...m, landed: landed || undefined }];
        }),
      };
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
            // Earlier identical messages still on their way (queued included) will land first;
            // one already counted in history is not counted twice.
            ownBefore:
              ownCount(state.history, action.text) +
              state.local.filter(
                (m) =>
                  m.text === action.text &&
                  !m.landed &&
                  !m.unconfirmed &&
                  (m.delivery === "queued" || m.delivery === "sending" || m.delivery === "unknown" || m.delivery === "sent"),
              ).length,
          },
        ],
      };
    case "delivery":
      return {
        ...state,
        local: state.local.map((m) =>
          m.id === action.id
            ? {
                ...m,
                delivery: action.delivery,
                failure: action.failure,
                checkFailed: action.checkFailed,
                // A refused send was not the copy history showed: bring it back with its reason.
                // An unknown outcome cannot be settled by that match either: bring it back and
                // let the user check, without resending.
                landed: action.delivery === "failed" || action.delivery === "unknown" ? undefined : m.landed,
                unconfirmed: action.delivery === "unknown" ? m.unconfirmed || m.landed || undefined : m.unconfirmed,
              }
            : m,
        ),
      };
    case "serverIdle":
      return isRunActive(state.run) ? { ...state, run: null } : state;
    case "remove":
      return { ...state, local: state.local.filter((m) => m.id !== action.id) };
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

/** Messages in display order: confirmed history, then this device's local tail. */
export function visibleMessages(state: ChatState): ChatMessage[] {
  const shown = state.local.filter((m) => !m.landed);
  return shown.length ? [...state.history, ...shown] : state.history;
}

/**
 * Messages in history that could be this user's copy of `text`. Clocks are never compared
 * (client and server times differ). An unattributed message counts, because when in doubt
 * a message must be treated as landed rather than sent twice; a named other person never does.
 */
export function ownCount(history: ChatMessage[], text: string): number {
  return history.filter((h) => h.text === text && (h.author.kind === "me" || (h.author.kind === "person" && !h.author.name))).length;
}

/** True when history holds more copies of the message than it did when it was sent. */
export function hasLanded(history: ChatMessage[], m: ChatMessage): boolean {
  return ownCount(history, m.text) > (m.ownBefore ?? 0);
}

/** True while an agent run is in flight (Stop is available). */
export function isRunActive(run: RunState | null): boolean {
  return !!run && (run.status === "running" || run.status === "retrying" || run.status === "stopping");
}
