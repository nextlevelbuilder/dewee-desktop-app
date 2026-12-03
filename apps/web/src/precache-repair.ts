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
  /** The manifest's subresource integrity for a cache key, if it has one. */
  getIntegrityForCacheKey(cacheKey: string): string | undefined;
  readonly strategy: { readonly cacheName: string };
}

export interface RepairOptions {
  cacheStorage?: Pick<CacheStorage, "open">;
  fetcher?: (request: Request) => Promise<Response>;
  /** Each fetch is abandoned after this long, so activation cannot hang on the network. */
  timeoutMs?: number;
  /** How many of the remaining entries are fetched at once, after the shell and its entry script. */
  concurrency?: number;
}

/** The module entry script a shell page loads, as a path (`/assets/index-….js`), or null. */
export function shellEntryScript(html: string): string | null {
  const tag = /<script\b[^>]*\btype="module"[^>]*>/i.exec(html)?.[0];
  return tag ? (/\bsrc="([^"]+)"/i.exec(tag)?.[1] ?? null) : null;
}

/**
 * Fetches and stores each precache entry missing from the cache, as the install step would,
 * and returns the URLs it put back. The shell comes first, then the entry script it loads,
 * then the rest a few at a time. A fetch that fails or times out (offline, for instance), or a
 * response that cannot be stored, is skipped: activation must not fail, and the next update
 * installs the entry again. A shell that loads an entry script outside this worker's manifest
 * belongs to a newer deploy and is not stored under this worker's revision.
 */
export async function restoreMissingEntries(precache: PrecacheEntries, options: RepairOptions = {}): Promise<string[]> {
  const { cacheStorage = caches, fetcher = fetch, timeoutMs = 10_000, concurrency = 4 } = options;
  const cache = await cacheStorage.open(precache.strategy.cacheName);
  const entries = precache.getURLsToCacheKeys();
  const restored: string[] = [];

  const download = async (url: string, cacheKey: string): Promise<Response | undefined> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const integrity = precache.getIntegrityForCacheKey(cacheKey);
      const response = await fetcher(
        new Request(url, {
          // A revisioned entry (its key carries the revision) bypasses the HTTP cache, as at install.
          cache: cacheKey === url ? "default" : "reload",
          credentials: "same-origin",
          signal: controller.signal,
          ...(integrity ? { integrity } : {}),
        }),
      );
      return response.ok && !response.redirected ? response : undefined;
    } catch {
      return undefined; // Unreachable or too slow now; the next update installs it.
    } finally {
      clearTimeout(timer);
    }
  };
  const restore = async (url: string, cacheKey: string, accept?: (response: Response) => Promise<boolean>) => {
    if (await cache.match(cacheKey)) return;
    const response = await download(url, cacheKey);
    if (!response || (accept && !(await accept(response.clone())))) return;
    try {
      await cache.put(cacheKey, response);
      restored.push(url);
    } catch {
      // Storage full or refused; the entry stays missing until the next update.
    }
  };

  const shell = [...entries].find(([url]) => new URL(url).pathname === "/index.html");
  const loadsOwnEntry = async (response: Response) => {
    const src = shellEntryScript(await response.text());
    return src !== null && entries.has(new URL(src, shell?.[0]).href);
  };
  let entry: string | undefined;
  if (shell) {
    await restore(shell[0], shell[1], loadsOwnEntry);
    const html = await (await cache.match(shell[1]))?.text();
    const src = html ? shellEntryScript(html) : null;
    entry = src ? new URL(src, shell[0]).href : undefined;
    const entryKey = entry ? entries.get(entry) : undefined;
    if (entry && entryKey) await restore(entry, entryKey);
  }

  const rest = [...entries].filter(([url]) => url !== shell?.[0] && url !== entry);
  const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
    for (let next = rest.shift(); next; next = rest.shift()) await restore(next[0], next[1]);
  });
  await Promise.all(workers);
  return restored;
}
