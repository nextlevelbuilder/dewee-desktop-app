// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startDemo } from "../features/start/demo-registry";
import { createTestRuntime, renderScreen, restoreDemoSession, stubMatchMedia } from "../features/start/test-runtime.test-utils";
import LoginScreen from "../screens/login";
import { AppShell } from "../shell/app-shell";
import { useSession } from "../shell/session";
import { createDemoParts, seedDemoShell } from "./index";

const signal = () => new AbortController().signal;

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
  it("refills the dock and inbox badge after sign-out and sign-in, without a reload", async () => {
    const { router, signIn } = await renderReady();
    expect(dockApps()).toContain("Kho hàng");
    expect(inboxBadge()).toBe("4");

    await act(() => signIn.signOut("acc-cloud", signal()));
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(useSession.getState().inboxCount).toBe(0);

    fireEvent.click(await screen.findByLabelText("Switch to Duy · Nhà Sách Mây"));

    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    // The router's state moves before React commits the new page, so wait for the shell itself.
    await waitFor(() =>
      expect(dockApps()).toEqual(["Kho hàng", "Lịch", "Đơn hàng", "Ghi chú", "AgentBrain (community)", "AgentWiki (community)"]),
    );
    expect(inboxBadge()).toBe("4");
  });

  it("shows only account B's dock and badge after switching from account A", async () => {
    const { signIn } = await renderReady();
    expect(dockApps()).toContain("Kho hàng");

    await act(() => signIn.switchTo("acc-self", signal()).then(() => undefined));

    expect(dockApps()).toEqual(["Đơn hàng", "Ghi chú"]);
    expect(inboxBadge()).toBe("1");
    expect(useSession.getState().workspace?.name).toBe("Công ty Minh An");
  });
});
