// @vitest-environment jsdom
import {
  type ClientMethod,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type FixtureHandler,
  memoryStorage,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { App, buildRoutes } from "./app";
import { type SignInAdapter, SignInAdapterProvider, type SignInSession } from "./features/start/sign-in-adapter";
import type { SignedInAccount } from "./features/start/sign-in-flow";
import { createFakeAdapter, stubMatchMedia, TEST_ACCOUNT } from "./features/start/test-runtime.test-utils";
import type { Runtime } from "./runtime";
import { useSession } from "./shell/session";

const ACCOUNT_B: SignedInAccount = {
  id: "acc-b",
  user: { id: "u-b", name: "Minh" },
  workspace: { id: "ws-b", name: "Workspace B" },
  server: "self-hosted",
  where: "dewee.b.example",
};

const APPROVAL_A = {
  id: "apv-a",
  commandSummary: "Send restock quote",
  command: "python send_quote.py --account-a",
  approveAllowed: true,
  agentId: "agent-1",
  riskClass: "external_send",
  status: "pending",
  createdAt: Date.now() - 60_000,
  expiresAt: Date.now() + 3_600_000,
};

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useSession.getState().setSession(null, null);
  useSession.getState().setInboxCount(0);
});

/**
 * The real route tree and app root on a stable runtime whose host provides `adapter`.
 * Approvals belong to account A only: the fixture answers for whoever is signed in.
 */
function renderApp(adapter: SignInAdapter, entry: { pathname: string; search?: string; state?: unknown }) {
  const handlers: Partial<Record<ClientMethod, FixtureHandler>> = {
    "native_task.list": () => ({ tasks: [], count: 0 }),
    "exec.approval.list": () => {
      const session = adapter.getSession();
      return { pending: session.status === "signed-in" && session.account.id === TEST_ACCOUNT.id ? [APPROVAL_A] : [] };
    },
    "exec.approval.approve": () => ({ resolved: true, decision: "allow-once" }),
  };
  const transport = createFixtureTransport(handlers);
  const request = vi.spyOn(transport, "request");
  const runtime: Runtime = {
    platform: "web",
    demo: false,
    transport,
    capabilities: createCapabilities(
      { inbox: "live", approvals: "live", tasks: "live", "team-tasks": "live", "task-stop": "live" },
      "gated",
    ),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  const router = createMemoryRouter(buildRoutes(), { initialEntries: [entry] });
  render(
    <SignInAdapterProvider adapter={adapter}>
      <App runtime={runtime} router={router} />
    </SignInAdapterProvider>,
  );
  const calls = (method: ClientMethod) => request.mock.calls.filter(([m]) => m === method);
  return { router, calls };
}

/**
 * The inbox screen loads lazily and its approval list is a fixture request, so on a busy
 * machine the first render can take longer than the default one second wait. Waits
 * still return as soon as the state holds.
 */
const SETTLE = { timeout: 10_000 };
const TEST_TIMEOUT = 30_000;

const signedIn = (account: SignedInAccount): SignInSession => ({ status: "signed-in", account });

describe("app root under the session observer", () => {
  it(
    "drops account A's open approval when the session switches to B, so it cannot be approved",
    async () => {
      const fake = createFakeAdapter({}, signedIn(TEST_ACCOUNT));
      const { router, calls } = renderApp(fake.adapter, { pathname: "/inbox", search: "?review=apv-a" });
      const dialog = await screen.findByRole("dialog", { name: "Dewee approval" }, SETTLE);
      expect(within(dialog).getByText(APPROVAL_A.command)).toBeTruthy();

      act(() => fake.setSession(signedIn(ACCOUNT_B)));

      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByText(APPROVAL_A.command)).toBeNull();
      expect(screen.queryByRole("button", { name: "Approve once…" })).toBeNull();
      // A review link belongs to the session that opened it: B gets the plain Inbox and
      // learns nothing about A's request, not even that it is no longer waiting.
      await waitFor(() => expect(router.state.location.search).toBe(""), SETTLE);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByText("This request is no longer waiting")).toBeNull();
      expect(screen.queryByText(APPROVAL_A.command)).toBeNull();
      expect(calls("exec.approval.approve")).toHaveLength(0);
      expect(router.state.location.pathname).toBe("/inbox");
      expect(useSession.getState().user?.name).toBe("Minh");
    },
    TEST_TIMEOUT,
  );

  it("does not fetch the open screen again after the session ends, and opens sign-in with it as the return page", async () => {
    const fake = createFakeAdapter({}, signedIn(TEST_ACCOUNT));
    const { router, calls } = renderApp(fake.adapter, { pathname: "/inbox", search: "?tab=waiting" });
    await screen.findByRole("heading", { level: 1, name: /needs you|waiting|Nothing/i });
    await waitFor(() => expect(calls("exec.approval.list")).toHaveLength(1));

    act(() => fake.setSession({ status: "signed-out" }));

    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(router.state.historyAction).toBe("REPLACE");
    expect(router.state.location.state).toEqual({ from: "/inbox?tab=waiting" });
    expect(calls("exec.approval.list")).toHaveLength(1);
    expect(screen.queryByText(APPROVAL_A.command)).toBeNull();
  });

  it("returns to the page the session ended on after signing in again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fake = createFakeAdapter(
      {
        begin: async () => {
          fake.setSession(signedIn(TEST_ACCOUNT));
          return TEST_ACCOUNT;
        },
      },
      signedIn(TEST_ACCOUNT),
    );
    const { router } = renderApp(fake.adapter, { pathname: "/inbox", search: "?tab=waiting" });
    act(() => fake.setSession({ status: "signed-out" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));

    fireEvent.click(await screen.findByText("Continue with Dewee"));

    await waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
    expect(router.state.location.search).toBe("?tab=waiting");
    expect(router.state.historyAction).toBe("REPLACE");
  });

  it("keeps sign-in mounted through a Switch and lands on its return page", async () => {
    const fake = createFakeAdapter(
      {
        listAccounts: async () => [TEST_ACCOUNT, ACCOUNT_B],
        switchTo: async (id) => {
          const account = id === ACCOUNT_B.id ? ACCOUNT_B : TEST_ACCOUNT;
          fake.setSession(signedIn(account));
          return account;
        },
      },
      signedIn(TEST_ACCOUNT),
    );
    const { router } = renderApp(fake.adapter, { pathname: "/login", state: { from: "/inbox" } });

    fireEvent.click(await screen.findByLabelText("Switch to Minh · Workspace B"));

    await waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
    expect(router.state.historyAction).toBe("REPLACE");
    expect(useSession.getState().user?.name).toBe("Minh");
  });
});
