import { type ClientMethod, type FixtureHandler, RpcError } from "@dewee/core";

/**
 * Demo RPC fixtures for the Computer Use screens. Loaded only by the demo entry
 * (`@dewee/app-core/demo`); UI-only samples live in `demo-samples.ts`.
 */
const HOUR = 3_600_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Demo device grant rows in the server's wire shape: both known kinds, a kind this
 * client does not know, and rows that break it (no state, too many agents, a site
 * that is not a host name), so the screen's boundary checks show in the demo too.
 */
export function demoGrantRows(now = Date.now()): Record<string, unknown>[] {
  const at = (ms: number) => new Date(now + ms).toISOString();
  return [
    {
      kind: "browser",
      id: "demo-grant-b1",
      device_id: "demo-dev-mac",
      agents: [{ id: "demo-agent-sales", name: "Sales Assistant" }],
      access: "control",
      sites: ["shop.example", "orders.example"],
      tab_only: true,
      scope_summary: "Control one tab on shop.example, orders.example",
      expires_at: at(HOUR / 4),
      state: "active",
    },
    {
      kind: "desktop",
      id: "demo-grant-d1",
      device_id: "demo-dev-mac",
      agent: { id: "demo-agent-ops", name: "Ops Agent" },
      mode: { access: "observe", presence: "background" },
      resource: "app:com.example.Ledger",
      actions: ["screen.capture", "windows.list"],
      session_id: "demo-cu-session-1",
      scope_summary: "Observe Ledger in the background",
      expires_at: at(HOUR),
      state: "active",
    },
    {
      kind: "browser",
      id: "demo-grant-b2",
      device_id: "demo-dev-win",
      agents: [
        { id: "demo-agent-sales", name: "Sales Assistant" },
        { id: "demo-agent-stock", name: "Stock Checker" },
      ],
      access: "read",
      sites: ["inventory.example"],
      tab_only: false,
      scope_summary: "Read inventory.example",
      expires_at: at(-3 * HOUR),
      state: "expired",
    },
    {
      kind: "desktop",
      id: "demo-grant-d2",
      device_id: "demo-dev-win",
      agent: { id: "demo-agent-ops", name: "Ops Agent" },
      mode: { access: "control", presence: "foreground" },
      resource: "desktop:demo-dev-win",
      actions: ["screen.capture", "pointer.click", "keyboard.type"],
      session_id: "demo-cu-session-2",
      scope_summary: "Control the desktop in the foreground",
      expires_at: at(-HOUR),
      state: "revoked",
    },
    {
      kind: "printer",
      id: "demo-grant-x1",
      device_id: "demo-dev-linux",
      scope_summary: "Print to the office printer",
      expires_at: at(24 * HOUR),
      state: "active",
    },
    { kind: "browser", id: "demo-grant-bad-state", device_id: "demo-dev-mac", agents: [], sites: [], tab_only: true },
    {
      kind: "browser",
      id: "demo-grant-bad-site",
      device_id: "demo-dev-mac",
      agents: [{ id: "demo-agent-sales", name: "Sales Assistant" }],
      access: "read",
      sites: ["https://shop.example/path"],
      tab_only: false,
      expires_at: at(HOUR),
      state: "active",
    },
  ];
}

/**
 * Stateful demo handlers for the grants read and revoke. Revoke needs an idempotency key
 * and answers a repeated key with the first answer, as the server is meant to, so a
 * Try again with the same key never revokes twice.
 */
export function createGrantHandlers(rows: Record<string, unknown>[] = demoGrantRows()): Partial<Record<ClientMethod, FixtureHandler>> {
  const answers = new Map<string, unknown>();
  return {
    "devices.grants.list": () => ({ grants: rows.map((r) => ({ ...r })) }),
    "devices.grants.revoke": (params) => {
      const p = isRecord(params) ? params : {};
      const key = typeof p.idempotencyKey === "string" ? p.idempotencyKey : "";
      if (!key) throw new RpcError({ code: "INVALID_REQUEST", message: "Idempotency-Key is required" });
      if (answers.has(key)) return answers.get(key);
      const row = rows.find((r) => r.id === p.grantId);
      if (!row) throw new RpcError({ code: "NOT_FOUND", message: "No such grant" });
      if (row.state === "active") row.state = "revoked";
      const answer = { grant: { ...row } };
      answers.set(key, answer);
      return answer;
    },
  };
}

/** Demo devices, in this client's own row shape (it also names facts the server does not state). */
export function demoDeviceRows(): Record<string, unknown>[] {
  return [
    {
      id: "demo-dev-mac",
      name: "Duy’s MacBook",
      os: "macos",
      osLabel: "macOS 15",
      online: true,
      brokerVersion: "0.3",
      permissions: ["screen", "accessibility"],
      capabilities: { desktopControl: true },
      activeGrants: 1,
    },
    {
      id: "demo-dev-win",
      name: "Máy kho Thủ Đức",
      os: "windows",
      osLabel: "Windows 11",
      online: false,
      lastSeenAt: new Date(Date.now() - 2 * HOUR).toISOString(),
      permissions: [],
      capabilities: { desktopControl: true },
      activeGrants: 0,
    },
    {
      id: "demo-dev-linux",
      name: "Laptop kế toán",
      os: "linux",
      osLabel: "Ubuntu 24.04 GNOME",
      online: true,
      permissions: [],
      capabilities: { desktopControl: false },
      activeGrants: 0,
    },
  ];
}

/**
 * Stateful demo handlers for the device list and a device's revoke, under the same key rule as
 * the grants'. A revoked device leaves the list and its active grants end with it.
 */
export function createDeviceHandlers(
  devices: Record<string, unknown>[] = demoDeviceRows(),
  grants: Record<string, unknown>[] = demoGrantRows(),
): Partial<Record<ClientMethod, FixtureHandler>> {
  const answers = new Map<string, unknown>();
  const revoked = new Set<unknown>();
  return {
    ...createGrantHandlers(grants),
    "browser.device.list": () => ({ devices: devices.filter((d) => !revoked.has(d.id)).map((d) => ({ ...d })) }),
    "devices.revoke": (params) => {
      const p = isRecord(params) ? params : {};
      const key = typeof p.idempotencyKey === "string" ? p.idempotencyKey : "";
      if (!key) throw new RpcError({ code: "INVALID_REQUEST", message: "Idempotency-Key is required" });
      if (answers.has(key)) return answers.get(key);
      const row = devices.find((d) => d.id === p.deviceId);
      if (!row) throw new RpcError({ code: "NOT_FOUND", message: "No such device" });
      revoked.add(row.id);
      for (const g of grants) if (g.device_id === row.id && g.state === "active") g.state = "revoked";
      const answer = { device: { ...row, state: "revoked" } };
      answers.set(key, answer);
      return answer;
    },
  };
}

export const demoHandlers: Partial<Record<ClientMethod, FixtureHandler>> = createDeviceHandlers();
