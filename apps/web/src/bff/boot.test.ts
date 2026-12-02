import { describe, expect, it, vi } from "vitest";
import type { BffParts, BffProbe } from "./bff-runtime";
import {
  BACKGROUND_RETRY_MS,
  type BootDeps,
  type BootView,
  MAX_BUSY_WAIT_MS,
  MIN_BUSY_WAIT_MS,
  PROBE_TIMEOUT_MS,
  QUICK_RETRY_MS,
  retryDelay,
  startBoot,
} from "./boot";

const READY_PARTS = { adapter: {}, parts: {} } as unknown as BffParts;

/** Boot dependencies with scripted probe answers and manual timers. */
function harness(answers: BffProbe[]) {
  const views: BootView[] = [];
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  const online = new Set<() => void>();
  const probe = vi.fn(async (_timeoutMs: number): Promise<BffProbe> => answers.shift() ?? { status: "unreachable" });
  const waits: number[] = [];
  const deps: BootDeps = {
    probe,
    show: (view) => views.push(view),
    onOnline(listener) {
      online.add(listener);
      return () => online.delete(listener);
    },
    wait: async (ms) => {
      waits.push(ms);
    },
    setTimer(fn, ms) {
      const t = { fn, ms, live: true };
      timers.push(t);
      return () => {
        t.live = false;
      };
    },
  };
  const fire = () => {
    for (const t of timers.splice(0)) if (t.live) t.fn();
  };
  return { deps, views, probe, timers, online, waits, fire };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
const kinds = (views: BootView[]) =>
  views.map((v) => (v.kind === "offline" || v.kind === "busy" ? `${v.kind}${v.retrying ? "-retrying" : ""}` : v.kind));

describe("boot", () => {
  it("shows the skeleton at once and mounts once the BFF answers, with a short timeout", async () => {
    const h = harness([{ status: "ready", bff: READY_PARTS, appViewOrigin: null }]);
    startBoot(h.deps);
    expect(kinds(h.views)).toEqual(["loading"]);
    await settled();
    expect(h.views.at(-1)).toEqual({ kind: "ready", bff: READY_PARTS, appViewOrigin: null });
    expect(h.probe).toHaveBeenCalledExactlyOnceWith(PROBE_TIMEOUT_MS);
    expect(PROBE_TIMEOUT_MS).toBeLessThanOrEqual(3_000);
  });

  it("mounts the signed-out or demo parts when the BFF is missing or offers no sign-in", async () => {
    const h = harness([{ status: "unavailable", appViewOrigin: null }]);
    startBoot(h.deps);
    await settled();
    expect(h.views.at(-1)).toEqual({ kind: "ready", bff: null, appViewOrigin: null });
  });

  it("passes on where views are served from, signed in or not", async () => {
    const sandbox = "https://apps-sandbox.chat.example";
    for (const [answer, bff] of [
      [{ status: "unavailable", appViewOrigin: sandbox }, null],
      [{ status: "ready", bff: READY_PARTS, appViewOrigin: sandbox }, READY_PARTS],
    ] as const) {
      const h = harness([answer]);
      startBoot(h.deps);
      await settled();
      expect(h.views.at(-1)).toEqual({ kind: "ready", bff, appViewOrigin: sandbox });
    }
  });

  it("retries once quickly before saying the BFF cannot be reached", async () => {
    const h = harness([{ status: "unreachable" }, { status: "ready", bff: READY_PARTS, appViewOrigin: null }]);
    startBoot(h.deps);
    await settled();
    expect(h.waits).toEqual([QUICK_RETRY_MS]);
    expect(kinds(h.views)).toEqual(["loading", "ready"]);
  });

  it("never mounts the app on a guess: it explains, then retries in the background, online and on request", async () => {
    const h = harness([{ status: "unreachable" }, { status: "unreachable" }]);
    startBoot(h.deps);
    await settled();
    expect(kinds(h.views)).toEqual(["loading", "offline"]);
    expect(h.timers.map((t) => t.ms)).toEqual([BACKGROUND_RETRY_MS]);

    // The background retry fails too: still offline, next retry scheduled.
    h.fire();
    await settled();
    expect(kinds(h.views).slice(-2)).toEqual(["offline-retrying", "offline"]);
    expect(h.timers.filter((t) => t.live)).toHaveLength(1);

    // Back online: one more attempt, which succeeds.
    h.deps.probe = vi.fn(async () => ({ status: "ready", bff: READY_PARTS, appViewOrigin: null }) as BffProbe);
    for (const l of h.online) l();
    await settled();
    expect(h.views.at(-1)).toEqual({ kind: "ready", bff: READY_PARTS, appViewOrigin: null });
    expect(h.online.size).toBe(0);
    expect(h.timers.filter((t) => t.live)).toHaveLength(0);
    expect(h.views.filter((v) => v.kind === "ready")).toHaveLength(1);
  });

  it("retries when the user asks, one attempt at a time", async () => {
    const h = harness([{ status: "unreachable" }, { status: "unreachable" }]);
    startBoot(h.deps);
    await settled();
    const offline = h.views.at(-1) as Extract<BootView, { retry: () => void }>;
    let release: (p: BffProbe) => void = () => {};
    h.deps.probe = vi.fn(() => new Promise<BffProbe>((resolve) => (release = resolve)));
    offline.retry();
    offline.retry();
    expect(h.deps.probe).toHaveBeenCalledOnce();
    release({ status: "unavailable", appViewOrigin: null });
    await settled();
    expect(h.views.at(-1)).toEqual({ kind: "ready", bff: null, appViewOrigin: null });
  });

  it("says a throttled BFF is busy, skips the quick retry and tries again after the wait it asked for", async () => {
    const h = harness([
      { status: "busy", retryAfterMs: 60_000 },
      { status: "ready", bff: READY_PARTS, appViewOrigin: null },
    ]);
    startBoot(h.deps);
    await settled();
    expect(kinds(h.views)).toEqual(["loading", "busy"]);
    expect(h.waits).toEqual([]);
    expect(h.probe).toHaveBeenCalledOnce();
    expect(h.timers.map((t) => t.ms)).toEqual([60_000]);

    h.fire();
    await settled();
    expect(kinds(h.views).slice(-2)).toEqual(["busy-retrying", "ready"]);
    expect(h.views.at(-1)).toEqual({ kind: "ready", bff: READY_PARTS, appViewOrigin: null });
  });

  it("switches between busy and unreachable as the answers change, with the matching wait", async () => {
    const h = harness([{ status: "unreachable" }, { status: "busy" }, { status: "unreachable" }]);
    startBoot(h.deps);
    await settled();
    // The quick retry found it busy without a stated wait: the background interval is used.
    expect(kinds(h.views)).toEqual(["loading", "busy"]);
    expect(h.timers.map((t) => t.ms)).toEqual([BACKGROUND_RETRY_MS]);
    h.fire();
    await settled();
    expect(kinds(h.views).slice(-2)).toEqual(["busy-retrying", "offline"]);
    expect(h.timers.at(-1)?.ms).toBe(BACKGROUND_RETRY_MS);
  });

  it("keeps the busy wait within bounds", () => {
    expect(MIN_BUSY_WAIT_MS).toBe(5_000);
    expect(retryDelay({ status: "busy", retryAfterMs: 0 })).toBe(MIN_BUSY_WAIT_MS);
    expect(retryDelay({ status: "busy", retryAfterMs: 1_000 })).toBe(MIN_BUSY_WAIT_MS);
    expect(retryDelay({ status: "busy", retryAfterMs: 30_000 })).toBe(30_000);
    expect(retryDelay({ status: "busy", retryAfterMs: 86_400_000 })).toBe(MAX_BUSY_WAIT_MS);
    expect(retryDelay({ status: "busy" })).toBe(BACKGROUND_RETRY_MS);
    expect(retryDelay({ status: "unreachable" })).toBe(BACKGROUND_RETRY_MS);
  });

  it("treats a probe that throws as unreachable", async () => {
    const h = harness([]);
    h.deps.probe = vi.fn(async () => {
      throw new Error("boom");
    });
    startBoot(h.deps);
    await settled();
    expect(kinds(h.views)).toEqual(["loading", "offline"]);
  });
});
