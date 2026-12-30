/**
 * Shapes of the first-party client relay (the server's `/api/client/v1` answers, in
 * snake_case) translated to the Gateway shapes the shared screens read. A transport that
 * reaches the server through that relay maps its answers here, so every platform hands
 * the screens the same shapes.
 */

import { type AgentCreateBody, type AgentToolsBody, agentCreateBody, agentToolsBody, isAgentRef } from "./agent-change-routes";
import { agentFileBaseName, deliveredFilePath, type FileOpenParams, isAgentFilePath, sentFilePath, withoutFileTokens } from "./chat-file";
import { mediaFileName, shownFileName } from "./chat-media";
import { type ComputerPolicyChange, computerPolicyChange } from "./computer-policy";
import { RECONNECT_KEY } from "./connector-reconnect";
import { DEVBOX_NOT_SENT, type DevboxAction, type DevboxActionBody, devboxActionBody, isDevboxId } from "./devbox-routes";
import { isDeviceRevokeKey, isDeviceRouteId } from "./device-routes";
import { type KnowledgeAddBody, knowledgeAddBody } from "./knowledge-add";
import {
  KNOWLEDGE_SEARCH_BODY_MAX,
  KNOWLEDGE_SEARCH_QUERY_MAX,
  type KnowledgeSearchBody,
  knowledgeSearchBody,
  knowledgeSearchBodySize,
} from "./knowledge-search";
import { isSessionKey, sessionKeySegment } from "./session-key";
import {
  isSetupActionId,
  isSetupListStatus,
  SETUP_SESSION_KEY_MAX,
  type SetupListStatus,
  type SetupResponse,
  setupResponseOf,
} from "./setup-action-routes";
import { ClientError, RpcError } from "./transport";
import { type CapCreateBody, type CapUpdateBody, capCreateBody, capUpdateBody, isCapId } from "./usage-cap-routes";
import { DECISION_KEY, isWorkUuid } from "./work-routes";
import {
  SEARCH_BODY_MAX,
  SEARCH_QUERY_MAX,
  SEARCH_QUERY_MIN,
  SEARCH_SCOPES,
  type SearchScope,
  type WorkspaceSearchBody,
  workspaceSearchBody,
  workspaceSearchBodySize,
} from "./workspace-search";

/** An agent key the client relay accepts. */
export const AGENT_KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** History is a follow log indexed from 0; one read returns at most this many entries. */
export const HISTORY_PAGE = 200;

/** A history cursor past any log's end: its answer's `next_cursor` is the log length. */
export const HISTORY_PAST_END = "999999999";

/** An older page that shows nothing (only tool or server-written turns) reads further back, this many times at most. */
export const OLDER_READS = 5;

/** The relay's conversation page size. */
export const SESSIONS_PAGE = 50;

/** A history or list position as the relay takes it. */
const CURSOR = /^\d{1,9}$/;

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

const invalidPosition = () =>
  new ClientError("incomplete-request", { code: "INVALID_REQUEST", message: "The position to read from is not valid." });

/** A position a transport handed out (at most `max`); anything else is refused, never guessed. */
export function relayPosition(v: string | undefined, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (v === undefined) return undefined;
  if (!CURSOR.test(v) || Number(v) > max) throw invalidPosition();
  return Number(v);
}

