// @vitest-environment jsdom
import { MutationObserver, QueryClient, useQuery } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ReactElement, useEffect } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import HomeScreen from "../../screens/home";
import LoginScreen from "../../screens/login";
import SettingsScreen from "../../screens/settings";
import { controlStarted, useDeviceControl } from "../../shell/device-control";
import { useDock } from "../../shell/mini-app-dock";
import { useSession } from "../../shell/session";
import { onAccountSignedIn, resetAccountState, SessionScoped } from "./session-observer";
import { type SignedInAccount, SignInFailure } from "./sign-in-flow";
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

/**
 * A screen that knows nothing about sessions: it only renders a live query, as most
 * workspace screens do. Its data names whoever was signed in when it was fetched.
 */
function RoomsScreen() {
  const rooms = useQuery({
    queryKey: ["rooms"],
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async () => [`room of ${useSession.getState().user?.name ?? "nobody"}`],
  });
  return <output>{rooms.data ? rooms.data.join(", ") : "Loading rooms"}</output>;
}

/** Counts how often its root's scoped screen mounted. */
function MountProbe({ label, mounts }: { label: string; mounts: Record<string, number> }) {
  useEffect(() => {
    mounts[label] = (mounts[label] ?? 0) + 1;
  }, [label, mounts]);
  return <output>{label}</output>;
}

