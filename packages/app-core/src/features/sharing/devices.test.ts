import { RpcError } from "@dewee/core";
import { describe, expect, it } from "vitest";
import { readFailure } from "../../shared/read-failure";
import { demoHandlers } from "./demo";
import {
  backgroundGap,
  DeviceListError,
  deviceRevokeAnswer,
  deviceStatus,
  knownPermissions,
  shouldLoadDevices,
  toDeviceList,
  toDeviceView,
} from "./devices";

describe("device payload mapping", () => {
  it("maps a complete row and counts only active grants", () => {
    expect(
      toDeviceView({
        id: "d1",
        name: "Front desk",
        os: "Windows",
        osVersion: "Windows 11",
        status: "online",
        brokerVersion: "0.3",
        permissions: ["screen", 4, ""],
        capabilities: { desktopControl: true },
        grants: [{ state: "active" }, { state: "revoked" }, { status: "expired" }],
        lastSeenAt: "2026-12-01T10:00:00Z",
      }),
    ).toEqual({
      id: "d1",
      name: "Front desk",
      os: "windows",
      osLabel: "Windows 11",
      online: true,
      lastSeenAt: new Date("2026-12-01T10:00:00Z"),
      brokerVersion: "0.3",
      permissions: ["screen"],
      desktopControl: true,
      activeGrants: 1,
    });
  });

  it("leaves unreported facts unknown instead of guessing", () => {
    const minimal = toDeviceView({ id: "x", label: "Kiosk", lastSeen: "not a date" });
    expect(minimal).toMatchObject({ name: "Kiosk", os: "other", permissions: [] });
    expect(minimal?.online).toBeUndefined();
    expect(minimal?.desktopControl).toBeUndefined();
    expect(minimal?.activeGrants).toBeUndefined();
    expect(minimal?.lastSeenAt).toBeUndefined();
    expect(minimal && deviceStatus(minimal)).toBeNull();
  });

  it("treats a grant without a state as unknown, and clamps an explicit count", () => {
    expect(toDeviceView({ id: "x", name: "n", grants: [{ state: "active" }, {}] })?.activeGrants).toBeUndefined();
    expect(toDeviceView({ id: "x", name: "n", activeGrants: -3 })?.activeGrants).toBe(0);
    expect(toDeviceView({ id: "x", name: "n", activeGrants: 2, grants: [] })?.activeGrants).toBe(2);
  });

  it("reads connectivity from a boolean or a known status word only", () => {
    expect(toDeviceView({ id: "x", name: "n", online: false })?.online).toBe(false);
    expect(toDeviceView({ id: "x", name: "n", status: "Disconnected" })?.online).toBe(false);
    expect(toDeviceView({ id: "x", name: "n", status: "sleeping" })?.online).toBeUndefined();
  });

  it("accepts numeric ids and Unix-second timestamps", () => {
    const row = toDeviceView({ id: 42, name: "n", lastSeenAt: 1_764_583_200 });
    expect(row?.id).toBe("42");
    expect(row?.lastSeenAt?.toISOString()).toBe("2025-12-01T10:00:00.000Z");
    expect(toDeviceView({ id: "x", name: "n", lastSeenAt: 1_764_583_200_000 })?.lastSeenAt?.toISOString()).toBe("2025-12-01T10:00:00.000Z");
    expect(toDeviceView({ id: -1, name: "n" })).toBeNull();
    expect(toDeviceView({ id: 1.5, name: "n" })).toBeNull();
  });

  it("drops malformed rows", () => {
    expect(toDeviceView(null)).toBeNull();
    expect(toDeviceView({ id: "x" })).toBeNull();
    expect(toDeviceView({ id: " ", name: "n" })).toBeNull();
  });
});

