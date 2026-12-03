import { describe, expect, it, vi } from "vitest";
import { type RepairOptions, restoreMissingEntries, shellEntryScript } from "./precache-repair";

const ORIGIN = "https://chat.example";
const SHELL = `${ORIGIN}/index.html`;
const SHELL_KEY = `${SHELL}?__WB_REVISION__=r3`;
const ENTRY = `${ORIGIN}/assets/index-v3.js`;
const ICON = `${ORIGIN}/favicon.svg`;
const ICON_KEY = `${ICON}?__WB_REVISION__=i1`;
const ENTRY_INTEGRITY = "sha384-entry";

const shellHtml = (entry: string) => `<!doctype html><html><head><script type="module" crossorigin src="${entry}"></script></head></html>`;

/** Answers like the server: the shell loads this build's entry script; anything else echoes its path. */
const server = async (request: Request) => {
  const { pathname } = new URL(request.url);
  return new Response(pathname === "/index.html" ? shellHtml("/assets/index-v3.js") : `network ${pathname}`);
};

/** A precache with the given keys already stored, which records what is put back. */
function setup(stored: string[], fetcher: (request: Request) => Promise<Response>, extra: [string, string][] = []) {
  const store = new Map(stored.map((key) => [key, new Response("cached")]));
  const cache = {
    match: async (key: string) => store.get(key)?.clone(),
    put: vi.fn(async (key: string, response: Response) => void store.set(key, response)),
  };
  const precache = {
    getURLsToCacheKeys: () => new Map([[SHELL, SHELL_KEY], [ICON, ICON_KEY], [ENTRY, ENTRY], ...extra]),
    getIntegrityForCacheKey: (key: string) => (key === ENTRY ? ENTRY_INTEGRITY : undefined),
    strategy: { cacheName: "workbox-precache-v2-test" },
  };
  const open = vi.fn(async () => cache as unknown as Cache);
  const fetchSpy = vi.fn(fetcher);
  const requests = () => fetchSpy.mock.calls.map(([request]) => request);
  return {
    store,
    cache,
    open,
    fetchSpy,
    requests,
    run: (options: Omit<RepairOptions, "cacheStorage" | "fetcher"> = {}) =>
      restoreMissingEntries(precache, { cacheStorage: { open }, fetcher: fetchSpy, ...options }),
  };
}

describe("finding the entry script a shell loads", () => {
  it("reads the module script's source, whatever the attribute order", () => {
    expect(shellEntryScript(shellHtml("/assets/index-a.js"))).toBe("/assets/index-a.js");
    expect(shellEntryScript('<script src="/assets/x.js" type="module"></script>')).toBe("/assets/x.js");
    expect(shellEntryScript('<script src="/legacy.js"></script>')).toBeNull();
    expect(shellEntryScript("<p>no scripts</p>")).toBeNull();
  });
});

describe("putting back precache entries another worker's cleanup removed", () => {
  it("fetches the shell, then its entry script, then the rest, storing each under its own cache key", async () => {
    const t = setup([], server);
    expect(await t.run()).toEqual([SHELL, ENTRY, ICON]);
    expect(t.open).toHaveBeenCalledWith("workbox-precache-v2-test");
    expect(await t.store.get(SHELL_KEY)?.text()).toBe(shellHtml("/assets/index-v3.js"));
    expect(await t.store.get(ENTRY)?.text()).toBe("network /assets/index-v3.js");
    expect(await t.store.get(ICON_KEY)?.text()).toBe("network /favicon.svg");
    const [shell, entry, icon] = t.requests();
    // A revisioned entry (its key carries the revision) bypasses the HTTP cache, as at install.
    expect([shell?.url, shell?.cache, shell?.credentials]).toEqual([SHELL, "reload", "same-origin"]);
    expect([entry?.url, entry?.cache, entry?.integrity]).toEqual([ENTRY, "default", ENTRY_INTEGRITY]);
    expect([icon?.url, icon?.cache, icon?.integrity]).toEqual([ICON, "reload", ""]);
  });

  it("leaves entries that are still cached alone", async () => {
    const t = setup([SHELL_KEY, ENTRY, ICON_KEY], server);
    expect(await t.run()).toEqual([]);
    expect(t.fetchSpy).not.toHaveBeenCalled();
    expect(t.cache.put).not.toHaveBeenCalled();
  });

  it("does not store a shell that loads an entry script outside this worker's manifest", async () => {
    // The server already runs a newer deploy: its shell belongs to the next update.
    const t = setup([], async (request) =>
      new URL(request.url).pathname === "/index.html" ? new Response(shellHtml("/assets/index-v4.js")) : server(request),
    );
    expect((await t.run()).sort()).toEqual([ENTRY, ICON]);
    expect(t.store.has(SHELL_KEY)).toBe(false);
    const noScript = setup([], async () => new Response("<p>maintenance</p>"));
    expect((await noScript.run()).sort()).toEqual([ENTRY, ICON]);
    expect(noScript.store.has(SHELL_KEY)).toBe(false);
  });

  it("never stores an error or a redirect, and never fails when the network is down", async () => {
    const redirected = new Response("moved");
    Object.defineProperty(redirected, "redirected", { value: true });
    const answers = [new Response("gone", { status: 404 }), redirected, new Response("down", { status: 503 })];
    expect(await setup([], async () => answers.shift() ?? new Response("")).run()).toEqual([]);
    const offline = setup([ENTRY], async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await offline.run()).toEqual([]);
    expect(offline.cache.put).not.toHaveBeenCalled();
  });

  it("abandons a fetch that takes longer than the timeout and carries on", async () => {
    const t = setup(
      [SHELL_KEY, ENTRY],
      (request) =>
        new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
    expect(await t.run({ timeoutMs: 20 })).toEqual([]);
    expect(t.requests().map((r) => [r.url, r.signal.aborted])).toEqual([[ICON, true]]);
  });

  it("fetches the remaining entries a few at a time", async () => {
    const extra = Array.from({ length: 9 }, (_, i): [string, string] => [
      `${ORIGIN}/assets/chunk-${i}.js`,
      `${ORIGIN}/assets/chunk-${i}.js`,
    ]);
    let inFlight = 0;
    let most = 0;
    const t = setup(
      [SHELL_KEY, ENTRY],
      async (request) => {
        most = Math.max(most, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return server(request);
      },
      extra,
    );
    expect(await t.run({ concurrency: 3 })).toHaveLength(10);
    expect(most).toBe(3);
  });
});
