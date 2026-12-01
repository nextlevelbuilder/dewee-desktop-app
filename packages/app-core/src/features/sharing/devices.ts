import { type Availability, RpcError } from "@dewee/core";

/**
 * Device list as read by the Devices screen. The `browser.device.list` payload shape
 * is not documented in this repository, so this mapping is a proposal. Fields are read
 * defensively from `unknown`; a fact the payload does not state stays `undefined`
 * ("unknown") instead of being guessed, and an unrecognised envelope is an error, never
 * an empty list. The Gateway and the Device Broker stay authoritative.
 */
export type DeviceOs = "macos" | "windows" | "linux" | "other";
export type KnownPermission = "screen" | "accessibility";

export interface DeviceView {
  id: string;
  name: string;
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
  /** undefined: grant state not reported. */
  activeGrants?: number;
}

export class DeviceListError extends Error {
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
  const status = str(raw.status)?.toLowerCase();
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

export function toDeviceView(raw: unknown): DeviceView | null {
  if (!isRecord(raw)) return null;
  const id = toId(raw.id);
  const name = str(raw.name) ?? str(raw.label);
  if (!id || !name) return null;
  const caps = isRecord(raw.capabilities) ? raw.capabilities : {};
  const perms = Array.isArray(raw.permissions) ? raw.permissions.filter((p): p is string => typeof p === "string" && p !== "") : [];
  return {
    id,
    name,
    os: toOs(raw.os ?? raw.platform),
    osLabel: str(raw.osLabel) ?? str(raw.osVersion),
    online: toOnline(raw),
    lastSeenAt: toDate(raw.lastSeenAt ?? raw.lastSeen),
    brokerVersion: str(raw.brokerVersion),
    permissions: perms,
    desktopControl: bool(caps.desktopControl),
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
 * so the screen can say that some devices could not be shown.
 */
export function toDeviceList(payload: unknown): DeviceList {
  const rows = Array.isArray(payload) ? payload : isRecord(payload) && Array.isArray(payload.devices) ? payload.devices : null;
  if (rows === null) throw new DeviceListError("Unrecognised device list response");
  const seen = new Set<string>();
  const devices: DeviceView[] = [];
  let skipped = 0;
  for (const row of rows) {
    const view = toDeviceView(row);
    if (!view) {
      skipped += 1;
      continue;
    }
    if (seen.has(view.id)) continue;
    seen.add(view.id);
    devices.push(view);
  }
  if (rows.length > 0 && devices.length === 0) throw new DeviceListError("No readable device in the response");
  return { devices, skipped };
}

/**
 * How a failed device read is explained, and whether a retry can help:
 * - `signed-out`: the session is missing or expired; the user signs in again.
 * - `revoked`: the user is no longer a member of this workspace.
 * - `denied`: signed in and a member, but not allowed to list devices.
 * - `unreadable`: the response could not be read (DeviceListError).
 * - `failed`: anything else; the only kind worth retrying.
 *
 * PROPOSAL: the Gateway contract in this repository does not document error codes for
 * `browser.device.list`. Only `UNAUTHENTICATED` appears in this client today, raised by
 * its own signed-out transport. Every code below is an assumption to confirm with the
 * Gateway before this feature goes live; an unknown code falls back to `failed`.
 */
export type DeviceErrorKind = "signed-out" | "revoked" | "denied" | "unreadable" | "failed";

/** PROPOSAL: code sets pending the Gateway error contract (see above). */
export const PROPOSED_DEVICE_ERROR_CODES: Readonly<Record<"signed-out" | "revoked" | "denied", ReadonlySet<string>>> = {
  // HTTP-style UNAUTHORIZED means "not authenticated", so it is read as an expired session.
  "signed-out": new Set(["UNAUTHENTICATED", "UNAUTHORIZED", "SESSION_EXPIRED", "TOKEN_EXPIRED"]),
  revoked: new Set(["MEMBERSHIP_REVOKED", "NOT_A_MEMBER", "WORKSPACE_ACCESS_REVOKED"]),
  denied: new Set(["PERMISSION_DENIED", "FORBIDDEN", "ACCESS_DENIED"]),
};

export function classifyDeviceError(error: unknown): DeviceErrorKind {
  if (error instanceof DeviceListError) return "unreadable";
  if (error instanceof RpcError) {
    for (const kind of ["signed-out", "revoked", "denied"] as const) {
      if (PROPOSED_DEVICE_ERROR_CODES[kind].has(error.code)) return kind;
    }
  }
  return "failed";
}

/** Only known OS permissions are named; prototype keys and unknown values are ignored. */
const PERMISSIONS: Record<KnownPermission, true> = { screen: true, accessibility: true };
export function knownPermissions(perms: readonly string[]): KnownPermission[] {
  return [...new Set(perms.filter((p): p is KnownPermission => Object.hasOwn(PERMISSIONS, p)))];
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
