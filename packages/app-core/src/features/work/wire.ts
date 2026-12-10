/**
 * Shared boundary helpers for the work and approval RPC methods. Gateway payloads are
 * untrusted input: every field is read defensively and mapped to a small domain
 * shape. Approvals use camelCase with epoch-millisecond times; tasks and run
 * timeline items use snake_case with ISO-8601 times.
 */

import { UnreadableReplyError } from "../../shared/read-failure";

export type Rec = Record<string, unknown>;

/** A work-lane reply in a shape this client cannot read; the shared read helpers explain it as unreadable. */
export class WireError extends UnreadableReplyError {
  constructor(what: string) {
    super(`Unexpected response shape: ${what}`);
    this.name = "WireError";
  }
}

export const rec = (v: unknown): Rec | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null);
export const str = (v: unknown): string => (typeof v === "string" ? v : "");
export const opt = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);
export const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Accepts epoch milliseconds or an ISO string; anything else is null. */
export function toDate(v: unknown): Date | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return new Date(v);
  if (typeof v === "string" && v !== "") {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

export function list(payload: unknown, key: string): unknown[] {
  const r = rec(payload);
  const items = r?.[key];
  if (!Array.isArray(items)) throw new WireError(key);
  return items;
}

export const clampPct = (v: unknown) => Math.max(0, Math.min(100, Math.round(num(v))));
