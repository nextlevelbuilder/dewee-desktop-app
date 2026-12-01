import { formatVnd, type Locale, RpcError } from "@dewee/core";
import { isRec, list, num, str } from "./payload";

/**
 * Agent view models mapped from `agents.list`, `agent.identity.get` and
 * `skills.list`, plus shared formatting and error classification. Payload
 * shapes are not yet pinned by a published contract, so every mapper accepts
 * `unknown`, tolerates missing or alternative field names, and drops entries
 * it cannot identify. Nothing here grants authority: the Gateway re-checks
 * every request.
 */
export type AgentStatus = "working" | "idle" | "unknown";

export interface AgentSummary {
  id: string;
  name: string;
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
  for (const item of list(raw, "agents", "items")) {
    if (!isRec(item)) continue;
    const id = str(item, "id", "agentId", "key");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const partner = isRec(item.partner) ? str(item.partner, "org", "name") : str(item, "partnerOrg");
    out.push({ id, name: str(item, "displayName", "name") ?? id, status: toStatus(str(item, "status", "state")), partnerOrg: partner });
  }
  return out;
}

export type ReplyRule = "mentioned" | "coordinator" | "always";

export interface AgentProfile {
  id: string;
  name: string;
  description?: string;
  owner?: string;
  version?: number;
  /** Model name; undefined means the server did not say, "default" means workspace default. */
  model?: string;
  replyRule?: ReplyRule;
  rooms: string[];
  dailyBudget?: Money;
}

export interface Money {
  amount: number;
  currency: string;
}

function toReplyRule(v: string | undefined): ReplyRule | undefined {
  if (v === "mentioned" || v === "coordinator" || v === "always") return v;
  return undefined;
}

export function parseAgentProfile(raw: unknown, fallbackId: string): AgentProfile | null {
  const r = isRec(raw) && isRec(raw.identity) ? raw.identity : raw;
  if (!isRec(r)) return null;
  const id = str(r, "id", "agentId") ?? fallbackId;
  const budget = num(r, "dailyBudget");
  const rooms = list(r.rooms).filter((x): x is string => typeof x === "string" && x.trim() !== "");
  return {
    id,
    name: str(r, "displayName", "name") ?? id,
    description: str(r, "description", "purpose", "bio"),
    owner: str(r, "owner", "ownerName"),
    version: num(r, "version"),
    model: str(r, "model"),
    replyRule: toReplyRule(str(r, "replyRule", "routing")),
    rooms,
    dailyBudget: budget === undefined ? undefined : { amount: budget, currency: str(r, "currency") ?? "VND" },
  };
}

export interface Skill {
  name: string;
  enabled: boolean;
}

export function parseSkills(raw: unknown): Skill[] {
  return list(raw, "skills", "items").flatMap((item) => {
    if (typeof item === "string" && item.trim() !== "") return [{ name: item.trim(), enabled: true }];
    if (!isRec(item)) return [];
    const name = str(item, "displayName", "name", "id");
    return name ? [{ name, enabled: item.enabled !== false }] : [];
  });
}

/** VND with Vietnamese grouping; other currencies through Intl. */
export function formatMoney(amount: number, currency: string, locale: Locale): string {
  if (currency.toUpperCase() === "VND") return formatVnd(amount);
  try {
    return new Intl.NumberFormat(locale === "vi" ? "vi-VN" : "en-US", { style: "currency", currency }).format(amount);
  } catch {
    return `${amount} ${currency}`;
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

export type LoadFailure = "unavailable" | "signed-out" | "not-found" | "error";

/** How a failed request should be explained: not offered, needs sign-in, gone, or a retryable error. */
export function classifyError(err: unknown): LoadFailure {
  if (err instanceof RpcError) {
    if (err.code === "UNAUTHENTICATED") return "signed-out";
    if (err.code === "NOT_FOUND") return "not-found";
    if (err.code === "UNAVAILABLE" || err.code === "METHOD_NOT_FOUND") return "unavailable";
  }
  return "error";
}