/** What a root's chrome reads from the app-wide shell state. */
function ShellStateProbe({ label }: { label: string }) {
  const workspace = useSession((s) => s.workspace?.name ?? "none");
  const inbox = useSession((s) => s.inboxCount);
  const dock = useDock((s) => s.apps.length);
  return <output aria-label={label}>{`${workspace} · inbox ${inbox} · dock ${dock}`}</output>;
}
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

  it("stops a mounted screen showing account A's query data once the adapter switches to B", async () => {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <RoomsScreen />, "/rooms", { adapter: fake.adapter });
    expect(await screen.findByText("room of Lan")).toBeTruthy();

    // Query observers are notified on the next tick; let it pass, nothing more.
    await act(async () => {
      fake.setSession({ status: "signed-in", account: ACCOUNT_B });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.queryByText("room of Lan")).toBeNull();
    expect(await screen.findByText("room of Minh")).toBeTruthy();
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

  it("ends the session once when a notice follows the sign-out, and shows the notice", async () => {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const { runtime } = createTestRuntime({ demo: false });
    const { router } = renderScreen(runtime, <output data-testid="chat" />, "/chat", {
      adapter: fake.adapter,
      routes: [{ path: "/login", element: <LoginScreen /> }],
    });

    // The host announces the sign-out first, then the secure store's answer.
    act(() => fake.setSession({ status: "signed-out" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    const ended = router.state.location.key;
    act(() => fake.setSession({ status: "signed-out", notice: "local-copy-pending" }));

    expect(await screen.findByText(/couldn.t delete the saved sign-in/i)).toBeTruthy();
    expect(router.state.location.key).toBe(ended);
    expect(router.state.location.state).toEqual({ from: "/chat" });
  });

  it("stays on sign-in, keeping where to return, when the session ends there", () => {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const { runtime } = createTestRuntime({ demo: false });
    const { router } = renderScreen(runtime, <LoginScreen />, "/login", { adapter: fake.adapter, state: { from: "/devices" } });

    act(() => fake.setSession({ status: "signed-out" }));

    expect(router.state.location.pathname).toBe("/login");
    expect(router.state.location.state).toEqual({ from: "/devices" });
    expect(useSession.getState().user).toBeNull();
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
    // The router moves before React commits Home, so wait for B's Home before checking what shows.
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Minh"));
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

  it("keeps a mutation started for account A from writing into B's cache when it settles", async () => {
    const queryClient = new QueryClient();
    let answer: (value: string) => void = () => {};
    const mutation = new MutationObserver(queryClient, {
      mutationFn: () =>
        new Promise<string>((resolve) => {
          answer = resolve;
        }),
      onSuccess: (data) => queryClient.setQueryData(["quote"], data),
    });
    const running = mutation.mutate().catch(() => undefined);
    await vi.waitFor(() => expect(queryClient.isMutating()).toBe(1));

    resetAccountState(queryClient, ACCOUNT_B);
    answer("quote of Lan");
    await running;

    expect(queryClient.getQueryData(["quote"])).toBeUndefined();
    expect(queryClient.getMutationCache().getAll()).toEqual([]);
  });

  it("reports a failing account seed without stopping the adapter's other listeners", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const remove = onAccountSignedIn(() => {
      throw new Error("seed broke");
    });
    try {
      const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
      const { runtime } = createTestRuntime({ demo: false });
      renderScreen(runtime, <HomeScreen />, "/", { adapter: fake.adapter });
      // Subscribed after the observer: a seed that threw would starve it.
      const later = vi.fn();
      fake.adapter.subscribe(later);

      act(() => fake.setSession({ status: "signed-in", account: ACCOUNT_B }));

      expect(later).toHaveBeenCalled();
      expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Minh");
      expect(error).toHaveBeenCalledWith("Account seed failed", expect.any(Error));
    } finally {
      remove();
      error.mockRestore();
    }
  });

  describe("the page where a session ended", () => {
    const scopedRoutes = (element: ReactElement) => <SessionScoped>{element}</SessionScoped>;

    it("stays blank only until sign-in takes over", async () => {
      const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
      const { runtime } = createTestRuntime({ demo: false });
      const { router } = renderScreen(runtime, scopedRoutes(<output>chat of Lan</output>), "/chat", { adapter: fake.adapter });
      expect(screen.getByText("chat of Lan")).toBeTruthy();

      act(() => fake.setSession({ status: "signed-out" }));

      expect(screen.queryByText("chat of Lan")).toBeNull();
      await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
      // The same path in a new entry renders again: the marker belonged to the ended entry only.
      await act(() => router.navigate("/chat"));
      expect(screen.getByText("chat of Lan")).toBeTruthy();
    });

    // Every router's first entry has the same key, so a marker that outlived its app
    // instance used to match the next one and render /settings blank.
    it.each([
      ["after sign-in took over", false],
      ["when the instance closed before sign-in could take over", true],
    ])("never blanks a later signed-out app instance on the same first entry (%s)", (_case, closeAtOnce) => {
      const ending = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
      const first = createTestRuntime({ demo: false });
      const view = renderScreen(first.runtime, scopedRoutes(<SettingsScreen />), "/settings", { adapter: ending.adapter });
      act(() => {
        ending.setSession({ status: "signed-out" });
        if (closeAtOnce) view.unmount();
      });
      cleanup();

      const signedOut = createFakeAdapter();
      const second = createTestRuntime({ demo: false });
      renderScreen(second.runtime, scopedRoutes(<SettingsScreen />), "/settings", { adapter: signedOut.adapter });

      expect(screen.getByText("You're not signed in")).toBeTruthy();
    });
  });

  it("rebuilds nothing when a sign-out fails", async () => {
    const mounts: Record<string, number> = {};
    const signOut = vi.fn(async () => {
      throw new SignInFailure("failed");
    });
    const fake = createFakeAdapter({ signOut }, { status: "signed-in", account: TEST_ACCOUNT });
    const { runtime } = createTestRuntime({ demo: false });
    const { router } = renderScreen(
      runtime,
      <SessionScoped>
        <MountProbe label="settings" mounts={mounts} />
        <SettingsScreen />
      </SessionScoped>,
      "/settings",
      { adapter: fake.adapter },
    );
    const before = mounts.settings;

    fireEvent.click(screen.getByText("Sign out of this account"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't sign out. You're still signed in on this device; try again.");
    expect(signOut).toHaveBeenCalled();
    expect(mounts.settings).toBe(before);
    expect(router.state.location.pathname).toBe("/settings");
  });

  it("refuses to render a scoped route outside a session observer", () => {
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() =>
        render(
          <SessionScoped>
            <output>chat</output>
          </SessionScoped>,
        ),
      ).toThrow("SessionScoped must render inside SessionObserver");
    } finally {
      reported.mockRestore();
    }
  });

  // Only the session counter and ended marker are per root; identity, the dock and the
  // query cache are app-wide, because shipped builds run one root per tab or window.
  describe("session counter of two app roots in one JS context", () => {
    function renderRoot(label: string, mounts: Record<string, number>) {
      const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
      const { runtime } = createTestRuntime({ demo: false });
      const view = renderScreen(
        runtime,
        <SessionScoped>
          <MountProbe label={label} mounts={mounts} />
        </SessionScoped>,
        "/chat",
        { adapter: fake.adapter },
      );
      return { fake, router: view.router };
    }

    it.each([
      ["switches account", { status: "signed-in", account: ACCOUNT_B } as const],
      ["ends its session", { status: "signed-out" } as const],
    ])("rebuild or blank only the root that %s", async (_case, next) => {
      const mounts: Record<string, number> = {};
      const one = renderRoot("root one", mounts);
      const two = renderRoot("root two", mounts);
      const before = { ...mounts };

      act(() => one.fake.setSession(next));

      if (next.status === "signed-out") {
        expect(screen.queryByText("root one")).toBeNull();
        await waitFor(() => expect(one.router.state.location.pathname).toBe("/login"));
      } else {
        expect(mounts["root one"]).toBeGreaterThan(before["root one"] ?? 0);
      }
      expect(screen.getByText("root two")).toBeTruthy();
      expect(mounts["root two"]).toBe(before["root two"]);
      expect(two.router.state.location.pathname).toBe("/chat");
    });

    // Intended: the shell's session state is one app-wide store, so whichever root follows
    // a change resets it for every root. Only the per-root counter decides what remounts.
    it.each([
      ["changes workspace", { status: "signed-in", account: { ...TEST_ACCOUNT, workspace: { id: "ws-2", name: "Second" } } }, "Second"],
      ["ends its session", { status: "signed-out" }, "none"],
    ] as const)("resets the shell state the other root sees when one root %s", (_case, next, workspace) => {
      const mounts: Record<string, number> = {};
      const one = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
      const two = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
      renderScreen(createTestRuntime({ demo: false }).runtime, <SessionScoped>{null}</SessionScoped>, "/chat", { adapter: one.adapter });
      renderScreen(
        createTestRuntime({ demo: false }).runtime,
        <SessionScoped>
          <MountProbe label="root two" mounts={mounts} />
          <ShellStateProbe label="root two shell" />
        </SessionScoped>,
        "/chat",
        { adapter: two.adapter },
      );
      act(() => {
        useSession.getState().setInboxCount(4);
        useDock.setState({ apps: [DOCK_APP], activeId: "kho" });
        useSession.setState({ switchFailed: { target: { id: "ws-x", name: "X" }, reason: "timeout" }, workspaceUnconfirmed: true });
      });
      expect(screen.getByLabelText("root two shell").textContent).toBe("Test Workspace · inbox 4 · dock 1");
      const before = mounts["root two"];

      act(() => one.setSession(next));

      expect(screen.getByLabelText("root two shell").textContent).toBe(`${workspace} · inbox 0 · dock 0`);
      expect(useSession.getState()).toMatchObject({ switchFailed: null, workspaceUnconfirmed: false });
      expect(useDock.getState().activeId).toBeNull();
      // Root two's own counter did not move: its screens stay mounted.
      expect(mounts["root two"]).toBe(before);
    });
  });
});

describe("session end through the adapter", () => {
  it.each([
    ["the account changes", { status: "signed-in", account: ACCOUNT_B }],
    // Another server's account can carry the same user id; the account still changed.
    [
      "an account on another server with the same user id signs in",
      { status: "signed-in", account: { ...ACCOUNT_B, user: TEST_ACCOUNT.user } },
    ],
    ["the session ends", { status: "signed-out" }],
  ] as const)("stops device control and clears the installed catalog and switch state when %s", (_, next) => {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <HomeScreen />, "/", { adapter: fake.adapter });
    const stop = vi.fn(async () => {});
    act(() => {
      controlStarted({ id: "c1", agent: "Mây", device: "MacBook", stop });
      useDock.setState({ apps: [DOCK_APP], activeId: "kho", installed: [DOCK_APP] });
      useSession.setState({ switchFailed: { target: { id: "ws-x", name: "X" }, reason: "timeout" }, workspaceUnconfirmed: true });
    });

    act(() => fake.setSession(next));

    expect(stop).toHaveBeenCalledTimes(1);
    expect(useDeviceControl.getState().redacted).toBe(true);
    expect(useDock.getState()).toMatchObject({ apps: [], activeId: null, installed: null });
    expect(useSession.getState()).toMatchObject({ switchFailed: null, workspaceUnconfirmed: false });
  });

  it("leaves device control running when only the workspace changes", () => {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <HomeScreen />, "/", { adapter: fake.adapter });
    const stop = vi.fn(async () => {});
    act(() => controlStarted({ id: "c1", agent: "Mây", device: "MacBook", stop }));

    act(() => fake.setSession({ status: "signed-in", account: { ...TEST_ACCOUNT, workspace: { id: "ws-2", name: "Second" } } }));

    expect(stop).not.toHaveBeenCalled();
    expect(useDeviceControl.getState().session?.id).toBe("c1");
    useDeviceControl.setState({ session: null, stopping: false, redacted: false, outcome: null });
  });
});
