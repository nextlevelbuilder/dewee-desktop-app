import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSideEffectHeld, useAppStatus } from "./app-status";
import { controlStarted, useDeviceControl } from "./device-control";
import { type DockApp, useDock } from "./mini-app-dock";
import {
  confirmActiveWorkspace,
  resetSessionState,
  type SessionWorkspace,
  signOut,
  switchWorkspace,
  useSession,
  type WorkspaceSwitcher,
  WorkspaceSwitchIncomplete,
  WorkspaceSwitchRefused,
} from "./session";

const w1: SessionWorkspace = { id: "w1", name: "Nhà Sách Mây" };
const w2: SessionWorkspace = { id: "w2", name: "Xưởng In" };
const kho: DockApp = { id: "kho", name: "Kho hàng", mono: "KHO", trust: "official", href: "/chat" };
const duy = { id: "u1", name: "Duy" };

function deferred() {
  let resolve: (ws: SessionWorkspace) => void = () => {};
  let reject: (e: unknown) => void = () => {};
  const promise = new Promise<SessionWorkspace>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function start(switcher: WorkspaceSwitcher) {
  useSession.setState({
    user: duy,
    workspace: w1,
    workspaces: [w1, w2],
    workspacesListed: true,
    switchingTo: null,
    switchFailed: null,
    workspaceUnconfirmed: false,
    lateSwitch: null,
    switcher,
    inboxCount: 4,
  });
}

/** A switch that times out, leaving the active workspace unconfirmed. */
async function timedOutSwitch(answer = deferred()) {
  vi.useFakeTimers();
  start(() => answer.promise);
  const clear = vi.fn();
  const result = switchWorkspace(w2, clear, 1_000);
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(result).resolves.toBe("failed");
  return { answer, clear };
}

beforeEach(() => {
  useDock.setState({ apps: [kho], activeId: "kho", installed: [kho] });
  useAppStatus.setState({
    rateLimit: { until: 99_000, autoRetry: false },
    degraded: { chat: { lastUpdate: 1 } },
    lastSuccess: { chat: 1 },
  });
  useDeviceControl.setState({ session: null, stopping: false, redacted: false, outcome: null });
});
afterEach(() => {
  vi.useRealTimers();
  // Leave nothing held or unconfirmed for the next test.
  signOut(() => {});
});

describe("switchWorkspace", () => {
  it("opens the requested workspace and clears the previous workspace's status", async () => {
    const clear = vi.fn();
    start(async (id) => ({ id, name: "Xưởng In" }));
    await expect(switchWorkspace(w2, clear)).resolves.toBe("switched");
    expect(clear).toHaveBeenCalledTimes(1);
    expect(useSession.getState()).toMatchObject({ workspace: w2, switchingTo: null, workspaceUnconfirmed: false });
    const status = useAppStatus.getState();
    expect(status.rateLimit).toBeNull();
    expect(status.degraded).toEqual({});
    expect(status.lastSuccess).toEqual({});
  });

  it("stays in the current workspace, known, when the server definitely refuses", async () => {
    start(async () => Promise.reject(new WorkspaceSwitchRefused()));
    await expect(switchWorkspace(w2, () => useDock.setState({ apps: [], activeId: null, installed: null }))).resolves.toBe("failed");
    expect(useSession.getState()).toMatchObject({
      workspace: w1,
      switchingTo: null,
      inboxCount: 4,
      switchFailed: { target: w2, reason: "refused" },
      workspaceUnconfirmed: false,
    });
    expect(useDock.getState()).toMatchObject({ apps: [kho], activeId: "kho", installed: [kho] });
    expect(isSideEffectHeld("chat.send")).toBe(false);
  });

  it.each([
    ["any other error", async () => Promise.reject(new Error("network")), "failed"],
    ["a different workspace", async () => ({ id: "w9", name: "Somewhere else" }), "mismatch"],
  ] as const)("marks the active workspace unconfirmed after %s, and holds side effects", async (_, switcher, reason) => {
    start(switcher);
    await expect(switchWorkspace(w2, () => useDock.setState({ apps: [], activeId: null }))).resolves.toBe("failed");
    expect(useSession.getState()).toMatchObject({
      workspace: w1,
      inboxCount: 4,
      switchFailed: { target: w2, reason },
      workspaceUnconfirmed: true,
    });
    expect(useDock.getState().apps).toEqual([kho]);
    expect(isSideEffectHeld("chat.send")).toBe(true);
    // Reads still go out, and stopping work is never held.
    expect(isSideEffectHeld("chat.history")).toBe(false);
    expect(isSideEffectHeld("chat.abort")).toBe(false);
    expect(isSideEffectHeld("native_task.stop")).toBe(false);
    // Denying only takes authority away; approving waits.
    expect(isSideEffectHeld("exec.approval.deny")).toBe(false);
    expect(isSideEffectHeld("exec.approval.approve")).toBe(true);
  });

  it("gives up on a switch that never settles and marks the workspace unconfirmed", async () => {
    vi.useFakeTimers();
    start(() => new Promise(() => {}));
    const result = switchWorkspace(w2, () => {}, 15_000);
    expect(useSession.getState().switchingTo).toEqual(w2);
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(result).resolves.toBe("failed");
    expect(useSession.getState()).toMatchObject({
      workspace: w1,
      switchingTo: null,
      switchFailed: { target: w2, reason: "timeout" },
      workspaceUnconfirmed: true,
    });
  });

  it("applies a late answer naming the target, clears the previous data again and says so", async () => {
    const { answer, clear } = await timedOutSwitch();
    useDock.setState({ apps: [kho], activeId: "kho", installed: [kho] });
    answer.resolve(w2);
    await vi.advanceTimersByTimeAsync(0);
    expect(useSession.getState()).toMatchObject({
      workspace: w2,
      switchFailed: null,
      workspaceUnconfirmed: false,
      lateSwitch: w2,
      inboxCount: 0,
    });
    expect(clear).toHaveBeenCalledTimes(2);
    expect(useDock.getState()).toMatchObject({ apps: [], activeId: null, installed: null });
    expect(isSideEffectHeld("chat.send")).toBe(false);
  });

  it("says so too when the host announces the late workspace before the switch answers", async () => {
    const { answer } = await timedOutSwitch();
    confirmActiveWorkspace(w1);
    resetSessionState({ user: duy, workspace: w2 });
    expect(useSession.getState()).toMatchObject({ workspace: w2, workspaceUnconfirmed: false, lateSwitch: w2 });
    answer.resolve(w2);
    await vi.advanceTimersByTimeAsync(0);
    expect(useSession.getState()).toMatchObject({ workspace: w2, lateSwitch: w2 });
    // Answered: coming to it again later is not late.
    resetSessionState({ user: duy, workspace: w1 });
    resetSessionState({ user: duy, workspace: w2 });
    expect(useSession.getState().lateSwitch).toBeNull();
  });

  it("calls nothing late that another person opens, or that the person is waiting for again", async () => {
    const first = await timedOutSwitch();
    resetSessionState({ user: { id: "u2", name: "Lan" }, workspace: w2 });
    expect(useSession.getState().lateSwitch).toBeNull();
    first.answer.reject(new Error("late"));
    await timedOutSwitch();
    void switchWorkspace(w2, () => {}, 1_000);
    expect(useSession.getState().switchingTo).toEqual(w2);
    resetSessionState({ user: duy, workspace: w2 });
    expect(useSession.getState()).toMatchObject({ workspace: w2, lateSwitch: null });
  });

  it("keeps the marker when the late answer names another workspace or fails", async () => {
    const { answer } = await timedOutSwitch();
    answer.resolve({ id: "w9", name: "Somewhere else" });
    await vi.advanceTimersByTimeAsync(0);
    expect(useSession.getState()).toMatchObject({ workspace: w1, workspaceUnconfirmed: true, lateSwitch: null });

    const failing = await timedOutSwitch();
    failing.answer.reject(new Error("late"));
    await vi.advanceTimersByTimeAsync(0);
    expect(useSession.getState()).toMatchObject({ workspace: w1, workspaceUnconfirmed: true });
  });

  it("does not know which workspace is active after a switch that failed in time, whatever the host says of it", async () => {
    start(async () => Promise.reject(new WorkspaceSwitchIncomplete()));
    await expect(switchWorkspace(w2, () => {})).resolves.toBe("failed");
    expect(useSession.getState()).toMatchObject({ workspace: w1, workspaceUnconfirmed: true, switchFailed: { reason: "failed" } });
  });

  describe("a switch refused only after it timed out", () => {
    const refusal = { switchFailed: { target: w2, reason: "refused" }, workspace: w1, workspaceUnconfirmed: false };
    const refuse = async (answer: ReturnType<typeof deferred>, error: unknown = new WorkspaceSwitchRefused()) => {
      answer.reject(error);
      await vi.advanceTimersByTimeAsync(0);
    };

    it("is told once the workspace is confirmed, whichever comes first, and only once", async () => {
      const early = await timedOutSwitch();
      await refuse(early.answer);
      // Still being checked: nothing says yet which workspace is active.
      expect(useSession.getState()).toMatchObject({ switchFailed: { reason: "timeout" }, workspaceUnconfirmed: true });
      confirmActiveWorkspace(w1);
      expect(useSession.getState()).toMatchObject(refusal);
      useSession.setState({ switchFailed: null });
      confirmActiveWorkspace(w1);
      expect(useSession.getState().switchFailed).toBeNull();

      const late = await timedOutSwitch();
      confirmActiveWorkspace(w1);
      expect(useSession.getState().switchFailed).toBeNull();
      await refuse(late.answer);
      expect(useSession.getState()).toMatchObject(refusal);
      useSession.setState({ switchFailed: null });
      confirmActiveWorkspace(w1);
      expect(useSession.getState().switchFailed).toBeNull();
    });

    it("is told as not completed when the host gave the switch up without a refusal", async () => {
      const notCompleted = { ...refusal, switchFailed: { target: w2, reason: "incomplete" } };
      for (const confirmFirst of [true, false]) {
        const { answer } = await timedOutSwitch();
        if (confirmFirst) confirmActiveWorkspace(w1);
        await refuse(answer, new WorkspaceSwitchIncomplete());
        if (!confirmFirst) {
          expect(useSession.getState()).toMatchObject({ switchFailed: { reason: "timeout" }, workspaceUnconfirmed: true });
          confirmActiveWorkspace(w1);
        }
        expect(useSession.getState()).toMatchObject(notCompleted);
        useSession.setState({ switchFailed: null });
        confirmActiveWorkspace(w1);
        expect(useSession.getState().switchFailed).toBeNull();
      }
    });

    it("is not claimed for any other failure, whose outcome is unknown", async () => {
      for (const confirmFirst of [true, false]) {
        const { answer } = await timedOutSwitch();
        if (confirmFirst) confirmActiveWorkspace(w1);
        await refuse(answer, new Error("network"));
        if (!confirmFirst) confirmActiveWorkspace(w1);
        expect(useSession.getState()).toMatchObject({ workspace: w1, switchFailed: null });
      }
    });

    it("is not told when another workspace turned out to be active", async () => {
      const { answer } = await timedOutSwitch();
      await refuse(answer);
      confirmActiveWorkspace({ id: "w3", name: "Acme" });
      confirmActiveWorkspace({ id: "w3", name: "Acme" });
      expect(useSession.getState()).toMatchObject({ workspace: { id: "w3" }, switchFailed: null });
    });

    it.each([
      ["signed out", () => signOut(() => {})],
      ["signed in as another person", () => resetSessionState({ user: { id: "u2", name: "Lan" }, workspace: w1 })],
      ["came to another workspace", () => useSession.getState().setSession(duy, { id: "w3", name: "Acme" })],
      ["came to another workspace by the host's word", () => resetSessionState({ user: duy, workspace: { id: "w3", name: "Acme" } })],
    ])("is not told after the person %s", async (_name, leave) => {
      for (const leaveFirst of [true, false]) {
        const { answer } = await timedOutSwitch();
        if (leaveFirst) leave();
        await refuse(answer);
        if (!leaveFirst) leave();
        const { workspace } = useSession.getState();
        if (workspace) confirmActiveWorkspace(workspace);
        expect(useSession.getState().switchFailed).toBeNull();
      }
    });

    it("neither replaces nor removes what is said about a later choice that is over", async () => {
      const w3 = { id: "w3", name: "Acme" };
      // Refused in time: that notice stays when the earlier choice is refused too.
      const first = await timedOutSwitch();
      useSession.setState({ switcher: async () => Promise.reject(new WorkspaceSwitchRefused()) });
      await switchWorkspace(w3, () => {});
      await refuse(first.answer);
      expect(useSession.getState().switchFailed).toEqual({ target: w3, reason: "refused" });
      // Outcome unknown: the earlier refusal is not told in its place.
      const again = await timedOutSwitch();
      await refuse(again.answer);
      useSession.setState({ switcher: async () => Promise.reject(new Error("network")) });
      await switchWorkspace(w3, () => {});
      confirmActiveWorkspace(w1);
      expect(useSession.getState().switchFailed).toBeNull();
    });

    it("is told for the last choice only", async () => {
      const first = await timedOutSwitch();
      const w3 = { id: "w3", name: "Acme" };
      const second = deferred();
      useSession.setState({ switcher: () => second.promise });
      const result = switchWorkspace(w3, () => {}, 1_000);
      await refuse(first.answer);
      expect(useSession.getState()).toMatchObject({ switchingTo: w3, switchFailed: null });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(result).resolves.toBe("failed");
      confirmActiveWorkspace(w1);
      expect(useSession.getState().switchFailed).toBeNull();
      await refuse(second);
      expect(useSession.getState()).toMatchObject({ workspace: w1, switchFailed: { target: w3, reason: "refused" } });
    });
  });

  it("ignores a late answer that arrives after sign-out", async () => {
    const { answer } = await timedOutSwitch();
    signOut(() => {});
    answer.resolve(w2);
    await vi.advanceTimersByTimeAsync(0);
    expect(useSession.getState()).toMatchObject({ user: null, workspace: null, lateSwitch: null, workspaceUnconfirmed: false });
  });

  it("lets the current workspace be chosen again while it is unconfirmed, to settle it", async () => {
    start(async () => Promise.reject(new Error("network")));
    await switchWorkspace(w2, () => {});
    useSession.setState({ switcher: async (id) => ({ id, name: "Nhà Sách Mây" }) });
    await expect(switchWorkspace(w1, () => {})).resolves.toBe("switched");
    expect(useSession.getState()).toMatchObject({ workspace: w1, workspaceUnconfirmed: false, switchFailed: null });
  });

  it("discards a switch that finishes after sign-out", async () => {
    const pending = deferred();
    start(() => pending.promise);
    const result = switchWorkspace(w2, () => {});
    signOut(() => {});
    pending.resolve(w2);
    await expect(result).resolves.toBe("discarded");
    expect(useSession.getState()).toMatchObject({ user: null, workspace: null, switchingTo: null, switchFailed: null });
  });

  it.each([
    ["the session ends", null],
    ["another account signs in", { id: "u2", name: "An" }],
  ])("discards a switch that finishes after %s through setSession", async (_, user) => {
    const pending = deferred();
    start(() => pending.promise);
    const result = switchWorkspace(w2, () => {});
    useSession.getState().setSession(user, user ? w1 : null);
    pending.resolve(w2);
    await expect(result).resolves.toBe("discarded");
    expect(useSession.getState()).toMatchObject({ user, workspace: user ? w1 : null, switchingTo: null });
  });

  it("discards a switch overtaken by a workspace change from the session layer", async () => {
    const pending = deferred();
    start(() => pending.promise);
    const result = switchWorkspace(w2, () => {});
    useSession.getState().setSession(duy, { id: "w3", name: "Kho Mới" });
    pending.resolve(w2);
    await expect(result).resolves.toBe("discarded");
    expect(useSession.getState()).toMatchObject({ user: duy, workspace: { id: "w3" }, switchingTo: null });
  });
});

describe("confirmActiveWorkspace", () => {
  it("clears the marker and releases held side effects when the workspace did not change", async () => {
    start(async () => Promise.reject(new Error("network")));
    await switchWorkspace(w2, () => {});
    const clear = vi.fn();
    confirmActiveWorkspace(w1, clear);
    expect(useSession.getState()).toMatchObject({ workspace: w1, workspaceUnconfirmed: false, switchFailed: null });
    expect(clear).not.toHaveBeenCalled();
    expect(useDock.getState().apps).toEqual([kho]);
    expect(isSideEffectHeld("chat.send")).toBe(false);
  });

  it("clears the previous workspace's data when another workspace is active", async () => {
    start(async () => ({ id: "w9", name: "Somewhere else" }));
    await switchWorkspace(w2, () => {});
    const clear = vi.fn();
    confirmActiveWorkspace(w2, clear);
    expect(useSession.getState()).toMatchObject({ workspace: w2, workspaceUnconfirmed: false, inboxCount: 0 });
    expect(clear).toHaveBeenCalledTimes(1);
    expect(useDock.getState()).toMatchObject({ apps: [], activeId: null, installed: null });
    expect(useAppStatus.getState().degraded).toEqual({});
  });

  it("makes a switch still in flight irrelevant", async () => {
    const pending = deferred();
    start(() => pending.promise);
    const result = switchWorkspace(w2, () => {});
    confirmActiveWorkspace(w1, () => {});
    pending.resolve(w2);
    await expect(result).resolves.toBe("discarded");
    expect(useSession.getState().workspace).toEqual(w1);
  });
});

describe("session end", () => {
  it("clears the session before workspace data and resets scoped status", () => {
    start(async () => w2);
    const seen: (string | null)[] = [];
    signOut(() => seen.push(useSession.getState().workspace?.id ?? null));
    expect(seen).toEqual([null]);
    expect(useAppStatus.getState().degraded).toEqual({});
    expect(useAppStatus.getState().rateLimit).toBeNull();
  });

  it("clears the dock with its installed catalog, the switch banners and the marker", async () => {
    start(async () => Promise.reject(new Error("network")));
    await switchWorkspace(w2, () => {});
    signOut(() => {});
    expect(useDock.getState()).toMatchObject({ apps: [], activeId: null, installed: null });
    expect(useSession.getState()).toMatchObject({
      switchFailed: null,
      workspaceUnconfirmed: false,
      inboxCount: 0,
      workspacesListed: false,
    });
    expect(isSideEffectHeld("chat.send")).toBe(false);
  });

  it("stops device control when the principal signs out or changes, not on a workspace change", () => {
    const stop = vi.fn(async () => {});
    const control = { id: "c1", agent: "Mây", device: "MacBook", stop };
    start(async () => w2);
    controlStarted(control);
    resetSessionState({ user: duy, workspace: w2 });
    expect(stop).not.toHaveBeenCalled();
    resetSessionState({ user: { id: "u2", name: "An" }, workspace: w1 });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(useDeviceControl.getState().redacted).toBe(true);

    controlStarted({ ...control, id: "c2" });
    signOut(() => {});
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("does nothing to device control when someone signs in", () => {
    const stop = vi.fn(async () => {});
    signOut(() => {});
    controlStarted({ id: "c1", agent: "Mây", device: "MacBook", stop });
    useSession.getState().setSession(duy, w1);
    expect(stop).not.toHaveBeenCalled();
    expect(useDeviceControl.getState().outcome).toBeNull();
  });
});
