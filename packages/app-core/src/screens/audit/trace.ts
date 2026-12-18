import { type Locale, TRACE_ID } from "@dewee/core";
import { isRec, num, PayloadShapeError, readEntries, requireList, requireRecord, str } from "../../features/agents/payload";

/**
 * The trace behind an Audit log row (`activity.trace.get`): the server's redacted span summary of
 * one run. It names the run's status, timing, agent, channel, token and cost totals, the stop
 * reason of a run the runtime stopped for a recorded cause, and per step its type, name, status,
 * timing, provider, model, tool and policy hook decision. Inputs, outputs, prompts and payloads
 * never reach the client; names and the stop reason arrive redacted and bounded. All of it is
 * shown as plain text: a step's name is data a run chose, never page content.
 */

const METHOD = "activity.trace.get";

/** The trace id of a route or a row, in lower case, or undefined when it is not a bare UUID. */
export function traceIdOf(value: string | undefined): string | undefined {
  return value !== undefined && TRACE_ID.test(value) ? value.toLowerCase() : undefined;
}

/** A policy hook's part in a step, as the server reports it. */
export interface TraceHook {
  event?: string;
  handlerType?: string;
  scope?: string;
  source?: string;
  decision?: string;
}

export interface TraceSpan {
  id: string;
  parentId?: string;
  /** How many of this step's parents are listed above it (0 for a top-level step). */
  depth: number;
  type: string;
  name: string;
  status: string;
  /** The start as the server sent it; `at` is that time read as a date, when it is one. */
  time: string;
  at?: Date;
  durationMs: number;
  provider?: string;
  model?: string;
  toolName?: string;
  hook?: TraceHook;
}

export interface TraceDetail {
  id: string;
  name?: string;
  status?: string;
  stopReason?: string;
  startedAt?: Date;
  endedAt?: Date;
  durationMs?: number;
  agentId?: string;
  channel?: string;
  tokens?: { input: number; output: number };
  cost?: number;
  spans: TraceSpan[];
}

