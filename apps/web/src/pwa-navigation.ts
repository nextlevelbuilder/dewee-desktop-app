/**
 * Page navigations in the service worker (`src/sw.ts`). A page's content policy, which
 * names the one origin the app may frame mini-app views from, arrives as a response header
 * from the Worker and follows its current setting. A cached page would keep the policy it
 * was cached with, possibly an origin since removed, so every navigation reaches the
 * network first, whatever its path: `/`, `/index.html`, or a precached file opened as a
 * page. Only when the network fails is the precached app shell used, and then with frames
 * switched off (`frame-src 'none'`), which fails safe.
 */

/** True for a page navigation the app serves; `/api`, `/auth` and `/bff` are the server's own. */
export function isAppNavigation({ request, url }: { request: Request; url: URL }): boolean {
  return request.mode === "navigate" && !/^\/(api|auth|bff)(\/|\?|$)/.test(url.pathname);
}

/**
 * The precached app shell with frames switched off, or undefined when none is cached.
 * `matchPrecache` reads the service worker's precache (`PrecacheController.matchPrecache`).
 */
export async function offlineAppShell(matchPrecache: (url: string) => Promise<Response | undefined>): Promise<Response | undefined> {
  const shell = await matchPrecache("index.html");
  if (!shell) return undefined;
  const headers = new Headers(shell.headers);
  const kept = (headers.get("content-security-policy") ?? "")
    .split(";")
    .map((directive) => directive.trim())
    .filter((directive) => directive !== "" && !/^frame-src(\s|$)/i.test(directive));
  headers.set("content-security-policy", [...kept, "frame-src 'none'"].join("; "));
  return new Response(shell.body, { status: shell.status, statusText: shell.statusText, headers });
}
