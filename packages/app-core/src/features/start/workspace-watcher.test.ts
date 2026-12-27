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
  let gate: Promise<void> | null = null;
  /** Holds the next read until the returned function is called, whatever its signal says. */
  const deferNext = () => {
    let release = () => {};
    gate = new Promise((resolve) => {
      release = resolve;
    });
    return () => release();
  };
  const recheck = vi.fn(async (signal: AbortSignal) => {
    signals.push(signal);
    const held = gate;
    gate = null;
    if (held) await held;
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
  return { state, watcher, recheck, signals, listeners, publish, show, deferNext, focus: () => events.dispatchEvent(new Event("focus")) };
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

  it("does not check as the page becomes hidden, however long ago the last check was", async () => {
    const { watcher, recheck, show } = setup([ws("a", "suspended")]);
    watcher.start();
    await pass(RETURN_GAP_MS);
    show("hidden");
    expect(recheck).not.toHaveBeenCalled();
    show("visible");
    expect(recheck).toHaveBeenCalledTimes(1);
  });

  it("coming back to the page also checks an empty list and one with a suspended workspace, but not one with only open ones", async () => {
    for (const [list, reads] of [
      [[], 1],
      [[ws("a", "suspended")], 1],
      [[ws("a", "active"), ws("b", "suspended")], 1],
      [[ws("a", "active")], 0],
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

  it("ends the person's check when it is stopped meanwhile, so the next start can check", async () => {
    const { watcher, recheck, state } = setup([ws("a", "not_ready")]);
    const stop = watcher.start();
    state.hang = true;
    void watcher.check();
    expect(watcher.view().checking).toBe(true);
    stop();
    expect(watcher.view().checking).toBe(false);
    state.hang = false;
    watcher.start();
    await watcher.check();
    expect(recheck).toHaveBeenCalledTimes(2);
    expect(watcher.view()).toMatchObject({ checking: false, result: "same" });
  });

  it("a read of an earlier start changes nothing in the next one when it ends", async () => {
    const { watcher, recheck, state, deferNext, focus } = setup([ws("a", "not_ready")]);
    const stop = watcher.start();
    const first = deferNext();
    void watcher.check();
    stop();
    watcher.start();
    const second = deferNext();
    void watcher.check();
    expect(recheck).toHaveBeenCalledTimes(2);
    // The earlier read ends late, after something opened a workspace.
    state.current = { id: "z", name: "Z" };
    first();
    await pass(0);
    expect(watcher.view()).toMatchObject({ checking: true, opened: null });
    // The read of this start is still the one in flight: coming back joins it, no timer runs beside it.
    await pass(RETURN_GAP_MS);
    focus();
    await pass(CHECK_DELAYS_MS[0] ?? 0);
    expect(recheck).toHaveBeenCalledTimes(2);
    second();
    await pass(0);
    expect(watcher.view().checking).toBe(false);
  });

  it("plans nothing while the page is hidden, whatever happens meanwhile", async () => {
    const { watcher, recheck, show, publish, deferNext } = setup([ws("a", "not_ready")]);
    show("hidden");
    watcher.start();
    await pass(TOTAL_MS);
    expect(recheck).not.toHaveBeenCalled();
    // The list changes while it is hidden.
    publish(readWorkspaceListing({ workspaces: [ws("a", "not_ready"), ws("b", "not_ready")] }));
    await pass(TOTAL_MS);
    expect(recheck).not.toHaveBeenCalled();
    show("visible");
    expect(recheck).toHaveBeenCalledTimes(1);
    await pass(0);
    // A check ends after the page was hidden.
    const answer = deferNext();
    void watcher.check();
    show("hidden");
    answer();
    await pass(TOTAL_MS);
    expect(recheck).toHaveBeenCalledTimes(2);
  });

  it("holds the person's own check for as long as a busy server asked, and says so", async () => {
    const { watcher, recheck, state } = setup([ws("a", "not_ready")]);
    watcher.start();
    state.error = new RpcError({ code: "RATE_LIMITED", message: "busy", retryAfterMs: 90_000 });
    await watcher.check();
    expect(watcher.view()).toMatchObject({ checking: false, result: "busy" });
    state.error = null;
    await pass(89_000);
    await watcher.check();
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(watcher.view()).toMatchObject({ checking: false, result: "busy" });
    await pass(1_000);
    await watcher.check();
    // The held check left the automatic one due at the end of the wait; the person's joins or follows it.
    expect(watcher.view().result).toBe("same");
    // Busy without saying for how long.
    state.error = new RpcError({ code: "RESOURCE_EXHAUSTED", message: "busy" });
    await watcher.check();
    expect(watcher.view().result).toBe("busy");
    state.error = new RpcError({ code: "UNAVAILABLE", message: "down" });
    await watcher.check();
    expect(watcher.view().result).toBe("failed");
  });

  it("counts a workspace in use that was switched off as none open", async () => {
    const { watcher, state } = setup([ws("a", "suspended"), ws("b", "not_ready")], { id: "a", name: "A" });
    watcher.start();
    await watcher.check();
    expect(watcher.view().result).toBe("same");
    // Another one that opens does not take its place; the first one does once it is active again.
    state.server = [ws("a", "suspended"), ws("b", "active")];
    await watcher.check();
    expect(watcher.view()).toMatchObject({ opened: null, result: "same" });
    state.server = [ws("a", "active"), ws("b", "active")];
    await watcher.check();
    expect(watcher.view()).toMatchObject({ opened: { id: "a" }, result: null });
  });
});
