// @vitest-environment jsdom
import { type RequestOptions, RpcError } from "@dewee/core";
import { act, cleanup, screen, within } from "@testing-library/react";
import { useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import InboxScreen from "../../screens/inbox";
import TasksScreen from "../../screens/tasks";
import { scopeOf } from "../conversation/scope";
import { reviewLinkState } from "./return-path";
import { expectBlocked, renderScreen, WORK_TEST_USER, WORK_TEST_WORKSPACE } from "./test-utils";

const NO_TASKS = () => ({ tasks: [], count: 0 });
const NO_APPROVALS = () => ({ pending: [] });
const TEAMS = () => ({
  teams: [
    { id: "team-uuid-1", name: "" },
    { id: "team-uuid-2", name: "Store ops" },
  ],
  count: 2,
});
const REVIEW_TASK = {
  id: "tt-1",
  team_id: "team-uuid-1",
  subject: "Weekly report",
  status: "in_review",
  owner_agent_key: "agent-key-77",
  created_at: new Date().toISOString(),
};

afterEach(cleanup);

describe("tasks board states", () => {
  it("reports a task load failure instead of 'no work in flight'", async () => {
    renderScreen(TasksScreen, {
      path: "/tasks",
      handlers: {
        "exec.approval.list": NO_APPROVALS,
        "teams.list": () => ({ teams: [], count: 0 }),
        "native_task.list": () => {
          throw new Error("socket closed");
        },
      },
    });
    expect(await screen.findByText("Couldn't load this", undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByText("No work in flight")).toBeNull();
  });

  it("says a malformed task list can't be read", async () => {
    renderScreen(TasksScreen, {
      path: "/tasks",
      handlers: { "exec.approval.list": NO_APPROVALS, "teams.list": () => ({ teams: [], count: 0 }), "native_task.list": () => ({}) },
    });
    expect(await screen.findByText("This reply couldn't be read", undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByText("No work in flight")).toBeNull();
  });

  it("explains a team task failure with a retry, never an empty board", async () => {
    renderScreen(TasksScreen, {
      path: "/tasks",
      handlers: {
        "exec.approval.list": NO_APPROVALS,
        "native_task.list": NO_TASKS,
        "teams.list": TEAMS,
        "teams.tasks.list": () => {
          throw new RpcError({ code: "UNAVAILABLE", message: "down", retryable: true });
        },
      },
    });
    expect(await screen.findByText("Team tasks couldn't load", undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("No work in flight")).toBeNull();
  });

  it("says task status is off instead of showing an empty board", () => {
    renderScreen(TasksScreen, { path: "/tasks", capabilities: {} });
    expect(screen.getByText("Task status isn't available yet")).toBeTruthy();
    expect(screen.queryByText("No work in flight")).toBeNull();
  });

  it("names teams and agents without raw identifiers", async () => {
    renderScreen(TasksScreen, {
      path: "/tasks",
      handlers: {
        "exec.approval.list": NO_APPROVALS,
        "native_task.list": NO_TASKS,
        "teams.list": TEAMS,
        "teams.tasks.list": () => ({ tasks: [REVIEW_TASK], count: 1 }),
      },
    });
    expect(await screen.findByText("Weekly report")).toBeTruthy();
    expect(screen.getByRole("option", { name: "Untitled team 1" })).toBeTruthy();
    expect(screen.queryByText(/team-uuid-1/)).toBeNull();
    expect(screen.queryByText(/agent-key-77/)).toBeNull();
  });

  it("keeps accept and request changes reachable with the reason outside demo", async () => {
    const { request } = renderScreen(TasksScreen, {
      path: "/tasks",
      handlers: {
        "exec.approval.list": NO_APPROVALS,
        "native_task.list": NO_TASKS,
        "teams.list": TEAMS,
        "teams.tasks.list": () => ({ tasks: [REVIEW_TASK], count: 1 }),
      },
    });
    await screen.findByText("Weekly report");
    expectBlocked(screen.getByRole("button", { name: "Accept" }), /needs a server method/, request);
    expectBlocked(screen.getByRole("button", { name: "Changes" }), /needs a server method/, request);
    expectBlocked(screen.getByRole("button", { name: "+ New task" }), /isn't available yet/, request);
  });
});

describe("tasks board links into the Inbox", () => {
  const APPROVAL = {
    id: "apv-1",
    commandSummary: "Send restock quote",
    command: "python send_quote.py",
    approveAllowed: true,
    agentId: "agent-1",
    status: "pending",
    createdAt: Date.now() - 60_000,
    expiresAt: Date.now() + 3_600_000,
  };
  const HANDLERS = {
    "exec.approval.list": () => ({ pending: [APPROVAL] }),
    "native_task.list": () => ({ tasks: [{ task_id: "task-1", subject: "Restock report", status: "running" }], count: 1 }),
    "teams.list": () => ({ teams: [], count: 0 }),
  };
  /** The stamp the Inbox honours for the signed-in test session. */
  const STAMP = reviewLinkState(scopeOf({ user: WORK_TEST_USER, workspace: WORK_TEST_WORKSPACE }));

  it.each(["/tasks", "/tasks?view=list"])("stamps an approval's review link with the opener's session (%s)", async (path) => {
    // Every path renders the board, so the click lands on a real entry.
    const { router } = renderScreen(TasksScreen, { path, pattern: "*", handlers: HANDLERS });
    const link = await screen.findByRole("link", { name: "Send restock quote" });
    await act(async () => link.click());
    expect(router.state.location.pathname).toBe("/inbox");
    expect(router.state.location.search).toBe("?review=apv-1");
    expect(router.state.location.state).toEqual(STAMP);
  });

  it("does not stamp a link that opens a task", async () => {
    const { router } = renderScreen(TasksScreen, { path: "/tasks", pattern: "*", handlers: HANDLERS });
    await act(async () => (await screen.findByRole("link", { name: "Restock report" })).click());
    expect(router.state.location.pathname).toBe("/tasks/task-1");
    expect(router.state.location.state).toBeNull();
  });

  it("reads the request again on arrival and explains one decided meanwhile, never offering Approve", async () => {
    let pending = [APPROVAL];
    const { router } = renderScreen(BoardThenInbox, {
      path: "/tasks",
      pattern: "*",
      handlers: { ...HANDLERS, "exec.approval.list": () => ({ pending }) },
    });
    const link = await screen.findByRole("link", { name: "Send restock quote" });
    // Decided elsewhere after the board loaded: the cached list still holds it.
    pending = [];
    await act(async () => link.click());
    expect(router.state.location.pathname).toBe("/inbox");
    expect(screen.queryByRole("button", { name: "Approve once…" })).toBeNull();
    expect(await screen.findByRole("dialog", { name: "This request is no longer waiting" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve once…" })).toBeNull();
  });

  it("opens the review on arrival once the request is read again and still waiting", async () => {
    const list = vi.fn(() => ({ pending: [APPROVAL] }));
    renderScreen(BoardThenInbox, { path: "/tasks", pattern: "*", handlers: { ...HANDLERS, "exec.approval.list": list } });
    const link = await screen.findByRole("link", { name: "Send restock quote" });
    const reads = list.mock.calls.length;
    await act(async () => link.click());
    expect(await screen.findByRole("button", { name: "Approve once…" })).toBeTruthy();
    expect(list.mock.calls.length).toBeGreaterThan(reads);
  });

  it("joins the read already under way on arrival, so a board link reads the list once (StrictMode)", async () => {
    const list = vi.fn((_params: unknown, _emit: unknown, options?: RequestOptions) => {
      signals.push(options?.signal);
      return { pending: [APPROVAL] };
    });
    const signals: (AbortSignal | undefined)[] = [];
    renderScreen(BoardThenInbox, { path: "/tasks", pattern: "*", strict: true, handlers: { ...HANDLERS, "exec.approval.list": list } });
    const link = await screen.findByRole("link", { name: "Send restock quote" });
    const reads = signals.length;
    await act(async () => link.click());
    expect(await screen.findByRole("button", { name: "Approve once…" })).toBeTruthy();
    // StrictMode's practice unmount cancels a read it started, and cancelling it aborts the
    // request; exactly one read on arrival is left to answer.
    expect(signals.slice(reads).filter((s) => !s?.aborted)).toHaveLength(1);
  });
});

describe("tasks board Waiting column holds only requests that can still be decided", () => {
  const item = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    commandSummary: `Request ${id}`,
    command: "run",
    approveAllowed: true,
    status: "pending",
    createdAt: Date.now() - 60_000,
    expiresAt: Date.now() + 3_600_000,
    commandHash: "sha256:x",
    ...over,
  });
  const render = (list: () => unknown) =>
    renderScreen(TasksScreen, {
      path: "/tasks",
      handlers: { "exec.approval.list": list, "native_task.list": NO_TASKS, "teams.list": () => ({ teams: [], count: 0 }) },
    });
  /** The Waiting column and the count beside its title. */
  const waiting = () => {
    const col = screen.getByRole("region", { name: "Waiting on a person" });
    return { col, count: col.querySelector("h2")?.nextElementSibling?.textContent };
  };

  it("leaves out a request the server reports expired and one whose expiry time has passed", async () => {
    render(() => ({
      pending: [
        item("live"),
        item("old", { status: "expired", expired: true, actionable: false }),
        item("late", { expiresAt: Date.now() - 1000 }),
      ],
    }));
    expect(await screen.findByText("Request live")).toBeTruthy();
    expect(screen.queryByText("Request old")).toBeNull();
    expect(screen.queryByText("Request late")).toBeNull();
    expect(waiting().count).toBe("1");
  });

  it("leaves out a request the server says can no longer be acted on", async () => {
    render(() => ({ pending: [item("live"), item("closed", { actionable: false })] }));
    expect(await screen.findByText("Request live")).toBeTruthy();
    expect(screen.queryByText("Request closed")).toBeNull();
    expect(waiting().count).toBe("1");
  });

  it("drops a request that expires while the board is open, without reading the list again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const list = vi.fn(() => ({ pending: [item("soon", { expiresAt: Date.now() + 5_000 }), item("later")] }));
      render(list);
      expect(await screen.findByText("Request soon")).toBeTruthy();
      expect(waiting().count).toBe("2");
      const reads = list.mock.calls.length;
      act(() => vi.advanceTimersByTime(5_100));
      expect(screen.queryByText("Request soon")).toBeNull();
      expect(within(waiting().col).getByText("Request later")).toBeTruthy();
      expect(waiting().count).toBe("1");
      expect(list).toHaveBeenCalledTimes(reads);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** The board, and the Inbox once a board link leads there, sharing one query cache. */
function BoardThenInbox() {
  return useLocation().pathname === "/inbox" ? <InboxScreen /> : <TasksScreen />;
}
