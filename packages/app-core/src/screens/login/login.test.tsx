// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestRuntime, renderScreen, stubMatchMedia } from "../../features/start/test-runtime";
import { useSession } from "../../shell/session";
import LoginScreen from "./index";

beforeAll(async () => {
  stubMatchMedia();
  // Warm the lazily imported demo adapter so fake timers drive the whole flow.
  await import("../../features/start/demo-sign-in");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useSession.getState().setSession(null, null);
});

describe("login without a sign-in implementation", () => {
  it("explains that sign-in is unavailable and never fakes a session", () => {
    const { runtime, opened } = createTestRuntime({ demo: false });
    const { router } = renderScreen(runtime, <LoginScreen />, "/login");
    expect(screen.getByText("Sign-in for this app is not available on this server yet")).toBeTruthy();
    fireEvent.click(screen.getByText("Continue with Dewee"));
    expect(useSession.getState().user).toBeNull();
    expect(router.state.location.pathname).toBe("/login");
    expect(opened).toEqual([]);
    expect(screen.getByText("No accounts yet. Accounts you sign in to appear here.")).toBeTruthy();
  });

  it("offers one next action that opens only the validated server origin", () => {
    const { runtime, opened } = createTestRuntime({ demo: false });
    renderScreen(runtime, <LoginScreen />, "/login");
    fireEvent.click(screen.getByLabelText(/Self-hosted/));
    fireEvent.change(screen.getByLabelText(/Server address/), { target: { value: "dewee.acme.example/sso?next=x" } });
    fireEvent.click(screen.getByText("Open dewee.acme.example in your browser"));
    expect(opened).toEqual(["https://dewee.acme.example"]);
  });
});

describe("login in the demo runtime", () => {
  it("rejects a non-https address before contacting anything", async () => {
    const { runtime } = createTestRuntime({ demo: true });
    renderScreen(runtime, <LoginScreen />, "/login");
    fireEvent.change(screen.getByLabelText(/Server address/), { target: { value: "http://dewee.acme.example" } });
    fireEvent.click(screen.getByText("Check"));
    expect((await screen.findByRole("alert")).textContent).toContain("https://");
  });

  it("waits for the browser with an expiry and can be cancelled without saving", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { runtime, opened } = createTestRuntime({ demo: true });
    renderScreen(runtime, <LoginScreen />, "/login");
    fireEvent.click(screen.getByText("Continue with company SSO"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(screen.getByText("Waiting for browser")).toBeTruthy();
    expect(screen.getByText(/Link expires in [45]:\d\d\. Nothing is saved/)).toBeTruthy();
    fireEvent.click(screen.getByText("Cancel"));
    expect(screen.getByText("Sign-in cancelled. Nothing was saved.")).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(useSession.getState().user).toBeNull();
    expect(opened).toEqual([]);
  });

  it("completes the simulated handoff and lands on Home", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { runtime } = createTestRuntime({ demo: true });
    const { router } = renderScreen(runtime, <LoginScreen />, "/login");
    fireEvent.click(screen.getByText("Continue with company SSO"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000);
    });
    expect(useSession.getState().user?.name).toBe("Duy");
    expect(router.state.location.pathname).toBe("/");
  });
});
