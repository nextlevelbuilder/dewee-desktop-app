import { describe, expect, it, vi } from "vitest";
import { restoreMissingEntries } from "./precache-repair";

const ORIGIN = "https://chat.example";
const SHELL = `${ORIGIN}/index.html`;
const SHELL_KEY = `${SHELL}?__WB_REVISION__=r3`;
const ENTRY = `${ORIGIN}/assets/index-v3.js`;

/** A precache with the given keys already stored, which records what is put back. */
function setup(stored: string[], fetcher: (request: Request) => Promise<Response>) {
  const store = new Map(stored.map((key) => [key, new Response("cached")]));
  const cache = {
    match: async (key: string) => store.get(key),
    put: vi.fn(async (key: string, response: Response) => void store.set(key, response)),
  };
  const precache = {
    getURLsToCacheKeys: () =>
      new Map([
        [SHELL, SHELL_KEY],
        [ENTRY, ENTRY],
      ]),
    strategy: { cacheName: "workbox-precache-v2-test" },
  };
  const open = vi.fn(async () => cache as unknown as Cache);
  const fetchSpy = vi.fn(fetcher);
  return { store, cache, precache, open, fetchSpy, run: () => restoreMissingEntries(precache, { open }, fetchSpy) };
}

describe("putting back precache entries another worker's cleanup removed", () => {
  it("fetches each missing entry and stores it under its own cache key, bypassing the HTTP cache for a revisioned one", async () => {
    const t = setup([], async (request) => new Response(`network ${new URL(request.url).pathname}`));
    expect(await t.run()).toEqual([SHELL, ENTRY]);
    expect(t.open).toHaveBeenCalledWith("workbox-precache-v2-test");
    expect(await t.store.get(SHELL_KEY)?.text()).toBe("network /index.html");
    expect(await t.store.get(ENTRY)?.text()).toBe("network /assets/index-v3.js");
    const [shellRequest, entryRequest] = t.fetchSpy.mock.calls.map(([request]) => request);
    expect([shellRequest?.url, shellRequest?.cache]).toEqual([SHELL, "reload"]);
    expect([entryRequest?.url, entryRequest?.cache]).toEqual([ENTRY, "default"]);
  });

  it("leaves entries that are still cached alone", async () => {
    const t = setup([SHELL_KEY, ENTRY], async () => new Response("network"));
    expect(await t.run()).toEqual([]);
    expect(t.fetchSpy).not.toHaveBeenCalled();
    expect(t.cache.put).not.toHaveBeenCalled();
  });

  it("never stores an error or a redirect, and never fails when the network is down", async () => {
    const redirected = new Response("moved");
    Object.defineProperty(redirected, "redirected", { value: true });
    const answers = [new Response("gone", { status: 404 }), redirected];
    expect(await setup([], async () => answers.shift() ?? new Response("")).run()).toEqual([]);
    const offline = setup([ENTRY], async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await offline.run()).toEqual([]);
    expect(offline.cache.put).not.toHaveBeenCalled();
  });
});
