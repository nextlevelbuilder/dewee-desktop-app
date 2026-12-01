import type { Locale } from "@dewee/core";
import { isRec, list, num, str } from "./payload";

/**
 * Usage and budget view models mapped from `usage.summary` and `quota.usage`.
 * Shapes are unverified proposals: unknown fields are ignored and invalid
 * breakdown lines dropped. Budget enforcement stays on the server.
 */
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

/** Month name for a period label, e.g. "November" / "tháng 11", independent of the viewer's time zone. */
export function monthName(period: CalendarMonth, locale: Locale): string {
  const d = new Date(Date.UTC(period.year, period.month - 1, 15));
  return new Intl.DateTimeFormat(locale === "vi" ? "vi-VN" : "en-GB", { month: "long", timeZone: "UTC" }).format(d);
}
