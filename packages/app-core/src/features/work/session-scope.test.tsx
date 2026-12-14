// @vitest-environment jsdom
import { QueryClient, useQueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import InboxScreen from "../../screens/inbox";
import McpTaskScreen from "../../screens/mcp-task";
import { type SessionUser, type SessionWorkspace, useSession } from "../../shell/session";
import { scopeOf } from "../conversation/scope";
import { clearOtherWorkScopes, workKeys } from "./hooks";
import { reviewLinkState } from "./return-path";
import { renderScreen } from "./test-utils";

const LAN: SessionUser = { id: "u-lan", name: "Lan" };
const MAI: SessionUser = { id: "u-mai", name: "Mai" };
const WS_A: SessionWorkspace = { id: "ws-a", name: "Workspace A" };
const WS_B: SessionWorkspace = { id: "ws-b", name: "Workspace B" };
const SCOPE_A = scopeOf({ user: LAN, workspace: WS_A });
const SCOPE_B = scopeOf({ user: LAN, workspace: WS_B });

const approval = (id: string, commandSummary: string) => ({
  id,
  commandSummary,
  command: "python run.py",
  approveAllowed: true,
  agentId: "agent-1",
  riskClass: "external_send",
  status: "pending",
  createdAt: Date.now() - 60_000,
  expiresAt: Date.now() + 3_600_000,
});
const PREVIOUS = approval("apv-a", "Refund order 118 in workspace A");
const CURRENT = approval("apv-b", "Send quote from workspace B");

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** The screen's query cache, captured so a test can check what a switch leaves behind. */
const cache: { qc?: QueryClient } = {};
function InboxWithCache() {
  cache.qc = useQueryClient();
  return <InboxScreen />;
}

/**
 * Session A sees PREVIOUS and signed-out sees nothing. Any other session's list call
 * is held until the test answers it, so the screen can be checked while it loads.
 */
function renderInbox(path = "/inbox", approve?: () => unknown, state: unknown = reviewLinkState(SCOPE_A)) {
  const next = deferred<unknown>();
  const view = renderScreen(InboxWithCache, {
    path,
    pattern: "/inbox",
    state,
    handlers: {
      "native_task.list": () => ({ tasks: [], count: 0 }),
      "exec.approval.list": () => {
        const scope = scopeOf(useSession.getState());
        if (scope === SCOPE_A) return { pending: [PREVIOUS] };
        if (scope === scopeOf({ user: null, workspace: null })) return { pending: [] };
        return next.promise;
      },
      ...(approve ? { "exec.approval.approve": approve } : {}),
    },
  });
  return { ...view, next };
}

const switchTo = (user: SessionUser | null, workspace: SessionWorkspace | null) =>
  act(() => useSession.getState().setSession(user, workspace));

async function expectSwitchHidesPrevious(user: SessionUser, workspace: SessionWorkspace) {
  const { next } = renderInbox();
  expect(await screen.findByText(PREVIOUS.commandSummary)).toBeTruthy();
  expect(cache.qc?.getQueryData(workKeys.approvals(SCOPE_A))).toBeTruthy();

  switchTo(user, workspace);
  expect(screen.queryByText(PREVIOUS.commandSummary)).toBeNull();
  // The previous session's list is dropped from the cache, not just hidden.
  expect(cache.qc?.getQueryCache().find({ queryKey: workKeys.approvals(SCOPE_A) })).toBeUndefined();

  await act(async () => next.resolve({ pending: [CURRENT] }));
  expect(await screen.findByText(CURRENT.commandSummary)).toBeTruthy();
  expect(screen.queryByText(PREVIOUS.commandSummary)).toBeNull();
}

beforeEach(() => useSession.getState().setSession(LAN, WS_A));
afterEach(() => {
  cleanup();
  useSession.getState().setSession(null, null);
});

describe("work-lane data follows the session", () => {
  it("does not show the previous workspace's approvals after a workspace switch", async () => {
    await expectSwitchHidesPrevious(LAN, WS_B);
  });

  it("does not show the previous account's approvals after a user switch", async () => {
    await expectSwitchHidesPrevious(MAI, WS_A);
  });

  it("does not show the previous approvals through sign-out and into the next workspace", async () => {
    const { next, request } = renderInbox();
    expect(await screen.findByText(PREVIOUS.commandSummary)).toBeTruthy();
    const listCalls = () => request.mock.calls.filter(([m]) => m === "exec.approval.list").length;
    const before = listCalls();

    switchTo(null, null);
    expect(screen.queryByText(PREVIOUS.commandSummary)).toBeNull();
    // Nothing is read while signed out, so nothing is cached under the signed-out key.
    await act(async () => {});
    expect(listCalls()).toBe(before);
    expect(
      cache.qc?.getQueryCache().find({ queryKey: workKeys.approvals(scopeOf({ user: null, workspace: null })) })?.state.data,
    ).toBeUndefined();

    switchTo(LAN, WS_B);
    expect(screen.queryByText(PREVIOUS.commandSummary)).toBeNull();
    await act(async () => next.resolve({ pending: [CURRENT] }));
    expect(await screen.findByText(CURRENT.commandSummary)).toBeTruthy();
    expect(screen.queryByText(PREVIOUS.commandSummary)).toBeNull();
  });

  it("drops an open review and its return link that belong to the previous session", async () => {
    const { next, router } = renderInbox(`/inbox?review=${PREVIOUS.id}&from=${encodeURIComponent("/chat/room-a")}`);
    expect(await screen.findByRole("dialog", { name: "Dewee approval" })).toBeTruthy();

    switchTo(LAN, WS_B);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(PREVIOUS.commandSummary)).toBeNull();
    expect(screen.queryByRole("link", { name: "Back to conversation" })).toBeNull();

    await act(async () => next.resolve({ pending: [CURRENT] }));
    expect(await screen.findByText(CURRENT.commandSummary)).toBeTruthy();
    // No "no longer waiting" notice about the previous request, and no way back into its room.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("link", { name: "Back to conversation" })).toBeNull();
    expect(router.state.location.search).toBe("");
  });

  it("keeps a decision sent before a switch out of the new session", async () => {
    const answer = deferred<unknown>();
    const { next } = renderInbox(`/inbox?review=${PREVIOUS.id}`, () => answer.promise);
    const dialog = await screen.findByRole("dialog", { name: "Dewee approval" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve once…" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve and run once" }));
    const mutations = () => {
      if (!cache.qc) throw new Error("the Inbox query cache was not captured");
      return cache.qc.getMutationCache();
    };
    await waitFor(() => expect(mutations().findAll({ mutationKey: workKeys.decide(SCOPE_A), status: "pending" })).toHaveLength(1));

    switchTo(LAN, WS_B);
    await act(async () => {
      answer.resolve({ resolved: true, decision: "allow-once" });
      next.resolve({ pending: [CURRENT] });
    });
    expect(await screen.findByText(CURRENT.commandSummary)).toBeTruthy();

    // The answer settled under its own session and never reached the new one's pending or outcome state.
    expect(mutations().findAll({ mutationKey: workKeys.decide(SCOPE_A), status: "pending" })).toHaveLength(0);
    expect(mutations().findAll({ mutationKey: workKeys.decide(SCOPE_B) })).toHaveLength(0);
    expect(screen.queryByText(/Approved/)).toBeNull();
  });
});