/** A whole, non-negative number from the relay (a number or its digits), or undefined. */
function count(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && CURSOR.test(v) ? Number(v) : Number.NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

export function mapAgents(raw: unknown): { agents: Record<string, unknown>[] } {
  return {
    agents: list(raw, "agents").flatMap((a) =>
      isRec(a) && str(a.key) ? [{ id: a.key, key: a.key, name: str(a.name), status: str(a.status), isSuper: a.is_super === true }] : [],
    ),
  };
}

/**
 * A conversation is listed only when its key passes the one session-key rule
 * (`sessionKeySegment`): a key no host would send in a body or a path could never be read,
 * sent to or stopped, so it is dropped rather than shown.
 */
export function mapSessions(raw: unknown): { sessions: Record<string, unknown>[] } {
  return {
    sessions: list(raw, "sessions").flatMap((s) =>
      isRec(s) && sessionKeySegment(s.key) !== null
        ? [{ key: s.key, agentId: str(s.agent_key), title: str(s.title), updatedAt: str(s.updated_at), messageCount: s.message_count }]
        : [],
    ),
  };
}

/**
 * One page of conversations read at `offset`. `nextCursor` reads the next page. It is offered
 * only when the relay's `total` says rows remain past this page (rows counted before any is
 * dropped here) and the next offset is at most `maxOffset`, never when the total is missing
 * or the page came back empty.
 */
export function mapSessionsPage(
  raw: unknown,
  offset: number,
  maxOffset: number,
): { sessions: Record<string, unknown>[]; nextCursor?: string } {
  const read = list(raw, "sessions").length;
  const total = isRec(raw) ? count(raw.total) : undefined;
  const next = offset + read;
  const more = read > 0 && total !== undefined && next < total && next <= maxOffset;
  return { ...mapSessions(raw), ...(more ? { nextCursor: String(next) } : {}) };
}

/**
 * Server-written turns (`injected`) are never shown as something a person or agent said. A
 * turn without text (an agent turn that only used tools, say) is dropped here, as the screen
 * would drop it, so a page counts as showing something only when it does. A row without an id
 * gets one from its log position (`start` is the position of the page's first row), which
 * stays the same on every read, so pages never collide. Words an agent wrote before using a tool
 * carry `midTurn`, and so does the row of a tool's files: they are not the reply a turn ended with.
 */
export function mapHistory(raw: unknown, start?: number): { messages: Record<string, unknown>[] } {
  const rows = list(raw, "messages");
  return {
    messages: rows.flatMap((m, i) => {
      if (!isRec(m) || m.injected === true) return [];
      // Only an agent's own turn delivered its files, so only its files keep a path to open them by.
      // A person's turn lists what it carried in `attachments` (display data, plus a sealed
      // reference for a copy the server kept); that list replaces any `media_refs` it also has,
      // so one file never shows twice.
      const sent = m.role === "user" ? historyAttachments(sentFiles(m.attachments)) : [];
      const attachments = sent.length ? sent : historyAttachments(m.media_refs, m.role === "assistant");
      // A tool's result is shown only for the files it made (a screenshot, say), as the agent's.
      const role = m.role === "tool" ? (attachments.length ? "assistant" : undefined) : m.role;
      if (role !== "user" && role !== "assistant") return [];
      const content = m.role === "tool" ? "" : withoutFileTokens(str(m.content) ?? "");
      if (!content && !attachments.length) return [];
      const id = str(m.id) ?? (start === undefined ? undefined : `p${start + i}`);
      const next = rows[i + 1];
      const usedTool = m.role === "assistant" && (list(m, "tool_calls").length > 0 || (isRec(next) && next.role === "tool"));
      const midTurn = m.role === "tool" || usedTool ? { midTurn: true } : {};
      return [{ id, role, content, createdAt: str(m.created_at), ...midTurn, ...(attachments.length ? { attachments } : {}) }];
    }),
  };
}

/**
 * A file a turn holds, as far as this app can show it: its kind and name, and for a file an
 * agent delivered, the path it opens by (`deliveredFilePath`): never its token.
 */
export interface HistoryAttachment {
  kind: "image" | "video" | "audio" | "document";
  /** Empty when the turn gave no usable name: the file is then shown by its kind. */
  name: string;
  mimeType?: string;
  path?: string;
  /** Bytes, for a file a person sent; never kept for a file an agent delivered. */
  size?: number;
}

const ATTACHMENT_KINDS = new Set(["image", "video", "audio", "document"]);

/** The most files one turn lists. */
export const MAX_TURN_FILES = 20;

/**
 * The files a turn holds, reduced to what can be shown: a history turn's `media_refs`
 * (`{kind, mime_type, path}`), a stream's final `media` (`{path, content_type, size}`, or the
 * structured `{path, filename, mime_type, kind}`), or this app's own `HistoryAttachment`s. Its
 * token never stays: `path` is kept only when `delivered` (an agent's own turn) and it names a
 * file this client opens. A file a person sent keeps only the sealed reference the server reads
 * it back by (`sentFilePath`). Any other file keeps its kind and name, and its size when given (a
 * person's history `attachments`: `{filename, mime_type, kind, size, path?}`). A file with a path and
 * no type is a document, and so is a file a person sent whose kind this app does not know.
 */
export function historyAttachments(raw: unknown, delivered = false): HistoryAttachment[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_TURN_FILES).flatMap((r) => {
    if (!isRec(r)) return [];
    const mimeType = (str(r.mime_type) ?? str(r.mimeType) ?? str(r.content_type))?.slice(0, 127);
    const given = str(r.path);
    const path = delivered ? deliveredFilePath(given) : sentFilePath(given);
    const major = mimeType?.split("/")[0] ?? "";
    const kind = str(r.kind) ?? (ATTACHMENT_KINDS.has(major) ? major : mimeType || path ? "document" : undefined);
    if (!kind || !ATTACHMENT_KINDS.has(kind)) return [];
    const named = str(r.filename) ?? str(r.name);
    const last = (given ?? "").split(/[?#]/)[0]?.split("/").pop() ?? "";
    // A person's file is never named after its sealed reference.
    const unnamed = !path ? last.slice(0, 255) : delivered ? agentFileBaseName(path) : "";
    const name = named ? (delivered ? mediaFileName(named) : shownFileName(named)) : unnamed;
    const size = !delivered && typeof r.size === "number" && Number.isSafeInteger(r.size) && r.size >= 0 ? r.size : undefined;
    return [
      {
        kind: kind as HistoryAttachment["kind"],
        name,
        ...(mimeType ? { mimeType } : {}),
        ...(path ? { path } : {}),
        ...(size === undefined ? {} : { size }),
      },
    ];
  });
}

/**
 * A person's history `attachments` (`{filename, mime_type, kind, size, path?}`) as
 * `historyAttachments` reads them: a `path` other than a sealed reference is dropped, and
 * a missing kind or one this app does not know is read from the type, or shows as a document,
 * so every listed file shows.
 */
function sentFiles(raw: unknown): unknown[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_TURN_FILES).flatMap((r) => {
    if (!isRec(r)) return [];
    const { path, ...others } = r;
    const ref = sentFilePath(path);
    const rest = ref ? { ...others, path: ref } : others;
    const kind = str(r.kind);
    if (kind && ATTACHMENT_KINDS.has(kind)) return [rest];
    const major = (str(r.mime_type) ?? "").split("/")[0] ?? "";
    return [{ ...rest, kind: ATTACHMENT_KINDS.has(major) ? major : "document" }];
  });
}

/** A history answer: its messages, the position to read older ones from, and whether the log was reset. */
export interface HistoryPage {
  messages: Record<string, unknown>[];
  before?: string;
  reset?: true;
}

/**
 * One read of a conversation's history through `read(cursor, limit)`, one relay history
 * request. The answer's `before` is the log position of its first entry, absent at the start
 * of the log. Passed back as `before` it reads the page right before; as `since` it reads from
 * that same start to the newest entry, so a page shown above never drifts apart from the
 * newest ones. A `since` past the end of the log (the log was reset) reads the newest page
 * instead and says so with `reset`. Positions this function did not hand out are refused.
 */
export async function readHistory(
  positions: { before?: string; since?: string },
  read: (cursor: string, limit: number) => Promise<unknown>,
): Promise<HistoryPage> {
  const before = relayPosition(positions.before);
  const since = relayPosition(positions.since);
  const from = (start: number) => (start > 0 ? { before: String(start) } : {});

  if (before !== undefined) {
    // Read back until a page shows something, the log starts, or the bound is reached.
    for (let end = before, reads = 1; end > 0; reads++) {
      const start = Math.max(0, end - HISTORY_PAGE);
      const page = await read(String(start), end - start);
      if (isRec(page) && page.reset === true) return { messages: [], reset: true };
      const { messages } = mapHistory(page, start);
      if (messages.length || start === 0 || reads >= OLDER_READS) return { messages, ...from(start) };
      end = start;
    }
    return { messages: [] };
  }

  // Ask past the end to learn the log length.
  const probe = await read(HISTORY_PAST_END, 1);
  const length = isRec(probe) ? count(probe.next_cursor) : undefined;
  if (length === undefined) {
    // An unreadable length is a failed read, not a reset: earlier pages shown stay, and
    // reading again may work.
    if (since !== undefined)
      throw new ClientError("unexpected-answer", {
        code: "UNAVAILABLE",
        message: "The server gave an unexpected answer.",
        retryable: true,
      });
    // Without a length the newest page is unknown: read from the start and offer nothing older.
    return mapHistory(await read("0", HISTORY_PAGE), 0);
  }
  const newest = async (): Promise<HistoryPage> => {
    const start = Math.max(0, length - HISTORY_PAGE);
    return { ...mapHistory(await read(String(start), HISTORY_PAGE), start), ...from(start) };
  };
  if (since === undefined) return newest();
  if (since > length) return { ...(await newest()), reset: true };

  const messages: Record<string, unknown>[] = [];
  for (let cursor = since; cursor < length; ) {
    const page = await read(String(cursor), HISTORY_PAGE);
    if (isRec(page) && page.reset === true) return { ...(await newest()), reset: true };
    messages.push(...mapHistory(page, cursor).messages);
    const next = isRec(page) ? count(page.next_cursor) : undefined;
    // Stop on an answer that does not move forward rather than read the same page again.
    if (next === undefined || next <= cursor) break;
    cursor = next;
  }
  return { messages, ...from(since) };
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
      return { ...base, type: "chunk", payload: { content: withoutFileTokens(str(d.delta) ?? "") } };
    case "thinking.delta":
      return { ...base, type: "thinking" };
    case "reasoning.activity":
      return { ...base, type: "activity" };
    case "tool.call.started":
      return { ...base, type: "tool.call", payload: { id: str(tool.id), name: str(tool.name) } };
    case "tool.call.completed":
    case "tool.call.error":
      return {
        ...base,
        type: "tool.result",
        // A setup card rides beside the tool call, under the Gateway's own name; the screens check it.
        payload: { id: str(tool.id), name: str(tool.name), ...(isRec(d.ui_action) ? { ui_action: d.ui_action } : {}) },
      };
    case "message.completed": {
      const message = isRec(d.message) ? d.message : {};
      // The files the run delivered sit beside the message today; a later server may put them in it.
      const attachments = historyAttachments(Array.isArray(d.media) ? d.media : message.media, true);
      return {
        ...base,
        type: "run.completed",
        payload: { content: withoutFileTokens(str(message.content) ?? ""), ...(attachments.length ? { attachments } : {}) },
      };
    }
    case "chat.error":
      return { ...base, type: "run.failed", payload: { message: withoutFileTokens(str(d.message) ?? ""), code: str(d.code) } };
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
    message: withoutFileTokens(str(data.message) ?? ""),
    details: { relayCode: str(data.code) ?? "", recoveryAction: str(data.recovery_action) ?? "" },
    retryAfterMs: retryAfter !== undefined ? retryAfter * 1000 : undefined,
  };
}

/** The query keys a usage read takes, as the relay accepts them. */
export interface UsageQuery {
  from: string;
  to: string;
  group_by: "agent";
}

/**
 * The query of a usage read for the current UTC calendar month: from its first instant up to
 * now (`to` is exclusive), broken down by agent. The relay answers the last 30 days when no
 * range is sent, which a screen labelled by month would misname, so the range is always sent.
 */
export function currentMonthUsageQuery(now: Date = new Date()): UsageQuery {
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  // Whole seconds, and always after `from`: the relay refuses an empty range.
  const end = Math.max(Math.floor(now.getTime() / 1000) * 1000, start + 1000);
  const rfc3339 = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  return { from: rfc3339(start), to: rfc3339(end), group_by: "agent" };
}

/** An instant as the relay takes it: RFC 3339 UTC in whole seconds. */
const usageInstant = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * The range of the previous UTC calendar month, from its first instant up to the first instant
 * of the current one (`to` is exclusive, so nothing of this month is counted).
 */
export function lastMonthUsageRange(now: Date = new Date()): { from: string; to: string } {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return { from: usageInstant(Date.UTC(year, month - 1, 1)), to: usageInstant(Date.UTC(year, month, 1)) };
}

/** One UTC day (UTC has no daylight-saving shifts). */
const DAY_MS = 86_400_000;

/** A calendar date as a date input gives it (`YYYY-MM-DD`). */
const CALENDAR_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A `YYYY-MM-DD` date as the first instant of that UTC day, or undefined when it names no real
 * day or no year given in full. A date field passes through years below 1000 (`0202`) while a
 * year is typed; such a year is read as not given in full, never as a range nobody meant.
 */
function utcDay(day: string): number | undefined {
  const m = CALENDAR_DAY.exec(day);
  if (!m || Number(m[1]) < 1000) return undefined;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  // Date.UTC rolls an impossible day (02-30) into the next month; such a date names no day.
  return usageInstant(ms).startsWith(day) ? ms : undefined;
}

