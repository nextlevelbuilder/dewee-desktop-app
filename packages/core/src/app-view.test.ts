import { describe, expect, it } from "vitest";
import vectors from "../../../contracts/app-view/vectors.json";
import {
  APP_VIEW_CSP,
  APP_VIEW_HOST_PLACEHOLDER,
  appViewCsp,
  appViewOrigin,
  appViewProxyHeaders,
  appViewSandboxResponse,
  fillAppViewProxy,
  isAppViewOrigin,
} from "./app-view";

describe("MCP Apps view proxy contract", () => {
  it("builds the policy header every host serves, from the shared vectors", () => {
    expect(vectors.placeholder).toBe(APP_VIEW_HOST_PLACEHOLDER);
    for (const { frameAncestors, header } of vectors.csp) {
      expect(appViewCsp(frameAncestors)).toBe(header);
      expect(appViewProxyHeaders(frameAncestors)["content-security-policy"]).toBe(header);
    }
  });

  it("forbids every frame navigation, all network and anything loaded from the proxy's own origin", () => {
    for (const directive of [
      "default-src 'none'",
      "frame-src 'none'",
      "child-src 'none'",
      "connect-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
    ]) {
      expect(APP_VIEW_CSP).toContain(directive);
    }
    expect(APP_VIEW_CSP).not.toMatch(/'self'|https?:|\*|frame-ancestors/);
  });

  it("accepts only exact origins, by the shared vectors", () => {
    for (const { value, valid } of vectors.origins) expect([value, isAppViewOrigin(value)]).toEqual([value, valid]);
  });

  it("refuses the schemes that name no server, even on localhost, and keeps the desktop schemes", () => {
    const denied = ["javascript", "data", "vbscript", "blob", "file", "about"];
    for (const scheme of denied) {
      const value = `${scheme}://localhost`;
      expect([value, isAppViewOrigin(value)]).toEqual([value, false]);
      // The shared vectors carry each one, so the desktop twin is held to the same rule.
      expect(vectors.origins).toContainEqual({ value, valid: false });
    }
    expect(isAppViewOrigin("tauri://localhost")).toBe(true);
    expect(isAppViewOrigin("dewee-app://localhost")).toBe(true);
    expect(appViewOrigin("javascript://localhost", "https://chat.dewee.sh")).toBeNull();
  });

  it("turns views off without an origin, with an invalid one, or with the app's own", () => {
    expect(appViewOrigin(undefined, "https://chat.dewee.sh")).toBeNull();
    expect(appViewOrigin("", "https://chat.dewee.sh")).toBeNull();
    expect(appViewOrigin("https://chat.dewee.sh", "https://chat.dewee.sh")).toBeNull();
    expect(appViewOrigin("http://apps.example.com", "https://chat.dewee.sh")).toBeNull();
    expect(appViewOrigin("https://apps-sandbox.chat.dewee.sh", "https://chat.dewee.sh")).toBe("https://apps-sandbox.chat.dewee.sh");
    expect(appViewOrigin("http://dewee-app.localhost", "http://tauri.localhost")).toBe("http://dewee-app.localhost");
    // The proxy must be able to name the app as its host.
    expect(appViewOrigin("https://apps-sandbox.chat.dewee.sh", "https://my_host.example")).toBeNull();
    expect(appViewOrigin("https://apps-sandbox.chat.dewee.sh", "http://192.168.1.5:5173")).toBeNull();
  });

  it("sends the policy as a header with no framing veto other than its own, and stores nothing", () => {
    const headers = appViewProxyHeaders("https://chat.dewee.sh");
    expect(headers["cache-control"]).toBe("no-store");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["referrer-policy"]).toBe("no-referrer");
    expect(Object.keys(headers)).not.toContain("x-frame-options");
    expect(Object.keys(headers)).not.toContain("set-cookie");
    expect(() => appViewProxyHeaders("https://a.example https://b.example")).toThrow();
    expect(() => appViewCsp("'self'")).toThrow();
  });

  it("fills the host origin into the one placeholder, and refuses anything that is not one exact origin", () => {
    const template = `<script>const HOST = "${APP_VIEW_HOST_PLACEHOLDER}";</script>`;
    expect(fillAppViewProxy(template, "https://chat.dewee.sh")).toBe('<script>const HOST = "https://chat.dewee.sh";</script>');
    expect(fillAppViewProxy(template, "tauri://localhost")).toBe('<script>const HOST = "tauri://localhost";</script>');
    expect(() => fillAppViewProxy(template, 'https://x.example";alert(1)//')).toThrow();
    expect(() => fillAppViewProxy(template, "https://x.example</script>")).toThrow();
    expect(() => fillAppViewProxy("<p>no placeholder</p>", "https://chat.dewee.sh")).toThrow();
    expect(() => fillAppViewProxy(template + template, "https://chat.dewee.sh")).toThrow();
  });
  it("serves the proxy at / and nothing else from the sandbox origin", () => {
    const doc = "<!doctype html><p>proxy</p>";
    const host = "https://chat.dewee.sh";
    expect(appViewSandboxResponse("GET", "/", doc, host)).toEqual({ status: 200, headers: appViewProxyHeaders(host), body: doc });
    expect(appViewSandboxResponse("HEAD", "/", doc, host)).toEqual({ status: 200, headers: appViewProxyHeaders(host), body: null });
    for (const path of ["/index.html", "/bff", "/bff/session", "/api/x", "/@vite/client", "/src/main.tsx", "//", "/assets/app.js", ""]) {
      const res = appViewSandboxResponse("GET", path, doc, host);
      expect([path, res.status, res.body]).toEqual([path, 404, "Not found"]);
      expect(res.headers["content-security-policy"]).toBe("default-src 'none'; frame-ancestors 'none'");
      expect(res.headers["cache-control"]).toBe("no-store");
    }
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS", "get"]) {
      const res = appViewSandboxResponse(method, "/", doc, host);
      expect([method, res.status, res.headers.allow, res.body]).toEqual([method, 405, "GET, HEAD", "Method not allowed"]);
    }
  });
});
