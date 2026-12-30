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

/** What one cap applies to, beside the workspace: an agent or provider connection (by kind), a provider type or a model (by name). */
export type CapScope = { kind: "agent" } | { kind: "provider" } | { kind: "provider-type"; name: string } | { kind: "model"; name: string };

/** One cap policy as the server reports it, with its current window's use when reported. */
export interface CapPolicy {
  /** The cap's id and last change, as sent; absent from a server that does not name them. */
  id?: string;
  updatedAt?: string;
  /** Who keeps the cap, as sent (`agent_budget_monthly_cents`); absent for one a person set. */
  source?: string;
  /** `hour`, `day`, `week`, `month` or a window this client does not know, as sent. */
  window: string;
  enabled: boolean;
  /** Empty: the whole workspace. */
  scope: CapScope[];
  /** Undefined: every run origin; `null`: an origin the client cannot read. */
  origin?: string | null;
  costLimit?: number;
  tokenLimit?: number;
  /** Undefined when the server reported no window for this cap. Each value is as sent, never summed. */
  use?: { usedCost?: number; heldCost?: number; usedTokens?: number; heldTokens?: number; windowEnd?: string };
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
  /** Every cap policy in the server's order; undefined when the server does not list them. */
  caps?: CapPolicy[];
}

const nonNegative = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

function toCapScope(item: unknown): CapScope | undefined {
  if (!isRec(item)) return undefined;
  if (item.kind === "agent" || item.kind === "provider") return { kind: item.kind };
  const name = typeof item.name === "string" ? item.name.trim() : "";
  if ((item.kind === "provider-type" || item.kind === "model") && name) return { kind: item.kind, name };
  return undefined;
}

/** A cap entry the screen can show, or undefined (no limit, or a scope it cannot read, which must never read as workspace-wide). */
function toCapPolicy(item: unknown): CapPolicy | undefined {
  if (!isRec(item) || typeof item.window !== "string" || item.window.trim() === "" || !Array.isArray(item.scope)) return undefined;
  const scope = item.scope.map(toCapScope);
  if (scope.some((x) => x === undefined)) return undefined;
  const costLimit = nonNegative(item.costLimit);
  const tokenLimit = nonNegative(item.tokenLimit);
  if (costLimit === undefined && tokenLimit === undefined) return undefined;
  const cap: CapPolicy = { window: item.window, enabled: item.enabled === true, scope: scope as CapScope[] };
  if (typeof item.id === "string" && item.id !== "") cap.id = item.id;
  if (typeof item.updatedAt === "string") cap.updatedAt = item.updatedAt;
  if (typeof item.source === "string") cap.source = item.source;
  if (item.origin !== undefined) cap.origin = typeof item.origin === "string" && item.origin.trim() !== "" ? item.origin : null;
  if (costLimit !== undefined) cap.costLimit = costLimit;
  if (tokenLimit !== undefined) cap.tokenLimit = tokenLimit;
  if (isRec(item.use)) {
    const u = item.use;
    cap.use = {
      ...(nonNegative(u.usedCost) !== undefined ? { usedCost: nonNegative(u.usedCost) } : {}),
      ...(nonNegative(u.heldCost) !== undefined ? { heldCost: nonNegative(u.heldCost) } : {}),
      ...(nonNegative(u.usedTokens) !== undefined ? { usedTokens: nonNegative(u.usedTokens) } : {}),
      ...(nonNegative(u.heldTokens) !== undefined ? { heldTokens: nonNegative(u.heldTokens) } : {}),
      ...(typeof u.windowEnd === "string" ? { windowEnd: u.windowEnd } : {}),
    };
  }
  return cap;
}

function toOriginCap(item: unknown): OriginCap | undefined {
  if (!isRec(item)) return undefined;
  const monthlyCap = num(item, "monthlyCap");
  // A $0 cap is a cap (it allows no spend); only a negative one names no limit.
  if (monthlyCap === undefined || monthlyCap < 0) return undefined;
  // Verbatim, untrimmed: the origin is the server's name for it, shown as sent when unknown. Any
  // other value still scopes the cap, to an origin the screen cannot name.
  const origin = typeof item.origin === "string" && item.origin.trim() !== "" ? item.origin : null;
  return { origin, monthlyCap };
}

export function parseQuota(raw: unknown): QuotaLimits {
  const r = requireRecord(
    "quota.usage",
    raw,
    "monthlyCap",
    "monthly",
    "perAgentDaily",
    "agentDaily",
    "atLimit",
    "onLimit",
    "originCaps",
    "caps",
  );
  const at = str(r, "atLimit", "onLimit");
  // A list that is not one is a shape error; an entry it cannot read is left out, so one bad
  // scoped cap never hides the workspace cap beside it.
  const originCaps = optionalList("quota.usage", r, "originCaps")?.flatMap((item) => toOriginCap(item) ?? []);
  const caps = optionalList("quota.usage", r, "caps")?.flatMap((item) => toCapPolicy(item) ?? []);
  return {
    currency: str(r, "currency"),
    monthlyCap: r.monthlyCap === null ? null : num(r, "monthlyCap", "monthly"),
    ...(originCaps?.length ? { originCaps } : {}),
    perAgentDaily: num(r, "perAgentDaily", "agentDaily"),
    atLimit: at === "pause-agents" || at === "notify" ? at : undefined,
    ...(caps ? { caps } : {}),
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
