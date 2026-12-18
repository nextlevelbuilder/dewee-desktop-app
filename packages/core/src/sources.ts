/**
 * Connected sources: the Google sign-in handoff and the typed, source-agnostic reads the
 * official business mini-apps (calendar, stock, orders) and the Home "Today" card use.
 *
 * Every platform reaches them through the first-party client relay
 * (`/api/client/v1/workspaces/{id}/...`), which proxies the Gateway's own routes
 * (`/v1/integrations/google/*`, `/v1/sources/*`). The Gateway is authoritative for who may
 * read which binding; this module only builds the relay request from validated parts and
 * reads the answer defensively. Google tokens never reach the client: a connection is
 * started in the system browser and confirmed here, and a spreadsheet is picked on a page the
 * server hosts in the system browser.
 */

import type { ClientMethod } from "./protocol";
import { ClientError, RpcError } from "./transport";

/** The connected-source methods every relay serves. */
export const SOURCES_METHODS: ReadonlySet<ClientMethod> = new Set<ClientMethod>([
  "sources.bindings.list",
  "sources.events.list",
  "sources.rows.read",
  "connectors.google.status",
  "connectors.google.connect",
  "connectors.google.confirm",
  "connectors.google.cancel",
  "connectors.google.sheets.pick",
  "connectors.google.sheets.pick.status",
]);

export function isSourcesMethod(method: string): method is ClientMethod {
  return SOURCES_METHODS.has(method as ClientMethod);
}

/** A relay request under `/workspaces/{id}/`: `path` is already encoded and may carry a query. */
export interface SourcesCall {
  /** Stable name for logs and tests; never includes request data. */
  name: string;
  method: "GET" | "POST";
  path: string;
  body?: Record<string, unknown>;
}

export type SourceScope = "personal" | "workspace";
export type GoogleProduct = "calendar" | "sheets";
export type TablePreset = "stock" | "orders";

/** Binding and pick ids as the Gateway issues them. */
export const SOURCE_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** A binding name: lowercase letters, digits, `_` and `-`. */
export const BINDING_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** An RFC 3339 instant, as the events read takes `from` and `to`. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;
const SCOPES: ReadonlySet<string> = new Set<SourceScope>(["personal", "workspace"]);
const PRODUCTS: ReadonlySet<string> = new Set<GoogleProduct>(["calendar", "sheets"]);
const PRESETS: ReadonlySet<string> = new Set<TablePreset>(["stock", "orders"]);

export const MAX_EVENTS = 250;
export const MAX_ROWS = 1000;

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const whole = (v: unknown): number | undefined => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : undefined);

const invalid = (message: string) => new ClientError("incomplete-request", { code: "INVALID_REQUEST", message });

function scopeOf(v: unknown): SourceScope {
  if (v === undefined) return "personal";
  if (typeof v !== "string" || !SCOPES.has(v)) throw invalid("The connection scope is not valid.");
  return v as SourceScope;
}

function intOf(v: unknown, min: number, max: number, what: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw invalid(`The ${what} is not valid.`);
  return v;
}

function idOf(v: unknown, what: string): string {
  if (typeof v !== "string" || !SOURCE_ID.test(v)) throw invalid(`The ${what} is not valid.`);
  return v.toLowerCase();
}

/**
 * Builds the relay request for one connected-source method from its params (camelCase, as
 * screens pass them). Anything out of shape is refused here, before a request is made; the
 * host and the BFF check the same parts again.
 */