function date(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function toHook(raw: unknown): TraceHook | undefined {
  if (!isRec(raw)) return undefined;
  const hook: TraceHook = {};
  for (const key of ["event", "handlerType", "scope", "source", "decision"] as const) {
    const v = str(raw, key);
    if (v) hook[key] = v;
  }
  return Object.keys(hook).length ? hook : undefined;
}

function toSpan(raw: unknown): Omit<TraceSpan, "depth"> | undefined {
  if (!isRec(raw)) return undefined;
  const id = str(raw, "id");
  const time = typeof raw.startedAt === "string" ? raw.startedAt : undefined;
  const durationMs = num(raw, "durationMs");
  if (!id || typeof raw.type !== "string" || typeof raw.name !== "string" || typeof raw.status !== "string") return undefined;
  if (time === undefined || durationMs === undefined) return undefined;
  const span: Omit<TraceSpan, "depth"> = { id, type: raw.type, name: raw.name, status: raw.status, time, durationMs };
  const at = date(time);
  if (at) span.at = at;
  const parentId = str(raw, "parentId");
  if (parentId) span.parentId = parentId;
  for (const key of ["provider", "model", "toolName"] as const) {
    const v = str(raw, key);
    if (v) span[key] = v;
  }
  const hook = toHook(raw.hook);
  if (hook) span.hook = hook;
  return span;
}

/**
 * How deep each step sits under the steps listed: its parent's depth plus one. A parent that is
 * not listed, or a loop of parents, ends the count, so every step still shows.
 */
function withDepth(spans: Omit<TraceSpan, "depth">[]): TraceSpan[] {
  const parents = new Map(spans.map((s) => [s.id, s.parentId]));
  return spans.map((span) => {
    let depth = 0;
    const seen = new Set([span.id]);
    for (let parent = span.parentId; parent !== undefined && parents.has(parent) && !seen.has(parent); parent = parents.get(parent)) {
      seen.add(parent);
      depth += 1;
    }
    return { ...span, depth };
  });
}

/**
 * One trace, or an unreadable reply. A trace must carry the id it was asked for (any case) and a
 * step list; an empty list is "no steps recorded", and a list in which no step can be read is
 * unreadable. Every other field is shown only when sent: a missing one reads as not reported,
 * and a zero is a zero.
 */
export function parseTraceDetail(raw: unknown, askedFor: string): TraceDetail {
  const outer = requireRecord(METHOD, raw, "trace");
  const trace = requireRecord(METHOD, outer.trace, "id");
  const id = str(trace, "id");
  if (!id || traceIdOf(id) !== askedFor.toLowerCase()) throw new PayloadShapeError(METHOD);
  const spans = withDepth(readEntries(METHOD, requireList(METHOD, trace, "spans"), toSpan));
  const detail: TraceDetail = { id: id.toLowerCase(), spans };
  for (const key of ["name", "status", "stopReason", "agentId", "channel"] as const) {
    const v = str(trace, key);
    if (v) detail[key] = v;
  }
  const startedAt = date(str(trace, "startedAt"));
  if (startedAt) detail.startedAt = startedAt;
  const endedAt = date(str(trace, "endedAt"));
  if (endedAt) detail.endedAt = endedAt;
  const durationMs = num(trace, "durationMs");
  if (durationMs !== undefined) detail.durationMs = durationMs;
  const cost = num(trace, "cost");
  if (cost !== undefined) detail.cost = cost;
  if (isRec(trace.tokens)) {
    const input = num(trace.tokens, "input");
    const output = num(trace.tokens, "output");
    if (input !== undefined && output !== undefined) detail.tokens = { input, output };
  }
  return detail;
}

/** A stable key per step: its id with how many steps of the same id came before it. */
export function spanKeys(spans: readonly TraceSpan[]): string[] {
  const seen = new Map<string, number>();
  return spans.map((s) => {
    const n = seen.get(s.id) ?? 0;
    seen.set(s.id, n + 1);
    return `${s.id}#${n}`;
  });
}

const tag = (locale: Locale) => (locale === "vi" ? "vi-VN" : "en-GB");

/**
 * A duration in words a person reads: milliseconds under a second, then seconds to a tenth, then
 * minutes and seconds. The unit is chosen after rounding, so 999.6 ms reads "1 s" and 59,950 ms
 * reads "1 min 0 s", never "1,000 ms" or "60 s".
 */
export function formatDuration(ms: number, locale: Locale): string {
  const n = (value: number, digits: number) => new Intl.NumberFormat(tag(locale), { maximumFractionDigits: digits }).format(value);
  const whole = Math.round(Math.max(0, ms));
  if (whole < 1_000) return `${n(whole, 0)} ms`;
  const tenths = Math.round(whole / 100) / 10;
  if (tenths < 60) return `${n(tenths, 1)} s`;
  const seconds = Math.round(whole / 1_000);
  return `${n(Math.floor(seconds / 60), 0)} min ${n(seconds % 60, 0)} s`;
}

const timeFmt = new Map<Locale, Intl.DateTimeFormat>();

/**
 * A run's or step's time with its date and seconds, whatever day it was: a trace is opened from a
 * log that reaches back past today, and steps seconds apart must read apart.
 */
export function formatTraceTime(at: Date, locale: Locale): string {
  let f = timeFmt.get(locale);
  if (!f) {
    f = new Intl.DateTimeFormat(tag(locale), { dateStyle: "medium", timeStyle: "medium" });
    timeFmt.set(locale, f);
  }
  return f.format(at);
}

/** A count or an amount as sent, grouped for reading; no currency is named because none is sent. */
export function formatNumber(value: number, locale: Locale): string {
  return new Intl.NumberFormat(tag(locale), { maximumFractionDigits: 6 }).format(value);
}
