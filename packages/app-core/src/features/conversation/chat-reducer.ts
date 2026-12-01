import { type AgentEvent, RpcError } from "@dewee/core";
import { contentText, parseWidget } from "./parse";
import type { Author, ChatMessage, DeliveryState } from "./types";

export type RunStatus = "running" | "stopping" | "retrying" | "failed" | "cancelled";

export interface ToolStep {
  id: string;
  name: string;
  done: boolean;
}

/** The agent run currently streaming into this conversation (at most one per session). */
export interface RunState {
  runId?: string;
  /** Agent answering in this run (rooms may route to several agents). */
  agentName?: string;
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
  | { type: "send"; id: string; text: string; at: number; author: Author; queued: boolean }
  | { type: "delivery"; id: string; delivery: DeliveryState }
  | { type: "remove"; id: string }
  | { type: "event"; event: AgentEvent; sessionKey: string; agentName: string; at: number }
  | { type: "stopRequested" }
  | { type: "stopFailed" }
  | { type: "dismissRun" };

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
  const cur = { ...(active ?? emptyRun(event.runId)), agentName };
  const content = contentText(event.payload?.content);

  switch (event.type) {
    case "run.started":
      return { ...state, run: { ...emptyRun(event.runId), agentName } };
    case "chunk":
      return { ...state, run: { ...cur, text: cur.text + content, thinking: false, runId: cur.runId ?? event.runId } };
    case "thinking":
      return { ...state, run: { ...cur, thinking: true } };
    case "activity":
      return { ...state, run: cur };
    case "tool.call": {
      const id = String(event.payload?.id ?? `t${cur.tools.length}`);
      const name = typeof event.payload?.name === "string" ? event.payload.name : "tool";
      return { ...state, run: { ...cur, thinking: false, tools: [...cur.tools, { id, name, done: false }] } };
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
        run: { ...emptyRun(cur.runId), agentName, status: "failed", error },
      };
    }
    case "run.cancelled":
      return {
        ...state,
        local: commit({ ...state, run: cur }, cur.text, agentName, at, { interrupted: "stopped" }),
        run: { ...emptyRun(cur.runId), agentName, status: "cancelled" },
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
      // Keep only what history cannot contain yet: unconfirmed messages typed on this device.
      return { ...state, history: action.messages, local: state.local.filter((m) => m.delivery && m.delivery !== "sent") };
    case "send":
      return {
        ...state,
        local: [
          ...state.local,
          { id: action.id, author: action.author, text: action.text, at: action.at, delivery: action.queued ? "queued" : "sending" },
        ],
      };
    case "delivery":
      return { ...state, local: state.local.map((m) => (m.id === action.id ? { ...m, delivery: action.delivery } : m)) };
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
  return state.local.length ? [...state.history, ...state.local] : state.history;
}

/**
 * Classifies a failed `chat.send`. A server error response is a definitive refusal; anything
 * else (lost connection, timeout) leaves the outcome unknown and must be reconciled before retry.
 */
export function classifySendFailure(error: unknown, connected: boolean): DeliveryState {
  return error instanceof RpcError && connected ? "failed" : "unknown";
}

/** True while an agent run is in flight (Stop is available). */
export function isRunActive(run: RunState | null): boolean {
  return !!run && (run.status === "running" || run.status === "retrying" || run.status === "stopping");
}
