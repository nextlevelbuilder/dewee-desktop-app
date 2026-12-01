// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import HomeScreen from "../../screens/home";
import LoginScreen from "../../screens/login";
import { useDock } from "../../shell/mini-app-dock";
import { useSession } from "../../shell/session";
import type { SignedInAccount } from "./sign-in-flow";
import { createFakeAdapter, createTestRuntime, renderScreen, stubMatchMedia, TEST_ACCOUNT } from "./test-runtime.test-utils";

const ACCOUNT_B: SignedInAccount = {
  id: "acc-b",
  user: { id: "u-b", name: "Minh" },
  workspace: { id: "ws-b", name: "Workspace B" },
  server: "self-hosted",
  where: "dewee.b.example",
};

const DOCK_APP = { id: "kho", name: "Kho", mono: "KHO", trust: "official" as const, href: "/apps/kho" };

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  useSession.getState().setSession(null, null);
  useSession.getState().setInboxCount(0);
  useDock.setState({ apps: [], activeId: null });
});

/** Account A's state as the app would hold it: identity, inbox count, dock and a cached query. */
function seedAccountA(queryClient: ReturnType<ReturnType<typeof renderScreen>["queryClient"]>) {
  act(() => {
    useSession.getState().setInboxCount(4);
    useDock.setState({ apps: [DOCK_APP], activeId: "kho" });
    queryClient.setQueryData(["rooms"], ["room of Lan"]);
  });
}

describe("session observer", () => {
  it("shows the restored session's identity without dropping anything", () => {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <HomeScreen />, "/", { adapter: fake.adapter });
    expect(useSession.getState().user?.name).toBe("Lan");
    expect(useSession.getState().workspace?.name).toBe("Test Workspace");
  });

  it("leaves nothing of account A after the adapter switches to account B", () => {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const { runtime } = createTestRuntime({ demo: false });
    const { queryClient, router } = renderScreen(runtime, <HomeScreen />, "/", { adapter: fake.adapter });
    seedAccountA(queryClient());
    expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Lan");

    act(() => fake.setSession({ status: "signed-in", account: ACCOUNT_B }));

    expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Minh");
    expect(screen.queryByText(/Lan/)).toBeNull();
    expect(useSession.getState().user?.name).toBe("Minh");
    expect(useSession.getState().workspace?.name).toBe("Workspace B");
    expect(useSession.getState().inboxCount).toBe(0);
    expect(useDock.getState().apps).toEqual([]);
    expect(queryClient().getQueryData(["rooms"])).toBeUndefined();
    expect(router.state.location.pathname).toBe("/");
  });

  it("treats a new workspace on the same account as a new scope", () => {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const { runtime } = createTestRuntime({ demo: false });
    const { queryClient } = renderScreen(runtime, <HomeScreen />, "/", { adapter: fake.adapter });
    seedAccountA(queryClient());
    act(() => fake.setSession({ status: "signed-in", account: { ...TEST_ACCOUNT, workspace: { id: "ws-2", name: "Second" } } }));
    expect(useSession.getState().workspace?.name).toBe("Second");
    expect(queryClient().getQueryData(["rooms"])).toBeUndefined();
  });

  it("clears everything and opens sign-in when the session ends on any screen", async () => {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const { runtime } = createTestRuntime({ demo: false });
    const { queryClient, router } = renderScreen(runtime, <output data-testid="chat" />, "/chat", { adapter: fake.adapter });
    seedAccountA(queryClient());

    act(() => fake.setSession({ status: "signed-out" }));

    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(router.state.historyAction).toBe("REPLACE");
    expect(useSession.getState().user).toBeNull();
    expect(useSession.getState().inboxCount).toBe(0);
    expect(useDock.getState().apps).toEqual([]);
    expect(queryClient().getQueryData(["rooms"])).toBeUndefined();
  });

  it("drops account A's cache when Login switches to account B", async () => {
    const fake = createFakeAdapter(
      {
        listAccounts: async () => [TEST_ACCOUNT, ACCOUNT_B],
        switchTo: async (id) => {
          const account = id === ACCOUNT_B.id ? ACCOUNT_B : TEST_ACCOUNT;
          fake.setSession({ status: "signed-in", account });
          return account;
        },
      },
      { status: "signed-in", account: TEST_ACCOUNT },
    );
    const { runtime } = createTestRuntime({ demo: false });
    const { queryClient, router } = renderScreen(runtime, <LoginScreen />, "/login", {
      adapter: fake.adapter,
      routes: [{ path: "/", element: <HomeScreen /> }],
    });
    seedAccountA(queryClient());
    fireEvent.click(await screen.findByLabelText("Switch to Minh · Workspace B"));
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(useSession.getState().user?.name).toBe("Minh");
    expect(queryClient().getQueryData(["rooms"])).toBeUndefined();
    expect(useDock.getState().apps).toEqual([]);
    expect(screen.queryByText(/Lan/)).toBeNull();
  });

  it("does nothing when the adapter reports the same account again", () => {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const { runtime } = createTestRuntime({ demo: false });
    const { queryClient } = renderScreen(runtime, <HomeScreen />, "/", { adapter: fake.adapter });
    seedAccountA(queryClient());
    act(() => fake.setSession({ status: "signed-in", account: { ...TEST_ACCOUNT } }));
    expect(queryClient().getQueryData(["rooms"])).toEqual(["room of Lan"]);
    expect(useSession.getState().inboxCount).toBe(4);
  });
});
