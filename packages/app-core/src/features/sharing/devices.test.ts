import { describe, expect, it } from "vitest";
import { demoHandlers } from "./demo";
import { deviceStatus, shouldLoadDevices, toDeviceList, toDeviceView } from "./devices";

describe("device payload mapping", () => {
  it("maps a complete row", () => {
    expect(
      toDeviceView({
        id: "d1",
        name: "Front desk",
        os: "Windows",
        osVersion: "Windows 11",
        status: "online",
        brokerVersion: "0.3",
        permissions: ["screen", 4, ""],
        grants: [{}, {}],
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
      activeGrants: 2,
    });
  });

  it("drops malformed rows and omits missing facts", () => {
    expect(toDeviceView(null)).toBeNull();
    expect(toDeviceView({ id: "x" })).toBeNull();
    expect(toDeviceView({ id: " ", name: "n" })).toBeNull();
    const minimal = toDeviceView({ id: "x", label: "Kiosk", lastSeen: "not a date", activeGrants: -3 });
    expect(minimal).toMatchObject({ name: "Kiosk", os: "other", online: false, permissions: [], activeGrants: 0 });
    expect(minimal?.lastSeenAt).toBeUndefined();
    expect(minimal?.brokerVersion).toBeUndefined();
  });

  it("accepts a wrapped or bare list and ignores other shapes", () => {
    expect(toDeviceList({ devices: [{ id: "a", name: "A" }, 1] })).toHaveLength(1);
    expect(toDeviceList([{ id: "a", name: "A" }])).toHaveLength(1);
    expect(toDeviceList("nope")).toEqual([]);
    expect(toDeviceList({ devices: "nope" })).toEqual([]);
  });

  it("maps every demo fixture row", async () => {
    const payload = await demoHandlers["browser.device.list"]!(undefined, () => {});
    expect(toDeviceList(payload).map((d) => deviceStatus(d).kind)).toEqual(["grants", "offline", "limited"]);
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
});

describe("device data source", () => {
  it("reads only when live or in a demo runtime", () => {
    expect(shouldLoadDevices("live", false)).toBe(true);
    expect(shouldLoadDevices("dark", true)).toBe(true);
    expect(shouldLoadDevices("dark", false)).toBe(false);
    expect(shouldLoadDevices("gated", false)).toBe(false);
  });
});
