import { formatNumber, formatVnd, type Locale, RpcError } from "@dewee/core";
import { isRec, num, PayloadShapeError, requireList, str } from "./payload";

/**
 * Agent view models mapped from `agents.list`, `agent.identity.get` and
 * `skills.list`, plus shared formatting and error classification. Payload
 * shapes are not yet pinned by a published contract: every mapper accepts
 * `unknown`, drops entries it cannot identify, and throws `PayloadShapeError`
 * for a top level it does not recognise. Names are never filled in from raw
 * ids; the UI shows a localised placeholder instead. Nothing here grants
 * authority: the Gateway re-checks every request.
 */
export type AgentStatus = "working" | "idle" | "unknown";

export interface AgentSummary {
  id: string;
  /** Display name; undefined when the server sent none. */
  name?: string;
  status: AgentStatus;
  /** Partner organisation for a federated agent; undefined for workspace agents. */
  partnerOrg?: string;
}

function toStatus(v: string | undefined): AgentStatus {
  if (!v) return "unknown";
  const s = v.toLowerCase();
  if (s === "working" || s === "running" || s === "busy" || s === "active") return "working";
  if (s === "idle" || s === "ready" || s === "online") return "idle";
  return "unknown";
}

export function parseAgentList(raw: unknown): AgentSummary[] {
  const out: AgentSummary[] = [];
  const seen = new Set<string>();
  for (const item of requireList("agents.list", raw, "agents", "items")) {
    if (!isRec(item)) continue;
    const id = str(item, "id", "agentId", "key");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const partner = isRec(item.partner) ? str(item.partner, "org", "name") : str(item, "partnerOrg");
    out.push({ id, name: str(item, "displayName", "name"), status: toStatus(str(item, "status", "state")), partnerOrg: partner });
  }
  return out;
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
 * Null means "no such agent": a null payload, or an identity carrying neither
 * id nor name. Any other non-record payload is a shape error.
 */
export function parseAgentProfile(raw: unknown, requestedId: string): AgentProfile | null {
  if (raw === null) return null;
  const r = isRec(raw) && isRec(raw.identity) ? raw.identity : raw;
  if (!isRec(r)) throw new PayloadShapeError("agent.identity.get");
  const id = str(r, "id", "agentId");
  const name = str(r, "displayName", "name");
  if (!id && !name) return null;
  const budget = num(r, "dailyBudget");
  const rooms = Array.isArray(r.rooms) ? r.rooms.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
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
  name: string;
  enabled: boolean;
}

function toSkill(item: unknown): Skill | undefined {
  if (typeof item === "string") return item.trim() ? { name: item.trim(), enabled: true } : undefined;
  if (!isRec(item)) return undefined;
  const name = str(item, "displayName", "name", "id");
  return name ? { name, enabled: item.enabled !== false } : undefined;
}

/** Skills by name, first occurrence wins; `enabled: false` is kept so the UI can mark it off. */
export function parseSkills(raw: unknown): Skill[] {
  const seen = new Set<string>();
  return requireList("skills.list", raw, "skills", "items").flatMap((item): Skill[] => {
    const skill = toSkill(item);
    if (!skill || seen.has(skill.name)) return [];
    seen.add(skill.name);
    return [skill];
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

export type LoadFailure = "unavailable" | "signed-out" | "denied" | "not-found" | "error";

/** How a failed request should be explained: not offered, needs sign-in, no access, gone, or an error. */
export function classifyError(err: unknown): LoadFailure {
  if (err instanceof RpcError) {
    if (err.code === "UNAUTHENTICATED") return "signed-out";
    if (err.code === "PERMISSION_DENIED" || err.code === "FORBIDDEN") return "denied";
    if (err.code === "NOT_FOUND") return "not-found";
    if (err.code === "METHOD_NOT_FOUND" || (err.code === "UNAVAILABLE" && !err.retryable)) return "unavailable";
  }
  return "error";
}

/**
 * Whether trying again can help: only when the server marks the error
 * retryable, or for a failure that never reached the server (network, timeout).
 * A response this client cannot read will not improve on retry.
 */
export function canRetry(err: unknown): boolean {
  if (err instanceof RpcError) return err.retryable;
  return !(err instanceof PayloadShapeError);
}
