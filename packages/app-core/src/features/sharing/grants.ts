import { UnreadableReplyError } from "../../shared/read-failure";

/**
 * Device grants as read by the Devices screen from `devices.grants.list`
 * (`GET /api/client/v1/workspaces/{id}/devices/grants`): one list whose
 * rows carry `kind: "browser" | "desktop"`. Every row is checked here, at the boundary:
 * a browser or desktop row that breaks the served shape is dropped and counted, and a row
 * of any other kind is kept as a read-only row (it can never be revoked from this
 * client). The server's `scope_summary` is English only, so the screen composes its own
 * localised scope from the structured fields and keeps the summary for an English
 * fallback on rows it cannot describe. The Gateway stays authoritative for every grant.
 */
export type GrantState = "active" | "expired" | "revoked";

export interface GrantAgent {
  id: string;
  /** Empty when the server says the agent no longer exists. */
  name: string;
}

interface GrantBase {
  id: string;
  deviceId: string;
  /** undefined: a state this client does not know; such a row is never revocable. */
  state?: GrantState;
  expiresAt?: Date;
  /** The server's English one-line summary, if it sent one. */
  scopeSummary?: string;
}

export interface BrowserGrant extends GrantBase {
  kind: "browser";
  agents: GrantAgent[];
  access: "read" | "control";
  sites: string[];
  tabOnly: boolean;
}

export type DesktopResource = { kind: "desktop" } | { kind: "app"; app: string } | { kind: "folder" } | { kind: "other" };

export interface DesktopGrant extends GrantBase {
  kind: "desktop";
  agent: GrantAgent;
  access: "observe" | "control";
  presence: "foreground" | "background";
  resource: DesktopResource;
  actions: string[];
}

/** A row of a kind this client does not know: shown read-only, never revoked. */
export interface OtherGrant extends GrantBase {
  kind: "other";
}

export type Grant = BrowserGrant | DesktopGrant | OtherGrant;

export interface GrantList {
  grants: Grant[];
  /** Rows the payload carried but this client could not read; duplicates are not counted. */
  skipped: number;
  /**
   * Of `skipped`, the rows that said `kind: "desktop"`. Counted apart so a screen with the
   * Computer Use switch off does not hint at desktop grants it does not show.
   */
  skippedDesktop: number;
}

/** The server answered a grants read or a revoke, but not in a shape this client understands. */
export class GrantListError extends UnreadableReplyError {
  constructor(message: string) {
    super(message);
    this.name = "GrantListError";
  }
}

/** The server caps a browser grant's agents at this many. */
export const MAX_GRANT_AGENTS = 20;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

/** `value` when it is one of `options`, else undefined. */
function oneOf<T extends string>(v: unknown, options: readonly T[]): T | undefined {
  return typeof v === "string" && (options as readonly string[]).includes(v) ? (v as T) : undefined;
}

const STATES = ["active", "expired", "revoked"] as const;

