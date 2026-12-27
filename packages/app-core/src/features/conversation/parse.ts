import { type AgentEvent, type AgentEventType, historyAttachments } from "@dewee/core";
import { WireShapeError } from "./errors";
import type { Author, ChatMessage, SessionSummary, StepStatus, WidgetData } from "./types";

/**
 * Boundary parsers for Gateway payloads. Everything arriving from the transport is
 * untrusted data. Unknown rows are dropped or degraded to plain text; an envelope this
 * client cannot read throws `WireShapeError`, so the UI shows an error instead of a
 * false "nothing here". Field names follow the Gateway v3 frames this client reads.
 */

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Accepts epoch ms, epoch seconds or ISO strings; undefined when there is no usable time. */
export function parseTime(v: unknown): number | undefined {
  const n = num(v);
  if (n !== undefined) return n <= 0 ? undefined : n < 1e12 ? n * 1000 : n;
  const s = str(v);
  if (s) {
    const t = Date.parse(s);
    if (!Number.isNaN(t)) return t;
  }
  return undefined;
}

/** The list inside an envelope: a bare array or `{ [key]: [...] }`; anything else is unreadable. */
function envelope(v: unknown, key: string, method: string): unknown[] {
  if (Array.isArray(v)) return v;
  if (isRec(v) && Array.isArray(v[key])) return v[key] as unknown[];
  throw new WireShapeError(method);
}

/** Message content may be a string or an array of `{type:"text", text}` parts. */
export function contentText(v: unknown): string {
  if (typeof v === "string") return v;
  return arr(v)
    .map((p) => (isRec(p) && p.type === "text" ? (str(p.text) ?? "") : ""))
    .join("");
}

const AGENT_EVENTS: ReadonlySet<AgentEventType> = new Set<AgentEventType>([
  "run.started",
  "run.completed",
  "run.failed",
  "run.cancelled",
  "run.retrying",
  "chunk",
  "thinking",
  "tool.call",
  "tool.result",
  "block.reply",
  "activity",
  "message",
]);

export function parseAgentEvent(v: unknown): AgentEvent | null {
  if (!isRec(v) || typeof v.type !== "string" || !AGENT_EVENTS.has(v.type as AgentEventType)) return null;
  return {
    type: v.type as AgentEventType,
    runId: str(v.runId),
    agentId: str(v.agentId),
    sessionKey: str(v.sessionKey),
    payload: isRec(v.payload) ? (v.payload as AgentEvent["payload"]) : undefined,
  };
}

const STEP: ReadonlySet<string> = new Set(["done", "waiting", "pending"]);

/** Validates a structured widget payload; returns null for anything unknown or malformed. */
export function parseWidget(v: unknown): WidgetData | null {
  if (!isRec(v)) return null;
  const title = str(v.title) ?? "";
  switch (v.kind) {
    case "task": {
      const taskId = str(v.taskId);
      const steps = arr(v.steps).flatMap((s) =>
        isRec(s) && str(s.label) && STEP.has(String(s.status))
          ? [{ label: String(s.label), source: str(s.source), status: s.status as StepStatus }]
          : [],
      );
      return taskId && title && steps.length ? { kind: "task", taskId, title, steps, traceId: str(v.traceId) } : null;
    }
    case "approval": {
      // Permissive: the renderer decides what to trust (server record by id in live builds).
      const approvalId = str(v.approvalId);
      const action = str(v.action);
      if (!approvalId && !action) return null;
      return {
        kind: "approval",
        approvalId,
        deciderId: str(v.deciderId),
        deciderName: str(v.deciderName),
        action,
        attachment: str(v.attachment),
        amount: num(v.amount),
        currency: str(v.currency),
        expiresAt: parseTime(v.expiresAt),
      };
    }
    case "table": {
      const rows = arr(v.rows).flatMap((r) => (isRec(r) && str(r.label) ? [{ label: String(r.label), value: String(r.value ?? "") }] : []));
      return title && rows.length ? { kind: "table", title, rows, footer: str(v.footer) } : null;
    }
    case "compare": {
      const legend = arr(v.legend).map((l) => String(l));
      const rows = arr(v.rows).flatMap((r) =>
        isRec(r) && str(r.label) && num(r.a) !== undefined && num(r.b) !== undefined
          ? [{ label: String(r.label), a: Number(r.a), b: Number(r.b) }]
          : [],
      );
      if (!title || rows.length === 0 || legend.length !== 2) return null;
      return {
        kind: "compare",
        title,
        rows,
        legend: [legend[0]!, legend[1]!],
        snapshotAt: parseTime(v.snapshotAt),
        source: str(v.source) ?? "",
        sourceAppId: str(v.sourceAppId),
      };
    }
    case "miniapp": {
      // Identity, icon and trust come from the installed dock catalog by id at render time;
      // a trust claim inside a message is ignored.
      const appId = str(v.appId);
      const page = str(v.page);
      if (!appId || !page) return null;
      return {
        kind: "miniapp",
        appId,
        appName: str(v.appName) ?? "",
        page,
        version: str(v.version) ?? "",
        summary: str(v.summary) ?? "",
        detail: str(v.detail) ?? "",
      };
    }
    case "metric": {
      const value = num(v.value);
      return title && value !== undefined ? { kind: "metric", title, value, delta: num(v.delta) ?? 0 } : null;
    }
    default:
      // Other catalog kinds are rendered only from typed local data until the server advertises them.
      return null;
  }
}

export interface HistoryContext {
  /** Verified principal id of the signed-in user. */
  meId?: string;
  /**
   * The conversation is the caller's own agent session (from their `sessions.list`), so a
   * user-role message with no author id and no name is theirs. Named or identified authors
   * are never reattributed.
   */
  ownSession?: boolean;
}

