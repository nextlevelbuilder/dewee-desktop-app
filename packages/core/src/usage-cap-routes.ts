/**
 * The spend cap writes of the first-party client contract
 * (`/api/client/v1/workspaces/{id}/usage/caps`), under the one rule every host applies: the web
 * Worker and the clients here, the desktop host in Rust (`auth/usage_caps.rs`). This module has no
 * imports, so the Worker can apply the same rule without bundling the rest of the core package.
 *
 * Served upstream behind the `usage` and `usage_write` scopes and the usage flag, for the workspace
 * owner or an admin only: `POST usage/caps`, `PATCH` and `DELETE usage/caps/{policy_id}`. There is
 * no idempotency key and no version: a create is never sent twice, and a change is checked against
 * the cap as read just before it.
 *
 * A limit this client writes is above 0: the server refuses anything else. A cap it reads can
 * still say 0, which is left as it is.
 *
 * This client writes a window, the two limits and whether the cap is on. It never changes what an
 * existing cap applies to.
 */

/** The sign-in scope the writes need, beside `usage`. */
export const USAGE_WRITE_SCOPE = "usage_write";
export const USAGE_CAP_BODY_MAX = 4 * 1024;
export const CAP_WINDOWS = ["hour", "day", "week", "month"] as const;
export type CapWindow = (typeof CAP_WINDOWS)[number];

export interface CapCreateBody {
  window: CapWindow;
  max_tokens?: number;
  max_cost_micros?: number;
  enabled?: boolean;
}

/** `null` clears a limit; an absent field stays as it is. */
export interface CapUpdateBody {
  max_tokens?: number | null;
  max_cost_micros?: number | null;
  enabled?: boolean;
}

const CAP_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function isCapId(v: unknown): v is string {
  return typeof v === "string" && CAP_ID.test(v);
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const limit = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** A create body built again from the known fields, with at least one limit, or null. */
export function capCreateBody(raw: unknown): CapCreateBody | null {
  if (!isRec(raw) || Object.keys(raw).some((k) => !["window", "max_tokens", "max_cost_micros", "enabled"].includes(k))) return null;
  const { window, max_tokens, max_cost_micros, enabled } = raw;
  if (!(CAP_WINDOWS as readonly unknown[]).includes(window)) return null;
  const out: CapCreateBody = { window: window as CapWindow };
  if (max_tokens !== undefined) {
    if (!limit(max_tokens)) return null;
    out.max_tokens = max_tokens;
  }
  if (max_cost_micros !== undefined) {
    if (!limit(max_cost_micros)) return null;
    out.max_cost_micros = max_cost_micros;
  }
  if (out.max_tokens === undefined && out.max_cost_micros === undefined) return null;
  if (enabled !== undefined) {
    if (typeof enabled !== "boolean") return null;
    out.enabled = enabled;
  }
  return out;
}

/** A change body built again from the known fields, with at least one of them, or null. */
export function capUpdateBody(raw: unknown): CapUpdateBody | null {
  if (!isRec(raw) || Object.keys(raw).some((k) => !["max_tokens", "max_cost_micros", "enabled"].includes(k))) return null;
  const { max_tokens, max_cost_micros, enabled } = raw;
  const out: CapUpdateBody = {};
  if (max_tokens !== undefined) {
    if (max_tokens !== null && !limit(max_tokens)) return null;
    out.max_tokens = max_tokens;
  }
  if (max_cost_micros !== undefined) {
    if (max_cost_micros !== null && !limit(max_cost_micros)) return null;
    out.max_cost_micros = max_cost_micros;
  }
  if (enabled !== undefined) {
    if (typeof enabled !== "boolean") return null;
    out.enabled = enabled;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Whether a server check (`GET /api/client/v1/meta`) says a sign-in may ask for `usage_write`. A
 * server that does not know a scope refuses the whole sign-in naming it.
 */
export function serverKnowsUsageWriteScope(meta: unknown): boolean {
  return isRec(meta) && isRec(meta.supports) && meta.supports.usage_write === true;
}