export function sourcesCall(method: ClientMethod, raw: unknown): SourcesCall {
  const p = isRec(raw) ? raw : {};
  switch (method) {
    case "sources.bindings.list":
      return { name: "sources.bindings", method: "GET", path: "sources/bindings" };
    case "sources.events.list": {
      const q = new URLSearchParams({ binding: idOf(p.bindingId, "source") });
      for (const key of ["from", "to"] as const) {
        const v = p[key];
        if (v === undefined) continue;
        if (typeof v !== "string" || v.length > 40 || !INSTANT.test(v)) throw invalid("The time range is not valid.");
        q.set(key, v);
      }
      const limit = intOf(p.limit, 1, MAX_EVENTS, "event limit");
      if (limit !== undefined) q.set("limit", String(limit));
      return { name: "sources.events", method: "GET", path: `sources/events?${q}` };
    }
    case "sources.rows.read": {
      const q = new URLSearchParams({ binding: idOf(p.bindingId, "source") });
      const offset = intOf(p.offset, 0, 1_000_000, "row position");
      const limit = intOf(p.limit, 1, MAX_ROWS, "row limit");
      if (offset !== undefined) q.set("offset", String(offset));
      if (limit !== undefined) q.set("limit", String(limit));
      return { name: "sources.rows", method: "GET", path: `sources/rows?${q}` };
    }
    case "connectors.google.status":
      return { name: "connectors.google", method: "GET", path: "connectors/google" };
    case "connectors.google.connect": {
      const body: Record<string, unknown> = { scope: scopeOf(p.scope) };
      if (p.products !== undefined) {
        const list = p.products;
        if (!Array.isArray(list) || list.length === 0 || list.length > 2 || list.some((x) => typeof x !== "string" || !PRODUCTS.has(x)))
          throw invalid("The Google products are not valid.");
        body.products = [...new Set(list as string[])];
      }
      return { name: "connectors.google.connect", method: "POST", path: "connectors/google/connect", body };
    }
    case "connectors.google.confirm":
      return { name: "connectors.google.confirm", method: "POST", path: "connectors/google/confirm", body: { scope: scopeOf(p.scope) } };
    case "connectors.google.cancel":
      return { name: "connectors.google.cancel", method: "POST", path: "connectors/google/cancel", body: { scope: scopeOf(p.scope) } };
    case "connectors.google.sheets.pick": {
      if (typeof p.name !== "string" || !BINDING_NAME.test(p.name)) throw invalid("The source name is not valid.");
      if (typeof p.preset !== "string" || !PRESETS.has(p.preset)) throw invalid("The table kind is not valid.");
      return {
        name: "connectors.google.sheets.pick",
        method: "POST",
        path: "connectors/google/sheets/pick",
        body: { scope: scopeOf(p.scope), name: p.name, preset: p.preset },
      };
    }
    case "connectors.google.sheets.pick.status":
      return {
        name: "connectors.google.sheets.pick.status",
        method: "GET",
        path: `connectors/google/sheets/pick/${idOf(p.pickId, "pick")}`,
      };
    default:
      throw new RpcError({ code: "NOT_IMPLEMENTED", message: `${method} is not a connected-source method` });
  }
}

// ---- answers ----

export type BindingKind = "calendar" | "table";

export interface SourceColumn {
  name: string;
  type: "string" | "number" | "boolean";
}

export interface SourceBinding {
  id: string;
  name: string;
  source: string;
  kind: BindingKind;
  scope: SourceScope;
  title: string;
  columns: SourceColumn[];
  owned: boolean;
}

export interface SourceRef {
  bindingId: string;
  name: string;
  title: string;
  source: string;
}

export interface SourceEvent {
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  attendeesCount: number;
}

export interface EventsPage {
  source: SourceRef;
  snapshotAt: string;
  events: SourceEvent[];
  truncated: boolean;
}

export type CellValue = string | number | boolean | null;

export interface RowsPage {
  source: SourceRef;
  snapshotAt: string;
  columns: SourceColumn[];
  rows: Record<string, CellValue>[];
  totalRows: number;
  /** Rows the server could not read fully (a cell that did not fit its type). */
  cellErrors: number;
}

export type ConnectionStatus = "pending_authorization" | "pending_confirmation" | "connected" | "reconnect_required";

export interface GoogleConnection {
  scope: SourceScope;
  status: ConnectionStatus;
  googleEmail?: string;
  products: GoogleProduct[];
  expiresAt?: string;
}

export interface GoogleStatus {
  connections: GoogleConnection[];
  /** False when the server has no Google sign-in set up: nothing can be connected here. */
  handoffAvailable: boolean;
  /** False when spreadsheets cannot be picked on this server. */
  pickerAvailable: boolean;
  connectable: GoogleProduct[];
}

export interface BrowserHandoff {
  url: string;
  expiresAt?: string;
}

export type PickState = "pending" | "completed" | "failed" | "expired";

export interface PickStatus {
  state: PickState;
  bindingId?: string;
  errorCode?: string;
}

const COLUMN_TYPES: ReadonlySet<string> = new Set(["string", "number", "boolean"]);
const STATUSES: ReadonlySet<string> = new Set(["pending_authorization", "pending_confirmation", "connected", "reconnect_required"]);
const PICK_STATES: ReadonlySet<string> = new Set(["pending", "completed", "failed", "expired"]);