/**
 * The most days a usage range may cover, both chosen days included. The Gateway refuses a range
 * whose `to` is more than 366 days after its `from`; chosen days send `to` as the day after the
 * last, so 366 chosen days is the longest it reads.
 */
export const USAGE_MAX_DAYS = 366;

/** Why chosen days name no range the Gateway would read: a day not given in full, the end before the start, or too many days. */
export type UsageDaysRefusal = "incomplete" | "reversed" | "too-long";

type DaysRange = { from: string; to: string } | { refused: UsageDaysRefusal };

function daysRange(first: string, last: string): DaysRange {
  const start = utcDay(first);
  const end = utcDay(last);
  if (start === undefined || end === undefined) return { refused: "incomplete" };
  if (end < start) return { refused: "reversed" };
  const to = end + DAY_MS;
  if (to - start > USAGE_MAX_DAYS * DAY_MS) return { refused: "too-long" };
  return { from: usageInstant(start), to: usageInstant(to) };
}

/**
 * The range covering the UTC days `first` through `last`, both included (`YYYY-MM-DD`): from the
 * start of `first` to the start of the day after `last`, because `to` is exclusive. Undefined
 * when `usageDaysRefusal` names a reason, so a range the Gateway would refuse is never sent.
 */
export function usageDaysRange(first: string, last: string): { from: string; to: string } | undefined {
  const r = daysRange(first, last);
  return "refused" in r ? undefined : r;
}

/** Why `usageDaysRange` gives no range for these days, or undefined when it gives one. */
export function usageDaysRefusal(first: string, last: string): UsageDaysRefusal | undefined {
  const r = daysRange(first, last);
  return "refused" in r ? r.refused : undefined;
}

/** A UTC date or RFC 3339 time in the relay's shape; whether it is a valid one is the Gateway's rule. */
const USAGE_TIME = /^[0-9][0-9T:.+\-Z]{0,39}$/;

const invalidUsage = () => new ClientError("incomplete-request", { code: "INVALID_REQUEST", message: "The usage period is not valid." });

/**
 * The usage query for `usage.summary` params. `{from, to}` (both, each a UTC date or RFC 3339
 * time) asks for that range, broken down by agent; with neither, the current UTC month
 * (`currentMonthUsageQuery`). Only one of them, or a value not in the relay's shape, is refused
 * before any request, as the relay would refuse it. Other params (the demo's `period`) are not
 * sent on.
 */
export function usageSummaryQuery(raw: unknown, now: Date = new Date()): UsageQuery {
  const p = isRec(raw) ? raw : {};
  if (p.from === undefined && p.to === undefined) return currentMonthUsageQuery(now);
  const { from, to } = p;
  if (typeof from !== "string" || typeof to !== "string" || !USAGE_TIME.test(from) || !USAGE_TIME.test(to)) throw invalidUsage();
  return { from, to, group_by: "agent" };
}

/** The breakdown id of usage recorded outside any agent (a workflow run, say): the relay's empty key. */
export const UNATTRIBUTED_USAGE = "unattributed";

/** A finite, non-negative amount, or undefined. */
const amount = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

/**
 * Agent names by the agent's id, from the relay's agent list (`GET …/agents`, which carries
 * each agent's `id` beside its `key`). Usage breakdowns name agents by that id only.
 */
export function agentNamesById(raw: unknown): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const a of list(raw, "agents")) {
    const id = isRec(a) ? str(a.id) : undefined;
    const name = isRec(a) ? str(a.name)?.trim() : undefined;
    if (id && name) names.set(id, name);
  }
  return names;
}

/**
 * The relay's usage answer (`GET …/usage`) in the shape the Usage screen reads
 * (`usage.summary`). Only what the answer says is carried: the period start, the currency, the
 * total cost and, for a breakdown by agent, each agent's cost under its id, labelled from
 * `names` (see `agentNamesById`) when the agent is listed there; nothing else is invented.
 * Requests and errors are not tasks, so accepted and failed tasks stay unreported. An answer
 * without a total cost maps to an empty record, which the screen reports as unreadable.
 */
export function mapUsageSummary(raw: unknown, names: ReadonlyMap<string, string> = new Map()): Record<string, unknown> {
  if (!isRec(raw)) return {};
  const spent = amount(raw.total_cost);
  if (spent === undefined) return {};
  const out: Record<string, unknown> = { spent };
  const currency = str(raw.currency);
  if (currency) out.currency = currency;
  const from = str(raw.from);
  if (from) out.periodStart = from;
  // How far the numbers are complete. The server sends `null` when it does not know (its
  // watermark lookup failed, say), which carries nothing: the screen then omits the line.
  if (str(raw.data_through)) out.dataThrough = raw.data_through;
  if (raw.breakdown_group_by === "agent" && Array.isArray(raw.breakdown)) {
    out.breakdown = raw.breakdown.flatMap((row) => {
      if (!isRec(row) || typeof row.key !== "string") return [];
      const cost = amount(row.total_cost);
      if (cost === undefined) return [];
      if (row.key === "") return [{ id: UNATTRIBUTED_USAGE, kind: "other", amount: cost }];
      const label = names.get(row.key);
      return [{ id: row.key, kind: "agent", amount: cost, ...(label ? { label } : {}) }];
    });
  }
  return out;
}

/** Spend cap costs are micro-units of USD (1,000,000 = 1 USD). */
const CAP_MICROS = 1_000_000;

/**
 * The run origin a cap policy is scoped to (`run_origin` on the relay's caps read): `null` when
 * it applies to every origin (the server sent `null`, or a server from before the field omitted
 * it), otherwise the origin (`interactive`, `proactive`, `cron`, `workflow`, `event` or a later
 * one) verbatim. A value that names no origin (not a string, or only blank) is still a scope,
 * just an unreadable one: it comes back as `""`, so the cap is never read as every-origin.
 */
function capRunOrigin(policy: Record<string, unknown>): string | null {
  const origin = policy.run_origin;
  if (origin === undefined || origin === null) return null;
  return typeof origin === "string" && origin.trim() !== "" ? origin : "";
}

/**
 * The relay's spend caps (`GET …/usage/caps`) in the shape the Usage screen's limits read
 * (`quota.usage`). The monthly cap is the tightest enabled workspace-wide policy (no agent,
 * provider, provider type, model or run origin) with a monthly cost limit; with none set it is
 * `null`, which the screen shows as "no monthly cap set" (distinct from a cap not reported at
 * all). A monthly cap otherwise workspace-wide but scoped to one run origin is never that cap:
 * it goes under `originCaps`, the tightest per origin in the server's order, with the origin
 * verbatim, or `null` for an origin it cannot read, so the screen can label each one (the key
 * is left out when there is none). Agent-scoped and daily caps differ per agent, provider or
 * model, so no single "per agent per day" figure is derived, and nothing is said about what
 * happens at the limit (the Gateway enforces it). `caps` lists every policy with its current
 * window (see `capList`). An answer without a policy list maps to an empty record, which the
 * screen reports as unreadable.
 */
export function mapUsageCaps(raw: unknown): Record<string, unknown> {
  if (!isRec(raw) || !Array.isArray(raw.policies)) return {};
  const unscoped = (p: Record<string, unknown>) => !p.agent_id && !p.provider_id && !p.provider_type && !p.model_id;
  const workspace: number[] = [];
  const byOrigin = new Map<string, number>();
  for (const p of raw.policies) {
    if (!isRec(p) || p.enabled !== true || p.window !== "month" || !unscoped(p)) continue;
    const micros = amount(p.max_cost_micros);
    // A $0 cap is a cap (the Gateway allows it and refuses every run that would cost money);
    // only a missing or negative limit, which `amount` drops, is no cap.
    if (micros === undefined) continue;
    const origin = capRunOrigin(p);
    if (origin === null) workspace.push(micros);
    else byOrigin.set(origin, Math.min(micros, byOrigin.get(origin) ?? micros));
  }
  const out: Record<string, unknown> = { currency: "USD", monthlyCap: workspace.length ? Math.min(...workspace) / CAP_MICROS : null };
  if (byOrigin.size) {
    out.originCaps = [...byOrigin].map(([origin, micros]) => ({ origin: origin === "" ? null : origin, monthlyCap: micros / CAP_MICROS }));
  }
  out.caps = capList(raw.policies, Array.isArray(raw.utilization) ? raw.utilization : []);
  return out;
}

