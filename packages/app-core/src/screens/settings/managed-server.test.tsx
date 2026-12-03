// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ManagedServer } from "../../features/start/managed-server";
import { createTestRuntime, renderScreen, stubMatchMedia } from "../../features/start/test-runtime.test-utils";
import SettingsScreen from "./index";
import { settingsMessages } from "./messages";

beforeAll(stubMatchMedia);
afterEach(cleanup);

const CORP = { origin: "https://chat.corp.example", host: "chat.corp.example", cloud: false };
const FACTS = { restoreSkipped: null, excludedAccounts: [], log: null, pinNotEnforced: false };

function renderSettings(managedServer?: ManagedServer, locale: "en" | "vi" = "en") {
  const { runtime } = createTestRuntime({ demo: false, locale });
  if (managedServer) runtime.managedServer = managedServer;
  renderScreen(runtime, <SettingsScreen version="1.2.3" />, "/settings");
}

describe("the organization's server in Settings", () => {
  it("names a locked server as set by the organization", () => {
    renderSettings({ state: "set", server: CORP, locked: true, ...FACTS });
    expect(screen.getByText("Server · chat.corp.example")).toBeTruthy();
    expect(screen.getByText("Set by your organization")).toBeTruthy();
    expect(screen.getByText("This computer only uses this server.")).toBeTruthy();
  });

  it("says when the organization's pin is not enforced by this version, in English and Vietnamese", () => {
    renderSettings({ state: "set", server: CORP, locked: true, ...FACTS });
    expect(screen.queryByText(settingsMessages.en.managedPinNotEnforced)).toBeNull();
    cleanup();
    renderSettings({ state: "set", server: CORP, locked: true, ...FACTS, pinNotEnforced: true });
    expect(screen.getByText(settingsMessages.en.managedPinNotEnforced)).toBeTruthy();
    cleanup();
    renderSettings({ state: "set", server: CORP, locked: false, ...FACTS, pinNotEnforced: true }, "vi");
    expect(screen.getByText(settingsMessages.vi.managedPinNotEnforced)).toBeTruthy();
  });

  it("says a preselected server can be changed", () => {
    renderSettings({ state: "set", server: CORP, locked: false, ...FACTS });
    expect(screen.getByText("Preselected at sign-in. You can choose another server.")).toBeTruthy();
  });

  it("says when the organization's settings cannot be used", () => {
    renderSettings({ state: "invalid", source: "/etc/dewee/desktop-policy.json", problems: ["x"], ...FACTS }, "vi");
    expect(screen.getByText(settingsMessages.vi.managedInvalid)).toBeTruthy();
    expect(screen.getByText(settingsMessages.vi.managedBy)).toBeTruthy();
  });

  it("shows nothing without a policy", () => {
    renderSettings();
    expect(screen.queryByText("Set by your organization")).toBeNull();
    cleanup();
    renderSettings({ state: "absent", ...FACTS });
    expect(screen.queryByText("Set by your organization")).toBeNull();
  });
});
