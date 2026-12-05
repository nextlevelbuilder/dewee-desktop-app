import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebPwaHost } from "./pwa";

type SwOptions = {
  onNeedRefresh?: () => void;
  onNeedReload?: () => void;
  onRegisteredSW?: (url: string, reg: ServiceWorkerRegistration | undefined) => void;
};

/**
 * The registration as vite-plugin-pwa's prompt mode drives it: each prompt adds one more
 * `controlling` listener that calls `onNeedReload`, and none is ever removed.
 */
const sw = vi.hoisted(() => ({
  options: {} as SwOptions,
  updateSW: vi.fn(async (_reload?: boolean) => {}),
  listeners: [] as Array<() => void>,
  waiting: null as object | null,
  controller: {} as object,
  /** How a waiting worker answers "do you precache this URL?" */
  precached: (() => false) as Answer,
}));

/** A waiting worker's answer: listed or not, no answer at all, or a worker that cannot be messaged. */
type Answer = (url: string) => boolean | "silent" | "throws";

/** A waiting worker, answering PRECACHES as `sw.ts` does, on the port sent with it. */
function newWorker() {
  return {
    postMessage(message: { type: string; url: string }, transfer: MessagePort[]) {
      const answer = sw.precached(message.url);
      if (answer === "throws") throw new DOMException("The worker is redundant.", "InvalidStateError");
      if (message.type === "PRECACHES" && answer !== "silent") transfer[0]?.postMessage(answer);
    },
  };
}

vi.mock("virtual:pwa-register", () => ({
  registerSW: (options: SwOptions) => {
    sw.options = options;
    return sw.updateSW;
  },
}));

/**
 * A browser window as far as the host uses it; storage can be blocked like a strict privacy
 * mode. `entry` is the page's own entry script; `precached` is how waiting workers answer
 * what they precache; `waitingAtLoad` is a worker already waiting when the page loaded.
 */