describe("task stop confirmation follows the session", () => {
  it("does not reopen for the next person when the screen stays mounted", async () => {
    const task = { task_id: "task-1", subject: "Restock report", status: "running", created_at: new Date().toISOString() };
    const forMai = deferred<unknown>();
    const stop = vi.fn(() => task);
    renderScreen(McpTaskScreen, {
      path: "/tasks/task-1",
      pattern: "/tasks/:taskId",
      handlers: {
        "native_task.get": () => (useSession.getState().user?.id === MAI.id ? forMai.promise : task),
        "native_task.stop": stop,
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Cancel task" }));
    expect(await screen.findByRole("dialog", { name: "Cancel this task?" })).toBeTruthy();

    switchTo(MAI, WS_A);
    await act(async () => forMai.resolve(task));
    expect(await screen.findByRole("heading", { level: 1, name: task.subject })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Cancel this task?" })).toBeNull();
    expect(stop).not.toHaveBeenCalled();
  });
});

describe("clearOtherWorkScopes", () => {
  it("removes other sessions' work data and answered outcomes, and keeps the rest", async () => {
    const qc = new QueryClient();
    qc.setQueryData(workKeys.approvals(SCOPE_A), { items: [PREVIOUS], more: false });
    qc.setQueryData(workKeys.nativeOne(SCOPE_A, "t-1"), { id: "t-1" });
    qc.setQueryData(workKeys.approvals(SCOPE_B), { items: [CURRENT], more: false });
    // Other lanes' keys stay, even where an id happens to be "work".
    qc.setQueryData(["ws-a", "agents.list"], ["agents lane"]);
    qc.setQueryData(["ws-b", "agent.identity.get", "work"], { id: "work" });
    qc.setQueryData(["conversation", SCOPE_A, "sessions.list"], ["conversation lane"]);

    const answered = qc.getMutationCache().build(qc, { mutationKey: workKeys.decide(SCOPE_A), mutationFn: async () => "ok" });
    await answered.execute({ id: "apv-a", kind: "deny", reason: "private reason" });
    const inFlight = deferred<string>();
    const sending = qc.getMutationCache().build(qc, { mutationKey: workKeys.stop(SCOPE_A), mutationFn: () => inFlight.promise });
    const sent = sending.execute({ taskId: "t-1", reason: "" });
    await waitFor(() => expect(sending.state.status).toBe("pending"));

    clearOtherWorkScopes(qc, SCOPE_B);

    expect(qc.getQueryData(workKeys.approvals(SCOPE_A))).toBeUndefined();
    expect(qc.getQueryData(workKeys.nativeOne(SCOPE_A, "t-1"))).toBeUndefined();
    expect(qc.getQueryData(workKeys.approvals(SCOPE_B))).toEqual({ items: [CURRENT], more: false });
    expect(qc.getQueryData(["ws-a", "agents.list"])).toEqual(["agents lane"]);
    expect(qc.getQueryData(["ws-b", "agent.identity.get", "work"])).toEqual({ id: "work" });
    expect(qc.getQueryData(["conversation", SCOPE_A, "sessions.list"])).toEqual(["conversation lane"]);
    const left = qc.getMutationCache().getAll();
    expect(left).not.toContain(answered);
    // A side effect already sent finishes under its own session's key.
    expect(left).toContain(sending);
    inFlight.resolve("done");
    await sent;
  });
});
