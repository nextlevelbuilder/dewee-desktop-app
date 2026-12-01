import type { Locale } from "@dewee/core";
import { isRec, num, optionalList, requireRecord, str } from "./payload";

/**
 * Usage and budget view models mapped from `usage.summary` and `quota.usage`.
 * Shapes are unverified proposals: a payload without any recognised field is a
 * shape error, unknown fields are ignored and invalid breakdown lines dropped.
 * The currency is never assumed. Budget enforcement stays on the server.
 */
export type ConsumerKind = "agent" | "devbox" | "mini-apps" | "other";

export interface SpendLine {
  id: string;
  /** Display label; undefined when the server sent none (the UI shows a placeholder, never the id). */
  label?: string;
  kind: ConsumerKind;
  amount: number;
}

/** Calendar month of a usage period as the server reports it (workspace time). */
export interface CalendarMonth {
  year: number;
  month: number;
}

export interface UsageSummary {
  currency?: string;
  period?: CalendarMonth;
  spent?: number;
  cap?: number;
  acceptedTasks?: number;
  costPerAccepted?: number;
  failedOrRetried?: number;
  /** Undefined when the server reports no breakdown; an empty list means no spend. */
  breakdown?: SpendLine[];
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

const SPENT = ["spent", "totalCost", "cost"];
const CAP = ["cap", "budget"];
const ACCEPTED = ["acceptedTasks", "accepted"];
const FAILED = ["failedOrRetried", "failed"];
const BREAKDOWN = ["breakdown", "byConsumer", "byAgent"];

/** Lines with the same id are one consumer: their amounts are added, the first label kept. */
function parseBreakdown(items: unknown[]): SpendLine[] {
  const byId = new Map<string, SpendLine>();
  for (const item of items) {
    if (!isRec(item)) continue;
    const id = str(item, "id", "agentId", "key");
    const amount = num(item, "amount", "cost", "spent");
    if (!id || amount === undefined || amount < 0) continue;
    const prev = byId.get(id);
    if (prev) prev.amount += amount;
    else byId.set(id, { id, label: str(item, "label", "name", "displayName"), kind: toKind(str(item, "kind", "type")), amount });
  }
  return [...byId.values()];
}

export function parseUsageSummary(raw: unknown): UsageSummary {
  const r = requireRecord("usage.summary", raw, ...SPENT, ...CAP, ...ACCEPTED, ...FAILED, ...BREAKDOWN, "costPerAccepted");
  const lines = optionalList("usage.summary", r, ...BREAKDOWN);
  return {
    currency: str(r, "currency"),
    period: toCalendarMonth(str(r, "periodStart", "period", "from")),
    spent: num(r, ...SPENT),
    cap: num(r, ...CAP),
    acceptedTasks: num(r, ...ACCEPTED),
    costPerAccepted: num(r, "costPerAccepted"),
    failedOrRetried: num(r, ...FAILED),
    breakdown: lines && parseBreakdown(lines),
  };
}

export interface QuotaLimits {
  currency?: string;
  monthlyCap?: number;
  perAgentDaily?: number;
  /** What the server does at 100% of the monthly cap. */
  atLimit?: "pause-agents" | "notify";
}

export function parseQuota(raw: unknown): QuotaLimits {
  const r = requireRecord("quota.usage", raw, "monthlyCap", "monthly", "perAgentDaily", "agentDaily", "atLimit", "onLimit");
  const at = str(r, "atLimit", "onLimit");
  return {
    currency: str(r, "currency"),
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

/** Month name for a period label, e.g. "November" / "tháng 11", independent of the viewer's time zone. */
export function monthName(period: CalendarMonth, locale: Locale): string {
  const d = new Date(Date.UTC(period.year, period.month - 1, 15));
  return new Intl.DateTimeFormat(locale === "vi" ? "vi-VN" : "en-GB", { month: "long", timeZone: "UTC" }).format(d);
}
