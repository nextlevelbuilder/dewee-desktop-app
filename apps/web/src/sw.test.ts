import { beforeEach, describe, expect, it, vi } from "vitest";

/** Every Workbox call the service worker makes, in order. */
const calls = vi.hoisted(() => [] as { name: string; args: unknown[] }[]);
const record =
  (name: string) =>
  (...args: unknown[]) => {
    calls.push({ name, args });
  };

vi.mock("workbox-precaching", () => ({
  precacheAndRoute: record("precacheAndRoute"),
  cleanupOutdatedCaches: record("cleanupOutdatedCaches"),
  matchPrecache: vi.fn(),
}));
vi.mock("workbox-routing", () => ({ registerRoute: record("registerRoute") }));
vi.mock("workbox-strategies", () => ({
  NetworkOnly: class {
    constructor(readonly options: unknown) {}
  },
}));

const MANIFEST = [{ url: "index.html", revision: "r1" }];
let listeners: Record<string, (event: unknown) => void>;
const skipWaiting = vi.fn(async () => {});

beforeEach(async () => {
  calls.length = 0;
  listeners = {};
  skipWaiting.mockClear();
  vi.stubGlobal("self", {
    __WB_MANIFEST: MANIFEST,
    skipWaiting,
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners[type] = listener;
    },
  });
  vi.resetModules();
  await import("./sw");
});

describe("the service worker", () => {
  it("registers the navigation route before the precache, so every navigation reaches the network first", async () => {
    const { isAppNavigation, offlineAppShell } = await import("./pwa-navigation");
    expect(calls.map((c) => c.name)).toEqual(["registerRoute", "precacheAndRoute", "cleanupOutdatedCaches"]);
    const [match, strategy] = calls[0]?.args ?? [];
    expect(match).toBe(isAppNavigation);
    expect(strategy).toEqual({ options: { plugins: [{ handlerDidError: offlineAppShell }] } });
    expect(calls[1]?.args).toEqual([MANIFEST]);
  });

  it("activates a waiting update only when the page sends SKIP_WAITING", () => {
    listeners.message?.({ data: { type: "OTHER" } });
    expect(skipWaiting).not.toHaveBeenCalled();
    listeners.message?.({ data: { type: "SKIP_WAITING" } });
    expect(skipWaiting).toHaveBeenCalledTimes(1);
  });
});
