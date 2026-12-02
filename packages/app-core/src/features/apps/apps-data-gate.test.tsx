// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import AppStoreScreen from "../../screens/app-store";
import type { AppsData } from "./types";

/** How the next reads of the sample catalog go: fail, wait for `release`, or load. */
const plan = vi.hoisted(() => ({ fail: 0, hold: false, release: () => {} }));

vi.mock("./demo", async () => {
  const real = await vi.importActual<typeof import("./demo")>("./demo");
  return {
    ...real,
    // The loader reads this export once per fetch, so each read follows the plan.
    get demoAppsData(): AppsData | Promise<AppsData> {
      if (plan.fail > 0) {
        plan.fail -= 1;
        throw new Error("offline");
      }
      if (plan.hold) {
        plan.hold = false;
        return new Promise((resolve) => {
          plan.release = () => resolve(real.demoAppsData);
        });
      }
      return real.demoAppsData;
    },
  };
});

function show() {
  const runtime: Runtime = {
    platform: "web",
    demo: true,
    transport: createFixtureTransport({}),
    capabilities: createCapabilities(DEMO_CAPABILITIES),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  render(
    <RuntimeProvider runtime={runtime}>
      <MemoryRouter initialEntries={["/apps"]}>
        <AppStoreScreen />
      </MemoryRouter>
    </RuntimeProvider>,
  );
}

afterEach(cleanup);

describe("mini-app catalog that fails to load", () => {
  it("keeps the notice and its Try again in place, busy, until the retry answers", async () => {
    // The query retries once before it reports the error.
    plan.fail = 2;
    show();
    expect(await screen.findByText("Couldn't load the mini-app catalog", undefined, { timeout: 4000 })).toBeTruthy();
    plan.hold = true;
    const retry = screen.getByRole("button", { name: "Try again" });
    fireEvent.click(retry);
    await vi.waitFor(() => expect(plan.hold).toBe(false));
    expect(retry.isConnected).toBe(true);
    expect(retry.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("Couldn't load the mini-app catalog")).toBeTruthy();
    act(() => plan.release());
    expect(await screen.findByText("Kho hàng")).toBeTruthy();
    expect(screen.queryByText("Couldn't load the mini-app catalog")).toBeNull();
  });
});
