import type { Locale } from "@dewee/core";
import { isRec, num, optionalList, readEntries, requireRecord, str } from "./payload";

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
  /**
   * How far the period's numbers are complete (an RFC 3339 time, exclusive). Undefined when the
   * server did not say or does not know (its `null`): the screen then shows no freshness line.
   */
  dataThrough?: string;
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

function toSpendLine(item: unknown): SpendLine | undefined {
  if (!isRec(item)) return undefined;
  const id = str(item, "id", "agentId", "key");
  const amount = num(item, "amount", "cost", "spent");
  if (!id || amount === undefined || amount < 0) return undefined;
  return { id, label: str(item, "label", "name", "displayName"), kind: toKind(str(item, "kind", "type")), amount };
}

/**
 * Lines with the same id are one consumer: their amounts are added, the first
 * label kept. A non-empty breakdown with no readable line is a shape error.
 */
function parseBreakdown(items: unknown[]): SpendLine[] {
  const byId = new Map<string, SpendLine>();
  for (const line of readEntries("usage.summary", items, toSpendLine)) {
    const prev = byId.get(line.id);
    if (prev) prev.amount += line.amount;
    else byId.set(line.id, line);
  }
  return [...byId.values()];
}

export function parseUsageSummary(raw: unknown): UsageSummary {
  const r = requireRecord("usage.summary", raw, ...SPENT, ...CAP, ...ACCEPTED, ...FAILED, ...BREAKDOWN, "costPerAccepted");
  const lines = optionalList("usage.summary", r, ...BREAKDOWN);
  const spent = num(r, ...SPENT);
  const breakdown = lines && parseBreakdown(lines);
  return {
    currency: str(r, "currency"),
    period: toCalendarMonth(str(r, "periodStart", "period", "from")),
    spent,
    cap: num(r, ...CAP),
    acceptedTasks: num(r, ...ACCEPTED),
    costPerAccepted: num(r, "costPerAccepted"),
    failedOrRetried: num(r, ...FAILED),
    // An empty breakdown beside a non-zero total does not mean "no spend": treat it as not reported.
    breakdown: breakdown && breakdown.length === 0 && spent !== undefined && spent > 0 ? undefined : breakdown,
    ...(str(r, "dataThrough") ? { dataThrough: str(r, "dataThrough") } : {}),
  };
}

/** A monthly cap that applies only to runs of one origin (`cron`, say), never the workspace cap. */
export interface OriginCap {
  /** The run origin as the server names it, verbatim; `null` when it names one the client cannot read. */
  origin: string | null;
  monthlyCap: number;
}

export interface QuotaLimits {
  currency?: string;
  /** `null`: the server says no monthly cap is set; undefined: it did not report one. */
  monthlyCap?: number | null;
  /** Monthly caps scoped to one run origin each; undefined when the server reports none. */
  originCaps?: OriginCap[];
  perAgentDaily?: number;
  /** What the server does at 100% of the monthly cap. */
  atLimit?: "pause-agents" | "notify";
}

function toOriginCap(item: unknown): OriginCap | undefined {
  if (!isRec(item)) return undefined;
  const monthlyCap = num(item, "monthlyCap");
  if (monthlyCap === undefined || monthlyCap <= 0) return undefined;
  // Verbatim, untrimmed: the origin is the server's name for it, shown as sent when unknown. Any
  // other value still scopes the cap, to an origin the screen cannot name.
  const origin = typeof item.origin === "string" && item.origin.trim() !== "" ? item.origin : null;
  return { origin, monthlyCap };
}

export function parseQuota(raw: unknown): QuotaLimits {
  const r = requireRecord("quota.usage", raw, "monthlyCap", "monthly", "perAgentDaily", "agentDaily", "atLimit", "onLimit", "originCaps");
  const at = str(r, "atLimit", "onLimit");
  // A list that is not one is a shape error; an entry it cannot read is left out, so one bad
  // scoped cap never hides the workspace cap beside it.
  const originCaps = optionalList("quota.usage", r, "originCaps")?.flatMap((item) => toOriginCap(item) ?? []);
  return {
    currency: str(r, "currency"),
    monthlyCap: r.monthlyCap === null ? null : num(r, "monthlyCap", "monthly"),
    ...(originCaps?.length ? { originCaps } : {}),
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