describe("served device rows", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    kind: "desktop",
    id: "0b6f3c1e-8d2a-4c55-9b1e-2f4a6c8d0e12",
    name: "Front desk",
    platform: "macos",
    broker_version: "0.4.1",
    last_seen_at: "2026-12-20T08:00:00Z",
    state: "online",
    ...over,
  });

  it("reads the snake_case fields the server sends", () => {
    const view = toDeviceView(row());
    expect(view).toMatchObject({ kind: "desktop", name: "Front desk", os: "macos", online: true, brokerVersion: "0.4.1" });
    expect(view?.lastSeenAt?.toISOString()).toBe("2026-12-20T08:00:00.000Z");
    // Facts the served row does not state stay unknown.
    expect(view?.activeGrants).toBeUndefined();
    expect(view?.desktopControl).toBeUndefined();
  });

  it("reads a browser that was never seen and has no broker, and keeps a kind it does not know", () => {
    const browser = toDeviceView(row({ kind: "browser", platform: "chrome", broker_version: null, last_seen_at: null, state: "offline" }));
    expect(browser).toMatchObject({ kind: "browser", os: "other", online: false });
    expect([browser?.brokerVersion, browser?.lastSeenAt]).toEqual([undefined, undefined]);
    const newer = toDeviceView(row({ kind: "watch", state: "sleeping" }));
    expect([newer?.id, newer?.kind, newer?.online]).toEqual([row().id, undefined, undefined]);
  });

  it("keeps a device the server has no name for, so it can still be revoked", () => {
    expect(toDeviceView(row({ name: "" }))?.name).toBe("");
    expect(toDeviceView(row({ name: null }))).toBeNull();
  });

  it("leaves a revoked device out without counting it as unreadable", () => {
    expect(toDeviceList({ devices: [row(), row({ id: "gone", state: "revoked" })] })).toMatchObject({
      devices: [{ id: row().id }],
      skipped: 0,
    });
    expect(toDeviceList({ devices: [row({ state: "revoked" })] })).toEqual({ devices: [], skipped: 0 });
  });

  it("counts a revoke as done only when this device comes back revoked", () => {
    const { id } = row();
    expect(deviceRevokeAnswer({ device: row({ state: "revoked" }) }, id)).toBe("revoked");
    for (const answer of [{ device: row() }, { device: row({ id: "other", state: "revoked" }) }, { device: null }, {}, undefined])
      expect(deviceRevokeAnswer(answer, id)).toBe("unknown");
  });
});

describe("device list envelope", () => {
  it("accepts a wrapped or bare list and de-duplicates by id", () => {
    expect(toDeviceList([{ id: "a", name: "A" }])).toEqual({ devices: [expect.objectContaining({ id: "a" })], skipped: 0 });
    expect(toDeviceList([])).toEqual({ devices: [], skipped: 0 });
    const deduped = toDeviceList([
      { id: "a", name: "First" },
      { id: "a", name: "Second" },
    ]);
    expect(deduped.devices.map((d) => d.name)).toEqual(["First"]);
    expect(deduped.skipped).toBe(0);
  });

  it("counts unreadable rows so the screen can say some devices are missing", () => {
    const list = toDeviceList({ devices: [{ id: "a", name: "A" }, 1, { id: "b" }] });
    expect(list.devices).toHaveLength(1);
    expect(list.skipped).toBe(2);
  });

  it("throws on an unrecognised envelope instead of reporting no devices", () => {
    expect(() => toDeviceList("nope")).toThrow(DeviceListError);
    expect(() => toDeviceList({ devices: "nope" })).toThrow(DeviceListError);
    expect(() => toDeviceList({ items: [{ id: "a", name: "A" }] })).toThrow(DeviceListError);
  });

  it("throws when a non-empty list has no readable row", () => {
    expect(() => toDeviceList([{ id: "a" }, null])).toThrow(DeviceListError);
  });

  it("maps every demo fixture row", async () => {
    const payload = await demoHandlers["browser.device.list"]!(undefined, () => {});
    expect(toDeviceList(payload).devices.map((d) => deviceStatus(d)?.kind)).toEqual(["grants", "offline", "limited"]);
  });
});

