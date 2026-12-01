import { type ConnectionState, classifyError, type ErrorKind, formatNumber, formatVnd, type Locale, RpcError } from "@dewee/core";
import { isRec, num, PayloadShapeError, type Rec, readEntries, requireList, str } from "./payload";

/**
 * Agent view models mapped from `agents.list`, `agent.identity.get` and
 * `skills.list`, plus shared formatting and error classification. Payload
 * shapes are not yet pinned by a published contract: every mapper accepts
 * `unknown` and drops individual entries it cannot identify, but throws
 * `PayloadShapeError` for a top level it does not recognise or a non-empty
 * list with no readable entry. Names are never filled in from raw ids; the UI
 * shows a localised placeholder instead. Nothing here grants
 * authority: the Gateway re-checks every request.
 */
export type AgentStatus = "working" | "idle" | "unknown";

export interface AgentSummary {
  id: string;
  /** Display name; undefined when the server sent none. */
  name?: string;
  status: AgentStatus;
  /** A federated agent from a partner organisation. */
  partner: boolean;
  /** The partner organisation's display name, when the server sent one. */
  partnerOrg?: string;
}

/**
 * Whether the agent is working right now. In `agents.list`, `status: "active"`
 * only means the agent is enabled; activity is the separate `isRunning` flag.
 * The flag decides when present; otherwise only an explicit activity word
 * does. "active" or "enabled" alone says nothing about activity.
 */
function toStatus(item: Rec): AgentStatus {
  if (typeof item.isRunning === "boolean") return item.isRunning ? "working" : "idle";
  const s = str(item, "status", "state")?.toLowerCase();
  if (s === "working" || s === "running" || s === "busy") return "working";
  if (s === "idle") return "idle";
  return "unknown";
}

/**
 * PROPOSAL: the current `agents.list` contract carries no partner fields;
 * these names are the client's proposal. Any of them marks a partner agent,
 * but only display-name fields are ever shown, so an org id never reaches
 * the screen.
 */
function toAgentSummary(item: unknown): AgentSummary | undefined {
  if (!isRec(item)) return undefined;
  const id = str(item, "id", "agentId", "key");
  if (!id) return undefined;
  const partnerOrg = isRec(item.partner) ? str(item.partner, "displayName", "name", "orgName") : str(item, "partnerOrgName");
  return {
    id,
    name: str(item, "displayName", "name"),
    status: toStatus(item),
    partner: isRec(item.partner) || str(item, "partnerOrg", "partnerOrgId") !== undefined || partnerOrg !== undefined,
    partnerOrg,
  };
}

/** Agents by id, first occurrence wins. */
export function parseAgentList(raw: unknown): AgentSummary[] {
  const seen = new Set<string>();
  return readEntries("agents.list", requireList("agents.list", raw, "agents", "items"), toAgentSummary).filter((a) => {
    if (seen.has(a.id)) return false;
    seen.add(a.id);
    return true;
  });
}

export type ReplyRule = "mentioned" | "coordinator" | "always";

export interface Money {
  amount: number;
  /** ISO currency code; undefined when the server did not say, so no symbol is shown. */
  currency?: string;
}

export interface AgentProfile {
  id: string;
  name?: string;
  description?: string;
  owner?: string;
  version?: number;
  /** Model name; undefined means the server did not say, "default" means workspace default. */
  model?: string;
  replyRule?: ReplyRule;
  rooms: string[];
  dailyBudget?: Money;
}

function toReplyRule(v: string | undefined): ReplyRule | undefined {
  if (v === "mentioned" || v === "coordinator" || v === "always") return v;
  return undefined;
}

/**
 * Room display names. Bare strings are assumed to be names (unconfirmed by a
 * contract); room records contribute only a display name, never their id.
 */
function toRoomName(x: unknown): string | undefined {
  if (typeof x === "string") return x.trim() || undefined;
  return isRec(x) ? str(x, "displayName", "name") : undefined;
}

/**
 * Null comes only from a null payload. The current Gateway does not report a
 * missing agent as an error: for an unknown id `agent.identity.get` succeeds
 * with a minimal record carrying only the requested id. Until it reports an
 * unknown id as NOT_FOUND, the agents screen checks a freshly fetched roster
 * (`agents.list`, which lists only switched-on agents) before this read is
 * made, and explains a miss without claiming a cause. A record without an id
 * or a name, or any other value, is a shape error.
 */
