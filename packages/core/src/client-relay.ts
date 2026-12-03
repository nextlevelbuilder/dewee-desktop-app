/**
 * Shapes of the first-party client relay (the server's `/api/client/v1` answers, in
 * snake_case) translated to the Gateway shapes the shared screens read. A transport that
 * reaches the server through that relay maps its answers here, so every platform hands
 * the screens the same shapes.
 */

/** An agent key the client relay accepts. */
export const AGENT_KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The newest history page a client reads; the relay serves at most this many entries. */
export const HISTORY_PAGE = 200;

/** A history cursor past any log's end: its answer's `next_cursor` is the log length. */
export const HISTORY_PAST_END = "999999999";

/** One event of a chat turn's stream, with JSON data. */
export interface RelayFrame {
  event: string;
  data: Record<string, unknown>;
}

/** Context of a running chat turn, filled in as its frames arrive. */
export interface RelayTurn {
  agentId: string;
  sessionKey: string;
  runId?: string;
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const list = (v: unknown, key: string): unknown[] => (isRec(v) && Array.isArray(v[key]) ? (v[key] as unknown[]) : []);

export function mapAgents(raw: unknown): { agents: Record<string, unknown>[] } {
  return {
    agents: list(raw, "agents").flatMap((a) =>
      isRec(a) && str(a.key) ? [{ id: a.key, key: a.key, name: str(a.name), status: str(a.status), isSuper: a.is_super === true }] : [],
    ),
  };
}

export function mapSessions(raw: unknown): { sessions: Record<string, unknown>[] } {
  return {
    sessions: list(raw, "sessions").flatMap((s) =>
      isRec(s) && str(s.key)
        ? [{ key: s.key, agentId: str(s.agent_key), title: str(s.title), updatedAt: str(s.updated_at), messageCount: s.message_count }]
        : [],
    ),
  };
}

/** Server-written turns (`injected`) are never shown as something a person or agent said. */
export function mapHistory(raw: unknown): { messages: Record<string, unknown>[] } {
  return {
    messages: list(raw, "messages").flatMap((m) =>
      isRec(m) && m.injected !== true && (m.role === "user" || m.role === "assistant")
        ? [{ id: str(m.id), role: m.role, content: str(m.content) ?? "", createdAt: str(m.created_at) }]
        : [],
    ),
  };
}

/** The cursor of the newest history page, from a past-the-end read's answer. */
export function newestHistoryCursor(probe: unknown): string {
  const length = isRec(probe) ? Number(probe.next_cursor) : Number.NaN;
  return Number.isInteger(length) && length > HISTORY_PAGE ? String(length - HISTORY_PAGE) : "0";
}

/** A stream frame with JSON object data, or null for anything else. */
export function relayFrame(value: unknown): RelayFrame | null {
  if (!isRec(value) || typeof value.event !== "string" || !isRec(value.data)) return null;
  return { event: value.event, data: value.data };
}

/** Translates one relay stream frame to the `agent` event the conversation screens follow. */
export function toAgentEvent(frame: RelayFrame, ctx: RelayTurn): Record<string, unknown> | null {
  const base = { runId: ctx.runId, agentId: ctx.agentId, sessionKey: ctx.sessionKey };
  const d = frame.data;
  const tool = isRec(d.tool_call) ? d.tool_call : {};
  switch (frame.event) {
    case "chat.started":
      return { ...base, type: "run.started", runId: str(d.run_id) ?? ctx.runId };
    case "message.delta":
      return { ...base, type: "chunk", payload: { content: str(d.delta) ?? "" } };
    case "thinking.delta":
      return { ...base, type: "thinking" };
    case "reasoning.activity":
      return { ...base, type: "activity" };
    case "tool.call.started":
      return { ...base, type: "tool.call", payload: { id: str(tool.id), name: str(tool.name) } };
    case "tool.call.completed":
    case "tool.call.error":
      return { ...base, type: "tool.result", payload: { id: str(tool.id), name: str(tool.name) } };
    case "message.completed": {
      const message = isRec(d.message) ? d.message : {};
      return { ...base, type: "run.completed", payload: { content: str(message.content) ?? "" } };
    }
    case "chat.error":
      return { ...base, type: "run.failed", payload: { message: str(d.message) ?? "", code: str(d.code) } };
    case "chat.stopped":
      return { ...base, type: "run.cancelled" };
    default:
      return null;
  }
}

/** Frames that end a run. */
export const TERMINAL_FRAMES: ReadonlySet<string> = new Set(["message.completed", "chat.error", "chat.stopped"]);

/**
 * Takes one frame into the turn: `chat.started` names the run and may name the
 * conversation. Returns the `agent` event to deliver, if any, and whether the run ended.
 */
export function takeFrame(frame: RelayFrame, ctx: RelayTurn): { event: Record<string, unknown> | null; ended: boolean } {
  if (frame.event === "chat.started") {
    ctx.runId = str(frame.data.run_id) ?? ctx.runId;
    const key = str(frame.data.session_key);
    if (key) ctx.sessionKey = key;
  }
  return { event: toAgentEvent(frame, ctx), ended: TERMINAL_FRAMES.has(frame.event) };
}

/** The error a turn's first frame `chat.error` stands for: the server refused the message. */
export function chatErrorShape(data: Record<string, unknown>): {
  code: string;
  message: string;
  details: { relayCode: string; recoveryAction: string };
  retryAfterMs?: number;
} {
  const retryAfter = typeof data.retry_after_seconds === "number" ? data.retry_after_seconds : undefined;
  return {
    code: str(data.code) === "rate_limited" ? "RATE_LIMITED" : "UNAVAILABLE",
    message: str(data.message) ?? "",
    details: { relayCode: str(data.code) ?? "", recoveryAction: str(data.recovery_action) ?? "" },
    retryAfterMs: retryAfter !== undefined ? retryAfter * 1000 : undefined,
  };
}
