// @vitest-environment jsdom
import { createSignedOutTransport } from "@dewee/core";
import { cleanup, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { DEMO_USER, DEMO_WORKSPACE } from "../../features/start/sample-data";
import { createTestRuntime, renderScreen, stubMatchMedia } from "../../features/start/test-runtime";
import { useSession } from "../../shell/session";
import { dayPart, formatDuration } from "./home-format";
import HomeScreen from "./index";

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  useSession.getState().setSession(null, null);
});

describe("home formatting", () => {
  it("picks the part of the day", () => {
    expect(dayPart(4)).toBe("evening");
    expect(dayPart(5)).toBe("morning");
    expect(dayPart(12)).toBe("afternoon");
    expect(dayPart(18)).toBe("evening");
  });
  it("formats durations per locale", () => {
    expect(formatDuration(130, "en")).toBe("2 h 10 m");
    expect(formatDuration(120, "vi")).toBe("2 giờ");
    expect(formatDuration(45, "vi")).toBe("45 phút");
  });
});

describe("home screen", () => {
  it("sends a signed-out user to sign in", () => {
    const { runtime } = createTestRuntime({ demo: false });
    runtime.transport = createSignedOutTransport("desktop");
    const { router } = renderScreen(runtime, <HomeScreen />, "/");
    expect(router.state.location.pathname).toBe("/login");
  });

  it("explains a missing summary on a connected server without fixtures", () => {
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <HomeScreen />, "/");
    expect(screen.getByText("Your Home summary isn't available on this server yet")).toBeTruthy();
    expect(screen.queryByText("DEMO DATA")).toBeNull();
  });

  it("renders labelled sample cards in the demo runtime", async () => {
    useSession.getState().setSession(DEMO_USER, DEMO_WORKSPACE);
    const { runtime } = createTestRuntime({ demo: true });
    renderScreen(runtime, <HomeScreen />, "/");
    expect(await screen.findByText("4 things wait for you.", {}, { timeout: 2000 })).toBeTruthy();
    expect(screen.getAllByText("DEMO DATA").length).toBeGreaterThanOrEqual(3);
    expect(screen.getByText("Needs you")).toBeTruthy();
  });

  it("sends an ended demo session back to sign in", () => {
    const { runtime } = createTestRuntime({ demo: true });
    const { router } = renderScreen(runtime, <HomeScreen />, "/");
    expect(router.state.location.pathname).toBe("/login");
  });
});
