import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebPwaHost } from "./pwa";

type SwOptions = {
  onNeedRefresh?: () => void;
  onNeedReload?: () => void;
  onRegisteredSW?: (url: string, reg: ServiceWorkerRegistration | undefined) => void;
};

const sw = vi.hoisted(() => ({
  options: {} as SwOptions,
  updateSW: vi.fn(async (_reload?: boolean) => {}),
}));

vi.mock("virtual:pwa-register", () => ({
  registerSW: (options: SwOptions) => {
    sw.options = options;
    return sw.updateSW;
  },
}));

/**
 * A browser window as far as the host uses it; storage can be blocked like a strict privacy
 * mode. `entry` is the page's own entry script; `deployedWorker` is what `/sw.js` answers now.
 */
function stubBrowser({
  blockedStorage = false,
  entry,
  deployedWorker,
}: {
  blockedStorage?: boolean;
  entry?: string;
  deployedWorker?: () => Promise<Response>;
} = {}) {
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
  vi.stubGlobal("navigator", { userAgent: "test", maxTouchPoints: 0, serviceWorker: { getRegistrations } });
  vi.stubGlobal("document", { querySelector: () => (entry ? { getAttribute: () => entry } : null) });
  const fetch = vi.fn(deployedWorker ?? (async () => new Response("", { status: 404 })));
  vi.stubGlobal("fetch", fetch);
  return { reload, getRegistrations, fetch };
}

/** The service worker found a new version waiting, as every open tab sees it. */
function updateWaiting() {
  sw.options.onRegisteredSW?.("/sw.js", { waiting: {} } as ServiceWorkerRegistration);
  sw.options.onNeedRefresh?.();
}

beforeEach(() => {
  vi.useFakeTimers();
  sw.updateSW.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("web PWA host updates", () => {
  it("never reloads a tab because another tab accepted the update", async () => {
    const browser = stubBrowser();
    const host = createWebPwaHost();
    updateWaiting();
    expect(host.getSnapshot()).toMatchObject({ updateReady: true, reloadRequired: false });
    // Another tab chose Reload now; the new version takes control of this one too.
    sw.options.onNeedReload?.();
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
    sw.options.onNeedReload?.();
    expect(browser.reload).toHaveBeenCalledTimes(1);
  });

  it("does not ask a page that already runs the waiting version, and activates it without a reload", async () => {
    const browser = stubBrowser({
      entry: "/assets/index-NEW.js",
      deployedWorker: async () => new Response('precacheAndRoute([{url:"assets/index-NEW.js",revision:null}])'),
    });
    const host = createWebPwaHost();
    updateWaiting();
    await vi.waitFor(() => expect(sw.updateSW).toHaveBeenCalledWith(false));
    expect(browser.fetch).toHaveBeenCalledWith("/sw.js", { cache: "no-store" });
    expect(host.getSnapshot()).toMatchObject({ updateReady: false, reloadRequired: false });
    // The new worker takes control: this page runs that version already, so nothing changes.
    sw.options.onNeedReload?.();
    expect(browser.reload).not.toHaveBeenCalled();
    expect(host.getSnapshot()).toMatchObject({ updateReady: false, reloadRequired: false });
  });

  it("asks for a later update in the same tab after a silent activation, and reloads once accepted", async () => {
    let deployed = "assets/index-NEW.js";
    const browser = stubBrowser({
      entry: "/assets/index-NEW.js",
      deployedWorker: async () => new Response(`precacheAndRoute([{url:"${deployed}",revision:null}])`),
    });
    const host = createWebPwaHost();
    updateWaiting();
    await vi.waitFor(() => expect(sw.updateSW).toHaveBeenCalledWith(false));
    sw.options.onNeedReload?.();
    // A newer build is deployed while this tab stays open.
    deployed = "assets/index-NEWER.js";
    updateWaiting();
    await vi.waitFor(() => expect(host.getSnapshot().updateReady).toBe(true));
    await host.applyUpdate();
    expect(sw.updateSW).toHaveBeenLastCalledWith(true);
    sw.options.onNeedReload?.();
    expect(browser.reload).toHaveBeenCalledTimes(1);
  });

  it("is told when another tab takes a later update after a silent activation", async () => {
    let deployed = "assets/index-NEW.js";
    const browser = stubBrowser({
      entry: "/assets/index-NEW.js",
      deployedWorker: async () => new Response(`precacheAndRoute([{url:"${deployed}",revision:null}])`),
    });
    const host = createWebPwaHost();
    updateWaiting();
    await vi.waitFor(() => expect(sw.updateSW).toHaveBeenCalledWith(false));
    sw.options.onNeedReload?.();
    deployed = "assets/index-NEWER.js";
    updateWaiting();
    await vi.waitFor(() => expect(host.getSnapshot().updateReady).toBe(true));
    // Another tab chose Reload now.
    sw.options.onNeedReload?.();
    expect(browser.reload).not.toHaveBeenCalled();
    expect(host.getSnapshot()).toMatchObject({ updateReady: false, reloadRequired: true });
  });

  it("asks when the deployed worker brings another version, or cannot be read", async () => {
    const cases: Array<() => Promise<Response>> = [
      async () => new Response('precacheAndRoute([{url:"assets/index-OTHER.js",revision:null}])'),
      async () => new Response("", { status: 503 }),
      async () => {
        throw new TypeError("offline");
      },
    ];
    for (const deployedWorker of cases) {
      stubBrowser({ entry: "/assets/index-NEW.js", deployedWorker });
      sw.updateSW.mockClear();
      const host = createWebPwaHost();
      updateWaiting();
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