/**
 * Every cap policy as the server reports it, in its order, for the caps list: the window as
 * named (`hour`, `day`, `week`, `month` or a later one), whether it is on, what it is scoped to
 * (an agent or provider connection by kind only, never its id; a provider type or model by
 * name), its run origin (left out for every origin, `null` for one that cannot be read), its
 * limits (cost in USD, tokens) and, from the utilization row with its id, the current window's
 * use: used, and held for runs in progress, each as sent and never added together. A policy
 * without an id, a window or any limit, or with a provider type or model it cannot read, is left
 * out; one without a utilization row has no `use`. The window end is when the current window
 * closes (exclusive), as sent.
 */
function capList(policies: unknown[], utilization: unknown[]): Record<string, unknown>[] {
  const windows = new Map<string, Record<string, unknown>>();
  for (const row of utilization) {
    const id = isRec(row) ? str(row.policy_id) : undefined;
    if (id && isRec(row) && !windows.has(id)) windows.set(id, row);
  }
  return policies.flatMap((p) => {
    const id = isRec(p) ? str(p.id) : undefined;
    const window = isRec(p) ? str(p.window)?.trim() : undefined;
    if (!isRec(p) || !id || !window) return [];
    const costMicros = amount(p.max_cost_micros);
    const tokens = count(p.max_tokens);
    if (costMicros === undefined && tokens === undefined) return [];
    const scope: Record<string, string>[] = [];
    if (p.agent_id) scope.push({ kind: "agent" });
    if (p.provider_id) scope.push({ kind: "provider" });
    // A provider type or model that is set but names nothing readable (blank, say) still scopes
    // the cap, as `mapUsageCaps` reads it: the row is left out, never shown as workspace-wide.
    const providerType = str(p.provider_type)?.trim();
    const model = str(p.model_id)?.trim();
    if ((p.provider_type && !providerType) || (p.model_id && !model)) return [];
    if (providerType) scope.push({ kind: "provider-type", name: providerType });
    if (model) scope.push({ kind: "model", name: model });
    const origin = capRunOrigin(p);
    // The cap's own id and last change, for an owner or admin changing it.
    const cap: Record<string, unknown> = { id, window, enabled: p.enabled === true, scope };
    if (str(p.updated_at)) cap.updatedAt = p.updated_at;
    // Who keeps the cap, when not a person: one that follows an agent's monthly budget is changed
    // on the agent.
    if (str(p.source) && p.source !== "manual") cap.source = p.source;
    if (origin !== null) cap.origin = origin === "" ? null : origin;
    if (costMicros !== undefined) cap.costLimit = costMicros / CAP_MICROS;
    if (tokens !== undefined) cap.tokenLimit = tokens;
    const w = windows.get(id);
    if (w) {
      const use: Record<string, unknown> = {};
      const usedCost = amount(w.used_cost_micros);
      const heldCost = amount(w.reserved_cost_micros);
      if (usedCost !== undefined) use.usedCost = usedCost / CAP_MICROS;
      if (heldCost !== undefined) use.heldCost = heldCost / CAP_MICROS;
      const usedTokens = count(w.used_tokens);
      const heldTokens = count(w.reserved_tokens);
      if (usedTokens !== undefined) use.usedTokens = usedTokens;
      if (heldTokens !== undefined) use.heldTokens = heldTokens;
      if (str(w.window_end)) use.windowEnd = w.window_end;
      cap.use = use;
    }
    return [cap];
  });
}

/** How long the agent list may take, once the usage answer is in, to label its rows. */
export const USAGE_LABEL_GRACE_MS = 1_000;

/**
 * `usage.summary` over a relay: `readUsage` is the usage read (the caller's signal on it), and
 * `readAgents` reads the agent list under its own signal, only to label rows. The agent read
 * never decides the result: its failure leaves the rows unlabelled, and once the usage answer
 * is in it gets at most `graceMs` before it is stopped and the rows go out unlabelled. A usage
 * read that fails stops the agent read too.
 */
export async function readUsageSummary(
  readUsage: () => Promise<unknown>,
  readAgents: (signal: AbortSignal) => Promise<unknown>,
  signal?: AbortSignal,
  graceMs = USAGE_LABEL_GRACE_MS,
): Promise<Record<string, unknown>> {
  const labels = new AbortController();
  const stop = () => labels.abort();
  signal?.addEventListener("abort", stop, { once: true });
  const names = readAgents(labels.signal).then(agentNamesById, () => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const usage = await readUsage();
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), graceMs);
    });
    return mapUsageSummary(usage, await Promise.race([names, late]));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    labels.abort();
  }
}

/** The document list's `filter` values: who a document is for. Absent: every document. */
export const KNOWLEDGE_FILTERS = ["shared", "team", "personal"] as const;
export type KnowledgeFilter = (typeof KNOWLEDGE_FILTERS)[number];

/** Documents per page of the list. The relay's cursor is bound to this size and to the filter. */
export const KNOWLEDGE_PAGE = 25;

/** A Knowledge Base document id as the relay takes it: a UUID; nothing else names a document. */
export const KNOWLEDGE_DOCUMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The relay's opaque document list cursor, in its shape; it is never decoded here. */
export const KNOWLEDGE_CURSOR = /^[A-Za-z0-9_-]{1,128}$/;

const invalidKnowledge = (message: string) => new ClientError("incomplete-request", { code: "INVALID_REQUEST", message });

/** The query of one document list read (`GET …/knowledge/documents`), under the relay's key names. */
export interface KnowledgeDocumentsQuery {
  filter?: KnowledgeFilter;
  limit: number;
  cursor?: string;
}

/**
 * `knowledge.documents.list` params (`{filter?, cursor?}`) as a relay query. A filter outside
 * `KNOWLEDGE_FILTERS` or a cursor outside the relay's shape is refused before any request. The
 * page size is always `KNOWLEDGE_PAGE`, so a cursor always goes out with the size and filter it
 * was made for (the screen keys each list by its filter).
 */
export function knowledgeDocumentsQuery(raw: unknown): KnowledgeDocumentsQuery {
  const p = isRec(raw) ? raw : {};
  const query: KnowledgeDocumentsQuery = { limit: KNOWLEDGE_PAGE };
  if (p.filter !== undefined) {
    const filter = KNOWLEDGE_FILTERS.find((f) => f === p.filter);
    if (!filter) throw invalidKnowledge("This document filter is not valid.");
    query.filter = filter;
  }
  if (p.cursor !== undefined) {
    if (typeof p.cursor !== "string" || !KNOWLEDGE_CURSOR.test(p.cursor)) throw invalidKnowledge("The position to read from is not valid.");
    query.cursor = p.cursor;
  }
  return query;
}

/** The query string of a document list read, in a fixed key order. */
export function knowledgeDocumentsSearch(query: KnowledgeDocumentsQuery): string {
  const out = new URLSearchParams();
  if (query.filter) out.set("filter", query.filter);
  out.set("limit", String(query.limit));
  if (query.cursor) out.set("cursor", query.cursor);
  return out.toString();
}

/** `knowledge.documents.get` params (`{documentId}`): the id, checked, or a refusal before any request. */
export function knowledgeDocumentIdOf(raw: unknown): string {
  const id = isRec(raw) ? raw.documentId : undefined;
  if (typeof id !== "string" || !KNOWLEDGE_DOCUMENT_ID.test(id)) throw invalidKnowledge("A document is required.");
  return id;
}

const DOCUMENT_FIELDS: readonly (readonly [string, string])[] = [
  ["title", "title"],
  ["path", "path"],
  ["doc_type", "docType"],
  ["scope", "scope"],
  ["summary", "summary"],
  ["created_at", "createdAt"],
  ["updated_at", "updatedAt"],
  ["content", "content"],
];

/**
 * One relay document in the shape the Knowledge screen reads. A field is carried only when the
 * relay sent a string, so a missing field stays missing. `content` (the detail's text, with
 * secret-like spans already masked by the server) is carried even when empty: an empty document
 * is not the same as a document whose text was not sent. A row without an id is dropped.
 */
function mapKnowledgeDocument(raw: unknown): Record<string, unknown> | undefined {
  if (!isRec(raw) || typeof raw.id !== "string" || !raw.id) return undefined;
  const out: Record<string, unknown> = { id: raw.id };
  for (const [from, to] of DOCUMENT_FIELDS) if (typeof raw[from] === "string") out[to] = raw[from];
  return out;
}

/**
 * The relay's document list (`GET …/knowledge/documents`) as `knowledge.documents.list` reads
 * it: `{documents, nextCursor?}`. No `next_cursor` means the last page. An answer without a
 * document list maps to an empty record, which the screen reports as unreadable.
 */