const list = (v: unknown, key: string): unknown[] => (isRec(v) && Array.isArray(v[key]) ? (v[key] as unknown[]) : []);

function columnsOf(v: unknown): SourceColumn[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((c) =>
    isRec(c) && str(c.name) && typeof c.type === "string" && COLUMN_TYPES.has(c.type)
      ? [{ name: c.name as string, type: c.type as SourceColumn["type"] }]
      : [],
  );
}

function sourceRefOf(v: unknown, fallbackId: string): SourceRef {
  const s = isRec(v) ? v : {};
  return {
    bindingId: str(s.binding_id) ?? fallbackId,
    name: str(s.name) ?? "",
    title: str(s.title) ?? str(s.name) ?? "",
    source: str(s.source) ?? "google",
  };
}

/** A binding is kept only when it has an id, a name and a kind this client reads. */
export function parseBindings(raw: unknown): SourceBinding[] {
  return list(raw, "bindings").flatMap((b) => {
    if (!isRec(b) || !str(b.id) || !SOURCE_ID.test(b.id as string) || !str(b.name)) return [];
    if (b.kind !== "calendar" && b.kind !== "table") return [];
    return [
      {
        id: (b.id as string).toLowerCase(),
        name: b.name as string,
        source: str(b.source) ?? "google",
        kind: b.kind,
        scope: b.scope === "workspace" ? "workspace" : "personal",
        title: str(b.title) || (b.name as string),
        columns: columnsOf(b.columns),
        owned: b.owned === true,
      },
    ];
  });
}

/** The events of one read. An answer without a snapshot time is not shown as current data. */
export function parseEvents(raw: unknown, bindingId: string): EventsPage {
  if (!isRec(raw) || !str(raw.snapshot_at)) throw unreadable();
  return {
    source: sourceRefOf(raw.source, bindingId),
    snapshotAt: raw.snapshot_at as string,
    truncated: raw.truncated === true,
    events: list(raw, "events").flatMap((e) =>
      isRec(e) && str(e.start) && str(e.end)
        ? [
            {
              title: str(e.title) ?? "",
              start: e.start as string,
              end: e.end as string,
              allDay: e.all_day === true,
              ...(str(e.location) ? { location: e.location as string } : {}),
              attendeesCount: whole(e.attendees_count) ?? 0,
            },
          ]
        : [],
    ),
  };
}

function cellOf(v: unknown): CellValue {
  if (v === null || typeof v === "string" || typeof v === "boolean") return v;
  return num(v) ?? null;
}

/** One page of rows, keyed by the declared columns only. */
export function parseRows(raw: unknown, bindingId: string): RowsPage {
  if (!isRec(raw) || !str(raw.snapshot_at)) throw unreadable();
  const columns = columnsOf(raw.columns);
  const rows = list(raw, "rows").flatMap((r) => {
    if (!isRec(r)) return [];
    const row: Record<string, CellValue> = {};
    for (const c of columns) row[c.name] = cellOf(r[c.name]);
    return [row];
  });
  return {
    source: sourceRefOf(raw.source, bindingId),
    snapshotAt: raw.snapshot_at as string,
    columns,
    rows,
    totalRows: whole(raw.total_rows) ?? rows.length,
    cellErrors: list(raw, "cell_errors").length,
  };
}

const productsOf = (v: unknown): GoogleProduct[] =>
  Array.isArray(v) ? (v.filter((p) => typeof p === "string" && PRODUCTS.has(p)) as GoogleProduct[]) : [];

export function parseGoogleStatus(raw: unknown): GoogleStatus {
  const r = isRec(raw) ? raw : {};
  return {
    handoffAvailable: r.handoff_available === true,
    pickerAvailable: r.picker_available === true,
    connectable: productsOf(r.connectable_products ?? r.enabled_products),
    connections: list(r, "connections").flatMap((c) => {
      if (!isRec(c) || typeof c.status !== "string" || !STATUSES.has(c.status)) return [];
      return [
        {
          scope: c.scope === "workspace" ? "workspace" : "personal",
          status: c.status as ConnectionStatus,
          ...(str(c.google_email) ? { googleEmail: c.google_email as string } : {}),
          products: productsOf(c.products),
          ...(str(c.expires_at) ? { expiresAt: c.expires_at as string } : {}),
        },
      ];
    }),
  };
}

