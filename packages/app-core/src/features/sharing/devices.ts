import type { Availability } from "@dewee/core";
import { UnreadableReplyError } from "../../shared/read-failure";

/**
 * Device list as read by the Devices screen (`browser.device.list`, served as
 * `GET /api/client/v1/workspaces/{id}/devices`): `{devices: [{kind, id, name, platform,
 * broker_version, last_seen_at, state}]}`, the person's own active devices, newest first. The
 * served rows say nothing about OS permissions, desktop control or grant counts; those fields
 * and the camelCase spellings are read only for this client's labelled demo rows. A desktop row
 * of an online computer may also carry `background_actions` and `background_reason`, whether it is
 * paused or stopped (`control_state`) and counts of what is running and waiting there. Fields are
 * read defensively from `unknown`; a fact the payload does not state stays `undefined`
 * ("unknown") instead of being guessed, and an unrecognised envelope is an error, never
 * an empty list. The Gateway and the Device Broker stay authoritative.
 */
export type DeviceOs = "macos" | "windows" | "linux" | "other";
/** undefined on a row: a kind this client does not know, or none stated. */
export type DeviceKind = "browser" | "desktop";
export type KnownPermission = "screen" | "accessibility";

export interface DeviceView {
  id: string;
  /** Empty when the server has no name for the device; it can still be shown and revoked. */
  name: string;
  kind?: DeviceKind;
  os: DeviceOs;
  osLabel?: string;
  /** undefined: connectivity not reported. */
  online?: boolean;
  lastSeenAt?: Date;
  brokerVersion?: string;
  /** OS permissions the broker reports as granted. */
  permissions: string[];
  /** undefined: platform capability not reported. false: browser and files only. */
  desktopControl?: boolean;
  /** The element actions the computer says it runs in the background, while you keep using it. */
  backgroundActions?: string[];
  /** Why it runs none, or "not_reported" when its app does not say. undefined: not reported. */
  backgroundReason?: string;
  /** Paused or stopped by the person on that computer. undefined: running, or not reported. */
  held?: "paused" | "stopped";
  /** What the computer is doing and what waits there. Only counts above zero are kept. */
  activity?: DeviceActivity;
  /** undefined: grant state not reported. */
  activeGrants?: number;
}

export interface DeviceActivity {
  /** Actions running now. */
  running?: number;
  /** Actions waiting their turn. */
  queued?: number;
  /** Actions waiting for the person to approve them on that computer. */
  approvals?: number;
  /** Requests for access waiting for the person's answer on that computer. */
  accessRequests?: number;
}