function stubBrowser({
  blockedStorage = false,
  entry,
  precached = () => false,
  waitingAtLoad = null,
}: {
  blockedStorage?: boolean;
  entry?: string;
  precached?: Answer;
  waitingAtLoad?: object | null;
} = {}) {
  sw.listeners = [];
  sw.waiting = waitingAtLoad;
  sw.precached = precached;
  sw.controller = {};
  const reload = vi.fn();
  const getRegistrations = vi.fn(async () => [] as ServiceWorkerRegistration[]);
  const values = new Map<string, string>();
  const storage = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => void values.set(k, v) };
  const read = () => {
    if (blockedStorage) throw new DOMException("The operation is insecure.", "SecurityError");
    return storage;
  };
  const win = { location: { reload }, addEventListener: vi.fn(), matchMedia: () => ({ matches: false }) };
  Object.defineProperty(win, "localStorage", { get: read });
  Object.defineProperty(win, "sessionStorage", { get: read });
  vi.stubGlobal("window", win);
  const serviceWorker = {
    getRegistrations,
    getRegistration: async () => ({ waiting: sw.waiting }),
    get controller() {
      return sw.controller;
    },
  };
  vi.stubGlobal("navigator", { userAgent: "test", maxTouchPoints: 0, serviceWorker });
  vi.stubGlobal("document", { querySelector: () => (entry ? { getAttribute: () => entry } : null) });
  // Nothing in the update flow fetches: a fetch served by the active worker just after
  // SKIP_WAITING holds the update's activation.
  const fetch = vi.fn(async () => new Response("", { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  fetchCalls = () => fetch.mock.calls.length;
  return { reload, getRegistrations, fetch };
}

/** A worker waits (a new one unless given) and the plugin prompts, as every open tab sees it. */
function updateWaiting(worker: object = newWorker()) {
  sw.waiting = worker;
  sw.options.onRegisteredSW?.("/sw.js", { waiting: worker } as unknown as ServiceWorkerRegistration);
  sw.listeners.push(() => sw.options.onNeedReload?.());
  sw.options.onNeedRefresh?.();
}

/** The waiting worker takes control of every open tab: each listener added so far runs. */
function takeOver() {
  sw.controller = sw.waiting ?? {};
  sw.waiting = null;
  for (const listener of sw.listeners) listener();
}

/** Waiting workers that precache `entry()`, as it is when asked. */
const deployed =
  (entry: () => string): Answer =>
  (url) =>
    url === `/${entry()}`;

beforeEach(() => {
  vi.useFakeTimers();
  sw.updateSW.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  expect(fetchCalls()).toBe(0);
});

let fetchCalls = () => 0;

describe("web PWA host updates", () => {
  it("never reloads a tab because another tab accepted the update", async () => {
    const browser = stubBrowser();
    const host = createWebPwaHost();
    updateWaiting();
    expect(host.getSnapshot()).toMatchObject({ updateReady: true, reloadRequired: false });
    // Another tab chose Reload now; the new version takes control of this one too.
    takeOver();
    expect(browser.reload).not.toHaveBeenCalled();
    expect(host.getSnapshot()).toMatchObject({ updateReady: false, reloadRequired: true });
    // When this tab is ready, it only reloads: nothing is left to activate.
    await host.applyUpdate();
    expect(sw.updateSW).not.toHaveBeenCalled();
    expect(browser.reload).toHaveBeenCalledTimes(1);
  });

  it("reloads the tab where the user chose Reload now once the update controls it", async () => {
    const browser = stubBrowser();
    const host = createWebPwaHost();
    updateWaiting();
    await host.applyUpdate();
    expect(sw.updateSW).toHaveBeenCalledWith(true);
    expect(browser.reload).not.toHaveBeenCalled();
    takeOver();
    expect(browser.reload).toHaveBeenCalledTimes(1);
  });

  it("reloads once for one takeover, however many prompts came before it", async () => {
    const browser = stubBrowser();
    const host = createWebPwaHost();
    // Later on one update, then a newer one waits: two prompts, so two takeover listeners.
    updateWaiting();
    updateWaiting();
    await host.applyUpdate();
    takeOver();
    expect(browser.reload).toHaveBeenCalledTimes(1);
  });

  it("does not ask a page that already runs the waiting version, and activates it without a reload", async () => {
    const browser = stubBrowser({ entry: "/assets/index-NEW.js", precached: deployed(() => "assets/index-NEW.js") });
    const host = createWebPwaHost();
    updateWaiting();
    await vi.waitFor(() => expect(sw.updateSW).toHaveBeenCalledWith(false));
    // The waiting worker was asked; nothing went through the active one.
    expect(browser.fetch).not.toHaveBeenCalled();
    expect(host.getSnapshot()).toMatchObject({ updateReady: false, reloadRequired: false });
    // The new worker takes control: this page runs that version already, so nothing changes.
    takeOver();
    expect(browser.reload).not.toHaveBeenCalled();
    expect(host.getSnapshot()).toMatchObject({ updateReady: false, reloadRequired: false });
  });

  it("asks about a worker postponed before this page loaded, and activates only the newer one silently", async () => {
    // Later on v2; v3 is deployed; an online reload runs v3 while v2 still waits.
    const postponed = newWorker();
    const browser = stubBrowser({
      entry: "/assets/index-V3.js",
      precached: deployed(() => "assets/index-V3.js"),
      waitingAtLoad: postponed,
    });
    const host = createWebPwaHost();
    updateWaiting(postponed);
    await vi.waitFor(() => expect(host.getSnapshot().updateReady).toBe(true));
    expect(sw.updateSW).not.toHaveBeenCalled();
    // v3 installs and replaces v2 as the waiting worker: that is the version this page runs.
    updateWaiting();
    await vi.waitFor(() => expect(sw.updateSW).toHaveBeenCalledWith(false));
    expect(sw.updateSW).toHaveBeenCalledTimes(1);
    takeOver();
    expect(browser.reload).not.toHaveBeenCalled();
    expect(host.getSnapshot()).toMatchObject({ updateReady: false, reloadRequired: false });
  });

  it("still reloads when the user chose Reload now on a postponed update while a newer one activates silently", async () => {
    const postponed = newWorker();
    const browser = stubBrowser({
      entry: "/assets/index-V3.js",
      precached: deployed(() => "assets/index-V3.js"),
      waitingAtLoad: postponed,
    });
    const host = createWebPwaHost();
    updateWaiting(postponed);
    await vi.waitFor(() => expect(host.getSnapshot().updateReady).toBe(true));
    updateWaiting();
    await vi.waitFor(() => expect(sw.updateSW).toHaveBeenCalledWith(false));
    // The prompt is still on screen and the user accepts it.
    await host.applyUpdate();
    takeOver();
    expect(browser.reload).toHaveBeenCalledTimes(1);
  });

  it("asks for a later update in the same tab after a silent activation, and reloads once accepted", async () => {
    let entry = "assets/index-NEW.js";
    const browser = stubBrowser({ entry: "/assets/index-NEW.js", precached: deployed(() => entry) });
    const host = createWebPwaHost();
    updateWaiting();
    await vi.waitFor(() => expect(sw.updateSW).toHaveBeenCalledWith(false));
    takeOver();
    // A newer build is deployed while this tab stays open.
    entry = "assets/index-NEWER.js";
    updateWaiting();
    await vi.waitFor(() => expect(host.getSnapshot().updateReady).toBe(true));
    await host.applyUpdate();
    expect(sw.updateSW).toHaveBeenLastCalledWith(true);
    takeOver();
    expect(browser.reload).toHaveBeenCalledTimes(1);
  });

  it("is told when another tab takes a later update after a silent activation", async () => {
    let entry = "assets/index-NEW.js";
    const browser = stubBrowser({ entry: "/assets/index-NEW.js", precached: deployed(() => entry) });
    const host = createWebPwaHost();
    updateWaiting();
    await vi.waitFor(() => expect(sw.updateSW).toHaveBeenCalledWith(false));
    takeOver();
    entry = "assets/index-NEWER.js";
    updateWaiting();
    await vi.waitFor(() => expect(host.getSnapshot().updateReady).toBe(true));
    // Another tab chose Reload now.
    takeOver();
    expect(browser.reload).not.toHaveBeenCalled();
    expect(host.getSnapshot()).toMatchObject({ updateReady: false, reloadRequired: true });
  });

  it("forgets a silent activation that never took control once a newer update waits", async () => {
    let entry = "assets/index-NEW.js";
    const browser = stubBrowser({ entry: "/assets/index-NEW.js", precached: deployed(() => entry) });
    const host = createWebPwaHost();
    updateWaiting();
    await vi.waitFor(() => expect(sw.updateSW).toHaveBeenCalledWith(false));
    // No takeover yet: a newer build installs first, which this page does not run.
    entry = "assets/index-NEWER.js";
    updateWaiting();
    await vi.waitFor(() => expect(host.getSnapshot().updateReady).toBe(true));
    // Another tab chose Reload now: this tab runs an older version and must be told.
    takeOver();
    expect(browser.reload).not.toHaveBeenCalled();
    expect(host.getSnapshot()).toMatchObject({ updateReady: false, reloadRequired: true });
  });

  it("asks when the waiting worker brings another version, does not answer, or cannot be asked", async () => {
    const cases: Answer[] = [deployed(() => "assets/index-OTHER.js"), () => "silent", () => "throws"];
    for (const precached of cases) {
      stubBrowser({ entry: "/assets/index-NEW.js", precached });
      sw.updateSW.mockClear();
      const host = createWebPwaHost();
      updateWaiting();
      // A worker that never answers is given up on after a while.
      await vi.advanceTimersByTimeAsync(3_000);
      await vi.waitFor(() => expect(host.getSnapshot().updateReady).toBe(true));
      expect(sw.updateSW).not.toHaveBeenCalled();
    }
  });

  it("keeps the offline app shell on a plain reload", () => {
    const browser = stubBrowser();
    createWebPwaHost().reload();
    expect(browser.reload).toHaveBeenCalledTimes(1);
    expect(browser.getRegistrations).not.toHaveBeenCalled();
  });
});

describe("web PWA host with blocked storage", () => {
  it("starts, remembers the hint for this page only, and can still reload from the network", async () => {
    const browser = stubBrowser({ blockedStorage: true });
    const host = createWebPwaHost();
    expect(host.getSnapshot().installHintDismissed).toBe(false);
    expect(() => host.dismissInstallHint()).not.toThrow();
    expect(host.getSnapshot().installHintDismissed).toBe(true);
    await host.reloadFromNetwork();
    expect(browser.getRegistrations).toHaveBeenCalled();
    expect(browser.reload).toHaveBeenCalledTimes(1);
  });
});