describe("device error kinds", () => {
  const read = (error: unknown) => readFailure(error, "connected");

  it("reads an unreadable device list as an unreadable reply that retrying cannot fix", () => {
    expect(read(new DeviceListError("x"))).toEqual({ kind: "unreadable", retryable: false });
  });

  it("keeps no device-specific code table: the shared read helper maps every code", () => {
    for (const code of ["MEMBERSHIP_REVOKED", "FORBIDDEN", "SESSION_EXPIRED"]) {
      expect(read(new RpcError({ code, message: code })).kind).toBe("unknown");
    }
  });
});

describe("known permissions", () => {
  it("names only known permissions and ignores prototype keys", () => {
    expect(knownPermissions(["screen", "constructor", "__proto__", "toString", "hasOwnProperty", "accessibility", "screen"])).toEqual([
      "screen",
      "accessibility",
    ]);
  });
});

describe("device status", () => {
  const base = toDeviceView({ id: "d", name: "D", online: true })!;

  it("puts an active grant first, then connectivity, then platform limits", () => {
    expect(deviceStatus({ ...base, activeGrants: 1, online: false })).toEqual({ kind: "grants", tone: "warn", count: 1 });
    expect(deviceStatus({ ...base, online: false, desktopControl: false })).toEqual({ kind: "offline", tone: "neutral" });
    expect(deviceStatus({ ...base, desktopControl: false })).toEqual({ kind: "limited", tone: "neutral" });
    expect(deviceStatus(base)).toEqual({ kind: "online", tone: "ok" });
  });

  it("claims nothing when connectivity and grants are unknown", () => {
    expect(deviceStatus({ ...base, online: undefined })).toBeNull();
  });
});

describe("device data source", () => {
  it("reads only when live or in a demo runtime", () => {
    expect(shouldLoadDevices("live", false)).toBe(true);
    expect(shouldLoadDevices("dark", true)).toBe(true);
    expect(shouldLoadDevices("dark", false)).toBe(false);
    expect(shouldLoadDevices("gated", false)).toBe(false);
  });
});

describe("background actions", () => {
  const row = (extra: Record<string, unknown>) => toDeviceView({ id: "d", name: "D", kind: "desktop", state: "online", ...extra })!;

  it("reads what the server says and keeps unknown apart from lacking", () => {
    expect(row({ background_actions: ["elements.find", 3, ""], background_reason: 7 }).backgroundActions).toEqual(["elements.find"]);
    expect(backgroundGap(row({}))).toBeNull();
    expect(backgroundGap(row({ background_reason: "not_implemented" }))).toBe("notImplemented");
    expect(backgroundGap(row({ background_reason: "permission_missing" }))).toBe("permissionMissing");
    expect(backgroundGap(row({ background_reason: "constructor" }))).toBe("unknownReason");
    expect(backgroundGap(row({ background_actions: ["elements.find", "elements.read", "elements.set_value"] }))).toBeNull();
    expect(backgroundGap(row({ kind: "browser", background_reason: "not_implemented" }))).toBeNull();
    expect(backgroundGap(row({ state: "offline", background_reason: "not_implemented" }))).toBeNull();
  });
});

describe("what a computer is doing and what waits there", () => {
  const row = (extra: Record<string, unknown>) => toDeviceView({ kind: "desktop", id: "d1", name: "Box", state: "online", ...extra })!;

  it("keeps a pause or stop and only counts above zero", () => {
    const view = row({
      control_state: "paused",
      running_actions: 1,
      queued_actions: 2,
      pending_approvals: 3,
      pending_access_requests: 4,
    });
    expect(view.held).toBe("paused");
    expect(view.activity).toEqual({ running: 1, queued: 2, approvals: 3, accessRequests: 4 });
    expect(row({ control_state: "stopped" }).held).toBe("stopped");
  });

  it("claims nothing for a running computer, an older server or a value it cannot read", () => {
    for (const extra of [
      {},
      { control_state: "running" },
      { control_state: "constructor", running_actions: 0, queued_actions: -1, pending_approvals: 1.5, pending_access_requests: "2" },
    ]) {
      const view = row(extra);
      expect(view.held).toBeUndefined();
      expect(view.activity).toBeUndefined();
    }
  });
});
