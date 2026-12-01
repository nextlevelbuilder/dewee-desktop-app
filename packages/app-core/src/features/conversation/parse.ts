import type { AgentEvent, AgentEventType } from "@dewee/core";
import type { AgentSummary, Author, ChatMessage, SessionSummary, StepStatus, WidgetData } from "./types";

/**
 * Boundary parsers for Gateway payloads. Everything arriving from the transport is
 * untrusted data: unknown shapes are dropped or degraded to plain text, never thrown
 * into the UI. Field names follow the Gateway v3 frames this client reads; anything
 * the server does not send stays undefined.
 */

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Accepts epoch ms, epoch seconds or ISO strings. */
export function parseTime(v: unknown, fallback: number): number {
  const n = num(v);
  if (n !== undefined) return n < 1e12 ? n * 1000 : n;
  const s = str(v);
  if (s) {
    const t = Date.parse(s);
    if (!Number.isNaN(t)) return t;
  }
  return fallback;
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
      const deciderId = str(v.deciderId);
      const deciderName = str(v.deciderName);
      const action = str(v.action);
      const expiresAt = num(v.expiresAt);
      if (!deciderId || !deciderName || !action || expiresAt === undefined) return null;
      return { kind: "approval", deciderId, deciderName, action, attachment: str(v.attachment), amount: num(v.amount), expiresAt };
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
        snapshotAt: parseTime(v.snapshotAt, 0),
        source: str(v.source) ?? "",
      };
    }
    case "miniapp": {
      // Icons come from the installed (trusted) dock catalog at render time, never from a message URL.
      const appName = str(v.appName);
      const page = str(v.page);
      if (!appName || !page || (v.trust !== "official" && v.trust !== "community")) return null;
      return {
        kind: "miniapp",
        trust: v.trust,
        appName,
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

function parseAuthor(m: Rec, role: string, meId?: string): Author {
  const a = isRec(m.author) ? m.author : undefined;
  const name = str(a?.name) ?? str(m.name);
  if (role === "assistant") return { kind: "agent", name: name ?? "Agent" };
  const id = str(a?.id);
  if (!name || (meId && id === meId) || a?.kind === "me") return { kind: "me", name: name ?? "" };
  return { kind: "person", name };
}

/** Parses `chat.history`, accepting `{messages: [...]}` or a bare array. */
export function parseHistory(v: unknown, meId?: string): ChatMessage[] {
  const list = Array.isArray(v) ? v : isRec(v) ? arr(v.messages) : [];
  const out: ChatMessage[] = [];
  list.forEach((raw, i) => {
    if (!isRec(raw)) return;
    const role = str(raw.role);
    if (role !== "user" && role !== "assistant") return; // system/tool frames are not conversation
    const widget = parseWidget(raw.widget) ?? undefined;
    const text = contentText(raw.content);
    if (!text && !widget) return;
    const t = isRec(raw.thread) ? raw.thread : undefined;
    out.push({
      id: str(raw.id) ?? `h-${i}`,
      author: parseAuthor(raw, role, meId),
      text,
      at: parseTime(raw.timestamp ?? raw.createdAt, 0),
      widget,
      forName: str(raw.forName),
      seenBy: str(raw.seenBy),
      edited: raw.edited === true || undefined,
      thread:
        t && str(t.id) && num(t.count)
          ? {
              id: String(t.id),
              count: Number(t.count),
              lastAt: parseTime(t.lastAt, 0),
              lastBy: isRec(t.lastBy) ? parseAuthor(t.lastBy, t.lastBy.kind === "agent" ? "assistant" : "user") : undefined,
            }
          : undefined,
    });
  });
  return out;
}

export function parseAgents(v: unknown): AgentSummary[] {
  const list = Array.isArray(v) ? v : isRec(v) ? arr(v.agents) : [];
  return list.flatMap((a) => {
    if (!isRec(a)) return [];
    const id = str(a.id) ?? str(a.agentId);
    return id ? [{ id, name: str(a.name) ?? str(a.displayName) ?? id }] : [];
  });
}

export function parseSessions(v: unknown): SessionSummary[] {
  const list = Array.isArray(v) ? v : isRec(v) ? arr(v.sessions) : [];
  return list.flatMap((s) => {
    if (!isRec(s)) return [];
    const key = str(s.key) ?? str(s.sessionKey);
    if (!key) return [];
    return [
      {
        key,
        agentId: str(s.agentId),
        title: str(s.label) ?? str(s.title) ?? str(s.displayName) ?? key,
        updatedAt: s.updatedAt === undefined ? undefined : parseTime(s.updatedAt, 0),
      },
    ];
  });
}
