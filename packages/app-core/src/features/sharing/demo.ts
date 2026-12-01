import type { ClientMethod, FixtureHandler } from "@dewee/core";

/**
 * Demo RPC fixtures for the Computer Use screens. Loaded only by the demo entry
 * (`@dewee/app-core/demo`); UI-only samples live in `demo-samples.ts`.
 */
const HOUR = 3_600_000;

export const demoHandlers: Partial<Record<ClientMethod, FixtureHandler>> = {
  "browser.device.list": () => ({
    devices: [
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
    ],
  }),
};
