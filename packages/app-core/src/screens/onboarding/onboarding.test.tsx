// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DEMO_USER } from "../../features/start/sample-data";
import { createTestRuntime, renderScreen, stubMatchMedia } from "../../features/start/test-runtime";
import { useSession } from "../../shell/session";
import OnboardingScreen from "./index";
import { checkWorkspaceName, createIdempotentCreator, readiness } from "./onboarding-logic";

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useSession.getState().setSession(null, null);
});

describe("onboarding logic", () => {
  it("normalises and bounds workspace names", () => {
    expect(checkWorkspaceName("  Nhà   Sách  ")).toEqual({ ok: true, name: "Nhà Sách" });
    expect(checkWorkspaceName("   ")).toEqual({ ok: false, reason: "empty" });
    expect(checkWorkspaceName("x".repeat(61))).toEqual({ ok: false, reason: "too-long" });
  });
  it("creates once per idempotency key", () => {
    const make = vi.fn((name: string, region: string, key: string) => ({ id: key, name, region }));
    const create = createIdempotentCreator(make);
    expect(create("A", "sg-1", "k1")).toBe(create("B", "jp-1", "k1"));
    expect(make).toHaveBeenCalledTimes(1);
  });
  it("counts readiness", () => {
    expect(
      readiness([
        { id: "workspace", done: true },
        { id: "apps", done: false },
      ]),
    ).toEqual({ ready: 1, total: 2 });
  });
});

describe("onboarding screen", () => {
  it("validates the name, then creates the workspace and opens Dewee", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useSession.getState().setSession(DEMO_USER, null);
    const { runtime } = createTestRuntime({ demo: true });
    const { router } = renderScreen(runtime, <OnboardingScreen />, "/onboarding");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    fireEvent.click(screen.getByText("Create workspace"));
    expect(screen.getByRole("alert").textContent).toBe("Enter a workspace name.");
    fireEvent.change(screen.getByLabelText("Workspace name"), { target: { value: "Công ty An Phát" } });
    fireEvent.click(screen.getByText("Create workspace"));
    expect(screen.getByText("Creating…")).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(screen.getByText("3 / 5 ready")).toBeTruthy();
    expect((screen.getByText("Connect").closest("button") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText("Open Dewee"));
    expect(useSession.getState().workspace?.name).toBe("Công ty An Phát");
    expect(router.state.location.pathname).toBe("/");
  });

  it("explains instead of rendering fixtures outside the demo runtime", () => {
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <OnboardingScreen />, "/onboarding");
    expect(screen.getByText("Sign-in for this app is not available on this server yet")).toBeTruthy();
    expect(screen.queryByText("Create workspace")).toBeNull();
  });
});