export function parseAgentProfile(raw: unknown, requestedId: string): AgentProfile | null {
  if (raw === null) return null;
  const r = isRec(raw) && isRec(raw.identity) ? raw.identity : raw;
  if (!isRec(r)) throw new PayloadShapeError("agent.identity.get");
  const id = str(r, "id", "agentId");
  const name = str(r, "displayName", "name");
  if (!id && !name) throw new PayloadShapeError("agent.identity.get");
  const budget = num(r, "dailyBudget");
  const rooms = Array.isArray(r.rooms) ? r.rooms.flatMap((x) => toRoomName(x) ?? []) : [];
  return {
    id: id ?? requestedId,
    name,
    description: str(r, "description", "purpose", "bio"),
    owner: str(r, "owner", "ownerName"),
    version: num(r, "version"),
    model: str(r, "model"),
    replyRule: toReplyRule(str(r, "replyRule", "routing")),
    rooms,
    dailyBudget: budget === undefined ? undefined : { amount: budget, currency: str(r, "currency") },
  };
}

export interface Skill {
  /** Stable list key; never displayed. */
  key: string;
  /** Display name; undefined when the server sent only an id (the UI shows a placeholder). */
  name?: string;
  enabled: boolean;
}

/** Bare strings are assumed to be display names (unconfirmed by a contract); ids are never used as names. */
function toSkill(item: unknown): Skill | undefined {
  if (typeof item === "string") return item.trim() ? { key: `n:${item.trim()}`, name: item.trim(), enabled: true } : undefined;
  if (!isRec(item)) return undefined;
  const name = str(item, "displayName", "name");
  const id = str(item, "id", "key");
  if (name) return { key: `n:${name}`, name, enabled: item.enabled !== false };
  return id ? { key: `i:${id}`, enabled: item.enabled !== false } : undefined;
}

/** Skills by name (or id when unnamed), first occurrence wins; `enabled: false` is kept so the UI can mark it off. */
export function parseSkills(raw: unknown): Skill[] {
  const seen = new Set<string>();
  return readEntries("skills.list", requireList("skills.list", raw, "skills", "items"), toSkill).filter((s) => {
    if (seen.has(s.key)) return false;
    seen.add(s.key);
    return true;
  });
}

/** VND with Vietnamese grouping; other currencies through Intl; no symbol when the currency is unknown. */
export function formatMoney(amount: number, currency: string | undefined, locale: Locale): string {
  if (!currency) return formatNumber(amount, locale);
  if (currency.toUpperCase() === "VND") return formatVnd(amount);
  try {
    return new Intl.NumberFormat(locale === "vi" ? "vi-VN" : "en-US", { style: "currency", currency }).format(amount);
  } catch {
    return `${formatNumber(amount, locale)} ${currency}`;
  }
}

/** "10 minutes ago", "yesterday", "last week" in the UI language. */
export function relativeTime(minutesAgo: number, locale: Locale): string {
  const fmt = new Intl.RelativeTimeFormat(locale === "vi" ? "vi-VN" : "en-GB", { numeric: "auto" });
  const m = Math.max(0, Math.round(minutesAgo));
  if (m < 60) return fmt.format(-m, "minute");
  if (m < 24 * 60) return fmt.format(-Math.round(m / 60), "hour");
  if (m < 7 * 24 * 60) return fmt.format(-Math.round(m / (24 * 60)), "day");
  return fmt.format(-Math.round(m / (7 * 24 * 60)), "week");
}

/** A failed read as these screens explain it: one shared error kind, or a reply this client cannot read. */
export type ReadFailureKind = ErrorKind | "unreadable";

export interface ReadFailure {
  kind: ReadFailureKind;
  /**
   * Whether asking again can help. These screens only read, so this follows the
   * shared classifier's `retryable`; nothing here repeats a side effect, so
   * `serverRetryable` is never needed.
   */
  retryable: boolean;
  /** How long the server asked the client to wait before asking again, when it said. */
  retryAfterMs?: number;
  /** Set when no server answer arrived at all (lost connection, timeout), so the words can say so. */
  noAnswer?: true;
}

/**
 * Explains a failed read with the shared classifier. `connection` is the
 * transport's current state, read again whenever the failure is handled or
 * shown, so an ambiguous denial reads as signed out once the transport is
 * signed out, even if it failed while connected. Two lane rules sit on top:
 * - a reply this client cannot read (`PayloadShapeError`) will not improve on retry;
 * - a failure that never got a server answer (no error code: lost connection,
 *   timeout) may be read again, because a read has no side effect to repeat.
 */
export function readFailure(err: unknown, connection: ConnectionState): ReadFailure {
  if (err instanceof PayloadShapeError) return { kind: "unreadable", retryable: false };
  const c = classifyError(err, { connection });
  const noServerAnswer = c.code === undefined && !(err instanceof RpcError);
  const retryable = c.retryable || noServerAnswer;
  const wait = err instanceof RpcError ? err.retryAfterMs : undefined;
  const failure: ReadFailure = { kind: c.kind, retryable };
  if (retryable && wait !== undefined) failure.retryAfterMs = wait;
  if (noServerAnswer) failure.noAnswer = true;
  return failure;
}