export function mapKnowledgeDocumentsPage(raw: unknown): Record<string, unknown> {
  if (!isRec(raw) || !Array.isArray(raw.documents)) return {};
  const documents = raw.documents.flatMap((d) => mapKnowledgeDocument(d) ?? []);
  const next = str(raw.next_cursor);
  return next !== undefined && KNOWLEDGE_CURSOR.test(next) ? { documents, nextCursor: next } : { documents };
}

/**
 * The relay's document detail (`GET …/knowledge/documents/{id}`) as `knowledge.documents.get`
 * reads it: `{document}`. An answer without a document maps to an empty record (unreadable).
 */
export function mapKnowledgeDocumentDetail(raw: unknown): Record<string, unknown> {
  const document = isRec(raw) ? mapKnowledgeDocument(raw.document) : undefined;
  return document ? { document } : {};
}

/**
 * `knowledge.documents.search` params (`{query, limit?}`) as the relay's search body, under the
 * one rule every host applies (`knowledgeSearchBody`): the query trimmed, `limit` only when given.
 * Anything else, including a body larger than the relay takes, is refused before any request.
 */
export function knowledgeSearchOf(raw: unknown): KnowledgeSearchBody {
  const body = knowledgeSearchBody(raw);
  const sent = isRec(raw) && typeof raw.query === "string" ? raw.query : "";
  if (!body || knowledgeSearchBodySize(sent, body.limit) > KNOWLEDGE_SEARCH_BODY_MAX) {
    throw invalidKnowledge(`Search for 1 to ${KNOWLEDGE_SEARCH_QUERY_MAX} characters.`);
  }
  return body;
}

/** One search hit: its document and, when the relay sent a finite one, its score. Null: not a hit. */
function mapKnowledgeHit(raw: unknown): Record<string, unknown> | undefined {
  const document = isRec(raw) ? mapKnowledgeDocument(raw.document) : undefined;
  if (!document || !isRec(raw)) return undefined;
  return typeof raw.score === "number" && Number.isFinite(raw.score) ? { document, score: raw.score } : { document };
}

/**
 * The relay's search answer (`POST …/knowledge/search`) as `knowledge.documents.search` reads it:
 * `{results: [{document, score?}]}`, in the relay's order. A malformed hit stays in its place as
 * `null`, so an answer made only of malformed hits reads as unreadable rather than as no match.
 * An answer without a result list maps to an empty record (unreadable).
 */
export function mapKnowledgeSearch(raw: unknown): Record<string, unknown> {
  if (!isRec(raw) || !Array.isArray(raw.results)) return {};
  return { results: raw.results.map(keepPlace(mapKnowledgeHit)) };
}

/**
 * `search.query` params (`{q, scopes?, limit?, cursor?}`) as the relay's search body, under the one
 * rule every host applies (`workspaceSearchBody`): `q` normalized to NFC and trimmed, `scopes` in
 * the fixed section order, the rest only when given. Anything else, including a body larger than
 * the relay takes, is refused before any request.
 */
export function workspaceSearchOf(raw: unknown): WorkspaceSearchBody {
  const body = workspaceSearchBody(raw);
  if (!body || workspaceSearchBodySize(raw as Record<string, unknown>) > SEARCH_BODY_MAX) {
    throw new ClientError("incomplete-request", {
      code: "INVALID_REQUEST",
      message: `Search for ${SEARCH_QUERY_MIN} to ${SEARCH_QUERY_MAX} characters.`,
    });
  }
  return body;
}

/** The section statuses the relay answers. */
export const SEARCH_SECTION_STATUSES = ["ok", "forbidden", "off", "timeout", "error", "partial"] as const;
export type SearchSectionStatus = (typeof SEARCH_SECTION_STATUSES)[number];

/** One run of a title or snippet; `match` marks the part the server matched. */
export interface SearchSegment {
  text: string;
  match: boolean;
}

/** One search result, as `search.query` reads it. */
export interface SearchHit {
  id: string;
  kind: string;
  title: SearchSegment[];
  snippet?: SearchSegment[];
  updatedAt?: string;
  /** The server's hints to open the result (for example `team_id`, `agent_key`), strings only. */
  open?: Record<string, string>;
}

/** One section of a search answer. A malformed result stays in its place as `null`. */
export interface SearchSection {
  scope: SearchScope;
  status: SearchSectionStatus;
  total: number;
  totalCapped: boolean;
  nextCursor?: string;
  results: (SearchHit | null)[];
}

/** C0 and C1 controls and DEL, line breaks and tabs included: shown as a space, so words stay apart. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what this replaces
const SEGMENT_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
/**
 * Format characters that make text read differently from what it is: bidi marks, embeddings,
 * overrides and isolates, the zero-width space, invisible operators, the byte-order mark,
 * interlinear annotations and tags. Removed. The zero-width joiners stay: emoji and several
 * scripts need them.
 */
const SEGMENT_FORMAT =
  /[\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb]|\udb40[\udc01\udc20-\udc7f]/g;

/**
 * Server text as this client shows it on one line (a search segment, a setup card's words): no
 * control or bidi formatting character survives.
 */
export function segmentText(text: string): string {
  return text.replace(SEGMENT_FORMAT, "").replace(SEGMENT_CONTROL, " ");
}

/**
 * The segments of a title or snippet, as text only; anything that is not `{text: string, match:
 * boolean}` is left out, and so is a segment with nothing left to show once its control and bidi
 * formatting characters are removed (`segmentText`), so server text can never reorder the row.
 */
function mapSegments(raw: unknown): SearchSegment[] {
  if (!Array.isArray(raw)) return [];
  const out: SearchSegment[] = [];
  for (const s of raw) {
    if (!isRec(s) || typeof s.text !== "string" || typeof s.match !== "boolean") continue;
    const text = segmentText(s.text);
    if (text) out.push({ text, match: s.match });
  }
  return out;
}

/** One result, or undefined when it has no string `id` and `kind` or no readable title. */
function mapSearchHit(raw: unknown): Record<string, unknown> | undefined {
  if (!isRec(raw) || typeof raw.id !== "string" || !raw.id || typeof raw.kind !== "string" || !raw.kind) return undefined;
  const title = mapSegments(raw.title);
  if (!title.some((s) => s.text.trim())) return undefined;
  const hit: SearchHit = { id: raw.id, kind: raw.kind, title };
  const snippet = mapSegments(raw.snippet);
  if (snippet.length) hit.snippet = snippet;
  if (typeof raw.updated_at === "string" && raw.updated_at) hit.updatedAt = raw.updated_at;
  if (isRec(raw.open)) {
    const open: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.open)) if (typeof v === "string" && v) open[k] = v;
    if (Object.keys(open).length) hit.open = open;
  }
  return hit as unknown as Record<string, unknown>;
}

/**
 * One section, or undefined for a scope this client does not know. A status it does not know
 * reads as `error` with no results: results it cannot place under a status are not shown.
 */
function mapSearchSection(raw: unknown): SearchSection | undefined {
  if (!isRec(raw) || !(SEARCH_SCOPES as readonly unknown[]).includes(raw.scope)) return undefined;
  const scope = raw.scope as SearchScope;
  if (!(SEARCH_SECTION_STATUSES as readonly unknown[]).includes(raw.status))
    return { scope, status: "error", total: 0, totalCapped: false, results: [] };
  const status = raw.status as SearchSectionStatus;
  const total = typeof raw.total === "number" && Number.isInteger(raw.total) && raw.total >= 0 ? raw.total : 0;
  const results = Array.isArray(raw.results) ? raw.results.map(keepPlace(mapSearchHit)) : [];
  const section: SearchSection = {
    scope,
    status,
    total: status === "forbidden" ? 0 : total,
    totalCapped: raw.total_capped === true,
    results: status === "forbidden" ? [] : (results as (SearchHit | null)[]),
  };
  if (typeof raw.next_cursor === "string" && raw.next_cursor && status !== "forbidden") section.nextCursor = raw.next_cursor;
  return section;
}

/**
 * The relay's search answer (`POST …/search`) as `search.query` reads it: `{sections}`, each
 * section once, in the relay's order. A malformed result stays in its place as `null`, so a section
 * made only of malformed results reads as unreadable rather than as no match. An answer without a
 * section list maps to an empty record (unreadable), never to "no results".
 */
