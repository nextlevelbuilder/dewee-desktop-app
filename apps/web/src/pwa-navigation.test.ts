import { afterEach, describe, expect, it, vi } from "vitest";
import { isAppNavigation, navigationCaching, offlineAppShell } from "./pwa-navigation";

const APP_POLICY =
  "default-src 'self'; script-src 'self'; connect-src 'self'; frame-src https://old-sandbox.example; frame-ancestors 'none'; base-uri 'none'";

function cached(response: Response | undefined) {
  const match = vi.fn(async (_request: RequestInfo | URL, _options?: CacheQueryOptions) => response?.clone());
  vi.stubGlobal("caches", { match });
  return match;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("service worker page navigations", () => {
  it("always reach the network: no navigation is answered from the precache while online", () => {
    // The built service worker is checked too, after the build (dev/check-service-worker.mjs).
    expect(navigationCaching.navigateFallback).toBeNull();
    // The precache route is registered first; without this it answers `/` with index.html.
    expect(navigationCaching.directoryIndex).toBeNull();
    const navigation = { request: { mode: "navigate" } as Request, url: new URL("https://chat.example/chat/ops?app=lich") };
    const routes = navigationCaching.runtimeCaching.filter((route) => route.urlPattern(navigation));
    expect(routes.map((route) => route.handler)).toEqual(["NetworkOnly"]);
    expect(routes[0]?.options.plugins).toEqual([{ handlerDidError: offlineAppShell }]);
  });

  it("are the app's page loads only, never the server's own paths", () => {
    const nav = (path: string, mode: RequestMode = "navigate") => {
      const request = { mode } as Request;
      return isAppNavigation({ request, url: new URL(`https://chat.example${path}`) });
    };
    expect(nav("/")).toBe(true);
    expect(nav("/chat/ops?app=lich")).toBe(true);
    expect(nav("/apiary")).toBe(true);
    for (const path of ["/api", "/api/x", "/auth?x=1", "/bff/session", "/bff"]) expect([path, nav(path)]).toEqual([path, false]);
    expect(nav("/", "cors")).toBe(false);
  });

  it("fall back offline to the app shell with frames off, whatever origin it was cached with", async () => {
    const match = cached(
      new Response("<!doctype html><title>Dewee Chat</title>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": APP_POLICY, "x-frame-options": "DENY" },
      }),
    );
    const res = await offlineAppShell();
    expect(match).toHaveBeenCalledWith("/index.html", { ignoreSearch: true });
    const policy = res?.headers.get("content-security-policy") ?? "";
    expect(policy).not.toContain("old-sandbox.example");
    expect(policy.split("; ").filter((d) => d.startsWith("frame-src"))).toEqual(["frame-src 'none'"]);
    // Everything else in the policy and the page is kept.
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("connect-src 'self'");
    expect(res?.headers.get("x-frame-options")).toBe("DENY");
    expect([res?.status, await res?.text()]).toEqual([200, "<!doctype html><title>Dewee Chat</title>"]);
  });

  it("switch frames off even for a shell cached without a policy, and give nothing when none is cached", async () => {
    cached(new Response("<!doctype html>", { headers: { "content-type": "text/html" } }));
    expect((await offlineAppShell())?.headers.get("content-security-policy")).toBe("frame-src 'none'");
    cached(undefined);
    expect(await offlineAppShell()).toBeUndefined();
  });
});
