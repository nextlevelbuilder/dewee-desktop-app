import { type Availability, type ConnectionState, classifyError, type ErrorKind, RpcError } from "@dewee/core";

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
 * A failed device read as the Devices screen explains it: one of the shared error kinds
 * from `classifyError` in @dewee/core, or `unreadable` when the reply could not be read
 * (DeviceListError). Error codes are mapped only in that shared classifier, including its
 * PROPOSAL notes on codes the Gateway has not confirmed; `browser.device.list` adds none.
 */
export type DeviceErrorKind = ErrorKind | "unreadable";

export interface DeviceFailure {
  kind: DeviceErrorKind;
  /**
   * Whether reading the list again can help. Listing devices is a read, so this follows
   * the shared `retryable`, and a failure that got no server answer at all (lost
   * connection, timeout) may be read again too. Nothing here has a side effect; a device
   * side effect added later (such as revoking a grant) must gate its retry on the shared
   * `serverRetryable` instead.
   */
  retryable: boolean;
}

/**
 * `connection` is the transport's state when the failure is handled or shown, so a
 * session-ambiguous code such as UNAUTHORIZED reads as signed out once the transport is
 * signed out, and as a denial while it is connected.
 *
 * Until a transport reports `signed-out` after an expiry, an expired session that answers
 * UNAUTHORIZED still shows the access-denied state. This is accepted: the desktop sign-in
 * work (#83) ends the session through the session observer, which then opens sign-in.
 */
export function classifyDeviceError(error: unknown, connection: ConnectionState): DeviceFailure {
  if (error instanceof DeviceListError) return { kind: "unreadable", retryable: false };
  const classified = classifyError(error, { connection });
  const noServerAnswer = classified.code === undefined && !(error instanceof RpcError);
  return { kind: classified.kind, retryable: classified.retryable || noServerAnswer };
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
