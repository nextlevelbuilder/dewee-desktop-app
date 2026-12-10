// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startDemo } from "../features/start/demo-registry";
import { createTestRuntime, renderScreen, restoreDemoSession, stubMatchMedia } from "../features/start/test-runtime.test-utils";
import LoginScreen from "../screens/login";
import { AppShell } from "../shell/app-shell";
import { useSession } from "../shell/session";
import { createDemoParts, seedDemoShell } from "./index";

const signal = () => new AbortController().signal;

/**
 * The simulated sign-out and switch take 300 to 400 ms; the default one second wait
 * is too tight when the machine is busy. Waits still return as soon as the state holds.
 */
const SETTLE = { timeout: 10_000 };
const TEST_TIMEOUT = 30_000;

/** The demo shell at Home, with the real Login screen at /login. */
function renderDemoShell() {
  const { runtime } = createTestRuntime({ demo: true });
  return renderScreen(
    runtime,
    <AppShell>
      <main />
    </AppShell>,
    "/",
    { routes: [{ path: "/login", element: <LoginScreen /> }] },
  );
}

const dockApps = () =>
  within(screen.getByRole("navigation", { name: "Mini-apps" }))
    .getAllByRole("link")
    .map((link) => link.getAttribute("aria-label"))
    .filter((name) => name !== "Add mini-app");
/**
 * The count on the rail's Inbox item, the first of the shell's two app navigations. Its
 * accessible name carries the count ("Inbox, 4 unread"), so match the start only.
 */
const inboxBadge = () => screen.getAllByRole("link", { name: /^Inbox\b/ })[0]?.textContent;

/** Render, then let the simulated sign-in adapter load so the session observer follows it. */
async function renderReady() {
  const view = renderDemoShell();
  const demo = await act(() => startDemo());
  return { ...view, signIn: demo.signIn };
}

beforeAll(() => {
  stubMatchMedia();
  createDemoParts();
});

beforeEach(async () => {
  // Start every test as the demo runtime boots: the sample account with its shell.
  await restoreDemoSession();
  seedDemoShell("acc-cloud");
});

afterEach(cleanup);

describe("demo shell per account", () => {
  it(
    "refills the dock and inbox badge after sign-out and sign-in, without a reload",
    async () => {
      const { router, signIn } = await renderReady();
      await waitFor(() => expect(dockApps()).toContain("Kho hàng"), SETTLE);
      expect(inboxBadge()).toBe("4");

      await act(() => signIn.signOut("acc-cloud", signal()));
      await waitFor(() => expect(router.state.location.pathname).toBe("/login"), SETTLE);
      expect(useSession.getState().inboxCount).toBe(0);

      // A signed-out account is no longer stored, so sign-in does not offer it; the other one stays.
      await screen.findByLabelText("Switch to Duy · Công ty Minh An", undefined, SETTLE);
      expect(screen.queryByLabelText("Switch to Duy · Nhà Sách Mây")).toBeNull();
      // Signing in to it again (the demo's stand-in for the browser step), then home as sign-in does.
      await act(() => signIn.switchTo("acc-cloud", signal()).then(() => undefined));
      await act(() => router.navigate("/"));

      // The route changes before the shell has rendered the refilled dock, so wait on the dock itself.
      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/");
        expect(dockApps()).toEqual(["Kho hàng", "Lịch", "Đơn hàng", "Ghi chú", "AgentBrain (community)"]);
        expect(inboxBadge()).toBe("4");
      }, SETTLE);
    },
    TEST_TIMEOUT,
  );

  it(
    "shows only account B's dock and badge after switching from account A",
    async () => {
      const { signIn } = await renderReady();
      await waitFor(() => expect(dockApps()).toContain("Kho hàng"), SETTLE);

      await act(() => signIn.switchTo("acc-self", signal()).then(() => undefined));

      await waitFor(() => {
        expect(dockApps()).toEqual(["Đơn hàng", "Ghi chú"]);
        expect(inboxBadge()).toBe("1");
      }, SETTLE);
      expect(useSession.getState().workspace?.name).toBe("Công ty Minh An");
    },
    TEST_TIMEOUT,
  );
});
