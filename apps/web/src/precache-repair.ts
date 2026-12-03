/**
 * Every version of the service worker shares one precache, and Workbox's activate step
 * deletes each entry the activating worker's own manifest does not list. When an older
 * waiting worker activates while a newer one installs (Later, a new deploy, then Reload now),
 * it deletes the newer worker's entries, and the newer worker's activation then deletes the
 * older ones: the newer worker would run without its shell (`index.html`) and its new assets.
 * So after its own cleanup, a worker puts back any of its entries that are missing.
 */

/** What the repair needs from Workbox's `PrecacheController`. */
export interface PrecacheEntries {
  /** Each precached URL and the cache key it is stored under (with its revision). */
  getURLsToCacheKeys(): Map<string, string>;
  readonly strategy: { readonly cacheName: string };
}

/**
 * Fetches and stores each precache entry missing from the cache, as the install step would,
 * and returns the URLs it put back. A fetch that fails, offline for instance, or a response
 * that cannot be stored is skipped: activation must not fail, and the next update installs
 * the entry again.
 */
export async function restoreMissingEntries(
  precache: PrecacheEntries,
  cacheStorage: Pick<CacheStorage, "open"> = caches,
  fetcher: (request: Request) => Promise<Response> = fetch,
): Promise<string[]> {
  const cache = await cacheStorage.open(precache.strategy.cacheName);
  const restored: string[] = [];
  for (const [url, cacheKey] of precache.getURLsToCacheKeys()) {
    if (await cache.match(cacheKey)) continue;
    try {
      // A revisioned entry (its key carries the revision) bypasses the HTTP cache, as at install.
      const response = await fetcher(new Request(url, { cache: cacheKey === url ? "default" : "reload", credentials: "same-origin" }));
      if (!response.ok || response.redirected) continue;
      await cache.put(cacheKey, response);
      restored.push(url);
    } catch {
      // Unreachable now; the entry stays missing until the next update installs it.
    }
  }
  return restored;
}
