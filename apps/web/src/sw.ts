// The app's service worker, built by vite-plugin-pwa (injectManifest) to `/sw.js`.
// Type-checked with the WebWorker globals only (tsconfig.sw.json).
import { cleanupOutdatedCaches, precacheAndRoute } from "workbox-precaching";
import { registerRoute } from "workbox-routing";
import { NetworkOnly } from "workbox-strategies";
import { isAppNavigation, offlineAppShell } from "./pwa-navigation";

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Parameters<typeof precacheAndRoute>[0] };

// An update waits until the person chooses Reload now (src/pwa.ts), which sends this message.
self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") void self.skipWaiting();
});

// Routes match in the order they are registered, so this one comes before the precache:
// every page navigation reaches the network first, even for a URL the precache holds
// (`/`, `/index.html`, `/favicon.svg`), and gets the precached shell only when that fails.
registerRoute(isAppNavigation, new NetworkOnly({ plugins: [{ handlerDidError: offlineAppShell }] }));

// The public app shell only (vite.config.ts); never API responses or user content.
precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();
