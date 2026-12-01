import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStatus } from "./app-status";
import { type DockApp, useDock } from "./mini-app-dock";
import { type SessionWorkspace, signOut, switchWorkspace, useSession, type WorkspaceSwitcher } from "./session";

const w1: SessionWorkspace = { id: "w1", name: "Nhà Sách Mây" };
const w2: SessionWorkspace = { id: "w2", name: "Xưởng In" };
const kho: DockApp = { id: "kho", name: "Kho hàng", mono: "KHO", trust: "official", href: "/chat" };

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
    user: { id: "u1", name: "Duy" },
    workspace: w1,
    workspaces: [w1, w2],
    workspacesListed: true,
    switchingTo: null,
    switchFailed: null,
    switcher,
    inboxCount: 4,
  });
}

beforeEach(() => {
  useDock.setState({ apps: [kho], activeId: "kho", installed: [kho] });
  useAppStatus.setState({
    rateLimit: { until: 99_000, autoRetry: false },
    degraded: { chat: { lastUpdate: 1 } },
    lastSuccess: { chat: 1 },
  });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("switchWorkspace", () => {
  it("opens the requested workspace and clears the previous workspace's status", async () => {
    const clear = vi.fn();
    start(async (id) => ({ id, name: "Xưởng In" }));
    await expect(switchWorkspace(w2, clear)).resolves.toBe("switched");
    expect(clear).toHaveBeenCalledTimes(1);
    expect(useSession.getState().workspace).toEqual(w2);
    expect(useSession.getState().switchingTo).toBeNull();
    const status = useAppStatus.getState();
    expect(status.rateLimit).toBeNull();
    expect(status.degraded).toEqual({});
    expect(status.lastSuccess).toEqual({});
  });

  it("refuses a different workspace than the one requested", async () => {
    start(async () => ({ id: "w9", name: "Somewhere else" }));
    await expect(switchWorkspace(w2, () => useDock.setState({ apps: [], activeId: null }))).resolves.toBe("failed");
    const s = useSession.getState();
    expect(s.workspace).toEqual(w1);
    expect(s.switchFailed).toEqual({ target: w2, reason: "mismatch" });
    expect(s.inboxCount).toBe(4);
    expect(useDock.getState().apps).toEqual([kho]);
  });

  it("returns to the current workspace with its count and pins when the server refuses", async () => {
    start(async () => Promise.reject(new Error("forbidden")));
    await expect(switchWorkspace(w2, () => useDock.setState({ apps: [], activeId: null, installed: null }))).resolves.toBe("failed");
    expect(useSession.getState()).toMatchObject({
      workspace: w1,
      switchingTo: null,
      inboxCount: 4,
      switchFailed: { target: w2, reason: "failed" },
    });
    expect(useDock.getState()).toMatchObject({ apps: [kho], activeId: "kho", installed: [kho] });
  });

  it("gives up on a switch that never settles", async () => {
    vi.useFakeTimers();
    start(() => new Promise(() => {}));
    const result = switchWorkspace(w2, () => {}, 15_000);
    expect(useSession.getState().switchingTo).toEqual(w2);
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(result).resolves.toBe("failed");
    expect(useSession.getState()).toMatchObject({ workspace: w1, switchingTo: null, switchFailed: { target: w2, reason: "timeout" } });
  });

  it("ignores a late answer after the switch timed out", async () => {
    vi.useFakeTimers();
    const late = deferred();
    start(() => late.promise);
    const result = switchWorkspace(w2, () => {}, 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toBe("failed");
    late.resolve(w2);
    await vi.advanceTimersByTimeAsync(0);
    expect(useSession.getState().workspace).toEqual(w1);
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
});

describe("signOut", () => {
  it("clears the session before workspace data and resets scoped status", () => {
    start(async () => w2);
    const seen: (string | null)[] = [];
    signOut(() => seen.push(useSession.getState().workspace?.id ?? null));
    expect(seen).toEqual([null]);
    expect(useAppStatus.getState().degraded).toEqual({});
    expect(useAppStatus.getState().rateLimit).toBeNull();
  });
});