export function mapWorkspaceSearch(raw: unknown): { sections?: SearchSection[] } {
  if (!isRec(raw) || !Array.isArray(raw.sections)) return {};
  const seen = new Set<SearchScope>();
  const sections: SearchSection[] = [];
  for (const s of raw.sections) {
    const section = mapSearchSection(s);
    if (!section || seen.has(section.scope)) continue;
    seen.add(section.scope);
    sections.push(section);
  }
  return { sections };
}

/**
 * Where this app opens a search result, or null when it cannot: an unknown kind, or a kind whose
 * opening hint the server did not send. A target is never guessed. An agent opens by its key
 * (`open.agent_key`), the id this app addresses agents by, never by the result's id. An id the
 * screen it opens would not read (a document, task or team that is not a UUID) opens nothing, so a
 * result never lands on a different page than the one it names. Opening never grants access: the
 * screen opened reads the item again under its own rule.
 */
export function searchResultTarget(hit: Pick<SearchHit, "id" | "kind" | "open">): string | null {
  const enc = encodeURIComponent;
  switch (hit.kind) {
    case "knowledge_document":
      return KNOWLEDGE_DOCUMENT_ID.test(hit.id) ? `/knowledge/${enc(hit.id)}` : null;
    case "task":
      return isWorkUuid(hit.id) ? `/tasks/${enc(hit.id)}` : null;
    case "team_task": {
      const team = hit.open?.team_id;
      return isWorkUuid(hit.id) && isWorkUuid(team) ? `/tasks/${enc(hit.id)}?team=${enc(team)}` : null;
    }
    case "agent":
      return hit.open?.agent_key && AGENT_KEY.test(hit.open.agent_key) ? `/agents/${enc(hit.open.agent_key)}` : null;
    default:
      return null;
  }
}

/**
 * An activity row's outcome as the server derives it from the row's action. `unknown` is a real
 * answer (the action names no result), not a failed read.
 */
export const ACTIVITY_OUTCOMES = ["succeeded", "failed", "denied", "unknown"] as const;
export type ActivityOutcome = (typeof ACTIVITY_OUTCOMES)[number];

/** Activity rows per page of the Audit log. The relay's cursor carries its own page number. */
export const ACTIVITY_PAGE = 50;

/** The relay's opaque activity cursor, in its shape; it is never decoded here. */
export const ACTIVITY_CURSOR = /^[A-Za-z0-9_-]{1,200}$/;

const invalidRead = (message: string) => new ClientError("incomplete-request", { code: "INVALID_REQUEST", message });

/** The query of one activity read (`GET …/activity`), under the relay's key names. */
export interface ActivityQuery {
  outcome?: ActivityOutcome;
  limit: number;
  cursor?: string;
}

/**
 * `activity.list` params (`{outcome?, cursor?}`) as a relay query. An outcome outside
 * `ACTIVITY_OUTCOMES` or a cursor outside the relay's shape is refused before any request. The
 * page size is always `ACTIVITY_PAGE`; the screen keys each list by its outcome, so a cursor
 * goes out with the filter it was made for.
 */
export function activityQuery(raw: unknown): ActivityQuery {
  const p = isRec(raw) ? raw : {};
  const query: ActivityQuery = { limit: ACTIVITY_PAGE };
  if (p.outcome !== undefined) {
    const outcome = ACTIVITY_OUTCOMES.find((o) => o === p.outcome);
    if (!outcome) throw invalidRead("This result filter is not valid.");
    query.outcome = outcome;
  }
  if (p.cursor !== undefined) {
    if (typeof p.cursor !== "string" || !ACTIVITY_CURSOR.test(p.cursor)) throw invalidRead("The position to read from is not valid.");
    query.cursor = p.cursor;
  }
  return query;
}

/** The query string of an activity read, in a fixed key order. */
export function activitySearch(query: ActivityQuery): string {
  const out = new URLSearchParams();
  if (query.outcome) out.set("outcome", query.outcome);
  out.set("limit", String(query.limit));
  if (query.cursor) out.set("cursor", query.cursor);
  return out.toString();
}

/** One actor of a row: its kind, and its id and display name when the server sent them. */
function mapActivityActor(raw: unknown): Record<string, unknown> | undefined {
  if (!isRec(raw) || typeof raw.kind !== "string") return undefined;
  const out: Record<string, unknown> = { kind: raw.kind };
  if (typeof raw.id === "string") out.id = raw.id;
  if (typeof raw.name === "string") out.name = raw.name;
  return out;
}

/**
 * One relay activity row in the shape the Audit log reads. A field is carried only when the
 * relay sent it in its type, so a missing trace or target id stays missing. An empty action or
 * target type is carried (a system event may name no target type); a row whose time, action,
 * target type or outcome is not a string is malformed.
 */
function mapActivityRow(raw: unknown): Record<string, unknown> | undefined {
  if (!isRec(raw) || typeof raw.at !== "string" || typeof raw.action !== "string" || typeof raw.outcome !== "string") return undefined;
  const target = isRec(raw.target) && typeof raw.target.type === "string" ? raw.target : undefined;
  if (!target) return undefined;
  const actors = Array.isArray(raw.actor_chain) ? raw.actor_chain.flatMap((a) => mapActivityActor(a) ?? []) : [];
  const out: Record<string, unknown> = {
    at: raw.at,
    actors,
    action: raw.action,
    target: typeof target.id === "string" ? { type: target.type, id: target.id } : { type: target.type },
    outcome: raw.outcome,
  };
  if (typeof raw.trace_ref === "string") out.traceRef = raw.trace_ref;
  return out;
}

/**
 * Maps each entry of a relay list in place. An entry the mapper cannot read stays as `null`, so
 * the screen still sees it and a list made only of such entries reads as an unreadable reply,
 * never as an empty one.
 */
function keepPlace(map: (raw: unknown) => Record<string, unknown> | undefined) {
  return (raw: unknown): Record<string, unknown> | null => map(raw) ?? null;
}

/**
 * The relay's activity page (`GET …/activity`) as `activity.list` reads it:
 * `{rows, nextCursor?, unavailableSources?}`. No `next_cursor` means the last page;
 * `unavailable_sources` names a log the server could not read, so the page holds only the
 * other one. An answer without a row list maps to an empty record (unreadable).
 */
export function mapActivityPage(raw: unknown): Record<string, unknown> {
  if (!isRec(raw) || !Array.isArray(raw.rows)) return {};
  const out: Record<string, unknown> = { rows: raw.rows.map(keepPlace(mapActivityRow)) };
  const next = str(raw.next_cursor);
  if (next !== undefined && ACTIVITY_CURSOR.test(next)) out.nextCursor = next;
  if (Array.isArray(raw.unavailable_sources)) {
    out.unavailableSources = raw.unavailable_sources.filter((s): s is string => typeof s === "string");
  }
  return out;
}

/** A connector id as the relay takes it: an MCP server or a channel, by its UUID. */
export const CONNECTOR_ID = /^(mcp|channel)_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The two inventories `GET …/installed` reads: the workspace's skills, or its runtime's packages. */
export const INSTALLED_KINDS = ["skill", "package"] as const;
export type InstalledKind = (typeof INSTALLED_KINDS)[number];

/** `installed.list` params (`{kind}`): the kind, checked, or a refusal before any request. */
export function installedKindOf(raw: unknown): InstalledKind {
  const kind = INSTALLED_KINDS.find((k) => isRec(raw) && k === raw.kind);
  if (!kind) throw invalidRead("Choose skills or packages.");
  return kind;
}

/**
 * One relay connector in the shape the Connectors screen reads. The server's status word is
 * carried as sent (the screen reads one it does not know as unknown); a row without an id, kind,
 * name, transport, `enabled` or status is malformed. `needs_reconnect` is true only when sent true.
 */
function mapConnector(raw: unknown): Record<string, unknown> | undefined {
  if (!isRec(raw)) return undefined;
  const { id, kind, name, transport, enabled, status } = raw;
  if (typeof id !== "string" || !CONNECTOR_ID.test(id) || typeof kind !== "string" || typeof name !== "string") return undefined;
  if (typeof transport !== "string" || typeof enabled !== "boolean" || typeof status !== "string") return undefined;
  const out: Record<string, unknown> = { id, kind, name, transport, enabled, status, needsReconnect: raw.needs_reconnect === true };
  if (typeof raw.last_error_code === "string") out.lastErrorCode = raw.last_error_code;
  return out;
}

/**
 * The relay's connector list (`GET …/connectors`) as `connectors.list` reads it:
 * `{connectors, truncated?}`. `truncated` says the server listed only part of a source. An
 * answer without a connector list maps to an empty record (unreadable).
 */
