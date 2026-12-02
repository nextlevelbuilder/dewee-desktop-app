// @vitest-environment jsdom
import type { QueryClient } from "@tanstack/react-query";
import { act, cleanup, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDock } from "../../../shell/mini-app-dock";
import { AppFrame } from "./app-frame";
import { loadDemoView } from "./demo-view-loader";
import { showPanel, VIEW_ORIGIN } from "./panel-test-harness";

// Pass-through spies: each does what the real one does, and records whether it was reached.
vi.mock("./demo-view-loader", async () => {
  const real = await vi.importActual<typeof import("./demo-view-loader")>("./demo-view-loader");
  return { loadDemoView: vi.fn(real.loadDemoView) };
});
vi.mock("./app-frame", async () => {
  const real = await vi.importActual<typeof import("./app-frame")>("./app-frame");
  return { ...real, AppFrame: vi.fn(real.AppFrame) };
});

/**
 * Waits until nothing more can reach a frame: every read the panel started has finished,
 * and the sample view module (the only content a frame here could show) has loaded, so
 * anything waiting on it has run. Then React applies what those left behind.
 */
async function settled(client: QueryClient) {
  await vi.waitFor(() => expect(client.isFetching()).toBe(0));
  // query-core tells its observers on a setTimeout(0) once a read settles; this later tick
  // lets the panel render that result before anything is checked.
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  await import("./demo-view");
  await act(async () => {});
}

beforeEach(() => {
  vi.mocked(loadDemoView).mockClear();
  vi.mocked(AppFrame).mockClear();
});

afterEach(() => {
  cleanup();
  useDock.getState().setApps([]);
});

describe("mini-app panel without a sandbox origin", () => {
  // Nothing on this path reads `runtime.platform`: whether views open is the host's data
  // (`appViewOrigin`), so the desktop rows pin that the platform makes no difference. How
  // each host supplies the origin is tested where it does: the web app reads it from
  // `/bff/session` (apps/web/src/bff/bff-web.test.ts, apps/web-worker/src/handler.test.ts);
  // the desktop app supplies none yet.
  it.each([
    ["web", "web", null],
    ["desktop", "desktop", null],
    ["web, the app's own origin as the sandbox", "web", window.location.origin],
    ["desktop, the app's own origin as the sandbox", "desktop", window.location.origin],
  ] as const)("never loads the view or reaches its frame (%s)", async (_, platform, appViewOrigin) => {
    const { client } = showPanel({ platform, appViewOrigin });
    expect(await screen.findByText("Mini-app panels are off here")).toBeTruthy();
    await settled(client());
    expect(loadDemoView).not.toHaveBeenCalled();
    expect(AppFrame).not.toHaveBeenCalled();
    expect(document.querySelector("iframe")).toBeNull();
    expect(screen.getByText("Mini-app panels are off here")).toBeTruthy();
  });

  it.each(["web", "desktop"] as const)("loads the view and reaches its frame once a sandbox origin is set (%s)", async (platform) => {
    // The control for the test above: the same spies do see a load and a frame.
    showPanel({ platform, appViewOrigin: VIEW_ORIGIN });
    expect(await screen.findByTitle("Lịch mini-app")).toBeTruthy();
    expect(loadDemoView).toHaveBeenCalled();
    expect(AppFrame).toHaveBeenCalled();
  });
});