/** Only an https link (or http on the loopback, for a local server) is ever opened. */
export function safeBrowserUrl(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  try {
    const u = new URL(v);
    if (u.protocol === "https:") return u.toString();
    if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]")) return u.toString();
  } catch {
    // fall through
  }
  return undefined;
}

export function parseConnect(raw: unknown): BrowserHandoff {
  const r = isRec(raw) ? raw : {};
  const url = safeBrowserUrl(r.authorization_url);
  if (!url) throw unreadable();
  return { url, ...(str(r.expires_at) ? { expiresAt: r.expires_at as string } : {}) };
}

export function parsePick(raw: unknown): BrowserHandoff & { pickId: string } {
  const r = isRec(raw) ? raw : {};
  const url = safeBrowserUrl(r.picker_url);
  const pickId = str(r.pick_id);
  if (!url || !pickId || !SOURCE_ID.test(pickId)) throw unreadable();
  return { url, pickId: pickId.toLowerCase(), ...(str(r.expires_at) ? { expiresAt: r.expires_at as string } : {}) };
}

export function parsePickStatus(raw: unknown): PickStatus {
  const r = isRec(raw) ? raw : {};
  const state = typeof r.status === "string" && PICK_STATES.has(r.status) ? (r.status as PickState) : undefined;
  if (!state) throw unreadable();
  return {
    state,
    ...(str(r.binding_id) ? { bindingId: r.binding_id as string } : {}),
    ...(str(r.error_code) ? { errorCode: r.error_code as string } : {}),
  };
}

function unreadable() {
  return new ClientError("unreadable-answer", { code: "UNAVAILABLE", message: "The server's answer could not be read." });
}

// ---- refusals ----

/**
 * Why a source read or step failed, in the terms a screen explains:
 * - not-connected: no usable connection; `ownerCanReconnect` says whether this person can fix it.
 * - schema: the sheet's header no longer has the declared columns.
 * - rate-limited: Google asked to wait; `retryAfterSeconds` when it said how long.
 * - unavailable: Google or the server failed; trying again later may help.
 * - expired: a sign-in or pick window closed; start again.
 * - forbidden: this person may not read or change it.
 * - off: the server switched the connector off.
 * - other: anything else (shown with the shared error notice).
 */
export type SourceProblem =
  | { kind: "not-connected"; reason: string; ownerCanReconnect: boolean }
  | { kind: "schema" }
  | { kind: "rate-limited"; retryAfterSeconds?: number }
  | { kind: "unavailable" }
  | { kind: "expired" }
  | { kind: "forbidden" }
  | { kind: "off" }
  | { kind: "other" };

export function sourceProblem(error: unknown): SourceProblem {
  if (!(error instanceof RpcError)) return { kind: "other" };
  const code = error.code.toUpperCase();
  const details = isRec(error.details) ? error.details : {};
  switch (code) {
    case "SOURCE_NOT_CONNECTED":
      return {
        kind: "not-connected",
        reason: str(details.reason) ?? "not_connected",
        ownerCanReconnect: details.owner_can_reconnect !== false,
      };
    case "SOURCE_SCHEMA_MISMATCH":
      return { kind: "schema" };
    case "SOURCE_RATE_LIMITED":
    case "RATE_LIMITED": {
      const seconds =
        whole(details.retry_after_seconds) ?? (error.retryAfterMs !== undefined ? Math.ceil(error.retryAfterMs / 1000) : undefined);
      return { kind: "rate-limited", ...(seconds !== undefined ? { retryAfterSeconds: seconds } : {}) };
    }
    case "SOURCE_UNAVAILABLE":
    case "UNAVAILABLE":
    case "GOOGLE_HANDOFF_UNAVAILABLE":
      return { kind: "unavailable" };
    case "GOOGLE_CONFIRMATION_EXPIRED":
    case "GOOGLE_NO_PENDING_CONNECTION":
      return { kind: "expired" };
    case "PERMISSION_DENIED":
    case "FORBIDDEN":
      return { kind: "forbidden" };
    case "NOT_FOUND":
    case "FEATURE_DISABLED":
      return { kind: "off" };
    default:
      return { kind: "other" };
  }
}