export function mapConnectors(raw: unknown): Record<string, unknown> {
  if (!isRec(raw) || !Array.isArray(raw.connectors)) return {};
  const connectors = raw.connectors.map(keepPlace(mapConnector));
  return raw.truncated === true ? { connectors, truncated: true } : { connectors };
}

/** `connectors.reconnect` params, checked: the connector and the key of the person's one action. */
export interface ConnectorReconnectParams {
  connectorId: string;
  idempotencyKey: string;
}

/**
 * `connectors.reconnect` params (`{connectorId, idempotencyKey}`): a connector id as the relay
 * takes it (`CONNECTOR_ID`, never trimmed) and a UUID key (`RECONNECT_KEY`), or a refusal
 * before any request.
 */
export function connectorReconnectOf(raw: unknown): ConnectorReconnectParams {
  const connectorId = isRec(raw) ? raw.connectorId : undefined;
  const idempotencyKey = isRec(raw) ? raw.idempotencyKey : undefined;
  if (typeof connectorId !== "string" || !CONNECTOR_ID.test(connectorId)) throw invalidRead("A connector is required.");
  if (typeof idempotencyKey !== "string" || !RECONNECT_KEY.test(idempotencyKey)) throw invalidRead("A reconnect key is required.");
  return { connectorId, idempotencyKey };
}

/** `devboxes.tasks` params (`{devboxId}`): the DevBox's id, checked before any request. */
export function devboxIdOf(raw: unknown): string {
  const id = isRec(raw) ? raw.devboxId : undefined;
  if (!isDevboxId(id)) throw invalidRead("A DevBox is required.");
  return id;
}

/** The failures before an action that say more than "not sent", and also that nothing happened. */
const SAYS_MORE: ReadonlySet<string> = new Set(["UNAUTHENTICATED", "RATE_LIMITED"]);

/**
 * Runs what a host has to do before it can send an action, such as finding the workspace. If that
 * fails, the action was certainly not sent: the failure says so (`DEVBOX_NOT_SENT`) instead of
 * reading like a lost answer to the action.
 */
export async function beforeDevboxAction<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (err) {
    if (err instanceof RpcError && SAYS_MORE.has(err.code)) throw err;
    const shape = err instanceof RpcError ? err.toJSON() : { code: "UNAVAILABLE", message: "The action was not sent." };
    throw new RpcError({ ...shape, details: { ...(err instanceof RpcError ? err.details : {}), relayCode: DEVBOX_NOT_SENT } });
  }
}

/**
 * `devboxes.wake`, `devboxes.sleep` and `devboxes.stop` params (`{devboxId, revision,
 * interruptTasks?}`), checked before any request, and the body to send. `interruptTasks` is only
 * ever what the caller passed: nothing here sets it.
 */
export function devboxActionOf(action: DevboxAction, raw: unknown): { devboxId: string; body: DevboxActionBody } {
  const devboxId = devboxIdOf(raw);
  const p = isRec(raw) ? raw : {};
  const body = devboxActionBody(action, {
    revision: p.revision,
    ...(p.interruptTasks === undefined ? {} : { interrupt_tasks: p.interruptTasks }),
  });
  if (!body) throw invalidRead("The DevBox's current state is required.");
  return { devboxId, body };
}

/** `idempotencyKey` and the one id a device revoke names (`device-routes.ts`), or a refusal before any request. */
function revokeOf(raw: unknown, field: "deviceId" | "grantId", missing: string): { id: string; idempotencyKey: string } {
  const id = isRec(raw) ? raw[field] : undefined;
  const idempotencyKey = isRec(raw) ? raw.idempotencyKey : undefined;
  if (!isDeviceRouteId(id)) throw invalidRead(missing);
  if (!isDeviceRevokeKey(idempotencyKey)) throw invalidRead("A revoke key is required.");
  return { id, idempotencyKey };
}

/** `devices.revoke` params (`{deviceId, idempotencyKey}`), checked before any request. */
export function deviceRevokeOf(raw: unknown): { deviceId: string; idempotencyKey: string } {
  const { id, idempotencyKey } = revokeOf(raw, "deviceId", "A device is required.");
  return { deviceId: id, idempotencyKey };
}

/** `devices.grants.revoke` params (`{grantId, idempotencyKey}`), checked before any request. */
export function deviceGrantRevokeOf(raw: unknown): { grantId: string; idempotencyKey: string } {
  const { id, idempotencyKey } = revokeOf(raw, "grantId", "A device grant is required.");
  return { grantId: id, idempotencyKey };
}

/**
 * `agents.create` and `agents.tools.write` params, checked before any request: the workspace path
 * below `…/workspaces/{id}/`, the body built again from its known fields and the person's key.
 */
export function agentChangeOf(
  method: "agents.create" | "agents.tools.write",
  raw: unknown,
): {
  path: string;
  body: AgentCreateBody | AgentToolsBody;
  idempotencyKey: string;
} {
  const p = isRec(raw) ? raw : {};
  const key = p.idempotencyKey;
  if (typeof key !== "string" || !DECISION_KEY.test(key)) throw invalidRead("A change key is required.");
  if (method === "agents.create") {
    const body = agentCreateBody(p.body);
    if (!body) throw invalidRead("The new agent is not valid.");
    return { path: "agents", body, idempotencyKey: key };
  }
  if (!isAgentRef(p.agentId)) throw invalidRead("An agent is required.");
  const body = agentToolsBody(p.body);
  if (!body) throw invalidRead("The change is not valid.");
  return { path: `agents/${p.agentId}/tools`, body, idempotencyKey: key };
}

/** `knowledge.documents.create` params, checked before any request: the body and the person's key. */
export function knowledgeCreateOf(raw: unknown): { body: KnowledgeAddBody; idempotencyKey: string } {
  const p = isRec(raw) ? raw : {};
  const key = p.idempotencyKey;
  if (typeof key !== "string" || !DECISION_KEY.test(key)) throw invalidRead("A change key is required.");
  const body = knowledgeAddBody({ agent_id: p.agentId, title: p.title, content: p.content, scope: p.scope });
  if (!body) throw invalidRead("The document is not valid.");
  return { body, idempotencyKey: key };
}

export type CapWrite =
  | { kind: "create"; policy: CapCreateBody }
  | { kind: "update"; policyId: string; policy: CapUpdateBody }
  | { kind: "delete"; policyId: string };

/** The params of one spend cap write, checked before any request. */
export function capWriteOf(method: "usage.caps.create" | "usage.caps.update" | "usage.caps.delete", raw: unknown): CapWrite {
  const p = isRec(raw) ? raw : {};
  if (method === "usage.caps.create") {
    const policy = capCreateBody(p.policy);
    if (!policy) throw invalidRead("The spend cap is not valid.");
    return { kind: "create", policy };
  }
  if (!isCapId(p.policyId)) throw invalidRead("A spend cap is required.");
  if (method === "usage.caps.delete") return { kind: "delete", policyId: p.policyId };
  const policy = capUpdateBody(p.policy);
  if (!policy) throw invalidRead("The change is not valid.");
  return { kind: "update", policyId: p.policyId, policy };
}

/** `computer.policy.set` params (`{change}`), checked and built again before any request. */
export function computerPolicyChangeOf(raw: unknown): ComputerPolicyChange {
  const change = computerPolicyChange(isRec(raw) ? raw.change : undefined);
  if (!change) throw invalidRead("The policy change is not valid.");
  return change;
}

/** `setup.actions.list` params (`{sessionKey, status?}`), checked before any request. */
export function setupActionsOf(raw: unknown): { sessionKey: string; status?: SetupListStatus } {
  const p = isRec(raw) ? raw : {};
  if (!isSessionKey(p.sessionKey) || p.sessionKey.length > SETUP_SESSION_KEY_MAX) throw invalidRead("A conversation is required.");
  if (p.status !== undefined && !isSetupListStatus(p.status)) throw invalidRead("Unknown card status.");
  return { sessionKey: p.sessionKey, ...(p.status ? { status: p.status } : {}) };
}

/**
 * `setup.actions.respond` params (`{actionId, response}`), checked before any request. The answer
 * is built again from its known fields (`setupResponseOf`), so nothing else is ever sent.
 */
export function setupRespondOf(raw: unknown): { actionId: string; response: SetupResponse } {
  const p = isRec(raw) ? raw : {};
  if (!isSetupActionId(p.actionId)) throw invalidRead("A setup card is required.");
  const response = setupResponseOf(p.response);
  if (!response) throw invalidRead("The answer is not valid.");
  return { actionId: p.actionId, response };
}

