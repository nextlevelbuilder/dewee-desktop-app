import { afterEach, describe, expect, it, vi } from "vitest";

const precache = vi.hoisted(() => ({ matchPrecache: vi.fn<(url: string) => Promise<Response | undefined>>() }));
vi.mock("workbox-precaching", () => precache);

import { isAppNavigation, offlineAppShell } from "./pwa-navigation";

const APP_POLICY =
  "default-src 'self'; script-src 'self'; connect-src 'self'; frame-src https://old-sandbox.example; frame-ancestors 'none'; base-uri 'none'";

function cached(response: Response | undefined) {
  precache.matchPrecache.mockImplementation(async () => response?.clone());
}

afterEach(() => {
  precache.matchPrecache.mockReset();
});

describe("service worker page navigations", () => {
  it("are every page load the app serves, whatever its path, never the server's own paths", () => {
    const nav = (path: string, mode: RequestMode = "navigate") => {
      const request = { mode } as Request;
      return isAppNavigation({ request, url: new URL(`https://chat.example${path}`) });
    };
    // Including URLs the precache holds: the navigation route is registered before it (src/sw.ts).
    for (const path of ["/", "/index", "/index.html", "/index.html?utm_source=x", "/favicon.svg", "/chat/ops?app=lich", "/apiary"]) {
      expect([path, nav(path)]).toEqual([path, true]);
    }
    for (const path of ["/api", "/api/x", "/auth?x=1", "/bff/session", "/bff"]) expect([path, nav(path)]).toEqual([path, false]);
    expect(nav("/", "cors")).toBe(false);
  });

  it("fall back offline to the precached app shell with frames off, whatever origin it was cached with", async () => {
    cached(
      new Response("<!doctype html><title>Dewee Chat</title>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": APP_POLICY, "x-frame-options": "DENY" },
      }),
    );
    const res = await offlineAppShell();
    expect(precache.matchPrecache).toHaveBeenCalledWith("index.html");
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
