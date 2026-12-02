import { appViewProxyHeaders } from "@dewee/core";
import { describe, expect, it, vi } from "vitest";
import { appViewSandboxMiddleware, DEV_APP_VIEW_HOST } from "./app-view-sandbox";

const HOST = "http://localhost:5463";
const SANDBOX = `${DEV_APP_VIEW_HOST}:5463`;
const DOC = "<!doctype html><p>proxy</p>";

function call(req: { method?: string; url?: string; host?: string }) {
  const headers: Record<string, string> = {};
  const res = {
    statusCode: 0,
    body: undefined as string | undefined,
    setHeader: (name: string, value: string) => {
      headers[name] = value;
    },
    end(body?: string) {
      res.body = body;
    },
  };
  const next = vi.fn();
  appViewSandboxMiddleware(SANDBOX, DOC, HOST)({ method: req.method, url: req.url, headers: { host: req.host } }, res, next);
  return { status: res.statusCode, headers, body: res.body, passed: next.mock.calls.length > 0 };
}

describe("development view sandbox", () => {
  it("serves the proxy, with its policy header, at / on the sandbox host", () => {
    expect(call({ method: "GET", url: "/", host: SANDBOX })).toEqual({
      status: 200,
      headers: appViewProxyHeaders(HOST),
      body: DOC,
      passed: false,
    });
    expect(call({ method: "GET", url: "/?x=1", host: "Dewee-App-View.localhost:5463" }).status).toBe(200);
  });

  it("serves none of the app from the sandbox host", () => {
    for (const url of [
      "/index.html",
      "/@vite/client",
      "/src/main.tsx",
      "/node_modules/.vite/deps/react.js",
      "/bff/session",
      "/%",
      "//localhost:5463/",
    ]) {
      const res = call({ method: "GET", url, host: SANDBOX });
      expect([url, res.status, res.passed]).toEqual([url, 404, false]);
    }
    expect(call({ method: "POST", url: "/", host: SANDBOX }).status).toBe(405);
  });

  it("refuses the sandbox host name on any other port or with a trailing dot, never handing it to the app", () => {
    for (const host of [
      `${DEV_APP_VIEW_HOST}:5464`,
      DEV_APP_VIEW_HOST,
      `${DEV_APP_VIEW_HOST}.:5463`,
      `${DEV_APP_VIEW_HOST.toUpperCase()}.`,
    ]) {
      for (const url of ["/", "/@vite/client", "/src/main.tsx"]) {
        const res = call({ method: "GET", url, host });
        expect([host, url, res.status, res.passed]).toEqual([host, url, 404, false]);
      }
    }
  });

  it("leaves every other host to the dev server", () => {
    for (const host of ["localhost:5463", "127.0.0.1:5463", "x.dewee-app-view.localhost:5463", `${DEV_APP_VIEW_HOST}x:5463`, undefined]) {
      expect([host, call({ method: "GET", url: "/", host }).passed]).toEqual([host, true]);
    }
  });
});
