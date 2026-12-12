import { ACTIVITY_OUTCOMES, type ActivityOutcome, formatDate, type Locale } from "@dewee/core";
import { isRec, readEntries, requireList, str } from "../../features/agents/payload";

/**
 * The workspace activity feed a server reads for this person (`activity.list`): the CCP Activity
 * page's own rows, with its per-viewer visibility and redaction already applied. A row names one
 * actor (the feed records no on-behalf-of link), the canonical action, the resource it touched and
 * the outcome the server reads from the action. Summaries, metadata and payloads never reach the
 * client. Nothing here is cached beyond the screen's own reads.
 */

/** The result filter: every row, or one outcome the server takes. Kept in the address as `?outcome=`. */
export type OutcomeFilter = "all" | ActivityOutcome;

export const OUTCOME_FILTERS: readonly OutcomeFilter[] = ["all", ...ACTIVITY_OUTCOMES];

/** Reads `?outcome=`; anything unknown falls back to every row. */
export function parseOutcomeFilter(value: string | null): OutcomeFilter {
  return OUTCOME_FILTERS.find((f) => f === value) ?? "all";
}

/** Who acted: its kind (`user`, `agent`, `system`, or another the server names), and its id and name when sent. */
export interface ActivityActor {
  kind: string;
  id?: string;
  name?: string;
}

export interface ActivityRow {
  /** The row's time as the server sent it; `at` is that time read as a date, when it is one. */
  time: string;
  at?: Date;
  /** The first actor of the chain; undefined when the server named none. */
  actor?: ActivityActor;
  action: string;
  target: { type: string; id?: string };
  /** An outcome this client does not know reads as `unknown`, never as a success. */
  outcome: ActivityOutcome;
  traceRef?: string;
}

export interface ActivityPage {
  rows: ActivityRow[];
  /** The next page's position; undefined on the last page. */
  nextCursor?: string;
  /** Logs the server could not read for this page (`runtime`, `audit`): the page holds only the others. */
  unavailableSources?: string[];
}

function toActor(raw: unknown): ActivityActor | undefined {
  if (!isRec(raw)) return undefined;
  const kind = str(raw, "kind");
  if (!kind) return undefined;
  const actor: ActivityActor = { kind: kind.toLowerCase() };
  const id = str(raw, "id");
  if (id) actor.id = id;
  const name = str(raw, "name");
  if (name) actor.name = name;
  return actor;
}

function toRow(raw: unknown): ActivityRow | undefined {
  if (!isRec(raw)) return undefined;
  const time = str(raw, "at");
  const action = str(raw, "action");
  const type = isRec(raw.target) ? str(raw.target, "type") : undefined;
  if (!time || !action || !type) return undefined;
  const at = new Date(time);
  const targetId = isRec(raw.target) ? str(raw.target, "id") : undefined;
  const row: ActivityRow = {
    time,
    action,
    target: targetId ? { type, id: targetId } : { type },
    outcome: ACTIVITY_OUTCOMES.find((o) => o === raw.outcome) ?? "unknown",
  };
  if (!Number.isNaN(at.getTime())) row.at = at;
  const actor = Array.isArray(raw.actors) ? toActor(raw.actors[0]) : undefined;
  if (actor) row.actor = actor;
  const traceRef = str(raw, "traceRef");
  if (traceRef) row.traceRef = traceRef;
  return row;
}

/**
 * One page of activity. A missing row list is unreadable, an empty one is "no activity", and rows
 * without a time, action or target type are dropped (a non-empty page with none usable is unreadable).
 */
export function parseActivityPage(raw: unknown): ActivityPage {
  const rows = readEntries("activity.list", requireList("activity.list", raw, "rows"), toRow);
  const page: ActivityPage = { rows };
  if (isRec(raw)) {
    const next = str(raw, "nextCursor");
    if (next) page.nextCursor = next;
    if (Array.isArray(raw.unavailableSources)) {
      const sources = raw.unavailableSources.filter((s): s is string => typeof s === "string" && s !== "");
      if (sources.length) page.unavailableSources = sources;
    }
  }
  return page;
}

/** Everything the server sent about a row: two rows alike in all of it cannot be told apart. */
function identity(row: ActivityRow): string {
  return JSON.stringify([row.time, row.actor ?? null, row.action, row.target, row.outcome, row.traceRef ?? null]);
}

/**
 * The rows of every page read, in order. A further page whose row repeats one listed on an earlier
 * page (where the server moves on to an older stretch of the feed, its boundary may be read twice)
 * drops that row. Rows within one page are never merged: two real events alike in every field the
 * server sends are both shown.
 */
export function distinctRows(pages: readonly ActivityPage[]): ActivityRow[] {
  const earlier = new Set<string>();
  const out: ActivityRow[] = [];
  for (const page of pages) {
    const keys = page.rows.map(identity);
    page.rows.forEach((row, i) => {
      if (!earlier.has(keys[i] ?? "")) out.push(row);
    });
    for (const key of keys) earlier.add(key);
  }
  return out;
}

/** The logs that could not be read on any page shown, once each. */
export function unreadSources(pages: readonly ActivityPage[]): string[] {
  return [...new Set(pages.flatMap((p) => p.unavailableSources ?? []))];
}

const timeFmt = new Map<Locale, Intl.DateTimeFormat>();

/** Audit times need seconds: today shows hh:mm:ss, older entries show the date. */
export function formatAuditTime(at: Date, locale: Locale, now: Date = new Date()): string {
  if (at.toDateString() !== now.toDateString()) return formatDate(at, locale);
  let f = timeFmt.get(locale);
  if (!f) {
    f = new Intl.DateTimeFormat(locale === "vi" ? "vi-VN" : "en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    timeFmt.set(locale, f);
  }
  return f.format(at);
}
