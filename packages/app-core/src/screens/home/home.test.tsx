// @vitest-environment jsdom
import { createServerCapabilities, createSignedOutTransport } from "@dewee/core";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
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
  TEST_WORKSPACE,
} from "../../features/start/test-runtime.test-utils";
import { useSession } from "../../shell/session";
import { dayPart, formatDuration } from "./home-format";
import HomeScreen from "./index";

beforeAll(stubMatchMedia);
afterEach(async () => {
  cleanup();
  useSession.getState().setSession(null, null);
  await restoreDemoSession();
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
  it("sends a user to sign in when this build has no sign-in adapter", () => {
    const { runtime } = createTestRuntime({ demo: false });
    const { router } = renderScreen(runtime, <HomeScreen />, "/");
    expect(router.state.location.pathname).toBe("/login");
  });

  it("follows the adapter session, not the transport state", () => {
    const { runtime } = createTestRuntime({ demo: false });
    runtime.transport = createSignedOutTransport("desktop");
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const { router } = renderScreen(runtime, <HomeScreen />, "/", { adapter: fake.adapter });
    expect(screen.getByText("Your Home summary isn't available in this version of the app yet")).toBeTruthy();
    expect(screen.queryByText("DEMO DATA")).toBeNull();
    expect(useSession.getState().user?.name).toBe("Lan");
    act(() => fake.setSession({ status: "signed-out" }));
    expect(router.state.location.pathname).toBe("/login");
  });

  describe("by the server's work read", () => {
    function liveHome(work: string) {
      const { runtime } = createTestRuntime({ demo: false });
      let answer: (v: unknown) => void = () => {};
      let fail: (e: unknown) => void = () => {};
      const caps = createServerCapabilities({
        scope: () => "u1|w1",
        read: () =>
          new Promise((resolve, reject) => {
            answer = resolve;
            fail = reject;
          }),
      });
      caps.sync();
      runtime.capabilities = caps;
      const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
      const view = renderScreen(runtime, <HomeScreen />, "/", { adapter: fake.adapter });
      return {
        ...view,
        answer: () => act(async () => answer({ features: { chat: { state: "on" }, work: { state: work } } })),
        fail: () => act(async () => fail(new Error("offline"))),
      };
    }
    const VERSION = "Your Home summary isn't available in this version of the app yet";
    const SCOPE = "This sign-in doesn't include approvals and tasks";

    it("explains a sign-in without the work scope and signs in again back to Home", async () => {
      const { router, answer } = liveHome("scope_required");
      // Nothing about the app version shows while the read is in flight.
      expect(screen.queryByText(VERSION)).toBeNull();
      await answer();
      expect(await screen.findByText(SCOPE)).toBeTruthy();
      expect(screen.queryByText(VERSION)).toBeNull();
      // A fresh sign-in may still lack the scope, so the copy hedges rather than promising a fix.
      expect(screen.getByText(/If this message stays, this version of Dewee can't show approvals and tasks yet/)).toBeTruthy();
      expect(screen.queryByText(/nothing is lost/)).toBeNull();
      const links = screen.getAllByRole("link", { name: "Sign in again" });
      expect(links).toHaveLength(1);
      fireEvent.click(links[0]!);
      expect(router.state.location.pathname).toBe("/login");
      expect(router.state.location.state).toEqual({ from: "/" });
    });

    it.each([
      ["off", "Approvals and tasks are turned off on this server"],
      ["forbidden", "Your role doesn't include approvals and tasks"],
    ])("names the real cause, not the app version, when work is %s", async (state, title) => {
      const { answer } = liveHome(state);
      await answer();
      expect(await screen.findByText(title)).toBeTruthy();
      expect(screen.queryByText(VERSION)).toBeNull();
      expect(screen.queryByRole("link", { name: "Sign in again" })).toBeNull();
      expect(screen.getByRole("link", { name: "Open Chat" })).toBeTruthy();
    });

    it("offers to check again, not the app-version notice, when the read fails", async () => {
      const { fail } = liveHome("on");
      await fail();
      expect(await screen.findByText("Couldn't check what this server offers")).toBeTruthy();
      expect(screen.queryByText(VERSION)).toBeNull();
      expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    });

    it("says only that approvals and tasks are missing when the rest of Home is live", async () => {
      const { answer } = liveHome("unsupported");
      await answer();
      expect(await screen.findByText("Approvals and tasks aren't available here yet")).toBeTruthy();
      expect(screen.getByRole("region", { name: "Recent conversations" })).toBeTruthy();
      expect(screen.queryByText(VERSION)).toBeNull();
      expect(screen.queryByText(SCOPE)).toBeNull();
      expect(screen.queryByRole("link", { name: "Sign in again" })).toBeNull();
    });

    it("shows no notice at all when work is on", async () => {
      const { answer } = liveHome("on");
      await answer();
      expect(await screen.findByRole("region", { name: "Needs you" })).toBeTruthy();
      expect(screen.queryByText(VERSION)).toBeNull();
      expect(screen.queryByText(SCOPE)).toBeNull();
    });
  });

  it("renders labelled sample cards in the demo runtime", async () => {
    useSession.getState().setSession(TEST_USER, TEST_WORKSPACE);
    const { runtime } = createTestRuntime({ demo: true });
    renderScreen(runtime, <HomeScreen />, "/");
    expect(await screen.findByText("4 things wait for you.", {}, { timeout: 2000 })).toBeTruthy();
    expect(screen.getAllByText("DEMO DATA").length).toBeGreaterThanOrEqual(3);
    expect(screen.getByText("Needs you")).toBeTruthy();
  });

  it("keeps a failed card's Try again in place, busy, until the retry answers", async () => {
    const demo = await startDemo();
    const real = demo.home.bind(demo);
    let release: () => void = () => {};
    const home = vi
      .spyOn(demo, "home")
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve(real());
          }),
      );
    try {
      useSession.getState().setSession(TEST_USER, TEST_WORKSPACE);
      const { runtime } = createTestRuntime({ demo: true });
      renderScreen(runtime, <HomeScreen />, "/");
      // The query retries once before it reports the error.
      const [retry] = await screen.findAllByRole("button", { name: "Try again" }, { timeout: 4000 });
      fireEvent.click(retry!);
      await waitFor(() => expect(home).toHaveBeenCalledTimes(3));
      expect(retry!.isConnected).toBe(true);
      expect(retry!.getAttribute("aria-disabled")).toBe("true");
      expect(screen.getAllByText("This card couldn't load.").length).toBeGreaterThan(0);
      act(() => release());
      expect(await screen.findByText("4 things wait for you.")).toBeTruthy();
      expect(screen.queryByText("This card couldn't load.")).toBeNull();
    } finally {
      home.mockRestore();
    }
  });

  it("sends an ended demo session back to sign in", async () => {
    const { signIn } = await startDemo();
    await signIn.signOut("acc-cloud", new AbortController().signal);
    const { runtime } = createTestRuntime({ demo: true });
    const { router } = renderScreen(runtime, <HomeScreen />, "/");
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
  });
});