/** The server answered `browser.device.list`, but not in a shape this client understands. */
export class DeviceListError extends UnreadableReplyError {
  constructor(message: string) {
    super(message);
    this.name = "DeviceListError";
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);

function toId(v: unknown): string | undefined {
  const n = num(v);
  return n !== undefined && Number.isInteger(n) && n >= 0 ? String(n) : str(v);
}

function toOs(v: unknown): DeviceOs {
  const s = str(v)?.toLowerCase() ?? "";
  if (s.startsWith("mac") || s === "darwin") return "macos";
  if (s.startsWith("win")) return "windows";
  if (s.startsWith("linux") || s === "ubuntu") return "linux";
  return "other";
}

/** Numbers below 1e12 are Unix seconds; larger ones are milliseconds. */
function toDate(v: unknown): Date | undefined {
  const n = num(v);
  const raw = n !== undefined ? (n < 1e12 ? n * 1000 : n) : str(v);
  if (raw === undefined) return undefined;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

const ONLINE = new Set(["online", "connected"]);
const OFFLINE = new Set(["offline", "disconnected"]);

function toOnline(raw: Record<string, unknown>): boolean | undefined {
  const explicit = bool(raw.online);
  if (explicit !== undefined) return explicit;
  const status = (str(raw.state) ?? str(raw.status))?.toLowerCase();
  if (status && ONLINE.has(status)) return true;
  if (status && OFFLINE.has(status)) return false;
  return undefined;
}

/** Prefers an explicit count; otherwise counts only grants whose state says active. */
function toActiveGrants(raw: Record<string, unknown>): number | undefined {
  const explicit = num(raw.activeGrants);
  if (explicit !== undefined) return Math.max(0, Math.floor(explicit));
  if (!Array.isArray(raw.grants)) return undefined;
  const states = raw.grants.map((g) => (isRecord(g) ? (str(g.state) ?? str(g.status))?.toLowerCase() : undefined));
  if (states.some((s) => s === undefined)) return undefined;
  return states.filter((s) => s === "active").length;
}

const ACTIVITY_FIELDS: Record<keyof DeviceActivity, string> = {
  running: "running_actions",
  queued: "queued_actions",
  approvals: "pending_approvals",
  accessRequests: "pending_access_requests",
};

function toActivity(raw: Record<string, unknown>): DeviceActivity | undefined {
  const activity: DeviceActivity = {};
  for (const [key, field] of Object.entries(ACTIVITY_FIELDS) as [keyof DeviceActivity, string][]) {
    const n = num(raw[field]);
    if (n !== undefined && Number.isInteger(n) && n > 0) activity[key] = n;
  }
  return Object.keys(activity).length > 0 ? activity : undefined;
}

export function toDeviceView(raw: unknown): DeviceView | null {
  if (!isRecord(raw)) return null;
  const id = toId(raw.id);
  const name = str(raw.name) ?? str(raw.label) ?? (typeof raw.name === "string" ? "" : undefined);
  if (!id || name === undefined) return null;
  const kind = raw.kind === "browser" || raw.kind === "desktop" ? raw.kind : undefined;
  const caps = isRecord(raw.capabilities) ? raw.capabilities : {};
  const perms = Array.isArray(raw.permissions) ? raw.permissions.filter((p): p is string => typeof p === "string" && p !== "") : [];
  const activity = toActivity(raw);
  return {
    id,
    name,
    ...(kind ? { kind } : {}),
    os: toOs(raw.os ?? raw.platform),
    osLabel: str(raw.osLabel) ?? str(raw.osVersion),
    online: toOnline(raw),
    lastSeenAt: toDate(raw.last_seen_at ?? raw.lastSeenAt ?? raw.lastSeen),
    brokerVersion: str(raw.broker_version) ?? str(raw.brokerVersion),
    permissions: perms,
    desktopControl: bool(caps.desktopControl),
    ...(Array.isArray(raw.background_actions)
      ? { backgroundActions: raw.background_actions.filter((a): a is string => typeof a === "string" && a !== "") }
      : {}),
    ...(str(raw.background_reason) ? { backgroundReason: str(raw.background_reason) } : {}),
    ...(raw.control_state === "paused" || raw.control_state === "stopped" ? { held: raw.control_state } : {}),
    ...(activity ? { activity } : {}),
    activeGrants: toActiveGrants(raw),
  };
}

export interface DeviceList {
  devices: DeviceView[];
  /** Rows the payload carried but this client could not read; duplicates are not counted. */
  skipped: number;
}

/**
 * Accepts `{ devices: [...] }` or a bare array. Any other envelope, or a non-empty
 * list where no row maps, throws so the screen shows an error instead of claiming
 * "no devices". Rows are de-duplicated by id (first wins); unreadable rows are counted
 * so the screen can say that some devices could not be shown. A row the server marks revoked
 * is no longer enrolled, so it is left out without being counted.
 */
export function toDeviceList(payload: unknown): DeviceList {
  const rows = Array.isArray(payload) ? payload : isRecord(payload) && Array.isArray(payload.devices) ? payload.devices : null;
  if (rows === null) throw new DeviceListError("Unrecognised device list response");
  const seen = new Set<string>();
  const devices: DeviceView[] = [];
  let skipped = 0;
  let revoked = 0;
  for (const row of rows) {
    if (isRevoked(row)) {
      revoked += 1;
      continue;
    }
    const view = toDeviceView(row);
    if (!view) {
      skipped += 1;
      continue;
    }
    if (seen.has(view.id)) continue;
    seen.add(view.id);
    devices.push(view);
  }
  if (rows.length > revoked && devices.length === 0) throw new DeviceListError("No readable device in the response");
  return { devices, skipped };
}

function isRevoked(raw: unknown): boolean {
  return isRecord(raw) && str(raw.state)?.toLowerCase() === "revoked";
}

/**
 * What a device revoke answer (`{device}`) says. `revoked`: the server returned this device as
 * revoked. Anything else is `unknown`, reconciled by reading the list again rather than claimed.
 */
export function deviceRevokeAnswer(payload: unknown, deviceId: string): "revoked" | "unknown" {
  const device = isRecord(payload) ? payload.device : undefined;
  return isRecord(device) && toId(device.id) === deviceId && isRevoked(device) ? "revoked" : "unknown";
}

/**
 * A failed device read is explained with the shared read helpers (`readFailure`,
 * `useReadRetry` and `RetryAction` in `shared/`), on top of `classifyError` in
 * @dewee/core. Error codes are mapped only there, including its PROPOSAL notes on
 * codes the Gateway has not confirmed; `browser.device.list` adds none, and a reply
 * this client cannot read is a `DeviceListError`.
 *
 * - Listing devices is a read, so retries follow the shared read rule. The revokes are side
 *   effects and never use it: their dialog offers Try again only as `revokeFailure` allows.
 * - A session-ambiguous code such as UNAUTHORIZED reads as signed out once the
 *   transport is signed out, and as a denial while it is connected. Until a transport
 *   reports `signed-out` after an expiry, an expired session that answers UNAUTHORIZED
 *   still shows the access-denied state. This is accepted: the desktop sign-in work
 *   (#83) ends the session through the session observer, which then opens sign-in.
 */

/** Only known OS permissions are named; prototype keys and unknown values are ignored. */
const PERMISSIONS: Record<KnownPermission, true> = { screen: true, accessibility: true };
export function knownPermissions(perms: readonly string[]): KnownPermission[] {
  return [...new Set(perms.filter((p): p is KnownPermission => Object.hasOwn(PERMISSIONS, p)))];
}

/**
 * What keeps a computer from working in the background, or null when nothing does or nothing is
 * known (a browser, a computer that is offline, a server that does not say). `readOnly` is a
 * computer that can find and read there but not press or fill in.
 */
export type BackgroundGap =
  | "readOnly"
  | "notImplemented"
  | "unsupportedOs"
  | "unsupportedCompositor"
  | "permissionMissing"
  | "notReported"
  | "unknownReason";

const GAPS: Record<string, BackgroundGap> = {
  not_implemented: "notImplemented",
  unsupported_os: "unsupportedOs",
  unsupported_compositor: "unsupportedCompositor",
  permission_missing: "permissionMissing",
  not_reported: "notReported",
};

export function backgroundGap(d: DeviceView): BackgroundGap | null {
  if (d.kind !== "desktop" || d.online === false) return null;
  const actions = d.backgroundActions ?? [];
  if (actions.includes("elements.press") || actions.includes("elements.set_value")) return null;
  if (actions.length > 0) return "readOnly";
  const reason = d.backgroundReason;
  if (reason === undefined) return null;
  return Object.hasOwn(GAPS, reason) ? GAPS[reason]! : "unknownReason";
}

export type DeviceStatus =
  | { kind: "grants"; tone: "warn"; count: number }
  | { kind: "offline"; tone: "neutral" }
  | { kind: "limited"; tone: "neutral" }
  | { kind: "online"; tone: "ok" };

/** One status per row, most important first. Returns null when nothing is known. */
export function deviceStatus(d: DeviceView): DeviceStatus | null {
  if (d.activeGrants !== undefined && d.activeGrants > 0) return { kind: "grants", tone: "warn", count: d.activeGrants };
  if (d.online === false) return { kind: "offline", tone: "neutral" };
  if (d.desktopControl === false) return { kind: "limited", tone: "neutral" };
  if (d.online === true) return { kind: "online", tone: "ok" };
  return null;
}

/**
 * The device list is read from the server only when the feature is live, or from
 * labelled fixtures in a demo runtime. A dark build without demo makes no request.
 */
export function shouldLoadDevices(availability: Availability, demo: boolean): boolean {
  return demo || availability === "live";
}
