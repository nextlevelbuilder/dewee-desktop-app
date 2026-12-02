// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startDemo } from "../../features/start/demo-registry";
import {
  createFakeAdapter,
  createTestRuntime,
  renderScreen,
  restoreDemoSession,
  stubMatchMedia,
  TEST_ACCOUNT,
  TEST_USER,
} from "../../features/start/test-runtime.test-utils";
import { useSession } from "../../shell/session";
import OnboardingScreen from "./index";
import { checkWorkspaceName, readiness } from "./onboarding-logic";

beforeAll(stubMatchMedia);
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  useSession.getState().setSession(null, null);
  await restoreDemoSession();
});

describe("onboarding logic", () => {
  it("normalises and bounds workspace names", () => {
    expect(checkWorkspaceName("  Nhà   Sách  ")).toEqual({ ok: true, name: "Nhà Sách" });
    expect(checkWorkspaceName("   ")).toEqual({ ok: false, reason: "empty" });
    expect(checkWorkspaceName("x".repeat(61))).toEqual({ ok: false, reason: "too-long" });
  });
  it("creates once per idempotency key", async () => {
    const demo = await startDemo();
    const signal = new AbortController().signal;
    const [a, b] = await Promise.all([
      demo.createWorkspace({ name: "A", region: "sg-1", key: "k1" }, signal),
      demo.createWorkspace({ name: "B", region: "jp-1", key: "k1" }, signal),
    ]);
    expect(b).toBe(a);
    expect(a.name).toBe("A");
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
    useSession.getState().setSession(TEST_USER, null);
    const { runtime } = createTestRuntime({ demo: true });
    const { router } = renderScreen(runtime, <OnboardingScreen />, "/onboarding");
    // The Concierge card is a lazily imported module, so it loads in real time rather than
    // on the fake clock, and slowly when other test files compete for the module loader.
    // Wait for that import itself (not a time limit), then for the workspace options.
    await act(async () => {
      await import("./concierge-card");
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(screen.getByText("0 / 5 ready")).toBeTruthy();
    fireEvent.click(screen.getByText("Create workspace"));
    expect(screen.getByRole("alert").textContent).toBe("Enter a workspace name.");
    fireEvent.change(screen.getByLabelText("Workspace name"), { target: { value: "Công ty An Phát" } });
    fireEvent.click(screen.getByText("Create workspace"));
    expect(screen.getByText("Creating…")).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(screen.getByText("3 / 5 ready")).toBeTruthy();
    const connect = screen.getByText("Connect").closest("button") as HTMLButtonElement;
    expect(connect.disabled).toBe(false);
    expect(connect.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(connect.getAttribute("aria-describedby") ?? "")?.textContent).toContain(
      "Available when your server supports secure channel connection.",
    );
    fireEvent.click(screen.getByText("Open Dewee"));
    expect(useSession.getState().workspace?.name).toBe("Công ty An Phát");
    expect(router.state.location.pathname).toBe("/");
  });

  it("explains instead of rendering fixtures outside the demo runtime", () => {
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <OnboardingScreen />, "/onboarding");
    expect(screen.getByText("Sign-in isn't available in this version of the app yet")).toBeTruthy();
    expect(screen.queryByText("Create workspace")).toBeNull();
  });

  it("does not blame sign-in when the host can sign in but setup has no client path", () => {
    const { adapter } = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <OnboardingScreen />, "/onboarding", { adapter });
    expect(screen.getByText("Workspace setup isn't available in this version of the app yet")).toBeTruthy();
    expect(screen.queryByText(/Sign-in isn't available/)).toBeNull();
    expect(screen.queryByText("Create workspace")).toBeNull();
    expect(screen.queryByText(/Setup Concierge finishes the rest/)).toBeNull();
  });

  it("names the chosen region, not its id, once the workspace exists", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useSession.getState().setSession(TEST_USER, null);
    const { runtime } = createTestRuntime({ demo: true });
    renderScreen(runtime, <OnboardingScreen />, "/onboarding");
    fireEvent.change(await screen.findByLabelText("Workspace name"), { target: { value: "Công ty Hạ Long" } });
    fireEvent.click(screen.getByText("Create workspace"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(screen.getByText("Công ty Hạ Long · Singapore (sg-1)")).toBeTruthy();
  });

  it("keeps the workspace options' Try again in place, busy, until the retry answers", async () => {
    const demo = await startDemo();
    const real = demo.workspaceOptions.bind(demo);
    let release: () => void = () => {};
    const options = vi
      .spyOn(demo, "workspaceOptions")
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve(real());
          }),
      );
    try {
      useSession.getState().setSession(TEST_USER, null);
      const { runtime } = createTestRuntime({ demo: true });
      renderScreen(runtime, <OnboardingScreen />, "/onboarding");
      // The query retries once before it reports the error.
      const retry = await screen.findByRole("button", { name: "Try again" }, { timeout: 4000 });
      fireEvent.click(retry);
      await vi.waitFor(() => expect(options).toHaveBeenCalledTimes(3));
      expect(retry.isConnected).toBe(true);
      expect(retry.getAttribute("aria-disabled")).toBe("true");
      expect(screen.getByText("This card couldn't load.")).toBeTruthy();
      act(() => release());
      expect(await screen.findByLabelText("Workspace name")).toBeTruthy();
      expect(screen.queryByText("This card couldn't load.")).toBeNull();
    } finally {
      options.mockRestore();
    }
  });

  it("keeps the create action reachable but off, with its reason, before sign-in", async () => {
    const { signIn } = await startDemo();
    await signIn.signOut("acc-cloud", new AbortController().signal);
    const { runtime } = createTestRuntime({ demo: true });
    renderScreen(runtime, <OnboardingScreen />, "/onboarding");
    await screen.findByLabelText("Workspace name");
    const create = screen.getByText("Create workspace").closest("button") as HTMLButtonElement;
    expect(create.disabled).toBe(false);
    expect(create.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(create.getAttribute("aria-describedby") ?? "")?.textContent).toBe("Sign in first");
    fireEvent.click(create);
    expect(screen.queryByText("Creating…")).toBeNull();
  });
});