/**
 * What a `chat.send` turn says: the person's message, or the hand-over of an answered setup card
 * (`setupActionId`), whose message is empty, which belongs to a conversation that exists and
 * carries no files.
 */
export function chatTurnOf(raw: unknown): { message: string; setupActionId?: string } {
  const p = isRec(raw) ? raw : {};
  if (p.setupActionId === undefined) {
    if (typeof p.message !== "string" || !p.message) throw invalidRead("A message and an agent are required.");
    return { message: p.message };
  }
  if (!isSetupActionId(p.setupActionId) || p.message || p.media !== undefined || !isSessionKey(p.sessionKey))
    throw invalidRead("The setup card can't be handed over like this.");
  return { message: "", setupActionId: p.setupActionId };
}

/**
 * `chat.file.open` params (`{workspaceId, sessionKey, path}`): the workspace the person clicked
 * in, their conversation (`sessionKeySegment`) and the path exactly as the agent wrote it
 * (`isAgentFilePath`), never trimmed or rewritten; or a refusal before any request.
 */
export function chatFileOpenOf(raw: unknown): FileOpenParams {
  const workspaceId = isRec(raw) ? raw.workspaceId : undefined;
  const sessionKey = isRec(raw) ? raw.sessionKey : undefined;
  const path = isRec(raw) ? raw.path : undefined;
  if (typeof workspaceId !== "string" || !workspaceId) throw invalidRead("A workspace is required.");
  if (typeof sessionKey !== "string" || !sessionKeySegment(sessionKey)) throw invalidRead("A conversation is required.");
  if (!isAgentFilePath(path)) throw invalidRead("This link doesn't name a file Dewee can open.");
  return { workspaceId, sessionKey, path };
}

/** The relay body of a file open (`POST …/chat/files/open`), from checked params. */
export function chatFileOpenBody(params: FileOpenParams): { session_key: string; path: string } {
  return { session_key: params.sessionKey, path: params.path };
}

/**
 * The relay's reconnect answer (`POST …/connectors/{id}/reconnect`) as `connectors.reconnect`
 * reads it: `{handoffUrl, expiresAt}`. Each host already checked that the link is https on the
 * server it signed in to or on the console origin that server advertises; here it must still
 * parse as https with no user info. A link that does
 * not is never passed on: it maps to `{linkRefused: true}`, which the screen reports as a refused
 * link (final), not as an unknown outcome. An answer without both strings maps to an empty record
 * (unreadable).
 */
export function mapConnectorReconnect(raw: unknown): Record<string, unknown> {
  if (!isRec(raw) || typeof raw.handoff_url !== "string" || typeof raw.expires_at !== "string") return {};
  let link: URL;
  try {
    link = new URL(raw.handoff_url);
  } catch {
    return { linkRefused: true };
  }
  if (link.protocol !== "https:" || link.username || link.password) return { linkRefused: true };
  return { handoffUrl: link.href, expiresAt: raw.expires_at };
}

/** One installed skill or package; a row without its four strings is malformed. */
function mapInstalledItem(raw: unknown): Record<string, unknown> | undefined {
  if (!isRec(raw)) return undefined;
  const { name, version, source, status } = raw;
  if (typeof name !== "string" || typeof version !== "string" || typeof source !== "string" || typeof status !== "string") return undefined;
  return { name, version, source, status };
}

/**
 * The relay's installed inventory (`GET …/installed?kind=`) as `installed.list` reads it:
 * `{items, truncated?, unavailableSources?}`. `unavailable_sources` (packages only) names the
 * package managers whose listing failed, so their packages are unknown rather than absent. An
 * answer without an item list maps to an empty record (unreadable).
 */
export function mapInstalled(raw: unknown): Record<string, unknown> {
  if (!isRec(raw) || !Array.isArray(raw.items)) return {};
  const out: Record<string, unknown> = { items: raw.items.map(keepPlace(mapInstalledItem)) };
  if (raw.truncated === true) out.truncated = true;
  if (Array.isArray(raw.unavailable_sources)) {
    out.unavailableSources = raw.unavailable_sources.filter((s): s is string => typeof s === "string");
  }
  return out;
}

/**
 * A trace id as the relay takes it: a UUID in any case, and nothing else. It is never trimmed
 * here or on either host, so a value with any surrounding space or a byte-order mark is refused
 * the same way everywhere instead of being read differently by ECMAScript and Rust.
 */
export const TRACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `activity.trace.get` params (`{traceId}`): the id, checked, or a refusal before any request. */
export function traceIdOf(raw: unknown): string {
  const id = isRec(raw) ? raw.traceId : undefined;
  if (typeof id !== "string" || !TRACE_ID.test(id)) throw invalidRead("A trace is required.");
  return id;
}

/** A number the relay sent as a finite number; anything else is not carried. */
const finite = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

type FieldPairs = readonly (readonly [string, string])[];

/** The string fields `pairs` names, renamed, each carried only when the relay sent a string. */
function textFields(raw: Record<string, unknown>, pairs: FieldPairs): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [from, to] of pairs) if (typeof raw[from] === "string") out[to] = raw[from];
  return out;
}

/** The finite number fields `pairs` names, renamed, each carried only when the relay sent one. */
function numberFields(raw: Record<string, unknown>, pairs: FieldPairs): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [from, to] of pairs) {
    const n = finite(raw[from]);
    if (n !== undefined) out[to] = n;
  }
  return out;
}

const TRACE_TEXT: FieldPairs = [
  ["name", "name"],
  ["status", "status"],
  ["stop_reason", "stopReason"],
  ["started_at", "startedAt"],
  ["ended_at", "endedAt"],
  ["agent_id", "agentId"],
  ["channel", "channel"],
];
const TRACE_NUMBERS: FieldPairs = [
  ["duration_ms", "durationMs"],
  ["cost", "cost"],
  ["span_count", "spanCount"],
];
const TRACE_TOKENS: FieldPairs = [
  ["input", "input"],
  ["output", "output"],
];
const TRACE_SPAN_TEXT: FieldPairs = [
  ["parent_id", "parentId"],
  ["provider", "provider"],
  ["model", "model"],
  ["tool_name", "toolName"],
];
const TRACE_HOOK_TEXT: FieldPairs = [
  ["event", "event"],
  ["handler_type", "handlerType"],
  ["scope", "scope"],
  ["source", "source"],
  ["decision", "decision"],
];

/**
 * One step of a trace in the shape the trace view reads. A step without its id, type, name,
 * status, start or duration is malformed. Its parent, provider, model, tool and hook (the policy
 * hook's event, handler, scope, source and decision) are carried only as the relay sent them.
 */
function mapTraceSpan(raw: unknown): Record<string, unknown> | undefined {
  if (!isRec(raw)) return undefined;
  const { id, type, name, status, started_at: startedAt } = raw;
  const durationMs = finite(raw.duration_ms);
  if (typeof id !== "string" || typeof type !== "string" || typeof name !== "string" || typeof status !== "string") return undefined;
  if (typeof startedAt !== "string" || durationMs === undefined) return undefined;
  const out: Record<string, unknown> = { id, type, name, status, startedAt, durationMs, ...textFields(raw, TRACE_SPAN_TEXT) };
  if (isRec(raw.hook)) {
    const hook = textFields(raw.hook, TRACE_HOOK_TEXT);
    if (Object.keys(hook).length) out.hook = hook;
  }
  return out;
}

/**
 * The relay's trace detail (`GET …/traces/{id}`) as `activity.trace.get` reads it: `{trace}`, a
 * redacted span summary. Every field is carried only when the relay sent it in its type, so a
 * missing end time, stop reason, agent or channel stays missing (a `null` is not carried) and a
 * zero stays a zero. A step the mapper cannot read stays in its place as `null`, so a list made
 * only of such steps reads as an unreadable reply. An answer without a trace id or a step list
 * maps to an empty record (unreadable).
 */
export function mapTraceDetail(raw: unknown): Record<string, unknown> {
  const trace = isRec(raw) && isRec(raw.trace) ? raw.trace : undefined;
  if (!trace || typeof trace.id !== "string" || !Array.isArray(trace.spans)) return {};
  const out: Record<string, unknown> = {
    id: trace.id,
    ...textFields(trace, TRACE_TEXT),
    ...numberFields(trace, TRACE_NUMBERS),
    spans: trace.spans.map(keepPlace(mapTraceSpan)),
  };
  if (isRec(trace.tokens)) {
    const tokens = numberFields(trace.tokens, TRACE_TOKENS);
    if (tokens.input !== undefined && tokens.output !== undefined) out.tokens = tokens;
  }
  return { trace: out };
}
