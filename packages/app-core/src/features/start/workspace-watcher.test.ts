import { RpcError, readWorkspaceListing, type WorkspaceListing } from "@dewee/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionWorkspace } from "../../shell/session";
import { CHECK_DELAYS_MS, CHECK_TIMEOUT_MS, createWorkspaceWatcher, FIRST_READ_MS, RETURN_GAP_MS } from "./workspace-watcher";

const ws = (id: string, status: string) => ({ id, name: id.toUpperCase(), status });
const TOTAL_MS = CHECK_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);

/** A host whose server list a test changes; it opens the first open workspace when none is, as hosts do. */
function setup(first: unknown[] | null, inUse: SessionWorkspace | null = null) {
  const read = (list: unknown[]) => readWorkspaceListing({ workspaces: list });
  const state = { server: first ?? [], listing: first && read(first), current: inUse, error: null as Error | null, hang: false };
  const listeners = new Set<() => void>();
  const signals: AbortSignal[] = [];
  const publish = (listing: WorkspaceListing | null) => {
    if (JSON.stringify(listing) === JSON.stringify(state.listing)) return;
    state.listing = listing;
    for (const l of listeners) l();
  };
  const recheck = vi.fn(async (signal: AbortSignal) => {
    signals.push(signal);
    if (state.hang) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    if (state.error) throw state.error;
    const next = read(state.server);
    publish(next);
    state.current ??= next.open[0] ?? null;
  });
  const events = new EventTarget();
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  const watcher = createWorkspaceWatcher(
    {
      get: () => state.listing,
      subscribe: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      recheck,
    },
    () => state.current,
    { win: events as unknown as Window, doc: doc as unknown as Document },
  );
  const show = (visibilityState: DocumentVisibilityState) => {
    doc.visibilityState = visibilityState;
    doc.dispatchEvent(new Event("visibilitychange"));
  };
  return { state, watcher, recheck, signals, listeners, publish, show, focus: () => events.dispatchEvent(new Event("focus")) };
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("workspace watcher", () => {
  it("checks again ever more rarely while a setup is unfinished, then stops", async () => {
    const { watcher, recheck } = setup([ws("a", "not_ready")]);
    watcher.start();
    let reads = 0;
    for (const delay of CHECK_DELAYS_MS) {
      await pass(delay - 1);
      expect(recheck).toHaveBeenCalledTimes(reads);
      expect(watcher.view().over).toBe(false);
      await pass(1);
      reads += 1;
      expect(recheck).toHaveBeenCalledTimes(reads);
    }
    expect([...CHECK_DELAYS_MS].sort((a, b) => a - b)).toEqual(CHECK_DELAYS_MS);
    expect(watcher.view().over).toBe(true);
    // An automatic check says nothing about how it ended.
    expect(watcher.view().result).toBeNull();
    await pass(24 * 3_600_000);
    expect(recheck).toHaveBeenCalledTimes(CHECK_DELAYS_MS.length);
  });

  it("asks nothing by itself when no setup is unfinished", async () => {
    for (const list of [[], [ws("a", "suspended")], [ws("a", "active")], [ws("a", "setting_up")]]) {
      const { watcher, recheck } = setup(list);
      const stop = watcher.start();
      await pass(TOTAL_MS);
      expect(recheck).not.toHaveBeenCalled();
      expect(watcher.view().over).toBe(false);
      stop();
    }
  });

  it("asks once for a list its host has not read", async () => {
    const { watcher, recheck, state } = setup(null);
    state.server = [ws("a", "active")];
    watcher.start();
    await pass(FIRST_READ_MS);
    await pass(TOTAL_MS);
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(watcher.view().listing?.open).toHaveLength(1);
  });

  it("does not check while the page is hidden, and checks once when it is shown again", async () => {
    const { watcher, recheck, show, focus } = setup([ws("a", "not_ready")]);
    watcher.start();
    show("hidden");
    await pass(TOTAL_MS);
    expect(recheck).not.toHaveBeenCalled();
    show("visible");
    focus();
    expect(recheck).toHaveBeenCalledTimes(1);
    // Leaving and coming back in quick succession does not ask each time.
    await pass(1_000);
    show("hidden");
    show("visible");
    focus();
    expect(recheck).toHaveBeenCalledTimes(1);
    await pass(RETURN_GAP_MS);
    focus();
    expect(recheck).toHaveBeenCalledTimes(2);
  });

  it("coming back to the page also checks an empty or suspended list, but not one with a workspace to use", async () => {
    for (const [list, reads] of [
      [[], 1],
      [[ws("a", "suspended")], 1],
      [[ws("a", "active"), ws("b", "suspended")], 0],
      [[ws("a", "setting_up")], 0],
    ] as const) {
      const { watcher, recheck, focus } = setup([...list]);
      const stop = watcher.start();
      await pass(RETURN_GAP_MS);
      focus();
      expect(recheck).toHaveBeenCalledTimes(reads);
      stop();
    }
  });

  it("stops checking once the workspace opened, and says which for a moment", async () => {
    const { watcher, recheck, state } = setup([ws("a", "not_ready")]);
    watcher.start();
    state.server = [ws("a", "active")];
    await pass(CHECK_DELAYS_MS[0] ?? 0);
    expect(state.current?.id).toBe("a");
    expect(watcher.view()).toMatchObject({ opened: { id: "a" }, ready: [] });
    await pass(TOTAL_MS);
    expect(watcher.view().opened).toBeNull();
    expect(recheck).toHaveBeenCalledTimes(1);
  });

  it("offers a workspace that became ready next to the one in use, until dismissed", async () => {
    const { watcher, state } = setup([ws("a", "active"), ws("b", "not_ready"), ws("c", "suspended")], { id: "a", name: "A" });
    watcher.start();
    state.server = [ws("a", "active"), ws("b", "active"), ws("c", "active"), ws("new", "active")];
    await pass(CHECK_DELAYS_MS[0] ?? 0);
    expect(state.current?.id).toBe("a");
    expect(watcher.view().opened).toBeNull();
    expect(watcher.view().ready.map((w) => w.id)).toEqual(["b", "c"]);
    watcher.dismiss("b");
    expect(watcher.view().ready.map((w) => w.id)).toEqual(["c"]);
    // One that can no longer be opened is not offered any more.
    state.server = [ws("a", "active"), ws("b", "active"), ws("c", "suspended")];
    await watcher.check();
    expect(watcher.view().ready).toEqual([]);
  });

  it("says how the person's own check ended, and begins the automatic ones again", async () => {
    const { watcher, recheck, state } = setup([ws("a", "not_ready")]);
    watcher.start();
    await pass(TOTAL_MS);
    expect(watcher.view().over).toBe(true);
    const checked = watcher.check();
    expect(watcher.view()).toMatchObject({ checking: true, result: null });
    await checked;
    expect(watcher.view()).toMatchObject({ checking: false, result: "same", over: false });
    await pass(CHECK_DELAYS_MS[0] ?? 0);
    expect(recheck).toHaveBeenCalledTimes(CHECK_DELAYS_MS.length + 2);
    state.error = new Error("offline");
    await watcher.check();
    expect(watcher.view().result).toBe("failed");
  });

  it("reads once for presses and timers that meet", async () => {
    const { watcher, recheck, state, focus } = setup([ws("a", "not_ready")]);
    watcher.start();
    await pass(RETURN_GAP_MS - 1);
    state.hang = true;
    const first = watcher.check();
    void watcher.check();
    focus();
    await pass(CHECK_TIMEOUT_MS - 1);
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(watcher.view().checking).toBe(true);
    // A read that never answers is given up, and the next check still comes.
    await pass(1);
    await first;
    expect(watcher.view()).toMatchObject({ checking: false, result: "failed" });
    state.hang = false;
    await pass(CHECK_DELAYS_MS[0] ?? 0);
    expect(recheck).toHaveBeenCalledTimes(2);
  });

  it("waits as long as a busy server asked before it checks by itself again", async () => {
    const { watcher, recheck, state, focus } = setup([ws("a", "not_ready")]);
    watcher.start();
    state.error = new RpcError({ code: "RESOURCE_EXHAUSTED", message: "busy", retryAfterMs: 90_000 });
    await pass(CHECK_DELAYS_MS[0] ?? 0);
    state.error = null;
    await pass(RETURN_GAP_MS);
    focus();
    await pass(90_000 - RETURN_GAP_MS - 1);
    expect(recheck).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(recheck).toHaveBeenCalledTimes(2);
  });

  it("stops everything when its account goes, a read in flight included", async () => {
    const { watcher, recheck, state, signals, listeners, show, focus } = setup([ws("a", "not_ready")]);
    const stop = watcher.start();
    state.hang = true;
    void watcher.check();
    stop();
    expect(signals[0]?.aborted).toBe(true);
    expect(listeners.size).toBe(0);
    await pass(TOTAL_MS);
    show("visible");
    focus();
    await watcher.check();
    expect(recheck).toHaveBeenCalledTimes(1);
  });
});
