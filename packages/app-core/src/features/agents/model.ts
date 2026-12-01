import { formatVnd, type Locale, RpcError } from "@dewee/core";

/**
 * View models for the agent, usage and budget screens, mapped from Gateway RPC
 * payloads. The payload shapes of `agents.list`, `agent.identity.get`,
 * `skills.list`, `usage.summary` and `quota.usage` are not yet pinned by a
 * published contract, so every mapper accepts `unknown`, tolerates missing or
 * alternative field names, and drops entries it cannot identify. Nothing here
 * grants authority: the Gateway re-checks every request.
 */

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(r: Rec, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = r[k];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return undefined;
}

function num(r: Rec, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const v = r[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

/** A list either as the payload itself or under one of the given keys. */
function list(raw: unknown, ...keys: string[]): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (!isRec(raw)) return [];
  for (const k of keys) {
    const v = raw[k];
    if (Array.isArray(v)) return v;
  }
  return [];
}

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

export type ConsumerKind = "agent" | "devbox" | "mini-apps" | "other";

export interface SpendLine {
  id: string;
  label: string;
  kind: ConsumerKind;
  amount: number;
}

/** Calendar month of a usage period as the server reports it (workspace time). */
export interface CalendarMonth {
  year: number;
  month: number;
}

export interface UsageSummary {
  currency: string;
  period?: CalendarMonth;
  spent?: number;
  cap?: number;
  acceptedTasks?: number;
  costPerAccepted?: number;
  failedOrRetried?: number;
  breakdown: SpendLine[];
}

function toKind(v: string | undefined): ConsumerKind {
  return v === "agent" || v === "devbox" || v === "mini-apps" ? v : "other";
}

/** Reads the leading "YYYY-MM" so the month never shifts with the viewer's time zone. */
function toCalendarMonth(v: string | undefined): CalendarMonth | undefined {
  const m = v ? /^(\d{4})-(\d{2})/.exec(v) : null;
  if (!m) return undefined;
  const year = Number(m[1]);
  const month = Number(m[2]);
  return month >= 1 && month <= 12 ? { year, month } : undefined;
}

export function parseUsageSummary(raw: unknown): UsageSummary {
  const r = isRec(raw) ? raw : {};
  const breakdown = list(r.breakdown ?? r.byConsumer ?? r.byAgent).flatMap((item): SpendLine[] => {
    if (!isRec(item)) return [];
    const id = str(item, "id", "agentId", "key");
    const amount = num(item, "amount", "cost", "spent");
    if (!id || amount === undefined || amount < 0) return [];
    return [{ id, label: str(item, "label", "name", "displayName") ?? id, kind: toKind(str(item, "kind", "type")), amount }];
  });
  return {
    currency: str(r, "currency") ?? "VND",
    period: toCalendarMonth(str(r, "periodStart", "period", "from")),
    spent: num(r, "spent", "totalCost", "cost"),
    cap: num(r, "cap", "budget"),
    acceptedTasks: num(r, "acceptedTasks", "accepted"),
    costPerAccepted: num(r, "costPerAccepted"),
    failedOrRetried: num(r, "failedOrRetried", "failed"),
    breakdown,
  };
}

export interface QuotaLimits {
  currency: string;
  monthlyCap?: number;
  perAgentDaily?: number;
  /** What the server does at 100% of the monthly cap. */
  atLimit?: "pause-agents" | "notify";
}

export function parseQuota(raw: unknown): QuotaLimits {
  const r = isRec(raw) ? raw : {};
  const at = str(r, "atLimit", "onLimit");
  return {
    currency: str(r, "currency") ?? "VND",
    monthlyCap: num(r, "monthlyCap", "monthly"),
    perAgentDaily: num(r, "perAgentDaily", "agentDaily"),
    atLimit: at === "pause-agents" || at === "notify" ? at : undefined,
  };
}

/** Share of the total for each line, as whole percentages for the text alternative. */
export function spendShares(lines: SpendLine[]): Array<SpendLine & { share: number }> {
  const total = lines.reduce((s, l) => s + l.amount, 0);
  return lines.map((l) => ({ ...l, share: total > 0 ? Math.round((l.amount / total) * 100) : 0 }));
}

export type CapStatus = "under" | "near" | "reached";

/** Near at 80% and reached at 100% of the cap; undefined without a positive cap. */
export function capStatus(spent: number | undefined, cap: number | undefined): CapStatus | undefined {
  if (spent === undefined || cap === undefined || cap <= 0) return undefined;
  const ratio = spent / cap;
  return ratio >= 1 ? "reached" : ratio >= 0.8 ? "near" : "under";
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

/** Month name for a period label, e.g. "November" / "tháng 11", independent of the viewer's time zone. */
export function monthName(period: CalendarMonth, locale: Locale): string {
  const d = new Date(Date.UTC(period.year, period.month - 1, 15));
  return new Intl.DateTimeFormat(locale === "vi" ? "vi-VN" : "en-GB", { month: "long", timeZone: "UTC" }).format(d);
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
