// @vitest-environment jsdom
import { QueryClient, useQueryClient } from "@tanstack/react-query";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import InboxScreen from "../../screens/inbox";
import { type SessionUser, type SessionWorkspace, useSession } from "../../shell/session";
import { clearOtherWorkScopes, workKeys } from "./hooks";
import { renderScreen } from "./test-utils";

const LAN: SessionUser = { id: "u-lan", name: "Lan" };
const MAI: SessionUser = { id: "u-mai", name: "Mai" };
const WS_A: SessionWorkspace = { id: "ws-a", name: "Workspace A" };
const WS_B: SessionWorkspace = { id: "ws-b", name: "Workspace B" };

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
 * The first session sees PREVIOUS. Any later session's list call is held until the
 * test answers it, so the screen can be checked while the new list is still loading.
 */
function renderInboxAcrossSessions(path = "/inbox") {
  const next = deferred<unknown>();
  const first = { ws: useSession.getState().workspace?.id, user: useSession.getState().user?.id };
  renderScreen(InboxWithCache, {
    path,
    pattern: "/inbox",
    handlers: {
      "native_task.list": () => ({ tasks: [], count: 0 }),
      "exec.approval.list": () => {
        const s = useSession.getState();
        return s.workspace?.id === first.ws && s.user?.id === first.user ? { pending: [PREVIOUS] } : next.promise;
      },
    },
  });
  return { next, cache };
}

async function expectSwitchHidesPrevious(user: SessionUser, workspace: SessionWorkspace) {
  const { next, cache } = renderInboxAcrossSessions();
  expect(await screen.findByText(PREVIOUS.commandSummary)).toBeTruthy();
  const previousKey = workKeys.approvals({ ws: WS_A.id, principal: LAN.id });
  expect(cache.qc?.getQueryData(previousKey)).toBeTruthy();

  act(() => useSession.getState().setSession(user, workspace));
  expect(screen.queryByText(PREVIOUS.commandSummary)).toBeNull();
  // The previous session's list is dropped from the cache, not just hidden.
  expect(cache.qc?.getQueryCache().find({ queryKey: previousKey })).toBeUndefined();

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

  it("does not show the previous approvals after sign-out", async () => {
    renderInboxAcrossSessions();
    expect(await screen.findByText(PREVIOUS.commandSummary)).toBeTruthy();
    act(() => useSession.getState().setSession(null, null));
    expect(screen.queryByText(PREVIOUS.commandSummary)).toBeNull();
  });

  it("closes an open review that belongs to the previous session", async () => {
    renderInboxAcrossSessions(`/inbox?review=${PREVIOUS.id}`);
    expect(await screen.findByRole("dialog", { name: "Dewee approval" })).toBeTruthy();

    act(() => useSession.getState().setSession(LAN, WS_B));
    expect(screen.queryByRole("dialog", { name: "Dewee approval" })).toBeNull();
    expect(screen.queryByText(PREVIOUS.commandSummary)).toBeNull();
  });
});

describe("clearOtherWorkScopes", () => {
  it("removes other sessions' work data and answered outcomes, and keeps the rest", async () => {
    const qc = new QueryClient();
    const previous = { ws: "ws-a", principal: "u-lan" };
    const current = { ws: "ws-b", principal: "u-lan" };
    qc.setQueryData(workKeys.approvals(previous), [PREVIOUS]);
    qc.setQueryData(workKeys.nativeOne(previous, "t-1"), { id: "t-1" });
    qc.setQueryData(workKeys.approvals(current), [CURRENT]);
    qc.setQueryData(["ws-a", "agents.list"], ["other lane"]);

    const answered = qc.getMutationCache().build(qc, { mutationKey: workKeys.decide(previous), mutationFn: async () => "ok" });
    await answered.execute({ id: "apv-a", kind: "deny", reason: "private reason" });
    const inFlight = deferred<string>();
    const sending = qc.getMutationCache().build(qc, { mutationKey: workKeys.stop(previous), mutationFn: () => inFlight.promise });
    const sent = sending.execute({ taskId: "t-1", reason: "" });
    await waitFor(() => expect(sending.state.status).toBe("pending"));

    clearOtherWorkScopes(qc, current);

    expect(qc.getQueryData(workKeys.approvals(previous))).toBeUndefined();
    expect(qc.getQueryData(workKeys.nativeOne(previous, "t-1"))).toBeUndefined();
    expect(qc.getQueryData(workKeys.approvals(current))).toEqual([CURRENT]);
    expect(qc.getQueryData(["ws-a", "agents.list"])).toEqual(["other lane"]);
    const left = qc.getMutationCache().getAll();
    expect(left).not.toContain(answered);
    // A side effect already sent finishes; the new session's keys never match it.
    expect(left).toContain(sending);
    inFlight.resolve("done");
    await sent;
  });
});
