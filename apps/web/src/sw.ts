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
// the active worker (see `staticRoutes` for why that matters).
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

/** A static routing rule (`InstallEvent.addRoutes`), which the WebWorker typings lack. */
interface StaticRule {
  condition: { urlPattern: string } | { requestMode: "navigate" };
  source: "network" | "cache" | "fetch-event";
}
type RoutableInstallEvent = ExtendableEvent & { addRoutes?: (rules: StaticRule[]) => Promise<void> };

/**
 * A path for a string `urlPattern`, written so it matches only itself: pattern syntax
 * characters are `\`-escaped, and a `:` also goes in a `{…}` group, because the pattern
 * string parser reads an escaped `:` outside a group as the end of a protocol and refuses it.
 */
function exactPath(path: string): string {
  return path.replace(/[:*?+(){}\\]/g, (char) => (char === ":" ? "{\\:}" : `\\${char}`));
}

/**
 * The routes this worker gives the browser at install, first match wins. String patterns are
 * resolved against this worker's URL, so they match this origin only.
 *
 * - The BFF (`/bff/…`: its calls and streams, and the sign-in and sign-in callback pages) goes
 *   straight to the network, navigations included. This worker never answers it.
 * - Other navigations come here: a failed one gets the offline app shell.
 * - Hashed build files (`/assets/…`) come straight from the precache's Cache Storage, which
 *   is what this worker would answer; one it does not hold goes to the network.
 * - The other precached files (the shell, icons, the web manifest) come here, so they work
 *   offline.
 * - Every other request on this origin (anything not precached) goes straight to the network.
 *   This worker never answers those.
 */
function staticRules(precached: readonly string[]): StaticRule[] {
  const others = precached.map((url) => new URL(url).pathname).filter((path) => !path.startsWith("/assets/"));
  return [
    { condition: { urlPattern: "/bff/*" }, source: "network" },
    { condition: { requestMode: "navigate" }, source: "fetch-event" },
    { condition: { urlPattern: "/assets/*" }, source: "cache" },
    ...[...new Set(others)].map((path): StaticRule => ({ condition: { urlPattern: exactPath(path) }, source: "fetch-event" })),
    { condition: { urlPattern: "/*" }, source: "network" },
  ];
}

/**
 * Keeps requests away from this worker when it does not need to answer them.
 *
 * In Chromium, a fetch event that reaches the outgoing worker within about 20 ms of
 * SKIP_WAITING restarts it, and the update's activation is then held for 5 minutes, Chromium's
 * longest wait for an outgoing worker. CI probe runs measured each kind of request sent from
 * another tab as Reload now is pressed, without and with these routes:
 * - BFF reads: held 6 of 6 runs, then 0 of 6;
 * - a lazy chunk: held 6 of 6, then 0 of 6;
 * - other requests on this origin: held 6 of 6, then 0 of 6;
 * - new tabs opening the app: held 2 of 6, then 0 of 6.
 * Navigations and the other precached files still come here, so a request for one of those in
 * that window can still hold an update.
 *
 * Only Chromium has the static routing API; elsewhere the fetch listener still sees every
 * request, as before. Rules the browser refuses leave everything to the fetch listener too,
 * and never fail the install.
 */
function staticRoutes(event: RoutableInstallEvent): Promise<void> {
  if (typeof event.addRoutes !== "function") return Promise.resolve();
  try {
    return event.addRoutes(staticRules([...precache.getURLsToCacheKeys().keys()])).catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(Promise.all([precache.install(event), staticRoutes(event)]));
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