function parseAuthor(m: Rec, role: string, ctx: HistoryContext): Author {
  const a = isRec(m.author) ? m.author : undefined;
  const name = str(a?.name) ?? str(m.name) ?? "";
  if (role === "assistant") return { kind: "agent", name };
  const id = str(a?.id);
  // "Me" only from a verified id match or an explicit server mark. In the caller's own session
  // a frame with no author id and no name is theirs; a frame naming anyone else never is.
  if ((ctx.meId && id === ctx.meId) || a?.kind === "me" || (ctx.ownSession && !id && !name)) return { kind: "me", name };
  return { kind: "person", name };
}

/**
 * How the server stores the turn that hands an answered setup card to the agent: a user-role turn
 * of the card's id and its result as data. The card shows the answer, so of the turn only its place
 * is kept (`ChatMessage.cardTurn`).
 */
const CARD_RESULT_TURN = "[[dewee:ui-action-result v1]]";

/** Parses `chat.history`: `{messages: [...]}` or a bare array; any other envelope throws. */
export function parseHistory(v: unknown, ctx: HistoryContext = {}): ChatMessage[] {
  const list = envelope(v, "messages", "chat.history");
  const out: ChatMessage[] = [];
  list.forEach((raw, i) => {
    if (!isRec(raw)) return;
    const role = str(raw.role);
    if (role !== "user" && role !== "assistant") return; // system/tool frames are not conversation
    const widget = parseWidget(raw.widget) ?? undefined;
    const text = contentText(raw.content);
    // Checked again here: only an agent's turn keeps the paths of the files it delivered.
    const attachments = historyAttachments(raw.attachments, role === "assistant");
    if (!text && !widget && !attachments.length) return;
    if (role === "user" && text.trimStart().startsWith(CARD_RESULT_TURN)) {
      const at = parseTime(raw.timestamp ?? raw.createdAt);
      out.push({ id: str(raw.id) ?? `h-${i}`, author: parseAuthor(raw, role, ctx), text: "", at, cardTurn: true });
      return;
    }
    const t = isRec(raw.thread) ? raw.thread : undefined;
    out.push({
      id: str(raw.id) ?? `h-${i}`,
      author: parseAuthor(raw, role, ctx),
      text,
      at: parseTime(raw.timestamp ?? raw.createdAt),
      widget,
      ...(attachments.length ? { attachments } : {}),
      ...(raw.midTurn === true ? { midTurn: true } : {}),
      forName: str(raw.forName),
      seenBy: str(raw.seenBy),
      edited: raw.edited === true || undefined,
      thread:
        t && str(t.id) && num(t.count)
          ? {
              id: String(t.id),
              count: Number(t.count),
              lastAt: parseTime(t.lastAt),
              lastBy: isRec(t.lastBy) ? parseAuthor(t.lastBy, t.lastBy.kind === "agent" ? "assistant" : "user", {}) : undefined,
            }
          : undefined,
    });
  });
  return out;
}

/**
 * A paging position a transport handed out. It is opaque here: only handed back, never read
 * or built. Anything that is not a short string means "no more".
 */
function pagePosition(v: unknown): string | undefined {
  return typeof v === "string" && v.length <= 64 ? v : undefined;
}

/**
 * One read of `chat.history`. `before` reads the page right before it (`chat.history`
 * `{before}`) or keeps the same start on a later read (`{since}`); without it nothing older
 * is offered. `reset` says the conversation's log started over, so older pages already
 * shown no longer fit. Transports without paging answer neither.
 */
export interface HistoryPage {
  messages: ChatMessage[];
  before?: string;
  reset?: boolean;
}

export function parseHistoryPage(v: unknown, ctx: HistoryContext = {}): HistoryPage {
  const messages = parseHistory(v, ctx);
  if (!isRec(v)) return { messages };
  const before = pagePosition(v.before);
  return { messages, ...(before ? { before } : {}), ...(v.reset === true ? { reset: true } : {}) };
}

/** An `agents.list` row; `name` stays undefined rather than falling back to the id. */
export interface WireAgent {
  id: string;
  name?: string;
}

export function parseAgents(v: unknown): WireAgent[] {
  return envelope(v, "agents", "agents.list").flatMap((a) => {
    if (!isRec(a)) return [];
    const id = str(a.id) ?? str(a.agentId);
    return id ? [{ id, name: str(a.name) ?? str(a.displayName) }] : [];
  });
}

/** A `sessions.list` row; `title` stays undefined rather than falling back to the key. */
export type WireSession = Omit<SessionSummary, "title"> & { title?: string };

export function parseSessions(v: unknown): WireSession[] {
  return envelope(v, "sessions", "sessions.list").flatMap((s) => {
    if (!isRec(s)) return [];
    const key = str(s.key) ?? str(s.sessionKey);
    if (!key) return [];
    const title = str(s.label) ?? str(s.title) ?? str(s.displayName);
    return [{ key, agentId: str(s.agentId), title, updatedAt: parseTime(s.updatedAt) }];
  });
}

/** One page of `sessions.list`; `nextCursor`, passed back as `{cursor}`, reads the next page. */
export interface SessionsPage {
  sessions: WireSession[];
  nextCursor?: string;
}

export function parseSessionsPage(v: unknown): SessionsPage {
  const sessions = parseSessions(v);
  const nextCursor = isRec(v) ? pagePosition(v.nextCursor) : undefined;
  return nextCursor ? { sessions, nextCursor } : { sessions };
}
