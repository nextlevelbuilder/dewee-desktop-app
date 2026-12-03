// The app's service worker, built by vite-plugin-pwa (injectManifest) to `/sw.js`.
// Type-checked with the WebWorker globals only (tsconfig.sw.json).
import { type PrecacheController as Controller, cleanupOutdatedCaches, PrecacheController, PrecacheRoute } from "workbox-precaching";
import { registerRoute } from "workbox-routing";
import { NetworkOnly } from "workbox-strategies";
import { restoreMissingEntries } from "./precache-repair";
import { isAppNavigation, offlineAppShell } from "./pwa-navigation";

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Parameters<Controller["addToCacheList"]>[0] };

// The public app shell only (vite.config.ts); never API responses or user content.
const precache = new PrecacheController();
precache.addToCacheList(self.__WB_MANIFEST);

// An update waits until the person chooses Reload now (src/pwa.ts), which sends SKIP_WAITING.
// A page also asks a waiting worker whether it precaches the page's own entry script
// (PRECACHES, answered on the port sent with it), to tell whether the page already runs the
// waiting version. Asking this worker, not fetching `/sw.js`, keeps the question away from
// the active worker. A fetch it serves within about 20 ms of SKIP_WAITING restarts it, and
// the waiting worker's activation was then observed to be held well past the page's fallback
// (inferred from timing in CI traces, not from Chromium's source).
self.addEventListener("message", (event) => {
  const data: unknown = event.data;
  if (typeof data !== "object" || data === null) return;
  const { type, url } = data as { type?: unknown; url?: unknown };
  if (type === "SKIP_WAITING") void self.skipWaiting();
  if (type === "PRECACHES" && typeof url === "string") {
    let listed = false;
    try {
      listed = precache.getCacheKeyForURL(new URL(url, self.location.href).href) !== undefined;
    } catch {
      /* not a URL: not listed */
    }
    event.ports[0]?.postMessage(listed);
  }
});

// Routes match in the order they are registered, so this one comes before the precache:
// every page navigation reaches the network first, even for a URL the precache holds
// (`/`, `/index.html`, `/favicon.svg`), and gets the precached shell only when that fails.
registerRoute(
  isAppNavigation,
  new NetworkOnly({ plugins: [{ handlerDidError: () => offlineAppShell((url) => precache.matchPrecache(url)) }] }),
);
registerRoute(new PrecacheRoute(precache));

self.addEventListener("install", (event) => {
  event.waitUntil(precache.install(event));
});
// Workbox's cleanup deletes what this worker's manifest does not list, which can include
// entries an older worker's cleanup removed from under this one (src/precache-repair.ts);
// once it is done, this worker puts its own missing entries back.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    precache
      .activate(event)
      .then(() => restoreMissingEntries(precache))
      .then((restored) => {
        if (import.meta.env.DEV && restored.length) console.info("[sw] restored precache entries", restored);
      }),
  );
});
cleanupOutdatedCaches();
