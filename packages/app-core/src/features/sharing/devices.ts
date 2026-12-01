import type { Availability } from "@dewee/core";

/**
 * Device list as read by the Devices screen. The `browser.device.list` payload shape
 * is not documented in this repository, so this mapping is a proposal: every field is
 * read defensively from `unknown`, malformed rows are dropped and missing facts are
 * omitted rather than guessed. The Gateway and the Device Broker stay authoritative.
 */
export type DeviceOs = "macos" | "windows" | "linux" | "other";

export interface DeviceView {
  id: string;
  name: string;
  os: DeviceOs;
  osLabel?: string;
  online: boolean;
  lastSeenAt?: Date;
  brokerVersion?: string;
  /** OS permissions the broker reports as granted (e.g. "screen", "accessibility"). */
  permissions: string[];
  /** False when the platform cannot do desktop control (browser and files only). */
  desktopControl: boolean;
  activeGrants: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function toOs(v: unknown): DeviceOs {
  const s = str(v)?.toLowerCase() ?? "";
  if (s.startsWith("mac") || s === "darwin") return "macos";
  if (s.startsWith("win")) return "windows";
  if (s.startsWith("linux") || s === "ubuntu") return "linux";
  return "other";
}

function toDate(v: unknown): Date | undefined {
  const raw = typeof v === "number" ? v : str(v);
  if (raw === undefined) return undefined;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

export function toDeviceView(raw: unknown): DeviceView | null {
  if (!isRecord(raw)) return null;
  const id = str(raw.id);
  const name = str(raw.name) ?? str(raw.label);
  if (!id || !name) return null;
  const caps = isRecord(raw.capabilities) ? raw.capabilities : {};
  const perms = Array.isArray(raw.permissions) ? raw.permissions.filter((p): p is string => typeof p === "string" && p !== "") : [];
  const grants = Array.isArray(raw.grants) ? raw.grants.length : (num(raw.activeGrants) ?? 0);
  const status = str(raw.status)?.toLowerCase();
  return {
    id,
    name,
    os: toOs(raw.os ?? raw.platform),
    osLabel: str(raw.osLabel) ?? str(raw.osVersion),
    online: raw.online === true || status === "online" || status === "connected",
    lastSeenAt: toDate(raw.lastSeenAt ?? raw.lastSeen),
    brokerVersion: str(raw.brokerVersion),
    permissions: perms,
    desktopControl: caps.desktopControl !== false,
    activeGrants: Math.max(0, Math.floor(grants)),
  };
}

/** Accepts `{ devices: [...] }` or a bare array; anything else is an empty list. */
export function toDeviceList(payload: unknown): DeviceView[] {
  const rows = Array.isArray(payload) ? payload : isRecord(payload) && Array.isArray(payload.devices) ? payload.devices : [];
  return rows.map(toDeviceView).filter((d): d is DeviceView => d !== null);
}

export type DeviceStatus =
  | { kind: "grants"; tone: "warn"; count: number }
  | { kind: "offline"; tone: "neutral" }
  | { kind: "limited"; tone: "neutral" }
  | { kind: "online"; tone: "ok" };

/** One status per row, most important first: an active grant outranks connectivity. */
export function deviceStatus(d: DeviceView): DeviceStatus {
  if (d.activeGrants > 0) return { kind: "grants", tone: "warn", count: d.activeGrants };
  if (!d.online) return { kind: "offline", tone: "neutral" };
  if (!d.desktopControl) return { kind: "limited", tone: "neutral" };
  return { kind: "online", tone: "ok" };
}

/**
 * The device list is read from the server only when the feature is live, or from
 * labelled fixtures in a demo runtime. A dark build without demo makes no request.
 */
export function shouldLoadDevices(availability: Availability, demo: boolean): boolean {
  return demo || availability === "live";
}