function toDate(v: unknown): Date | undefined {
  const s = str(v);
  if (!s) return undefined;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function toAgent(v: unknown): GrantAgent | undefined {
  if (!isRecord(v)) return undefined;
  const id = str(v.id);
  return id && typeof v.name === "string" ? { id, name: v.name.trim() } : undefined;
}

/** A list where every item maps, or undefined when it is not a list or any item fails. */
function every<T>(v: unknown, map: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: T[] = [];
  for (const item of v) {
    const mapped = map(item);
    if (mapped === undefined) return undefined;
    out.push(mapped);
  }
  return out;
}

/** A bare host name or a bracketed IPv6 address, with an optional port; no scheme, path or space. */
const HOST = /^([a-z0-9*]([a-z0-9.*-]*[a-z0-9])?|\[[0-9a-f:.]*:[0-9a-f:.]*\])(:\d{1,5})?$/i;
const toHost = (v: unknown): string | undefined => {
  const s = str(v);
  return s && s.length <= 253 && HOST.test(s) ? s.toLowerCase() : undefined;
};

/**
 * An action name such as `screen.capture`. Never shown as is: the screen names the actions
 * it knows and counts the rest, so any bounded string is kept.
 */
const toAction = (v: unknown): string | undefined => {
  const s = str(v);
  return s && s.length <= 128 ? s : undefined;
};

function toResource(v: unknown): DesktopResource | undefined {
  const s = str(v);
  if (!s) return undefined;
  if (s.startsWith("desktop:")) return { kind: "desktop" };
  if (s.startsWith("app:")) {
    const app = s.slice(4).trim();
    return app ? { kind: "app", app } : undefined;
  }
  // Named by an opaque id only: the server never sends the folder's path.
  if (s.startsWith("folder:")) return { kind: "folder" };
  return { kind: "other" };
}

function base(raw: Record<string, unknown>): GrantBase | undefined {
  const id = str(raw.id);
  const deviceId = str(raw.device_id);
  if (!id || !deviceId) return undefined;
  const out: GrantBase = { id, deviceId };
  const state = oneOf(raw.state, STATES);
  if (state) out.state = state;
  const expiresAt = toDate(raw.expires_at);
  if (expiresAt) out.expiresAt = expiresAt;
  const summary = str(raw.scope_summary);
  if (summary) out.scopeSummary = summary;
  return out;
}

/**
 * Known kinds need every field of the contract, with a known state and expiry, or the row is
 * dropped (it would be described wrongly). A row of another kind needs only an id and a
 * device, and is kept read-only.
 */
export function toGrant(raw: unknown): Grant | null {
  if (!isRecord(raw)) return null;
  const kind = str(raw.kind);
  const common = base(raw);
  if (!kind || !common) return null;
  if (kind !== "browser" && kind !== "desktop") return { ...common, kind: "other" };
  if (!common.state || !common.expiresAt) return null;
  if (kind === "browser") {
    const agents = every(raw.agents, toAgent);
    const access = oneOf(raw.access, ["read", "control"] as const);
    const sites = every(raw.sites, toHost);
    if (!agents || agents.length > MAX_GRANT_AGENTS || !access || !sites || typeof raw.tab_only !== "boolean") return null;
    return { ...common, kind, agents, access, sites, tabOnly: raw.tab_only };
  }
  const agent = toAgent(raw.agent);
  const mode = isRecord(raw.mode) ? raw.mode : {};
  const access = oneOf(mode.access, ["observe", "control"] as const);
  const presence = oneOf(mode.presence, ["foreground", "background"] as const);
  const resource = toResource(raw.resource);
  const actions = every(raw.actions, toAction);
  if (!agent || !access || !presence || !resource || !actions) return null;
  return { ...common, kind, agent, access, presence, resource, actions };
}

/**
 * Accepts only `{ grants: [...] }`. Any other envelope, or a non-empty list where no row
 * maps, throws so the screen shows an error instead of claiming "no grants". Rows are
 * de-duplicated by id (first wins); unreadable rows are counted.
 */
export function toGrantList(payload: unknown): GrantList {
  if (!isRecord(payload) || !Array.isArray(payload.grants)) throw new GrantListError("Unrecognised device grants response");
  const seen = new Set<string>();
  const grants: Grant[] = [];
  let skipped = 0;
  let skippedDesktop = 0;
  for (const row of payload.grants) {
    const grant = toGrant(row);
    if (!grant) {
      skipped += 1;
      if (isRecord(row) && row.kind === "desktop") skippedDesktop += 1;
      continue;
    }
    if (seen.has(grant.id)) continue;
    seen.add(grant.id);
    grants.push(grant);
  }
  if (payload.grants.length > 0 && grants.length === 0) throw new GrantListError("No readable grant in the response");
  return { grants, skipped, skippedDesktop };
}

/** Only an active grant of a known kind can be revoked from this client. */
export function canRevoke(grant: Grant): boolean {
  return grant.kind !== "other" && grant.state === "active";
}

/**
 * What a revoke answer (`{grant}`) says. `revoked`: the server returned this grant as no
 * longer active. Anything else (another grant, an unreadable row, a row still active) is
 * `unknown`, reconciled by reading the list again rather than claimed as done.
 */
export function revokeAnswer(payload: unknown, grantId: string): "revoked" | "unknown" {
  const grant = isRecord(payload) ? toGrant(payload.grant) : null;
  return grant && grant.id === grantId && (grant.state === "revoked" || grant.state === "expired") ? "revoked" : "unknown";
}

export interface GrantGroup {
  deviceId: string;
  /** The device's name from the device list; undefined when the list does not have it. */
  name?: string;
  grants: Grant[];
}

/**
 * Grants grouped per device, in the device list's order, then one group per device the
 * list does not name (shown as an unknown device). Desktop grants are left out unless
 * `desktop` is true (the server's Computer Use switch reads on).
 */
export function groupGrants(grants: readonly Grant[], devices: readonly { id: string; name: string }[], desktop: boolean): GrantGroup[] {
  const shown = grants.filter((g) => desktop || g.kind !== "desktop");
  const groups: GrantGroup[] = [];
  const byDevice = new Map<string, GrantGroup>();
  for (const d of devices) {
    const group: GrantGroup = { deviceId: d.id, name: d.name, grants: [] };
    byDevice.set(d.id, group);
    groups.push(group);
  }
  for (const g of shown) {
    let group = byDevice.get(g.deviceId);
    if (!group) {
      group = { deviceId: g.deviceId, grants: [] };
      byDevice.set(g.deviceId, group);
      groups.push(group);
    }
    group.grants.push(g);
  }
  return groups.filter((g) => g.grants.length > 0);
}
