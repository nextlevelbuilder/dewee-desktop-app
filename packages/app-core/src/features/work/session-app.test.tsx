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
import { App, buildRoutes } from "../../app";
import type { Runtime } from "../../runtime";
import { useSession } from "../../shell/session";
import { scopeOf } from "../conversation/scope";
import { type SignInAdapter, SignInAdapterProvider, type SignInSession } from "../start/sign-in-adapter";
import type { SignedInAccount } from "../start/sign-in-flow";
import { createFakeAdapter, stubMatchMedia, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { reviewLinkState } from "./return-path";

/** Another account in another workspace. */
const ACCOUNT_B: SignedInAccount = {
  id: "acc-b",
  user: { id: "u-b", name: "Minh" },
  workspace: { id: "ws-b", name: "Workspace B" },
  server: "self-hosted",
  where: "dewee.b.example",
};
/** Another person in the same workspace as the test account. */
const ACCOUNT_MAI: SignedInAccount = { ...TEST_ACCOUNT, id: "acc-mai", user: { id: "u-mai", name: "Mai" } };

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
const TASK = {
  task_id: "task-1",
  subject: "Restock report",
  status: "running",
  parent_agent_key: "agent-key-9f2",
  created_at: new Date(Date.now() - 60_000).toISOString(),
};

const signedIn = (account: SignedInAccount): SignInSession => ({ status: "signed-in", account });
/** The stamp the approval card gives a link it opens for the test account. */
const STAMP_A = reviewLinkState(scopeOf({ user: TEST_ACCOUNT.user, workspace: TEST_ACCOUNT.workspace }));
const STAMPED_LINK = { pathname: "/inbox", search: `?review=apv-a&from=${encodeURIComponent("/chat/room-a")}`, state: STAMP_A };

type Entry = { pathname: string; search?: string; state?: unknown };

/**
 * The real route tree and app root on a stable runtime whose host provides `adapter`.
 * Approvals belong to the test account only: the fixture answers for whoever is signed in.
 */
function renderApp(adapter: SignInAdapter, entries: Entry[], extra: Partial<Record<ClientMethod, FixtureHandler>> = {}) {
  const forA = () => {
    const session = adapter.getSession();
    return session.status === "signed-in" && session.account.id === TEST_ACCOUNT.id;
  };
  const handlers: Partial<Record<ClientMethod, FixtureHandler>> = {
    "native_task.list": () => ({ tasks: [], count: 0 }),
    "exec.approval.list": () => ({ pending: forA() ? [APPROVAL_A] : [] }),
    "exec.approval.approve": () => ({ resolved: true, decision: "allow-once" }),
    ...extra,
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
  const router = createMemoryRouter(buildRoutes(), { initialEntries: entries, initialIndex: entries.length - 1 });
  render(
    <SignInAdapterProvider adapter={adapter}>
      <App runtime={runtime} router={router} />
    </SignInAdapterProvider>,
  );
  const calls = (method: ClientMethod) => request.mock.calls.filter(([m]) => m === method);
  return { router, calls };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const resetSession = () => {
  useSession.getState().setSession(null, null);
  useSession.getState().setInboxCount(0);
};

beforeAll(async () => {
  stubMatchMedia();
  // Load the lazy Inbox and task screens once, so each test below renders them without
  // suspending: the screen then mounts before the session observer fills in the identity.
  for (const pathname of ["/inbox", "/tasks/task-1"]) {
    renderApp(createFakeAdapter({}, signedIn(TEST_ACCOUNT)).adapter, [{ pathname }], { "native_task.get": () => TASK });
    await screen.findByRole("heading", { level: 1 });
    cleanup();
    resetSession();
  }
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  resetSession();
});

describe("review links belong to the session that opened them", () => {
  it("keeps a cold review link and reads nothing before the identity is known", async () => {
    expect(useSession.getState().user).toBeNull();
    const fake = createFakeAdapter({}, signedIn(TEST_ACCOUNT));
    const { router, calls } = renderApp(fake.adapter, [{ pathname: "/inbox", search: "?review=apv-a" }]);

    const dialog = await screen.findByRole("dialog", { name: "Dewee approval" });
    expect(within(dialog).getByText(APPROVAL_A.command)).toBeTruthy();
    expect(router.state.location.search).toBe("?review=apv-a");
    expect(calls("exec.approval.list")).toHaveLength(1);
  });

  it("offers the way back to the session that opened the link, and nothing to the next one", async () => {
    const fake = createFakeAdapter({}, signedIn(TEST_ACCOUNT));
    const { router } = renderApp(fake.adapter, [STAMPED_LINK]);
    const dialog = await screen.findByRole("dialog", { name: "Dewee approval" });
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" })[0] as HTMLElement);
    expect(screen.getByRole("link", { name: "Back to conversation" }).getAttribute("href")).toBe("/chat/room-a");

    act(() => fake.setSession(signedIn(ACCOUNT_B)));

    await waitFor(() => expect(router.state.location.search).toBe(""));
    expect(screen.queryByRole("link", { name: "Back to conversation" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows the plain Inbox when the next account goes Back to the previous account's link", async () => {
    const fake = createFakeAdapter({}, signedIn(TEST_ACCOUNT));
    const { router, calls } = renderApp(fake.adapter, [STAMPED_LINK, { pathname: "/tasks" }]);
    await screen.findByRole("heading", { level: 1 });

    act(() => fake.setSession(signedIn(ACCOUNT_B)));
    await act(() => router.navigate(-1));

    expect(router.state.location.pathname).toBe("/inbox");
    await waitFor(() => expect(router.state.location.search).toBe(""));
    await waitFor(() => expect(calls("exec.approval.list").length).toBeGreaterThan(0));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("This request is no longer waiting")).toBeNull();
    expect(screen.queryByRole("link", { name: "Back to conversation" })).toBeNull();
  });

  it("does not hand the previous account's link to the account that signs in next", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fake = createFakeAdapter(
      {
        begin: async () => {
          fake.setSession(signedIn(ACCOUNT_B));
          return ACCOUNT_B;
        },
      },
      signedIn(TEST_ACCOUNT),
    );
    const { router } = renderApp(fake.adapter, [STAMPED_LINK]);
    await screen.findByRole("dialog", { name: "Dewee approval" });

    act(() => fake.setSession({ status: "signed-out" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    fireEvent.click(await screen.findByText("Continue with Dewee"));

    await waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
    await waitFor(() => expect(new URLSearchParams(router.state.location.search).has("review")).toBe(false));
    expect(new URLSearchParams(router.state.location.search).has("from")).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("This request is no longer waiting")).toBeNull();
    expect(screen.queryByRole("link", { name: "Back to conversation" })).toBeNull();
  });
});

describe("side effects across a session change", () => {
  it("keeps the previous account's approve waiting when it comes back, and never sends it twice", async () => {
    const answer = deferred<unknown>();
    let approved = false;
    const approve = vi.fn(async () => {
      const res = await answer.promise;
      approved = true;
      return res;
    });
    const fake = createFakeAdapter({}, signedIn(TEST_ACCOUNT));
    const forA = () => {
      const session = fake.adapter.getSession();
      return session.status === "signed-in" && session.account.id === TEST_ACCOUNT.id;
    };
    renderApp(fake.adapter, [STAMPED_LINK], {
      "exec.approval.list": () => ({ pending: forA() && !approved ? [APPROVAL_A] : [] }),
      "exec.approval.approve": approve,
    });
    const first = await screen.findByRole("dialog", { name: "Dewee approval" });
    fireEvent.click(within(first).getByRole("button", { name: "Approve once…" }));
    fireEvent.click(within(first).getByRole("button", { name: "Approve and run once" }));
    await waitFor(() => expect(approve).toHaveBeenCalledTimes(1));

    act(() => fake.setSession(signedIn(ACCOUNT_B)));
    act(() => fake.setSession(signedIn(TEST_ACCOUNT)));

    // Back as A, the request still shows as waiting and cannot be reviewed or approved again.
    const review = await screen.findByRole("button", { name: "Review" });
    await waitFor(() => expect(review.getAttribute("aria-disabled")).toBe("true"));
    expect(screen.getByText("Waiting for Dewee to confirm…")).toBeTruthy();
    fireEvent.click(review);
    expect(screen.queryByRole("dialog", { name: "Dewee approval" })).toBeNull();

    // The answer lands while A is back: the list is re-read, so the request is gone.
    await act(async () => answer.resolve({ resolved: true, decision: "allow-once" }));
    await waitFor(() => expect(screen.queryByText(APPROVAL_A.commandSummary)).toBeNull());
    expect(screen.queryByRole("button", { name: "Review" })).toBeNull();
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("does not reopen a stop confirmation for the next person", async () => {
    const fake = createFakeAdapter({}, signedIn(TEST_ACCOUNT));
    const release = deferred<unknown>();
    const get = vi.fn(() => {
      const session = fake.adapter.getSession();
      return session.status === "signed-in" && session.account.id === ACCOUNT_MAI.id ? release.promise : TASK;
    });
    const stop = vi.fn(() => TASK);
    renderApp(fake.adapter, [{ pathname: "/tasks/task-1" }], { "native_task.get": get, "native_task.stop": stop });
    fireEvent.click(await screen.findByRole("button", { name: "Cancel task" }));
    expect(await screen.findByRole("dialog", { name: "Cancel this task?" })).toBeTruthy();

    act(() => fake.setSession(signedIn(ACCOUNT_MAI)));
    expect(screen.queryByRole("dialog", { name: "Cancel this task?" })).toBeNull();

    await act(async () => release.resolve(TASK));
    expect(await screen.findByRole("heading", { level: 1, name: TASK.subject })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Cancel this task?" })).toBeNull();
    expect(stop).not.toHaveBeenCalled();
  });
});
