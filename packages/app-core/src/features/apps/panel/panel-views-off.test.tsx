// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, memoryStorage } from "@dewee/core";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Platform, type Runtime, RuntimeProvider } from "../../../runtime";
import { type DockApp, useDock } from "../../../shell/mini-app-dock";
import { MiniAppPanel } from "../../conversation/mini-app-panel";
import { AppFrame } from "./app-frame";
import { loadDemoView } from "./demo-view-loader";

// Pass-through spies: each does what the real one does, and records whether it was reached.
vi.mock("./demo-view-loader", async () => {
  const real = await vi.importActual<typeof import("./demo-view-loader")>("./demo-view-loader");
  return { loadDemoView: vi.fn(real.loadDemoView) };
});
vi.mock("./app-frame", async () => {
  const real = await vi.importActual<typeof import("./app-frame")>("./app-frame");
  return { ...real, AppFrame: vi.fn(real.AppFrame) };
});

const LICH: DockApp = { id: "lich", name: "Lịch", mono: "LỊCH", trust: "official", href: "/apps/lich" };

/** `appViewOrigin` undefined leaves it unset, as a host that serves no view proxy does. */
function show(platform: Platform, appViewOrigin: string | undefined) {
  useDock.getState().setApps([LICH]);
  const transport = createFixtureTransport({});
  const runtime: Runtime = {
    platform,
    demo: true,
    appViewOrigin,
    transport,
    capabilities: createCapabilities(DEMO_CAPABILITIES),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: vi.fn(),
  };
  render(
    <RuntimeProvider runtime={runtime}>
      <MemoryRouter>
        <MiniAppPanel appId={LICH.id} onClose={vi.fn()} variant="panel" />
      </MemoryRouter>
    </RuntimeProvider>,
  );
}

/** Lets any read the panel started run, so a load it should never start would have begun. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));

beforeEach(() => {
  vi.mocked(loadDemoView).mockClear();
  vi.mocked(AppFrame).mockClear();
});

afterEach(() => {
  cleanup();
  useDock.getState().setApps([]);
});

describe("mini-app panel without a sandbox origin", () => {
  it.each([
    ["web", "web", undefined],
    ["desktop", "desktop", undefined],
    ["web, the app's own origin as the sandbox", "web", window.location.origin],
    ["desktop, the app's own origin as the sandbox", "desktop", window.location.origin],
  ] as const)("never loads the view or reaches its frame (%s)", async (_, platform, appViewOrigin) => {
    show(platform, appViewOrigin);
    expect(await screen.findByText("Mini-app panels are off here")).toBeTruthy();
    await settle();
    expect(loadDemoView).not.toHaveBeenCalled();
    expect(AppFrame).not.toHaveBeenCalled();
    expect(document.querySelector("iframe")).toBeNull();
  });

  it.each(["web", "desktop"] as const)("loads the view and reaches its frame once a sandbox origin is set (%s)", async (platform) => {
    // The control for the test above: the same spies do see a load and a frame.
    show(platform, "http://127.0.0.1:5174");
    expect(await screen.findByTitle("Lịch mini-app")).toBeTruthy();
    expect(loadDemoView).toHaveBeenCalled();
    expect(AppFrame).toHaveBeenCalled();
  });
});
