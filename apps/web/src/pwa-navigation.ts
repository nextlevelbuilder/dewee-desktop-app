/**
 * Page navigations in the service worker (vite.config.ts). A page's content policy, which
 * names the one origin the app may frame mini-app views from, arrives as a response header
 * from the Worker and follows its current setting. A cached page would keep the policy it
 * was cached with, possibly an origin since removed, so navigations always reach the
 * network. Only when the network fails is the precached app shell used, and then with
 * frames switched off (`frame-src 'none'`), which fails safe.
 *
 * Both functions are copied into the generated service worker by their source text, so they
 * use nothing but service worker globals: no imports and no other function from this file.
 */

/** True for a page navigation the app serves; `/api`, `/auth` and `/bff` are the server's own. */
export function isAppNavigation({ request, url }: { request: Request; url: URL }): boolean {
  return request.mode === "navigate" && !/^\/(api|auth|bff)(\/|\?|$)/.test(url.pathname);
}

/** The precached app shell with frames switched off, or undefined when none is cached. */
export async function offlineAppShell(): Promise<Response | undefined> {
  // Precached under a revision query; there is one app shell.
  const shell = await caches.match("/index.html", { ignoreSearch: true });
  if (!shell) return undefined;
  const headers = new Headers(shell.headers);
  const kept = (headers.get("content-security-policy") ?? "")
    .split(";")
    .map((directive) => directive.trim())
    .filter((directive) => directive !== "" && !/^frame-src(\s|$)/i.test(directive));
  headers.set("content-security-policy", [...kept, "frame-src 'none'"].join("; "));
  return new Response(shell.body, { status: shell.status, statusText: shell.statusText, headers });
}

/**
 * The service worker's navigation handling, spread into the workbox options in
 * `vite.config.ts`: no navigation is answered from the precache (not even `/`), and the one runtime route
 * sends every app navigation to the network, with the frames-off shell when that fails.
 */
export const navigationCaching = {
  navigateFallback: null,
  // The precache route runs before the navigation route and by default answers `/` with the
  // precached `index.html`, so a reload at the app's root would keep the old version and
  // its old content policy. With no directory index, `/` reaches the network like any page.
  directoryIndex: null,
  runtimeCaching: [
    {
      urlPattern: isAppNavigation,
      handler: "NetworkOnly" as const,
      options: { plugins: [{ handlerDidError: offlineAppShell }] },
    },
  ],
};
