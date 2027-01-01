import { appViewProxyHeaders, fillAppViewProxy } from "@dewee/core/app-view";
import { DEVBOX_ACTION_TIMEOUT_MS } from "@dewee/core/devbox-routes";
import { afterEach, describe, expect, it, vi } from "vitest";
import proxyTemplate from "../../../contracts/app-view/proxy.html";
import { ACCOUNT_HEADER } from "./account-header";
import type { WorkerVars } from "./config";
import { handle } from "./handler";
import { CSRF_COOKIE, CSRF_HEADER, LOGIN_COOKIE, SESSION_COOKIE } from "./http";
import { READINESS_TIMEOUT_MS, READY_TTL_MS } from "./issuer-readiness";
import { loggableCode, MAX_TOKEN_BODY, pkceChallenge, readJson } from "./oauth";
import { safeReturnPath } from "./return-path";
import { EMPTY_WORKSPACES_TTL_MS } from "./session-store";
import { SIGN_IN_FAILURES, SIGN_IN_QUERY } from "./sign-in-reasons";
import { APP, cookieValue, createHarness, type Harness, INDEX_HTML, ISSUER, SECRET, setCookies, VARS } from "./test-harness";

const req = (path: string, init: RequestInit & { cookies?: Record<string, string> } = {}) => {
  const headers = new Headers(init.headers);
  if (init.cookies) {
    headers.set(
      "cookie",
      Object.entries(init.cookies)
        .map(([k, v]) => `${k}=${v}`)
        .join("; "),
    );
  }
  return new Request(`${APP}${path}`, { ...init, headers });
};

/** Runs a complete sign-in and returns the browser's cookies. */
async function signIn(h: Harness, returnTo = "/chat"): Promise<{ session: string; csrf: string }> {
  const start = await handle(req(`/bff/auth/login?return_to=${encodeURIComponent(returnTo)}`), h.deps);
  const login = cookieValue(start, LOGIN_COOKIE)!;
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const back = await handle(req(`/bff/auth/callback?code=dfc_code&state=${state}`, { cookies: { [LOGIN_COOKIE]: login } }), h.deps);
  return { session: cookieValue(back, SESSION_COOKIE)!, csrf: cookieValue(back, CSRF_COOKIE)! };
}

/** The account the fake issuer signs in by default. */
const ACCOUNT = "u_1";
/** A Knowledge Base document id (a UUID). */
const DOC = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";
/** A connector id: an MCP server's UUID under its kind. */
const MCP = `mcp_${DOC}`;

const postJson = (path: string, body: unknown, c: { session: string; csrf: string }, headers: Record<string, string> = {}) =>
  req(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: APP,
      [CSRF_HEADER]: c.csrf,
      [ACCOUNT_HEADER]: ACCOUNT,
      "sec-fetch-site": "same-origin",
      ...headers,
    },
    body: JSON.stringify(body),
    cookies: { [SESSION_COOKIE]: c.session, [CSRF_COOKIE]: c.csrf },
  });

/** Every token the fake issuer minted so far: none may ever reach the browser. */
function mintedTokens(): string[] {
  return [...Array(10).keys()].flatMap((i) => [`dfa_access_${i + 1}`, `dfr_refresh_${i + 1}`]).concat(SECRET);
}

async function expectNoSecrets(res: Response): Promise<void> {
  const text = `${[...res.headers].map(([k, v]) => `${k}: ${v}`).join("\n")}\n${await res.clone().text()}`;
  for (const t of mintedTokens()) expect(text).not.toContain(t);
}

describe("static assets", () => {
  it("serves hashed assets immutable and the service worker and manifest revalidated, with security headers", async () => {
    const h = createHarness();
    const hashed = await handle(req("/assets/index-abc123.js"), h.deps);
    expect(hashed.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    for (const path of ["/sw.js", "/manifest.webmanifest", "/", "/chat/deep/link"]) {
      const res = await handle(req(path), h.deps);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-cache");
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("frame-ancestors 'none'");
      // No view sandbox origin is configured, so the app frames nothing.
      expect(csp).toContain("frame-src 'none';");
      // Self-hosted fonts and no inline styles: nothing outside this origin, nothing inline.
      expect(csp).toContain("style-src 'self';");
      expect(csp).toContain("font-src 'self';");
      expect(csp).toContain("media-src blob:;");
      expect(res.headers.get("permissions-policy")).toContain("camera=(), microphone=(self)");
      expect(csp).toContain("connect-src 'self' https://*.livekit.cloud wss://*.livekit.cloud;");
      expect(csp.replace("https://*.livekit.cloud", "")).not.toMatch(/unsafe-inline|unsafe-eval|https:\/\//);
      expect(res.headers.get("strict-transport-security")).toMatch(/^max-age=\d+/);
      expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("never answers a missing file or an unknown BFF path with the SPA page", async () => {
    const h = createHarness();
    const chunk = await handle(req("/assets/missing-chunk.js"), h.deps);
    expect(chunk.status).toBe(404);
    expect((await handle(req("/missing-icon.png"), h.deps)).status).toBe(404);
    // An app route whose last segment has a dot is still the app.
    const deepLink = await handle(req("/apps/com.example.crm"), h.deps);
    expect(deepLink.status).toBe(200);
    expect(await deepLink.text()).toContain("<!doctype");
    const bff = await handle(req("/bff/unknown"), h.deps);
    expect(bff.status).toBe(404);
    expect(bff.headers.get("content-type")).toContain("application/json");
    expect(await bff.text()).not.toContain("<!doctype");
  });

  it("refuses writes to static paths", async () => {
    const res = await handle(req("/", { method: "POST" }), createHarness().deps);
    expect(res.status).toBe(405);
  });
});

describe("mini-app view sandbox origin", () => {
  const SANDBOX = "https://apps-sandbox.staging.chat.example";
  const WITH_VIEWS = { ...VARS, DEWEE_CHAT_APP_VIEW_ORIGIN: SANDBOX };
  const atSandbox = (path: string, init: RequestInit = {}) => new Request(`${SANDBOX}${path}`, init);

  /** A harness that records whether a request reached the app's assets or any session. */
  function watched(vars: WorkerVars = WITH_VIEWS) {
    const h = createHarness(vars);
    const assets = vi.spyOn(h.deps.assets, "fetch");
    const session = vi.spyOn(h.deps, "session");
    return { h, assets, session };
  }

  it("serves the view proxy at /, for this app's origin, with its own policy header and nothing of the app's", async () => {
    const { h, assets } = watched();
    const res = await handle(atSandbox("/"), h.deps);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(fillAppViewProxy(proxyTemplate, APP));
    expect(Object.fromEntries(res.headers)).toEqual(appViewProxyHeaders(APP));
    expect(res.headers.get("x-frame-options")).toBeNull();
    expect(setCookies(res)).toEqual([]);
    const head = await handle(atSandbox("/", { method: "HEAD" }), h.deps);
    expect([head.status, await head.text()]).toEqual([200, ""]);
    expect(assets).not.toHaveBeenCalled();
  });

  it("serves no app page, asset or BFF route from the sandbox origin, even with a session cookie", async () => {
    const h = createHarness(WITH_VIEWS);
    const c = await signIn(h);
    const assets = vi.spyOn(h.deps.assets, "fetch");
    const session = vi.spyOn(h.deps, "session");
    const cookie = `${SESSION_COOKIE}=${c.session}; ${CSRF_COOKIE}=${c.csrf}`;
    for (const path of [
      "/index.html",
      "/chat",
      "/sw.js",
      "/assets/index-abc123.js",
      "/manifest.webmanifest",
      "/bff",
      "/bff/session",
      "/bff/auth/login",
      "/bff/api/workspaces",
    ]) {
      const res = await handle(atSandbox(path, { headers: { cookie } }), h.deps);
      expect([path, res.status, setCookies(res)]).toEqual([path, 404, []]);
      expect(await res.text()).not.toContain("Dewee Chat");
    }
    const post = await handle(atSandbox("/bff/auth/logout", { method: "POST", headers: { cookie, origin: SANDBOX } }), h.deps);
    expect(post.status).toBe(404);
    expect((await handle(atSandbox("/", { method: "POST" }), h.deps)).status).toBe(405);
    expect(assets).not.toHaveBeenCalled();
    expect(session).not.toHaveBeenCalled();
  });

  it("lets the app frame only the sandbox origin, and tells the page where it is", async () => {
    const { h } = watched();
    const page = await handle(req("/"), h.deps);
    expect(await page.text()).toBe(INDEX_HTML);
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain(`frame-src ${SANDBOX};`);
    expect(csp).toContain("frame-ancestors 'none'");
    const body = (await (await handle(req("/bff/session"), h.deps)).json()) as { appViewOrigin: string | null };
    expect(body.appViewOrigin).toBe(SANDBOX);
  });

  it("tells a page where views are served from with sign-in off or unconfigured, as the demo start-up needs", async () => {
    for (const vars of [
      { ...WITH_VIEWS, DEWEE_CHAT_SIGN_IN_ENABLED: "0" },
      { ...WITH_VIEWS, DEWEE_CHAT_WEB_CLIENT_SECRET: undefined },
    ]) {
      const h = createHarness(vars);
      const body = (await (await handle(req("/bff/session"), h.deps)).json()) as { signIn: string; appViewOrigin: string | null };
      expect(body).toMatchObject({ signIn: "unavailable", appViewOrigin: SANDBOX });
      expect((await handle(req("/"), h.deps)).headers.get("content-security-policy")).toContain(`frame-src ${SANDBOX};`);
      expect((await handle(atSandbox("/"), h.deps)).status).toBe(200);
    }
  });

  it("turns views off when the setting is unset, malformed or the app's own origin", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const value of [
      undefined,
      "",
      "https://Apps.example",
      "https://apps.example/",
      "http://apps.example",
      "https://a.example https://b.example",
      // A browser reports this origin without its default port, so it could never match.
      "https://apps.example:443",
      APP,
      // Desktop-only forms: a deployed page must never frame a port on the user's machine.
      "http://localhost:5174",
      "http://x.localhost",
      "dewee-app://localhost",
      // The app's own host name on another port: it would share the app's cookies.
      `${APP}:8443`,
    ]) {
      const { h, assets } = watched({ ...VARS, DEWEE_CHAT_APP_VIEW_ORIGIN: value });
      const body = (await (await handle(req("/bff/session"), h.deps)).json()) as { appViewOrigin: string | null };
      expect([value, body.appViewOrigin]).toEqual([value, null]);
      expect((await handle(req("/"), h.deps)).headers.get("content-security-policy")).toContain("frame-src 'none';");
      // Nothing answers as the sandbox: a request there is the app's, as for any other host.
      if (value?.startsWith("http"))
        expect(await (await handle(new Request(`${value.split(" ")[0]?.replace(/\/$/, "")}/`), h.deps)).text()).not.toContain(
          "sandbox-proxy-ready",
        );
      expect(assets).toHaveBeenCalled();
    }
    const logged = error.mock.calls.map(([line]) => String(line));
    // Each set but unusable value is reported, by setting name only; unset is not an error.
    expect(logged.filter((line) => line.includes("DEWEE_CHAT_APP_VIEW_ORIGIN"))).toHaveLength(10);
    expect(logged.join("\n")).not.toMatch(/apps\.example|localhost|dewee-app/);
    error.mockRestore();
  });

  it("reports an unusable setting once, not on every session read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const h = createHarness({ ...VARS, DEWEE_CHAT_APP_VIEW_ORIGIN: "https://once.example:443" });
    for (let i = 0; i < 3; i++) await handle(req("/bff/session"), h.deps);
    expect(error.mock.calls.filter(([line]) => String(line).includes("DEWEE_CHAT_APP_VIEW_ORIGIN"))).toHaveLength(1);
    error.mockRestore();
  });

  it("refuses every other form of the sandbox host name: never the app, its service worker, the BFF or a cookie", async () => {
    const h = createHarness(WITH_VIEWS);
    const assets = vi.spyOn(h.deps.assets, "fetch");
    const session = vi.spyOn(h.deps, "session");
    const host = new URL(SANDBOX).host;
    for (const base of [
      `http://${host}`,
      `https://${host}:8443`,
      `https://${host}.`,
      `https://${host}.:8443`,
      `http://${host.toUpperCase()}:80`,
    ]) {
      for (const path of ["/", "/sw.js", "/index.html", "/chat", "/bff/session", "/bff/auth/login"]) {
        const res = await handle(new Request(`${base}${path}`), h.deps);
        expect([base, path, res.status, setCookies(res)]).toEqual([base, path, 404, []]);
        expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'");
      }
      const post = await handle(new Request(`${base}/bff/auth/logout`, { method: "POST", headers: { origin: base } }), h.deps);
      expect(post.status).toBe(404);
    }
    expect(assets).not.toHaveBeenCalled();
    expect(session).not.toHaveBeenCalled();
    // The exact origin still gets the proxy, and the app's host is untouched.
    expect((await handle(atSandbox("/"), h.deps)).status).toBe(200);
    expect(await (await handle(req("/"), h.deps)).text()).toBe(INDEX_HTML);
  });

  it("turns views off for a sandbox on another scheme than a local app", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // A local http app must not frame a deployed https sandbox: both stay on the developer's machine.
    const app = "http://localhost:8787";
    const h = createHarness({ ...VARS, APP_ORIGIN: app, DEWEE_CHAT_APP_VIEW_ORIGIN: SANDBOX });
    const body = (await (await handle(new Request(`${app}/bff/session`), h.deps)).json()) as { appViewOrigin: string | null };
    expect(body.appViewOrigin).toBeNull();
    expect((await handle(new Request(`${app}/`), h.deps)).headers.get("content-security-policy")).toContain("frame-src 'none';");
    vi.restoreAllMocks();
  });

  it("turns views off for an app origin the proxy cannot name as its host", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const app = "https://my_app.example";
    const h = createHarness({ ...VARS, APP_ORIGIN: app, DEWEE_CHAT_APP_VIEW_ORIGIN: SANDBOX });
    const sandbox = await handle(atSandbox("/"), h.deps);
    expect(await sandbox.text()).toBe(INDEX_HTML);
    expect(sandbox.headers.get("content-security-policy")).toContain("frame-src 'none';");
    const body = (await (await handle(new Request(`${app}/bff/session`), h.deps)).json()) as { appViewOrigin: string | null };
    expect(body.appViewOrigin).toBeNull();
    vi.restoreAllMocks();
  });
});
describe("session endpoint and capability", () => {
  it("reports sign-in unavailable while the environment has it switched off or unconfigured", async () => {
    for (const vars of [
      { ...VARS, DEWEE_CHAT_SIGN_IN_ENABLED: "0" },
      { ...VARS, DEWEE_CHAT_WEB_CLIENT_SECRET: undefined },
      { ...VARS, DEWEE_ISSUER: "http://issuer.example" },
    ]) {
      const h = createHarness(vars);
      const body = (await (await handle(req("/bff/session"), h.deps)).json()) as { signIn: string; session: unknown };
      expect(body.signIn).toBe("unavailable");
      expect(body.session).toBeNull();
      const login = await handle(req("/bff/auth/login"), h.deps);
      expect(login.headers.get("location")).toBe("/login?sign_in=unavailable");
    }
  });

  it("returns display identity and the CSRF token, never a token", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const res = await handle(req("/bff/session", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    const body = (await res.clone().json()) as { signIn: string; session: { user: { displayName: string } }; csrfToken: string };
    expect(body.signIn).toBe("available");
    expect(body.session.user.displayName).toBe("An");
    expect(body.csrfToken).toBe(c.csrf);
    expect(res.headers.get("cache-control")).toBe("no-store");
    await expectNoSecrets(res);
  });

  it("says where the server's console is, as its server check named it at sign-in, and only a well-formed origin", async () => {
    const CONSOLE = "https://console.example";
    for (const [meta, expected] of [
      [() => Response.json({ console_origin: CONSOLE }), CONSOLE],
      [() => Response.json({ console_origin: null }), null],
      [() => Response.json({ console_origin: `${CONSOLE}/app` }), null],
      [() => Response.json({ console_origin: "http://console.example" }), null],
      [() => new Response("Not Found", { status: 404 }), null],
      [() => new Response("down", { status: 503 }), null],
    ] as const) {
      const h = createHarness();
      h.upstream.routes.set("GET /api/client/v1/meta", meta);
      const c = await signIn(h);
      const res = await handle(req("/bff/session", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
      expect(((await res.json()) as { session: { consoleOrigin: unknown } }).session.consoleOrigin).toBe(expected);
      // Read once, when the sign-in started: a session read never asks for it.
      expect(h.upstream.callsTo("/api/client/v1/meta")).toHaveLength(1);
    }
  });

  it("reads the console origin again with a token refresh, and keeps the last one when the check has no usable answer", async () => {
    const h = createHarness();
    const meta = (route: () => Response) => h.upstream.routes.set("GET /api/client/v1/meta", route);
    const named = (origin: string | null) => () => Response.json({ console_origin: origin });
    meta(named("https://old-console.example"));
    const c = await signIn(h);
    const consoleNow = async () => {
      const res = await handle(req("/bff/session", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
      return ((await res.json()) as { session: { consoleOrigin: unknown } }).session.consoleOrigin;
    };
    meta(named("https://new-console.example"));
    // The access token still holds: nothing is refreshed, so nothing is read.
    expect(await consoleNow()).toBe("https://old-console.example");
    for (const [route, expected] of [
      [named("https://new-console.example"), "https://new-console.example"],
      [() => new Response("down", { status: 503 }), "https://new-console.example"],
      [named(null), null],
    ] as const) {
      meta(route);
      h.clock.now += 900_000;
      expect(await consoleNow()).toBe(expected);
    }
    const reads = h.upstream.callsTo("/api/client/v1/meta");
    expect(reads).toHaveLength(4);
    // It carries no credential.
    for (const read of reads)
      expect([read.headers.get("authorization"), read.headers.get("cookie"), read.body]).toEqual([null, null, undefined]);
  });

  it("says who runs the issuer: Dewee Cloud on Dewee's own domain, else a self-hosted server", async () => {
    for (const [issuer, kind] of [
      ["https://app.dewee.sh", "cloud"],
      ["https://dewee.sh", "cloud"],
      ["https://staging.app.dewee.sh", "cloud"],
      [ISSUER, "self-hosted"],
      ["https://dewee.acme.example", "self-hosted"],
      // Only a host under the domain is Dewee's: a look-alike name is not.
      ["https://notdewee.sh", "self-hosted"],
      ["https://dewee.sh.acme.example", "self-hosted"],
    ] as const) {
      const h = createHarness({ ...VARS, DEWEE_ISSUER: issuer });
      const body = (await (await handle(req("/bff/session"), h.deps)).json()) as { issuer: string; issuerKind: string };
      expect([issuer, body.issuer, body.issuerKind]).toEqual([issuer, issuer, kind]);
    }
    const off = createHarness({ ...VARS, DEWEE_CHAT_SIGN_IN_ENABLED: "0" });
    const body = (await (await handle(req("/bff/session"), off.deps)).json()) as { issuerKind: unknown };
    expect(body.issuerKind).toBeNull();
  });

  it("refuses a cross-site read", async () => {
    const res = await handle(req("/bff/session", { headers: { "sec-fetch-site": "cross-site" } }), createHarness().deps);
    expect(res.status).toBe(403);
  });
});

describe("sign-in", () => {
  it("redirects to the authorize endpoint with PKCE S256, state and the exact redirect URI", async () => {
    const h = createHarness();
    const res = await handle(req("/bff/auth/login?return_to=/chat"), h.deps);
    expect(res.status).toBe(302);
    const target = new URL(res.headers.get("location")!);
    expect(`${target.origin}${target.pathname}`).toBe(`${ISSUER}/oauth/client/authorize`);
    expect(target.searchParams.get("client_id")).toBe("dewee-chat-web");
    expect(target.searchParams.get("redirect_uri")).toBe(`${APP}/bff/auth/callback`);
    expect(target.searchParams.get("code_challenge_method")).toBe("S256");
    expect(target.searchParams.get("scope")).toBe("workspaces chat work usage knowledge activity connectors");
    expect(target.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(target.searchParams.has("client_secret")).toBe(false);
    const login = setCookies(res).find((c) => c.startsWith(`${LOGIN_COOKIE}=`))!;
    expect(login).toContain("HttpOnly");
    expect(login).toContain("Secure");
    expect(login).toContain("SameSite=Lax");
    expect(login).toContain("Path=/");
  });

  it.each([
    ["knows workspace search, switched on", () => Response.json({ supports: { workspace_search: true } }), true],
    ["knows workspace search, switched off", () => Response.json({ supports: { workspace_search: false } }), true],
    ["an older server without it", () => Response.json({ contract_version: "2026-12-15", supports: { chat_files: true } }), false],
    ["no server check (404)", () => new Response("Not Found", { status: 404 }), false],
    ["a failing server check", () => new Response("down", { status: 503 }), false],
  ])("asks for the devices and search scopes only from a server whose check knows workspace search: %s", async (_label, meta, asked) => {
    const h = createHarness();
    h.upstream.routes.set("GET /api/client/v1/meta", meta);
    const res = await handle(req("/bff/auth/login"), h.deps);
    expect(res.status).toBe(302);
    const scope = new URL(res.headers.get("location")!).searchParams.get("scope");
    expect(scope).toBe(
      asked
        ? "workspaces chat work usage knowledge activity connectors devices search"
        : "workspaces chat work usage knowledge activity connectors",
    );
    const check = h.upstream.callsTo("/api/client/v1/meta");
    expect(check).toHaveLength(1);
    expect(check[0]?.headers.get("authorization")).toBeNull();
  });

  it.each([
    ["served", { workspace_search: true, devbox: true }, "", " devices search devbox"],
    [
      "served, with a page that proved its controls",
      { workspace_search: true, devbox: true },
      "?controls=1",
      " devices search workspace_controls devbox",
    ],
    ["served by a server without workspace search", { devbox: true }, "", " devbox"],
    [
      "served with its actions",
      { workspace_search: true, devbox: true, devbox_control: true },
      "",
      " devices search devbox devbox_control",
    ],
    [
      "served with its actions and setup cards",
      { workspace_search: true, devbox: true, devbox_control: true, setup_actions: true },
      "?controls=1",
      " devices search workspace_controls devbox devbox_control actions agents",
    ],
    ["served with its actions switched off", { devbox: true, devbox_control: false }, "", " devbox"],
    ["served with an answer about its actions that is not a boolean", { devbox: true, devbox_control: "true" }, "", " devbox"],
    ["not served, though its actions are", { workspace_search: true, devbox: false, devbox_control: true }, "", " devices search"],
    ["not named, though its actions are", { devbox_control: true }, "", ""],
    ["switched off", { workspace_search: true, devbox: false }, "", " devices search"],
    ["not a boolean", { workspace_search: true, devbox: "true" }, "", " devices search"],
    ["not named", { workspace_search: true }, "", " devices search"],
  ])("asks for the devbox scope only from a server whose check says exactly true: %s", async (_label, supports, query, added) => {
    const h = createHarness();
    h.upstream.routes.set("GET /api/client/v1/meta", () => Response.json({ supports }));
    const res = await handle(req(`/bff/auth/login${query}`), h.deps);
    expect(res.status).toBe(302);
    const scope = new URL(res.headers.get("location")!).searchParams.get("scope");
    expect(scope).toBe(`workspaces chat work usage knowledge activity connectors${added}`);
  });

  it.each([
    ["the page says so and the check knows workspace search", "?controls=1", true, true],
    ["the page says so but the check does not know workspace search", "?controls=1", false, false],
    ["the page says something else", "?controls=yes", true, false],
    ["the page says nothing", "", true, false],
  ])("asks for workspace_controls only when a signed-in page proved it: %s", async (_label, query, known, asked) => {
    const h = createHarness();
    h.upstream.routes.set("GET /api/client/v1/meta", () => Response.json({ supports: known ? { workspace_search: true } : {} }));
    const res = await handle(req(`/bff/auth/login${query}`), h.deps);
    expect(res.status).toBe(302);
    const base = `workspaces chat work usage knowledge activity connectors${known ? " devices search" : ""}`;
    expect(new URL(res.headers.get("location")!).searchParams.get("scope")).toBe(asked ? `${base} workspace_controls` : base);
  });

  it.each([
    [
      "signed in with workspace_controls",
      "?controls=1",
      { workspace_search: true, computer_policy: true },
      " devices search workspace_controls computer_policy",
    ],
    ["without workspace_controls", "", { workspace_search: true, computer_policy: true }, " devices search"],
    ["without workspace search", "?controls=1", { computer_policy: true }, ""],
    ["from a server without the scope", "?controls=1", { workspace_search: true }, " devices search workspace_controls"],
    [
      "from a check that is not exactly true",
      "?controls=1",
      { workspace_search: true, computer_policy: "true" },
      " devices search workspace_controls",
    ],
  ])("asks for computer_policy only with workspace_controls: %s", async (_label, query, supports, added) => {
    const h = createHarness();
    h.upstream.routes.set("GET /api/client/v1/meta", () => Response.json({ supports }));
    const res = await handle(req(`/bff/auth/login${query}`), h.deps);
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location")!).searchParams.get("scope")).toBe(
      `workspaces chat work usage knowledge activity connectors${added}`,
    );
  });

  it.each([
    ["native chat supported", { collab: true, setup_actions: true }, " actions agents collab"],
    ["unknown native chat capability", { collab: "true" }, ""],
    ["the check says so", { workspace_search: true, setup_actions: true }, " devices search actions agents"],
    ["the check says so, without workspace search", { setup_actions: true }, " actions agents"],
    [
      "the check says so, with DevBoxes too",
      { workspace_search: true, devbox: true, setup_actions: true },
      " devices search devbox actions agents",
    ],
    ["the check says so for both, without workspace search", { devbox: true, setup_actions: true }, " devbox actions agents"],
    ["the check says they are off, with DevBoxes on", { devbox: true, setup_actions: false }, " devbox agents"],
    ["the check says they are off", { workspace_search: true, setup_actions: false }, " devices search agents"],
    ["the check says something else", { workspace_search: true, setup_actions: "true" }, " devices search"],
    ["an older server", { workspace_search: true }, " devices search"],
  ])("asks for the setup cards' scope only when the check says exactly true: %s", async (_label, supports, added) => {
    const h = createHarness();
    h.upstream.routes.set("GET /api/client/v1/meta", () => Response.json({ supports }));
    const res = await handle(req("/bff/auth/login"), h.deps);
    expect(new URL(res.headers.get("location")!).searchParams.get("scope")).toBe(
      `workspaces chat work usage knowledge activity connectors${added}`,
    );
  });

  it("refuses a sign-in started from another site", async () => {
    const res = await handle(req("/bff/auth/login", { headers: { "sec-fetch-site": "cross-site" } }), createHarness().deps);
    expect(res.status).toBe(403);
  });

  it("completes: exchanges with the secret and verifier, sets the session cookie, returns to the app", async () => {
    const h = createHarness();
    const start = await handle(req("/bff/auth/login?return_to=/chat?x=1"), h.deps);
    const target = new URL(start.headers.get("location")!);
    const login = cookieValue(start, LOGIN_COOKIE)!;
    const back = await handle(
      req(`/bff/auth/callback?code=dfc_code&state=${target.searchParams.get("state")}`, { cookies: { [LOGIN_COOKIE]: login } }),
      h.deps,
    );
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe("/chat?x=1");
    const exchange = h.upstream.callsTo("/api/client/v1/auth/exchange")[0]!.body as Record<string, string>;
    expect(exchange.client_secret).toBe(SECRET);
    expect(exchange.redirect_uri).toBe(`${APP}/bff/auth/callback`);
    expect(await pkceChallenge(exchange.code_verifier!)).toBe(target.searchParams.get("code_challenge"));
    const session = setCookies(back).find((c) => c.startsWith(`${SESSION_COOKIE}=`))!;
    expect(session).toMatch(/^__Host-dewee_session=[A-Za-z0-9_-]{43}; Path=\/; Secure; SameSite=Lax; Max-Age=\d+; HttpOnly$/);
    expect(setCookies(back).find((c) => c.startsWith(`${LOGIN_COOKIE}=`))).toContain("Max-Age=0");
    await expectNoSecrets(back);
  });

  it("rejects a state mismatch without spending the code", async () => {
    const h = createHarness();
    const start = await handle(req("/bff/auth/login"), h.deps);
    const login = cookieValue(start, LOGIN_COOKIE)!;
    const back = await handle(req("/bff/auth/callback?code=dfc_code&state=forged", { cookies: { [LOGIN_COOKIE]: login } }), h.deps);
    expect(back.headers.get("location")).toBe("/login?sign_in=failed");
    expect(cookieValue(back, SESSION_COOKIE)).toBeUndefined();
    expect(h.upstream.callsTo("/api/client/v1/auth/exchange")).toHaveLength(0);
  });

  it("lets a forged cross-site callback burn nothing: the real return still signs in", async () => {
    const h = createHarness();
    const start = await handle(req("/bff/auth/login?return_to=/chat"), h.deps);
    const login = cookieValue(start, LOGIN_COOKIE)!;
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    // A top-level navigation from another site carries the Lax login cookie.
    for (const forged of ["/bff/auth/callback?state=x", "/bff/auth/callback?code=c&state=x", "/bff/auth/callback?error=access_denied"]) {
      const res = await handle(req(forged, { headers: { "sec-fetch-site": "cross-site" }, cookies: { [LOGIN_COOKIE]: login } }), h.deps);
      expect(res.headers.get("location")).toBe("/login?sign_in=failed");
      // The browser keeps its login cookie: nothing is cleared for a return that is not this sign-in's.
      expect(setCookies(res).some((c) => c.startsWith(`${LOGIN_COOKIE}=`))).toBe(false);
    }
    const back = await handle(req(`/bff/auth/callback?code=dfc_code&state=${state}`, { cookies: { [LOGIN_COOKIE]: login } }), h.deps);
    expect(back.headers.get("location")).toBe("/chat");
    expect(cookieValue(back, SESSION_COOKIE)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(h.upstream.callsTo("/api/client/v1/auth/exchange")).toHaveLength(1);
  });

  it("lets the latest of two parallel sign-ins finish, and tells the older tab it continued in the other one", async () => {
    const h = createHarness();
    const stateOf = (res: Response) => new URL(res.headers.get("location")!).searchParams.get("state")!;
    const a = await handle(req("/bff/auth/login?return_to=/a"), h.deps);
    const aId = cookieValue(a, LOGIN_COOKIE)!;
    // The second start comes from the same browser, so it carries the first one's login cookie.
    const b = await handle(req("/bff/auth/login?return_to=/b", { cookies: { [LOGIN_COOKIE]: aId } }), h.deps);
    const cookie = { [LOGIN_COOKIE]: cookieValue(b, LOGIN_COOKIE)! };
    // The replaced pending sign-in is gone; only the newer one can complete.
    expect(h.storages.get(aId)?.data.size).toBe(0);
    const firstBack = await handle(req(`/bff/auth/callback?code=dfc_code&state=${stateOf(a)}`, { cookies: cookie }), h.deps);
    expect(firstBack.headers.get("location")).toBe("/login?sign_in=superseded");
    expect(setCookies(firstBack).some((c) => c.startsWith(`${LOGIN_COOKIE}=`))).toBe(false);
    // A state that was never this browser's is still a plain failure.
    const forged = await handle(req("/bff/auth/callback?code=dfc_code&state=forged", { cookies: cookie }), h.deps);
    expect(forged.headers.get("location")).toBe("/login?sign_in=failed");
    expect(h.upstream.callsTo("/api/client/v1/auth/exchange")).toHaveLength(0);
    // Tab A's return did not spend tab B's sign-in.
    const secondBack = await handle(req(`/bff/auth/callback?code=dfc_code&state=${stateOf(b)}`, { cookies: cookie }), h.deps);
    expect(secondBack.headers.get("location")).toBe("/b");
    expect(cookieValue(secondBack, SESSION_COOKIE)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("remembers a chain of replaced sign-ins, and never touches a session through the login cookie", async () => {
    const h = createHarness();
    const stateOf = (res: Response) => new URL(res.headers.get("location")!).searchParams.get("state")!;
    const first = await handle(req("/bff/auth/login"), h.deps);
    const second = await handle(req("/bff/auth/login", { cookies: { [LOGIN_COOKIE]: cookieValue(first, LOGIN_COOKIE)! } }), h.deps);
    const third = await handle(req("/bff/auth/login", { cookies: { [LOGIN_COOKIE]: cookieValue(second, LOGIN_COOKIE)! } }), h.deps);
    const cookie = { [LOGIN_COOKIE]: cookieValue(third, LOGIN_COOKIE)! };
    for (const older of [first, second]) {
      const back = await handle(req(`/bff/auth/callback?code=dfc_code&state=${stateOf(older)}`, { cookies: cookie }), h.deps);
      expect(back.headers.get("location")).toBe("/login?sign_in=superseded");
    }
    // A login cookie that names a signed-in session (never the case for a real browser) ends nothing.
    const c = await signIn(h);
    await handle(req("/bff/auth/login", { cookies: { [LOGIN_COOKIE]: c.session } }), h.deps);
    const still = (await (await handle(req("/bff/session", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps)).json()) as {
      session: unknown;
    };
    expect(still.session).not.toBeNull();
  });

  it("refuses a callback without the browser's login cookie, and a replayed callback", async () => {
    const h = createHarness();
    const start = await handle(req("/bff/auth/login"), h.deps);
    const login = cookieValue(start, LOGIN_COOKIE)!;
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const noCookie = await handle(req(`/bff/auth/callback?code=dfc_code&state=${state}`), h.deps);
    expect(noCookie.headers.get("location")).toBe("/login?sign_in=expired");
    const first = await handle(req(`/bff/auth/callback?code=dfc_code&state=${state}`, { cookies: { [LOGIN_COOKIE]: login } }), h.deps);
    expect(first.headers.get("location")).toBe("/");
    const replay = await handle(req(`/bff/auth/callback?code=dfc_code&state=${state}`, { cookies: { [LOGIN_COOKIE]: login } }), h.deps);
    expect(replay.headers.get("location")).toBe("/login?sign_in=expired");
    expect(h.upstream.callsTo("/api/client/v1/auth/exchange")).toHaveLength(1);
  });

  it("maps a refused consent to denied and an expired pending sign-in to expired", async () => {
    const h = createHarness();
    const start = await handle(req("/bff/auth/login"), h.deps);
    const login = cookieValue(start, LOGIN_COOKIE)!;
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const denied = await handle(
      req(`/bff/auth/callback?error=access_denied&state=${state}`, { cookies: { [LOGIN_COOKIE]: login } }),
      h.deps,
    );
    expect(denied.headers.get("location")).toBe("/login?sign_in=denied");

    const again = await handle(req("/bff/auth/login"), h.deps);
    h.clock.now += 11 * 60_000;
    const late = await handle(
      req(`/bff/auth/callback?code=c&state=${new URL(again.headers.get("location")!).searchParams.get("state")}`, {
        cookies: { [LOGIN_COOKIE]: cookieValue(again, LOGIN_COOKIE)! },
      }),
      h.deps,
    );
    expect(late.headers.get("location")).toBe("/login?sign_in=expired");
  });

  it("only returns to same-origin app paths", () => {
    expect(safeReturnPath("/chat?a=1#b")).toBe("/chat?a=1#b");
    expect(safeReturnPath("/apps/com.example.crm")).toBe("/apps/com.example.crm");
    expect(safeReturnPath("/chat?q=50%25")).toBe("/chat?q=50%25");
    for (const bad of ["//evil.example", "https://evil.example", "/\\evil", "/bff/auth/logout", "chat", "/a\nb", "/a\tb", null]) {
      expect(safeReturnPath(bad)).toBe("/");
    }
  });

  // Each of these used to pass the raw checks and normalize to `//evil.example`, a
  // protocol-relative Location that leaves the site right after a genuine sign-in.
  const DOT_SEGMENT_REDIRECTS = [
    "/.//evil.example",
    "/%2e//evil.example/phish",
    "/%2E//evil.example",
    "/a/..//evil.example",
    "/%252e//evil.example",
    "/%252e%252e/evil.example",
    "/./evil.example",
    "/a/../evil.example",
    "/%2e%2e/evil.example",
    "/a%2f%2fevil.example",
    "/a%5cevil.example",
  ];

  it("refuses dot segments and encoded dots, slashes and percents instead of normalizing them", () => {
    for (const bad of DOT_SEGMENT_REDIRECTS) expect(safeReturnPath(bad), bad).toBe("/");
  });

  it("refuses an encoded unreserved character, so a decoding edge can never land under /bff", () => {
    for (const bad of ["/%62ff/auth/logout", "/bf%66/session", "/%42FF/session", "/chat%2Dx", "/a%5Fb", "/%7Euser", "/%30"]) {
      expect(safeReturnPath(bad), bad).toBe("/");
    }
    // Escapes of reserved or non-ASCII bytes still mean what they say, and queries are not touched.
    expect(safeReturnPath("/chat/a%3Ab")).toBe("/chat/a%3Ab");
    expect(safeReturnPath("/chat/%E1%BA%A1")).toBe("/chat/%E1%BA%A1");
    expect(safeReturnPath("/chat?q=%62")).toBe("/chat?q=%62");
  });

  it("never answers a completed sign-in with a Location off this site", async () => {
    for (const bad of DOT_SEGMENT_REDIRECTS) {
      const h = createHarness();
      const start = await handle(req(`/bff/auth/login?return_to=${encodeURIComponent(bad)}`), h.deps);
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      const back = await handle(
        req(`/bff/auth/callback?code=dfc_code&state=${state}`, { cookies: { [LOGIN_COOKIE]: cookieValue(start, LOGIN_COOKIE)! } }),
        h.deps,
      );
      expect(back.status, bad).toBe(303);
      expect(back.headers.get("location"), bad).toBe("/");
      expect(new URL(back.headers.get("location")!, APP).origin).toBe(APP);
    }
  });
});

describe("sign-in rate limits", () => {
  const fromIp = (path: string, cookies?: Record<string, string>) => req(path, { headers: { "cf-connecting-ip": "203.0.113.7" }, cookies });

  it("refuses sign-in starts past the per-address limit without creating a pending sign-in", async () => {
    const h = createHarness();
    for (let i = 0; i < 20; i++) expect((await handle(fromIp("/bff/auth/login"), h.deps)).status).toBe(302);
    const created = h.stores.size;
    const limited = await handle(fromIp("/bff/auth/login"), h.deps);
    expect(limited.status).toBe(303);
    expect(limited.headers.get("location")).toBe("/login?sign_in=rate_limited");
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(cookieValue(limited, LOGIN_COOKIE)).toBeUndefined();
    expect(h.stores.size).toBe(created);
    // Another address is not affected.
    const other = await handle(req("/bff/auth/login", { headers: { "cf-connecting-ip": "198.51.100.1" } }), h.deps);
    expect(other.status).toBe(302);
  });

  it("refuses callbacks past the per-pending-sign-in limit before reading it, and keeps it", async () => {
    const h = createHarness();
    const start = await handle(fromIp("/bff/auth/login"), h.deps);
    const login = cookieValue(start, LOGIN_COOKIE)!;
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    h.limits.pending.counts.set(`pending:${login}`, 5);
    const limited = await handle(fromIp(`/bff/auth/callback?code=c&state=${state}`, { [LOGIN_COOKIE]: login }), h.deps);
    expect(limited.headers.get("location")).toBe("/login?sign_in=rate_limited");
    expect(h.upstream.callsTo("/api/client/v1/auth/exchange")).toHaveLength(0);
    // Once the window resets, the same pending sign-in still completes.
    h.limits.pending.counts.clear();
    const done = await handle(fromIp(`/bff/auth/callback?code=c&state=${state}`, { [LOGIN_COOKIE]: login }), h.deps);
    expect(done.headers.get("location")).toBe("/");
    expect(cookieValue(done, SESSION_COOKIE)).toBeDefined();
  });

  it("fails closed when the limiter cannot answer", async () => {
    const h = createHarness();
    h.limits.ip.failing = true;
    const res = await handle(fromIp("/bff/auth/login"), h.deps);
    expect(res.headers.get("location")).toBe("/login?sign_in=rate_limited");
    expect(h.stores.size).toBe(0);
  });
});

describe("issuer readiness before sign-in", () => {
  /** The readiness checks the Worker made: client API reads without a token. */
  const checks = (h: Harness) => h.upstream.calls.filter((c) => c.path === "/api/client/v1/me" && !c.headers.has("authorization"));

  /** The answer a person gets when sign-in cannot start: the app's own page, and nothing created. */
  function expectUnavailable(h: Harness, res: Response, storesBefore = 0): void {
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/login?sign_in=unavailable");
    expect(new URL(res.headers.get("location")!, APP).origin).toBe(APP);
    expect(setCookies(res)).toEqual([]);
    expect(h.stores.size).toBe(storesBefore);
  }

  const UPSTREAM_TEXT = /db-7|10\.0\.0\.5|stack|Internal/;

  it("checks the issuer without any credential before redirecting, then reuses a ready answer briefly", async () => {
    const h = createHarness();
    const first = await handle(req("/bff/auth/login"), h.deps);
    expect(first.status).toBe(302);
    expect(new URL(first.headers.get("location")!).origin).toBe(ISSUER);
    expect(checks(h)).toHaveLength(1);
    const check = checks(h)[0]!;
    expect(check.method).toBe("GET");
    // A redirect is an answer that is not ready, never a hop to another host.
    expect(check.redirect).toBe("manual");
    expect(check.body).toBeUndefined();
    expect([...check.headers.keys()]).toEqual(["accept"]);
    // Within the window, a sign-in start reaches no upstream at all.
    expect((await handle(req("/bff/auth/login"), h.deps)).status).toBe(302);
    expect(checks(h)).toHaveLength(1);
    h.clock.now += READY_TTL_MS;
    expect((await handle(req("/bff/auth/login"), h.deps)).status).toBe(302);
    expect(checks(h)).toHaveLength(2);
  });

  it.each<[string, () => Response]>([
    ["is not deployed (404)", () => new Response("Not Found", { status: 404, headers: { "content-type": "text/plain" } })],
    ["fails (500 JSON)", () => Response.json({ error: { code: "internal", message: "Internal: db-7 at 10.0.0.5" } }, { status: 500 })],
    ["is overloaded (503)", () => new Response("<h1>Internal stack</h1>", { status: 503, headers: { "content-type": "text/html" } })],
    ["redirects elsewhere", () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } })],
    ["answers without the client contract (200)", () => Response.json({ ok: true })],
    ["refuses without the contract's code (401)", () => Response.json({ error: { code: "db-7_down" } }, { status: 401 })],
  ])("redirects to the app's sign-in unavailable page when the issuer %s", async (_case, answer) => {
    const h = createHarness();
    h.upstream.anonymous = answer;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await handle(req("/bff/auth/login?return_to=/chat"), h.deps);
      expectUnavailable(h, res);
      expect(checks(h)).toHaveLength(1);
      expect(h.upstream.calls).toHaveLength(1);
      const lines = warn.mock.calls.map(([line]) => String(line));
      expect(lines.some((l) => l.includes('"outcome":"issuer_unavailable"'))).toBe(true);
      expect(lines.join("\n")).not.toMatch(UPSTREAM_TEXT);
    } finally {
      warn.mockRestore();
    }
  });

  it("redirects to the app's sign-in unavailable page when the issuer cannot be reached, keeping another tab's sign-in", async () => {
    const h = createHarness();
    const earlier = await handle(req("/bff/auth/login?return_to=/a"), h.deps);
    const earlierId = cookieValue(earlier, LOGIN_COOKIE)!;
    const state = new URL(earlier.headers.get("location")!).searchParams.get("state")!;
    // The ready answer has expired and the issuer is gone: the connection is refused.
    h.clock.now += READY_TTL_MS;
    const reachable = h.deps.fetch;
    h.deps.fetch = async () => {
      throw new TypeError("connect ECONNREFUSED 10.0.0.5:443");
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await handle(req("/bff/auth/login?return_to=/b", { cookies: { [LOGIN_COOKIE]: earlierId } }), h.deps);
      expectUnavailable(h, res, 1);
      expect(warn.mock.calls.map(([line]) => String(line))).toContain(
        JSON.stringify({ event: "bff.sign_in", outcome: "issuer_unavailable", code: "upstream_unreachable" }),
      );
    } finally {
      warn.mockRestore();
    }
    // The pending sign-in from the other tab was not replaced, and still completes.
    h.deps.fetch = reachable;
    const back = await handle(req(`/bff/auth/callback?code=dfc_code&state=${state}`, { cookies: { [LOGIN_COOKIE]: earlierId } }), h.deps);
    expect(back.headers.get("location")).toBe("/a");
  });

  it("gives up on a slow issuer at the deadline, whether the answer or its body is slow", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const stalls: Array<(signal: AbortSignal) => Promise<Response>> = [
        // No answer at all.
        (signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
        // The status arrives, the body never does.
        async (signal) =>
          new Response(new ReadableStream({ start: (c) => signal.addEventListener("abort", () => c.error(signal.reason)) }), {
            status: 401,
            headers: { "content-type": "application/json" },
          }),
      ];
      for (const stall of stalls) {
        const h = createHarness();
        h.deps.fetch = (_input, init) => stall(init!.signal!);
        let settled = false;
        const pending = handle(req("/bff/auth/login"), h.deps).finally(() => {
          settled = true;
        });
        await vi.advanceTimersByTimeAsync(READINESS_TIMEOUT_MS - 1);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expectUnavailable(h, await pending);
        expect(warn.mock.calls.map(([line]) => String(line))).toContain(
          JSON.stringify({ event: "bff.sign_in", outcome: "issuer_unavailable", code: "upstream_timeout" }),
        );
        warn.mockClear();
      }
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("stops reading an oversized answer of undeclared length at the size limit", async () => {
    const h = createHarness();
    const chunk = 4 * 1024;
    let pulled = 0;
    // 4 MB of whitespace in 4 KB pieces, with no content-length: only the limit can stop the read.
    h.upstream.anonymous = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            pulled += 1;
            c.enqueue(new Uint8Array(chunk).fill(0x20));
            if (pulled === 1024) c.close();
          },
        }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expectUnavailable(h, await handle(req("/bff/auth/login"), h.deps));
    } finally {
      warn.mockRestore();
    }
    // The limit plus what the stream had queued ahead, never the whole body.
    expect(pulled * chunk).toBeLessThanOrEqual(MAX_TOKEN_BODY + 2 * chunk);
  });

  it("reads a contract answer that arrives in pieces, even split inside a character", async () => {
    const body = { error: { code: "unauthenticated", message: "Đăng nhập để tiếp tục." } };
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += 5) c.enqueue(bytes.slice(i, i + 5));
        c.close();
      },
    });
    expect(await readJson(new Response(stream))).toEqual(body);
    expect(await readJson(new Response(null, { status: 401 }))).toBeNull();
  });

  it("does not remember a failed check: the next sign-in works once the issuer is back", async () => {
    const h = createHarness();
    const ready = h.upstream.anonymous;
    h.upstream.anonymous = () => new Response("Not Found", { status: 404 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expectUnavailable(h, await handle(req("/bff/auth/login"), h.deps));
    } finally {
      warn.mockRestore();
    }
    h.upstream.anonymous = ready;
    const c = await signIn(h);
    expect(c.session).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(checks(h)).toHaveLength(2);
  });

  it("refuses a cross-site start and a rate-limited one before checking the issuer", async () => {
    const h = createHarness();
    expect((await handle(req("/bff/auth/login", { headers: { "sec-fetch-site": "cross-site" } }), h.deps)).status).toBe(403);
    h.limits.ip.failing = true;
    const limited = await handle(req("/bff/auth/login"), h.deps);
    expect(limited.headers.get("location")).toBe("/login?sign_in=rate_limited");
    expect(h.upstream.calls).toHaveLength(0);
  });
});

describe("session read rate limit", () => {
  const madeUp = () => "m".repeat(43);
  const read = (path: string, init: RequestInit = {}) =>
    req(path, { ...init, headers: { "cf-connecting-ip": "203.0.113.9", ...init.headers }, cookies: { [SESSION_COOKIE]: madeUp() } });

  it("stops made-up session cookies from one address before any Durable Object is reached", async () => {
    const h = createHarness();
    for (let i = 0; i < 600; i++) await handle(read("/bff/session"), h.deps);
    const touched = h.stores.size;
    for (const res of [
      await handle(read("/bff/session"), h.deps),
      await handle(read("/bff/api/me"), h.deps),
      await handle(read("/bff/auth/logout", { method: "POST", headers: { origin: APP } }), h.deps),
    ]) {
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBe("60");
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("rate_limited");
    }
    expect(h.stores.size).toBe(touched);
    // Another address is not affected.
    const other = await handle(req("/bff/session", { headers: { "cf-connecting-ip": "203.0.113.10" } }), h.deps);
    expect(other.status).toBe(200);
  });

  it("never counts a request without a session cookie", async () => {
    const h = createHarness();
    await handle(req("/bff/session", { headers: { "cf-connecting-ip": "203.0.113.9" } }), h.deps);
    await handle(req("/bff/api/me", { headers: { "cf-connecting-ip": "203.0.113.9" } }), h.deps);
    expect(h.limits.session.counts.size).toBe(0);
  });

  it("lets signed-in people keep working when the limiter cannot answer", async () => {
    const h = createHarness();
    const c = await signIn(h);
    h.limits.session.failing = true;
    const res = await handle(req("/bff/api/me", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    expect(res.status).toBe(200);
  });
});

describe("CSRF and origin checks on state-changing requests", () => {
  const abort = "/bff/api/workspaces/ws_1/chat/abort";
  const body = { session_key: "agent:super-agent:app:direct:u_1-1" };

  it("accepts the same origin with matching header, cookie and session token", async () => {
    const h = createHarness();
    h.upstream.routes.set("POST /api/client/v1/workspaces/ws_1/chat/abort", () => Response.json({ aborted: true }));
    const c = await signIn(h);
    const res = await handle(postJson(abort, body, c), h.deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ aborted: true });
  });

  it.each<[string, Record<string, string>]>([
    ["a missing Origin", { origin: "" }],
    ["another Origin", { origin: "https://evil.example" }],
    ["a cross-site fetch", { "sec-fetch-site": "cross-site" }],
    ["a missing CSRF header", { [CSRF_HEADER]: "" }],
    ["a CSRF header that does not match the cookie", { [CSRF_HEADER]: "x".repeat(43) }],
  ])("refuses %s", async (_label, headers) => {
    const h = createHarness();
    const c = await signIn(h);
    const r = postJson(abort, body, c, headers);
    if (headers.origin === "") r.headers.delete("origin");
    if (headers[CSRF_HEADER] === "") r.headers.delete(CSRF_HEADER);
    const res = await handle(r, h.deps);
    expect(res.status).toBe(403);
    expect(h.upstream.callsTo("/api/client/v1/workspaces/ws_1/chat/abort")).toHaveLength(0);
  });

  it("refuses a CSRF token that matches its cookie but not the session", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const forged = "f".repeat(43);
    const res = await handle(postJson(abort, body, { session: c.session, csrf: forged }), h.deps);
    expect(res.status).toBe(403);
  });
});

describe("a state-changing request whose CSRF token is stale", () => {
  const WS = "/bff/api/workspaces/ws_1";
  const HASH = "a".repeat(64);
  /** Every state-changing route the app uses: the page sends one again after this refusal. */
  const ROUTES: Array<[string, string, unknown]> = [
    ["history", `${WS}/chat/history`, { session_key: "k", limit: 50 }],
    ["stream", `${WS}/chat/stream`, { agent_key: "super-agent", message: "Hi", session_key: "k" }],
    ["abort", `${WS}/chat/abort`, { session_key: "k" }],
    ["file open", `${WS}/chat/files/open`, { session_key: "k", path: "/v1/files/app/report.pdf" }],
    ["knowledge search", `${WS}/knowledge/search`, { query: "returns" }],
    ["workspace search", `${WS}/search`, { q: "returns" }],
    ["connector reconnect", `${WS}/connectors/${MCP}/reconnect`, {}],
    ["Google connect", `${WS}/connectors/google/connect`, {}],
    ["Google confirm", `${WS}/connectors/google/confirm`, {}],
    ["Google cancel", `${WS}/connectors/google/cancel`, {}],
    ["Google sheets pick", `${WS}/connectors/google/sheets/pick`, { name: "stock", preset: "stock" }],
    ["device revoke", `${WS}/devices/${DOC}/revoke`, {}],
    ["device grant revoke", `${WS}/devices/grants/${DOC}/revoke`, {}],
    ["approval approve", `${WS}/approvals/${DOC}/approve`, { command_hash: HASH }],
    ["approval deny", `${WS}/approvals/${DOC}/deny`, { command_hash: HASH, reason: "Not now" }],
    ["task stop", `${WS}/tasks/${DOC}/stop`, {}],
    ["team task approve", `${WS}/teams/${DOC}/tasks/${DOC}/approve`, {}],
    ["team task reject", `${WS}/teams/${DOC}/tasks/${DOC}/reject`, { reason: "Not yet" }],
    ["interaction resolve", `${WS}/interactions/${DOC}/resolve`, { decision: "approve", expected_action_hash: HASH }],
    ["logout", "/bff/auth/logout", {}],
  ];
  const STALE = "f".repeat(43);
  const upload = () => {
    const form = new FormData();
    form.append("file", new Blob(["hello"], { type: "text/plain" }), "a.txt");
    return form;
  };
  const REQUESTS: Array<[string, (c: { session: string; csrf: string }) => Request]> = [
    ...ROUTES.map(([name, path, body]): [string, (c: { session: string; csrf: string }) => Request] => [
      name,
      (c) => postJson(path, body, c, { "idempotency-key": DOC }),
    ]),
    ...(
      [
        ["Google disconnect", "DELETE", `${WS}/connectors/google`, () => undefined],
        ["upload", "POST", `${WS}/chat/media`, upload],
      ] as const
    ).map(([name, method, path, body]): [string, (c: { session: string; csrf: string }) => Request] => [
      name,
      (c) =>
        req(path, {
          method,
          headers: { origin: APP, [CSRF_HEADER]: c.csrf, [ACCOUNT_HEADER]: ACCOUNT, "sec-fetch-site": "same-origin" },
          body: body(),
          cookies: { [SESSION_COOKIE]: c.session, [CSRF_COOKIE]: c.csrf },
        }),
    ]),
  ];

  it.each(REQUESTS)("refuses %s before any effect, in an answer that names no account", async (_name, make) => {
    const h = createHarness();
    const c = await signIn(h);
    // The access token is due for a refresh, so even a refresh would show up as an upstream call.
    h.clock.now += 16 * 60_000;
    const before = h.upstream.calls.length;
    // The browser sends the current cookies; only the page's own copy of the token is stale.
    const stale = make(c);
    stale.headers.set(CSRF_HEADER, STALE);
    const res = await handle(stale, h.deps);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: "csrf_failed" } });
    // The page tells this refusal from a relayed answer by the missing account.
    expect(res.headers.get(ACCOUNT_HEADER)).toBeNull();
    expect(h.upstream.calls).toHaveLength(before);
    // The session is as it was: the same request under the current token passes these checks.
    const again = await handle(make(c), h.deps);
    expect(again.status === 403 ? await again.json() : null).toBeNull();
    expect(h.upstream.calls.length).toBeGreaterThan(before);
  });

  it("names the account on a refusal of that name relayed from the server, which may follow an effect", async () => {
    const h = createHarness();
    const c = await signIn(h);
    h.upstream.routes.set("POST /api/client/v1/workspaces/ws_1/chat/abort", () =>
      Response.json({ error: { code: "csrf_failed", message: "Refused." } }, { status: 403 }),
    );
    const res = await handle(postJson(`${WS}/chat/abort`, { session_key: "k" }, c), h.deps);
    expect(res.status).toBe(403);
    expect(res.headers.get(ACCOUNT_HEADER)).toBe(ACCOUNT);
  });
});

describe("the account a state-changing request acts for", () => {
  const B = "u_2";
  const ROUTES: Array<[string, string, Record<string, unknown>]> = [
    ["history", "/bff/api/workspaces/ws_1/chat/history", { session_key: "k", limit: 50 }],
    ["stream", "/bff/api/workspaces/ws_1/chat/stream", { agent_key: "super-agent", message: "Hi", session_key: "k" }],
    ["abort", "/bff/api/workspaces/ws_1/chat/abort", { session_key: "k" }],
    ["knowledge search", "/bff/api/workspaces/ws_1/knowledge/search", { query: "returns" }],
    ["workspace search", "/bff/api/workspaces/ws_1/search", { q: "returns" }],
    ["logout", "/bff/auth/logout", {}],
  ];

  /**
   * Account A signs in; then, as another tab would, A signs out and B signs in. The browser's
   * one cookie jar now holds B's session and CSRF cookies, which every tab sends.
   */
  async function switchToB() {
    const h = createHarness();
    for (const op of ["history", "stream", "abort"]) {
      h.upstream.routes.set(`POST /api/client/v1/workspaces/ws_1/chat/${op}`, () =>
        op === "stream"
          ? new Response('event: chat.started\ndata: {"run_id":"r1"}\n\n', { headers: { "content-type": "text/event-stream" } })
          : Response.json({ ok: true }),
      );
    }
    h.upstream.routes.set("POST /api/client/v1/workspaces/ws_1/knowledge/search", () => Response.json({ results: [] }));
    h.upstream.routes.set("POST /api/client/v1/workspaces/ws_1/search", () => Response.json({ sections: [] }));
    const a = await signIn(h);
    expect((await handle(postJson("/bff/auth/logout", {}, a), h.deps)).status).toBe(200);
    h.upstream.routes.set("GET /api/client/v1/me", () =>
      Response.json({ user: { id: B, email: "binh@example.com", display_name: "Bình" } }),
    );
    const b = await signIn(h);
    // The fake issuer tracks one revocation for all sign-ins; A's must not end B's.
    h.upstream.revoked = false;
    // B's access token is due for a refresh, so even a refresh would show up as an upstream call.
    h.clock.now += 16 * 60_000;
    return { h, a, b, before: h.upstream.calls.length };
  }

  const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

  it.each(ROUTES)("refuses %s for an account the session does not belong to, and sends nothing upstream", async (_op, path, body) => {
    const { h, a, b, before } = await switchToB();
    // A stale tab that re-read the CSRF token (B's) and one that did not (A's), both still acting for A.
    for (const csrf of [b.csrf, a.csrf]) {
      const res = await handle(postJson(path, body, b, { [CSRF_HEADER]: csrf }), h.deps);
      expect(res.status).toBe(409);
      expect(await code(res)).toBe("account_changed");
    }
    expect(h.upstream.calls.length).toBe(before);
    // B's session is untouched.
    const session = (await (await handle(req("/bff/session", { cookies: { [SESSION_COOKIE]: b.session } }), h.deps)).json()) as {
      session: { user: { id: string } } | null;
    };
    expect(session.session?.user.id).toBe(B);
  });

  it.each(ROUTES)("refuses %s that names the right account only after decoding, and sends nothing upstream", async (_op, path, body) => {
    const { h, b, before } = await switchToB();
    const res = await handle(postJson(path, body, b, { [ACCOUNT_HEADER]: "u_%32" }), h.deps);
    expect(res.status).toBe(409);
    expect(await code(res)).toBe("account_changed");
    expect(h.upstream.calls.length).toBe(before);
  });

  it.each(ROUTES)(
    "tells a page that names no account for %s that it is out of date, and sends nothing upstream",
    async (_op, path, body) => {
      const { h, b, before } = await switchToB();
      for (const named of [null, ""]) {
        const r = postJson(path, body, b, { [ACCOUNT_HEADER]: named ?? "" });
        if (named === null) r.headers.delete(ACCOUNT_HEADER);
        const res = await handle(r, h.deps);
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: { code: "client_outdated", message: "Dewee Chat was updated. Reload to continue." } });
      }
      expect(h.upstream.calls.length).toBe(before);
    },
  );

  const READS = [
    "/bff/api/me",
    "/bff/api/workspaces",
    "/bff/api/workspaces?fresh=1",
    "/bff/api/workspaces/ws_1/agents",
    "/bff/api/workspaces/ws_1/sessions",
    "/bff/api/workspaces/ws_1/capabilities",
    "/bff/api/workspaces/ws_1/sessions/k/status",
    "/bff/api/workspaces/ws_1/usage",
    "/bff/api/workspaces/ws_1/usage/caps",
    "/bff/api/workspaces/ws_1/knowledge/documents",
    `/bff/api/workspaces/ws_1/knowledge/documents/${DOC}`,
    "/bff/api/workspaces/ws_1/activity",
    "/bff/api/workspaces/ws_1/connectors",
    `/bff/api/workspaces/ws_1/connectors/${MCP}`,
    "/bff/api/workspaces/ws_1/installed?kind=skill",
    `/bff/api/workspaces/ws_1/traces/${DOC}`,
  ];
  const read = (path: string, session: string, named?: string) =>
    req(path, { headers: named === undefined ? {} : { [ACCOUNT_HEADER]: named }, cookies: { [SESSION_COOKIE]: session } });

  it.each(READS)("refuses the read %s for another account before any refresh or upstream call", async (path) => {
    const { h, b, before } = await switchToB();
    const res = await handle(read(path, b.session, ACCOUNT), h.deps);
    expect(res.status).toBe(409);
    expect(await code(res)).toBe("account_changed");
    expect(res.headers.get(ACCOUNT_HEADER)).toBeNull();
    expect(h.upstream.calls.length).toBe(before);
    expect(h.upstream.callsTo("/api/client/v1/auth/refresh")).toHaveLength(0);
  });

  it.each(READS)("answers the read %s for the session's own account, and for a page that names none", async (path) => {
    const { h, b } = await switchToB();
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/agents", () => Response.json({ agents: [] }));
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/sessions", () => Response.json({ sessions: [] }));
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/capabilities", () => Response.json({ features: {} }));
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/sessions/k/status", () => Response.json({ running: false, run_id: null }));
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/usage", () => Response.json({ total_cost: 0 }));
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/usage/caps", () => Response.json({ policies: [], utilization: [] }));
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/knowledge/documents", () => Response.json({ documents: [] }));
    h.upstream.routes.set(`GET /api/client/v1/workspaces/ws_1/knowledge/documents/${DOC}`, () => Response.json({ document: { id: DOC } }));
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/activity", () => Response.json({ rows: [] }));
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/connectors", () => Response.json({ connectors: [] }));
    h.upstream.routes.set(`GET /api/client/v1/workspaces/ws_1/connectors/${MCP}`, () => Response.json({ connector: {} }));
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/installed", () => Response.json({ items: [] }));
    h.upstream.routes.set(`GET /api/client/v1/workspaces/ws_1/traces/${DOC}`, () => Response.json({ trace: { id: DOC, spans: [] } }));
    for (const named of [B, undefined]) {
      const res = await handle(read(path, b.session, named), h.deps);
      expect(res.status).toBe(200);
      expect(res.headers.get(ACCOUNT_HEADER)).toBe(B);
    }
  });

  it("tells a page acting for another account who is signed in, without refreshing that account's token", async () => {
    const { h, b, before } = await switchToB();
    const stale = await handle(read("/bff/session", b.session, ACCOUNT), h.deps);
    const body = (await stale.json()) as { session: { user: { id: string; displayName: string } } | null };
    expect(body.session?.user).toMatchObject({ id: B, displayName: "Bình" });
    expect(h.upstream.calls.length).toBe(before);
    // The page acting for B itself, or one naming no account, reads it as before: due tokens refresh.
    await handle(read("/bff/session", b.session, B), h.deps);
    expect(h.upstream.callsTo("/api/client/v1/auth/refresh")).toHaveLength(1);
  });

  it.each(ROUTES)("accepts %s for the session's own account", async (_op, path, body) => {
    const { h, b, before } = await switchToB();
    const res = await handle(postJson(path, body, b, { [ACCOUNT_HEADER]: B }), h.deps);
    expect(res.status).toBe(200);
    expect(h.upstream.calls.length).toBeGreaterThan(before);
    // The token due for a refresh was refreshed only once the request was accepted.
    if (path !== "/bff/auth/logout") expect(h.upstream.callsTo("/api/client/v1/auth/refresh")).toHaveLength(1);
  });

  it("refuses a cross-site request as such, before it learns anything about the account", async () => {
    const { h, b, before } = await switchToB();
    const res = await handle(postJson(ROUTES[0]![1], ROUTES[0]![2], b, { origin: "https://evil.example" }), h.deps);
    expect(res.status).toBe(403);
    expect(await code(res)).toBe("csrf_failed");
    expect(h.upstream.calls.length).toBe(before);
  });

  it("matches an account id that needs encoding exactly, never loosely", async () => {
    const h = createHarness();
    const id = "user:Bình/1";
    h.upstream.routes.set("GET /api/client/v1/me", () => Response.json({ user: { id, email: "", display_name: "" } }));
    h.upstream.routes.set("POST /api/client/v1/workspaces/ws_1/chat/abort", () => Response.json({ aborted: true }));
    const c = await signIn(h);
    const abort = "/bff/api/workspaces/ws_1/chat/abort";
    expect((await handle(postJson(abort, { session_key: "k" }, c, { [ACCOUNT_HEADER]: id.replace("ì", "i") }), h.deps)).status).toBe(409);
    const ok = await handle(postJson(abort, { session_key: "k" }, c, { [ACCOUNT_HEADER]: encodeURIComponent(id) }), h.deps);
    expect(ok.status).toBe(200);
    expect(ok.headers.get(ACCOUNT_HEADER)).toBe(encodeURIComponent(id));
  });

  it("names the session's account on every relay answer, including a cached workspace list", async () => {
    const { h, b } = await switchToB();
    h.upstream.routes.set("GET /api/client/v1/workspaces", () => Response.json({ workspaces: [] }));
    const get = (p: string) => handle(req(p, { cookies: { [SESSION_COOKIE]: b.session } }), h.deps);
    expect((await get("/bff/api/me")).headers.get(ACCOUNT_HEADER)).toBe(B);
    expect((await get("/bff/api/workspaces")).headers.get(ACCOUNT_HEADER)).toBe(B);
    const cachedBefore = h.upstream.callsTo("/api/client/v1/workspaces").length;
    expect((await get("/bff/api/workspaces")).headers.get(ACCOUNT_HEADER)).toBe(B);
    expect(h.upstream.callsTo("/api/client/v1/workspaces")).toHaveLength(cachedBefore);
    const stream = await handle(postJson(ROUTES[1]![1], ROUTES[1]![2], b, { [ACCOUNT_HEADER]: B }), h.deps);
    expect(stream.headers.get(ACCOUNT_HEADER)).toBe(B);
  });

  it("names the session's account on relayed error answers too, so a page can tell whose error it is", async () => {
    const { h, b } = await switchToB();
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/agents", () =>
      Response.json({ error: { code: "membership_suspended", message: "Suspended" } }, { status: 403 }),
    );
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/sessions", () =>
      Response.json({ error: { code: "internal", message: "Broken" } }, { status: 500 }),
    );
    const get = (p: string) => handle(req(p, { cookies: { [SESSION_COOKIE]: b.session } }), h.deps);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const forbidden = await get("/bff/api/workspaces/ws_1/agents");
      expect(forbidden.status).toBe(403);
      expect(forbidden.headers.get(ACCOUNT_HEADER)).toBe(B);
      const broken = await get("/bff/api/workspaces/ws_1/sessions");
      expect(broken.status).toBe(500);
      expect(broken.headers.get(ACCOUNT_HEADER)).toBe(B);
    } finally {
      warn.mockRestore();
    }
  });

  it("logs the refusal by event and operation only, never an account id", async () => {
    const { h, b } = await switchToB();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await handle(postJson(ROUTES[2]![1], ROUTES[2]![2], b), h.deps);
      const outdated = postJson(ROUTES[2]![1], ROUTES[2]![2], b);
      outdated.headers.delete(ACCOUNT_HEADER);
      await handle(outdated, h.deps);
      await handle(read("/bff/api/me", b.session, ACCOUNT), h.deps);
      const lines = warn.mock.calls.map((args) => String(args[0]));
      expect(lines).toContain(JSON.stringify({ event: "bff.account_changed", op: "chat.abort" }));
      expect(lines).toContain(JSON.stringify({ event: "bff.client_outdated", op: "chat.abort" }));
      expect(lines).toContain(JSON.stringify({ event: "bff.account_changed", op: "me" }));
      for (const line of lines) {
        expect(line).not.toContain(ACCOUNT);
        expect(line).not.toContain(B);
      }
    } finally {
      warn.mockRestore();
    }
    expect(loggableCode("account_changed")).toBe("account_changed");
    expect(loggableCode("client_outdated")).toBe("client_outdated");
  });
});

describe("relay allowlist", () => {
  it.each([
    ["GET", "/bff/api/workspaces/ws_1/actions", 400],
    ["POST", "/bff/api/workspaces/ws_1/sessions/k/status", 405],
    ["GET", "/bff/api/workspaces/ws_1/sessions/k/status?agent_key=a", 400],
    ["GET", "/bff/api/workspaces/ws_1/sessions/a%2Fb/status", 400],
    ["GET", "/bff/api/workspaces/ws_1/sessions/a%5Cb/status", 400],
    ["GET", "/bff/api/workspaces/ws_1/sessions/a%00b/status", 400],
    ["GET", "/bff/api/workspaces/ws_1/sessions/%E0%A4%A/status", 400],
    ["GET", `/bff/api/workspaces/ws_1/sessions/${"k".repeat(513)}/status`, 400],
    ["GET", "/bff/api/workspaces/ws_1/sessions/%2E%2E/status", 404],
    ["GET", "/bff/api/workspaces/ws_1/sessions/k/status/x", 404],
    ["GET", "/bff/api/workspaces/ws_1/sessions/k/state", 404],
    ["GET", "/bff/api/workspaces/ws_1/runs/k/status", 404],
    ["GET", "/bff/api/workspaces/ws_1/browser/status", 404],
    ["POST", "/bff/api/auth/refresh", 404],
    ["GET", "/bff/api/workspaces/..%2Fadmin/agents", 404],
    ["GET", "/bff/api/workspaces/ws_1/chat/stream", 405],
    ["DELETE", "/bff/api/workspaces", 405],
    ["GET", "/bff/api/workspaces?all=1", 400],
    ["GET", "/bff/api/workspaces/ws_1/sessions?limit=500", 400],
    ["GET", "/bff/api/workspaces/ws_1/sessions?agent_key=Bad%20Key", 400],
    ["POST", "/bff/api/workspaces/ws_1/capabilities", 405],
    ["GET", "/bff/api/workspaces/ws_1/capabilities?group=chat", 400],
    ["GET", "/bff/api/workspaces/ws_1/capabilities/chat", 404],
    ["POST", "/bff/api/workspaces/ws_1/usage", 405],
    ["PUT", "/bff/api/workspaces/ws_1/usage/caps", 405],
    ["POST", "/bff/api/workspaces/ws_1/usage/quota", 405],
    ["GET", "/bff/api/workspaces/ws_1/usage?period=this-month", 400],
    ["GET", "/bff/api/workspaces/ws_1/usage?from=2026-12-01&from=2026-11-01", 400],
    ["GET", "/bff/api/workspaces/ws_1/usage?from=", 400],
    ["GET", "/bff/api/workspaces/ws_1/usage?from=yesterday", 400],
    ["GET", `/bff/api/workspaces/ws_1/usage?to=2${"0".repeat(40)}`, 400],
    ["GET", "/bff/api/workspaces/ws_1/usage?from=2026-12-01T00:00:00+07:00", 400],
    ["GET", "/bff/api/workspaces/ws_1/usage?group_by=tenant", 400],
    ["GET", "/bff/api/workspaces/ws_1/usage?group_by=Agent", 400],
    ["GET", "/bff/api/workspaces/ws_1/usage?agent_id=a_b", 400],
    ["GET", `/bff/api/workspaces/ws_1/usage?agent_id=${"a".repeat(65)}`, 400],
    ["GET", "/bff/api/workspaces/ws_1/usage/quota?fresh=1", 400],
    ["GET", "/bff/api/workspaces/ws_1/usage/caps?agent_id=a", 400],
    ["GET", "/bff/api/workspaces/ws_1/usage/caps/p1", 405],
    ["GET", "/bff/api/workspaces/ws_1/usage/series", 404],
    ["GET", "/bff/api/workspaces/ws_1/usage%2Fcaps", 404],
    ["GET", "/bff/api/workspaces/ws_1/usage/", 404],
    // The knowledge group: GET reads only, each query key once and in the upstream's shape.
    ["DELETE", "/bff/api/workspaces/ws_1/knowledge/documents", 405],
    ["DELETE", `/bff/api/workspaces/ws_1/knowledge/documents/${DOC}`, 405],
    ["PUT", `/bff/api/workspaces/ws_1/knowledge/documents/${DOC}`, 405],
    ["POST", "/bff/api/workspaces/ws_1/knowledge/entities", 405],
    // The search is the group's one POST; no other method and no query is carried on it, and
    // nothing under it is a route. (Its body checks are in their own test below.)
    ["GET", "/bff/api/workspaces/ws_1/knowledge/search", 405],
    ["PUT", "/bff/api/workspaces/ws_1/knowledge/search", 405],
    ["DELETE", "/bff/api/workspaces/ws_1/knowledge/search", 405],
    ["POST", "/bff/api/workspaces/ws_1/knowledge/search?query=returns", 400],
    ["POST", "/bff/api/workspaces/ws_1/knowledge/search/", 404],
    ["POST", "/bff/api/workspaces/ws_1/knowledge/search/documents", 404],
    ["POST", "/bff/api/workspaces/ws_1/knowledge/search%2Fx", 404],
    ["POST", "/bff/api/workspaces/ws_1/knowledge/entities/search", 404],
    ["POST", "/bff/api/workspaces/ws_1/knowledge", 404],
    ["GET", "/bff/api/workspaces/ws_1/knowledge", 404],
    ["GET", "/bff/api/workspaces/ws_1/knowledge/documents/", 404],
    ["GET", `/bff/api/workspaces/ws_1/knowledge/documents/${DOC}/content`, 404],
    ["GET", "/bff/api/workspaces/ws_1/knowledge/documents?scope=shared", 400],
    ["GET", "/bff/api/workspaces/ws_1/knowledge/documents?filter=private", 400],
    ["GET", "/bff/api/workspaces/ws_1/knowledge/documents?filter=Shared", 400],
    ["GET", "/bff/api/workspaces/ws_1/knowledge/documents?filter=shared&filter=team", 400],
    ["GET", "/bff/api/workspaces/ws_1/knowledge/documents?limit=0", 400],
    ["GET", "/bff/api/workspaces/ws_1/knowledge/documents?limit=101", 400],
    ["GET", "/bff/api/workspaces/ws_1/knowledge/documents?limit=-1", 400],
    ["GET", "/bff/api/workspaces/ws_1/knowledge/documents?limit=1e2", 400],
    ["GET", "/bff/api/workspaces/ws_1/knowledge/documents?cursor=", 400],
    ["GET", "/bff/api/workspaces/ws_1/knowledge/documents?cursor=abc%3D", 400],
    ["GET", `/bff/api/workspaces/ws_1/knowledge/documents?cursor=${"a".repeat(129)}`, 400],
    ["GET", `/bff/api/workspaces/ws_1/knowledge/documents/${DOC}?fresh=1`, 400],
    ["GET", "/bff/api/workspaces/ws_1/knowledge/documents/not-a-uuid", 400],
    ["GET", `/bff/api/workspaces/ws_1/knowledge/documents/${DOC}x`, 400],
    ["GET", "/bff/api/workspaces/ws_1/knowledge/documents/..%2Fentities", 400],
    ["GET", "/bff/api/workspaces/ws_1/knowledge/documents/%E0%A4%A", 400],
    // Decoded once: a doubly encoded id is not a UUID.
    ["GET", `/bff/api/workspaces/ws_1/knowledge/documents/${encodeURIComponent(encodeURIComponent(`${DOC}/`))}`, 400],
    ["GET", "/bff/api/workspaces/ws_1/knowledge/entities?query=a&query=b", 400],
    ["GET", `/bff/api/workspaces/ws_1/knowledge/entities?query=${"a".repeat(201)}`, 400],
    ["GET", "/bff/api/workspaces/ws_1/knowledge/entities?limit=501", 400],
    ["GET", "/bff/api/workspaces/ws_1/knowledge/entities?type=person", 400],
    // The activity group: one GET read, each query key once, non-empty and in the upstream's shape.
    ["POST", "/bff/api/workspaces/ws_1/activity", 405],
    ["DELETE", "/bff/api/workspaces/ws_1/activity", 405],
    ["GET", "/bff/api/workspaces/ws_1/activity/export", 404],
    ["GET", `/bff/api/workspaces/ws_1/activity/traces/${DOC}`, 404],
    // One trace: a GET read of a UUID with no query; nothing under it and no list is carried.
    ["POST", `/bff/api/workspaces/ws_1/traces/${DOC}`, 405],
    ["DELETE", `/bff/api/workspaces/ws_1/traces/${DOC}`, 405],
    ["GET", "/bff/api/workspaces/ws_1/traces", 404],
    ["GET", "/bff/api/workspaces/ws_1/traces/", 404],
    ["GET", `/bff/api/workspaces/ws_1/traces/${DOC}/spans`, 404],
    ["GET", `/bff/api/workspaces/ws_1/traces/${DOC}?fresh=1`, 400],
    ["GET", "/bff/api/workspaces/ws_1/traces/not-a-uuid", 400],
    ["GET", `/bff/api/workspaces/ws_1/traces/${DOC}x`, 400],
    ["GET", `/bff/api/workspaces/ws_1/traces/tr_${DOC}`, 400],
    // Never trimmed: an id with a space, an ideographic space, a byte-order mark or a newline around it.
    ["GET", `/bff/api/workspaces/ws_1/traces/%20${DOC}`, 400],
    ["GET", `/bff/api/workspaces/ws_1/traces/${DOC}%20`, 400],
    ["GET", `/bff/api/workspaces/ws_1/traces/%E3%80%80${DOC}`, 400],
    ["GET", `/bff/api/workspaces/ws_1/traces/%EF%BB%BF${DOC}`, 400],
    ["GET", `/bff/api/workspaces/ws_1/traces/${DOC}%0A`, 400],
    ["GET", "/bff/api/workspaces/ws_1/traces/..%2Factivity", 400],
    ["GET", "/bff/api/workspaces/ws_1/traces/%E0%A4%A", 400],
    // Decoded once: a doubly encoded id is not a trace id.
    ["GET", `/bff/api/workspaces/ws_1/traces/${encodeURIComponent(encodeURIComponent(`${DOC}/`))}`, 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?view=breakdown", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?outcome=allowed", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?outcome=Denied", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?outcome=", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?outcome=failed&outcome=denied", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?from=yesterday", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?to=2026-12-01T24:61:00Z", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?to=2026-12-01T24:00:01Z", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?to=2026-12-01T24:00:00.5Z", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?from=2026-12-01T00:00:00", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?from=2026-12-02&to=2026-12-01", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?from=2026-12-01T10:00:00Z&to=2026-12-01T09:59:59Z", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?actor=", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?actor=%20%20%20", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?actor=%E3%80%80%20", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?actor=%EF%BB%BF", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?actor=%20%EF%BB%BF%E3%80%80", 400],
    ["GET", `/bff/api/workspaces/ws_1/activity?actor=${"a".repeat(129)}`, 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?actor=a%0Ab", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?action=email%20send", 400],
    ["GET", `/bff/api/workspaces/ws_1/activity?action=${"a".repeat(129)}`, 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?cursor=", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?cursor=abc%3D", 400],
    ["GET", `/bff/api/workspaces/ws_1/activity?cursor=${"a".repeat(201)}`, 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?limit=0", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?limit=101", 400],
    ["GET", "/bff/api/workspaces/ws_1/activity?limit=0100", 400],
    // The connectors group: GET reads, and the reconnect as its one POST (its key, body and
    // answer checks are in their own tests below). Nothing else under a connector is a route.
    ["POST", "/bff/api/workspaces/ws_1/connectors", 405],
    ["DELETE", `/bff/api/workspaces/ws_1/connectors/${MCP}`, 405],
    ["POST", `/bff/api/workspaces/ws_1/connectors/${MCP}`, 405],
    ["GET", `/bff/api/workspaces/ws_1/connectors/${MCP}/reconnect`, 405],
    ["PUT", `/bff/api/workspaces/ws_1/connectors/${MCP}/reconnect`, 405],
    ["DELETE", `/bff/api/workspaces/ws_1/connectors/${MCP}/reconnect`, 405],
    // No Idempotency-Key.
    ["POST", `/bff/api/workspaces/ws_1/connectors/${MCP}/reconnect`, 400],
    ["POST", `/bff/api/workspaces/ws_1/connectors/${MCP}/reconnect/`, 404],
    ["POST", `/bff/api/workspaces/ws_1/connectors/${MCP}/reconnect/x`, 404],
    ["POST", `/bff/api/workspaces/ws_1/connectors/${MCP}/authorize`, 404],
    // One segment under `connectors` is a connector's read, which takes GET only.
    ["POST", `/bff/api/workspaces/ws_1/connectors/${MCP}%2Freconnect`, 405],
    ["POST", "/bff/api/workspaces/ws_1/connectors/reconnect", 405],
    ["GET", `/bff/api/workspaces/ws_1/connectors/${MCP}/tools`, 404],
    ["GET", "/bff/api/workspaces/ws_1/connectors/", 404],
    ["GET", "/bff/api/workspaces/ws_1/connectors?kind=mcp", 400],
    ["GET", `/bff/api/workspaces/ws_1/connectors/${MCP}?fresh=1`, 400],
    ["GET", `/bff/api/workspaces/ws_1/connectors/${DOC}`, 400],
    ["GET", `/bff/api/workspaces/ws_1/connectors/skill_${DOC}`, 400],
    ["GET", `/bff/api/workspaces/ws_1/connectors/${MCP}x`, 400],
    ["GET", "/bff/api/workspaces/ws_1/connectors/..%2Fagents", 400],
    ["GET", "/bff/api/workspaces/ws_1/connectors/%E0%A4%A", 400],
    // Decoded once: a doubly encoded id is not a connector id.
    ["GET", `/bff/api/workspaces/ws_1/connectors/${encodeURIComponent(encodeURIComponent(`${MCP}/`))}`, 400],
    ["POST", "/bff/api/workspaces/ws_1/installed?kind=skill", 405],
    ["GET", "/bff/api/workspaces/ws_1/installed", 400],
    ["GET", "/bff/api/workspaces/ws_1/installed?kind=", 400],
    ["GET", "/bff/api/workspaces/ws_1/installed?kind=plugin", 400],
    ["GET", "/bff/api/workspaces/ws_1/installed?kind=Skill", 400],
    ["GET", "/bff/api/workspaces/ws_1/installed?kind=skill&kind=package", 400],
    ["GET", "/bff/api/workspaces/ws_1/installed?kind=skill&limit=10", 400],
    ["GET", "/bff/api/workspaces/ws_1/installed/skill", 404],
  ])("refuses %s %s with %i before any upstream call", async (method, path, status) => {
    const h = createHarness();
    const c = await signIn(h);
    const before = h.upstream.calls.length;
    const res = await handle(
      req(path, {
        method,
        headers: { origin: APP, [CSRF_HEADER]: c.csrf, "content-type": "application/json" },
        body: method === "GET" ? undefined : "{}",
        cookies: { [SESSION_COOKIE]: c.session, [CSRF_COOKIE]: c.csrf },
      }),
      h.deps,
    );
    expect(res.status).toBe(status);
    expect(h.upstream.calls.length).toBe(before);
  });

  it("reads a conversation's run status under its key, encoded as one path segment", async () => {
    const h = createHarness();
    const key = "agent:super-agent:app:direct:u_1-1";
    const upstream = `/api/client/v1/workspaces/ws_1/sessions/${encodeURIComponent(key)}/status`;
    h.upstream.routes.set(`GET ${upstream}`, () => Response.json({ running: true, run_id: "r1" }));
    const c = await signIn(h);
    const get = (path: string) => handle(req(path, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    const res = await get(`/bff/api/workspaces/ws_1/sessions/${encodeURIComponent(key)}/status`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ running: true, run_id: "r1" });
    // The key as typed, with its colons left bare, names the same session.
    expect((await get(`/bff/api/workspaces/ws_1/sessions/${key}/status`)).status).toBe(200);
    expect(h.upstream.callsTo(upstream)).toHaveLength(2);
    for (const call of h.upstream.callsTo(upstream)) expect(call.method).toBe("GET");
    // How the last run ended passes through as told.
    const last_run = {
      run_id: "r1",
      outcome: "failed",
      recovery_code: "runtime_unavailable",
      recovery_action: "retry",
      ended_at: "2026-12-01T00:00:00Z",
    };
    h.upstream.routes.set(`GET ${upstream}`, () => Response.json({ running: false, run_id: null, last_run }));
    expect(await (await get(`/bff/api/workspaces/ws_1/sessions/${key}/status`)).json()).toEqual({ running: false, run_id: null, last_run });
  });

  it("reads usage with only the allowed query keys, built again, as a GET", async () => {
    const h = createHarness();
    const usage = "/api/client/v1/workspaces/ws_1/usage";
    h.upstream.routes.set(`GET ${usage}`, () => Response.json({ total_cost: 1.5, currency: "USD" }));
    const c = await signIn(h);
    const get = (path: string) => handle(req(path, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    const res = await get(
      "/bff/api/workspaces/ws_1/usage?from=2026-12-01T00:00:00%2B07:00&to=2026-12-12&group_by=agent&agent_id=0b6f6a4e-1c1f",
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ total_cost: 1.5, currency: "USD" });
    expect((await get("/bff/api/workspaces/ws_1/usage")).status).toBe(200);
    const calls = h.upstream.callsTo(usage);
    expect(calls.map((call) => call.path)).toEqual([
      `${usage}?from=2026-12-01T00%3A00%3A00%2B07%3A00&to=2026-12-12&group_by=agent&agent_id=0b6f6a4e-1c1f`,
      usage,
    ]);
    for (const call of calls) expect(call.method).toBe("GET");
  });

  it("signs in when the usage scope is withheld, and relays the usage routes' scope_required as sent", async () => {
    const h = createHarness();
    // The upstream leaves `usage` out while its group is off: fewer scopes, never an error.
    const issue = h.upstream.routes.get("POST /api/client/v1/auth/exchange")!;
    h.upstream.routes.set("POST /api/client/v1/auth/exchange", async (call) => {
      const body = (await (await issue(call)).json()) as Record<string, unknown>;
      return Response.json({ ...body, scope: "workspaces chat" });
    });
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/usage", () =>
      Response.json({ error: { code: "scope_required", message: "Sign in again." } }, { status: 403 }),
    );
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/agents", () => Response.json({ agents: [] }));
    const c = await signIn(h);
    const get = (path: string) => handle(req(path, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    const usage = await get("/bff/api/workspaces/ws_1/usage");
    expect(usage.status).toBe(403);
    expect(((await usage.json()) as { error: { code: string } }).error.code).toBe("scope_required");
    expect((await get("/bff/api/workspaces/ws_1/agents")).status).toBe(200);
  });

  it.each(["quota", "caps"])("reads usage/%s as a GET without a query", async (tail) => {
    const h = createHarness();
    const upstream = `/api/client/v1/workspaces/ws_1/usage/${tail}`;
    h.upstream.routes.set(`GET ${upstream}`, () => Response.json({ policies: [], utilization: [] }));
    const c = await signIn(h);
    const res = await handle(req(`/bff/api/workspaces/ws_1/usage/${tail}`, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    expect(res.status).toBe(200);
    expect(h.upstream.callsTo(upstream).map((call) => [call.method, call.path])).toEqual([["GET", upstream]]);
  });

  it.each([
    [403, "forbidden"],
    [403, "scope_required"],
    [404, "client_unavailable"],
  ])("relays a usage route's %i %s as the server's own answer", async (status, relay) => {
    const h = createHarness();
    for (const tail of ["usage", "usage/quota", "usage/caps"])
      h.upstream.routes.set(`GET /api/client/v1/workspaces/ws_1/${tail}`, () =>
        Response.json({ error: { code: relay, message: "No." } }, { status }),
      );
    const c = await signIn(h);
    for (const tail of ["usage", "usage/quota", "usage/caps"]) {
      const res = await handle(req(`/bff/api/workspaces/ws_1/${tail}`, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
      expect(res.status, tail).toBe(status);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(relay);
    }
  });

  it("reads the document list with only the allowed query keys, built again, as a GET", async () => {
    const h = createHarness();
    const documents = "/api/client/v1/workspaces/ws_1/knowledge/documents";
    h.upstream.routes.set(`GET ${documents}`, () => Response.json({ documents: [], next_cursor: "eyJwIjoyfQ" }));
    const c = await signIn(h);
    const get = (path: string) => handle(req(path, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    const res = await get("/bff/api/workspaces/ws_1/knowledge/documents?filter=team&limit=25&cursor=eyJwIjoyLCJsIjoyNX0");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ documents: [], next_cursor: "eyJwIjoyfQ" });
    expect((await get("/bff/api/workspaces/ws_1/knowledge/documents")).status).toBe(200);
    // An empty filter is the upstream's "every document", and is passed on as such.
    expect((await get("/bff/api/workspaces/ws_1/knowledge/documents?filter=&limit=100")).status).toBe(200);
    const calls = h.upstream.callsTo(documents);
    expect(calls.map((call) => [call.method, call.path])).toEqual([
      ["GET", `${documents}?filter=team&limit=25&cursor=eyJwIjoyLCJsIjoyNX0`],
      ["GET", documents],
      ["GET", `${documents}?filter=&limit=100`],
    ]);
  });

  it("reads one document under its id, decoded once and encoded again as one path segment", async () => {
    const h = createHarness();
    const upstream = `/api/client/v1/workspaces/ws_1/knowledge/documents/${DOC}`;
    h.upstream.routes.set(`GET ${upstream}`, () => Response.json({ document: { id: DOC, content: "" } }));
    const c = await signIn(h);
    const get = (path: string) => handle(req(path, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    const res = await get(`/bff/api/workspaces/ws_1/knowledge/documents/${DOC}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ document: { id: DOC, content: "" } });
    // The same id with a percent-encoded hyphen names the same document.
    expect((await get(`/bff/api/workspaces/ws_1/knowledge/documents/${DOC.replace("-", "%2D")}`)).status).toBe(200);
    expect(h.upstream.callsTo(upstream).map((call) => [call.method, call.path])).toEqual([
      ["GET", upstream],
      ["GET", upstream],
    ]);
  });

  it("reads one trace under its id, decoded once and encoded again as one path segment, in any case", async () => {
    const h = createHarness();
    const base = "/api/client/v1/workspaces/ws_1/traces";
    const trace = { trace: { id: DOC, name: "Run", status: "completed", spans: [] } };
    h.upstream.routes.set(`GET ${base}/${DOC}`, () => Response.json(trace));
    h.upstream.routes.set(`GET ${base}/${DOC.toUpperCase()}`, () => Response.json(trace));
    const c = await signIn(h);
    const get = (path: string) => handle(req(path, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    const res = await get(`/bff/api/workspaces/ws_1/traces/${DOC}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(trace);
    // The same id with a percent-encoded hyphen names the same trace; an upper-case id goes out as given.
    expect((await get(`/bff/api/workspaces/ws_1/traces/${DOC.replace("-", "%2D")}`)).status).toBe(200);
    expect((await get(`/bff/api/workspaces/ws_1/traces/${DOC.toUpperCase()}`)).status).toBe(200);
    expect(h.upstream.calls.filter((call) => call.path.startsWith(base)).map((call) => [call.method, call.path])).toEqual([
      ["GET", `${base}/${DOC}`],
      ["GET", `${base}/${DOC}`],
      ["GET", `${base}/${DOC.toUpperCase()}`],
    ]);
  });

  it("reads knowledge graph entities with only the allowed query keys, as a GET", async () => {
    const h = createHarness();
    const entities = "/api/client/v1/workspaces/ws_1/knowledge/entities";
    h.upstream.routes.set(`GET ${entities}`, () => Response.json({ entities: [] }));
    const c = await signIn(h);
    const res = await handle(
      req("/bff/api/workspaces/ws_1/knowledge/entities?query=Lan%20B%C3%ACnh&limit=500", { cookies: { [SESSION_COOKIE]: c.session } }),
      h.deps,
    );
    expect(res.status).toBe(200);
    expect(h.upstream.callsTo(entities).map((call) => [call.method, call.path])).toEqual([
      ["GET", `${entities}?query=Lan+B%C3%ACnh&limit=500`],
    ]);
  });

  describe("knowledge search (the one POST read of the knowledge group)", () => {
    const SEARCH = "/bff/api/workspaces/ws_1/knowledge/search";
    const UPSTREAM = "/api/client/v1/workspaces/ws_1/knowledge/search";
    const hit = { document: { id: DOC, title: "Return policy", scope: "shared" }, score: 0.82 };

    async function searching() {
      const h = createHarness();
      h.upstream.routes.set(`POST ${UPSTREAM}`, () => Response.json({ results: [hit] }));
      const c = await signIn(h);
      return { h, c, before: h.upstream.calls.length };
    }
    /** A search POST with the page's headers and `raw` as the body's exact text. */
    const post = (c: { session: string; csrf: string }, raw: string, headers: Record<string, string> = {}) =>
      req(SEARCH, {
        method: "POST",
        headers: { "content-type": "application/json", origin: APP, [CSRF_HEADER]: c.csrf, [ACCOUNT_HEADER]: ACCOUNT, ...headers },
        body: raw,
        cookies: { [SESSION_COOKIE]: c.session, [CSRF_COOKIE]: c.csrf },
      });

    it("forwards a checked body, built again with the query trimmed, as one POST with no query string", async () => {
      const { h, c } = await searching();
      const res = await handle(post(c, JSON.stringify({ query: "  return policy　", limit: 50 })), h.deps);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ results: [hit] });
      // Absent `limit` stays absent: the upstream's default applies.
      expect((await handle(post(c, JSON.stringify({ query: "Lan Bình" })), h.deps)).status).toBe(200);
      // U+0085 is not ECMAScript whitespace: a query made of it is a query, on every host.
      expect((await handle(post(c, JSON.stringify({ query: "\u0085" })), h.deps)).status).toBe(200);
      // Exactly 500 code points once trimmed, astral characters counted once each.
      const longest = ` ${"😀".repeat(500)} `;
      expect((await handle(post(c, JSON.stringify({ query: longest, limit: 1 })), h.deps)).status).toBe(200);
      const calls = h.upstream.callsTo(UPSTREAM);
      expect(calls.map((call) => [call.method, call.path, call.headers.get("content-type")])).toEqual([
        ["POST", UPSTREAM, "application/json"],
        ["POST", UPSTREAM, "application/json"],
        ["POST", UPSTREAM, "application/json"],
        ["POST", UPSTREAM, "application/json"],
      ]);
      expect(calls.map((call) => call.body)).toEqual([
        { query: "return policy", limit: 50 },
        { query: "Lan Bình" },
        { query: "\u0085" },
        { query: "😀".repeat(500), limit: 1 },
      ]);
    });

    it.each([
      ["not an object", "[]"],
      ["a string", '"returns"'],
      ["null", "null"],
      ["not JSON", "{query:"],
      ["an empty object", "{}"],
      ["an unknown key", JSON.stringify({ query: "a", filter: "shared" })],
      ["an unknown key beside a valid body", JSON.stringify({ query: "a", limit: 5, cursor: "x" })],
      ["a null query", JSON.stringify({ query: null })],
      ["a number query", JSON.stringify({ query: 5 })],
      ["an empty query", JSON.stringify({ query: "" })],
      ["a whitespace-only query", JSON.stringify({ query: " \t\n　 " })],
      ["a query of byte-order marks", JSON.stringify({ query: "﻿﻿" })],
      ["a query of line and paragraph separators", JSON.stringify({ query: "  " })],
      ["501 code points once trimmed", JSON.stringify({ query: "😀".repeat(501) })],
      ["a lone surrogate", '{"query":"a\\ud800"}'],
      ["a null limit", JSON.stringify({ query: "a", limit: null })],
      ["a limit of 0", JSON.stringify({ query: "a", limit: 0 })],
      ["a limit of 51", JSON.stringify({ query: "a", limit: 51 })],
      ["a fractional limit", JSON.stringify({ query: "a", limit: 2.5 })],
      ["a string limit", JSON.stringify({ query: "a", limit: "20" })],
    ])("refuses %s with 400 before any upstream call", async (_what, raw) => {
      const { h, c, before } = await searching();
      const res = await handle(post(c, raw), h.deps);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_request");
      expect(h.upstream.calls.length).toBe(before);
    });

    it("caps the body at the upstream's 8 KiB, whatever length is declared, and takes JSON only", async () => {
      const { h, c, before } = await searching();
      // The query fits once trimmed; the padding takes the body past 8 KiB.
      const padded = JSON.stringify({ query: `${" ".repeat(8 * 1024)}a` });
      const over = await handle(post(c, padded), h.deps);
      expect(over.status).toBe(413);
      // The largest body that fits is taken: 8192 bytes exactly.
      const fits = JSON.stringify({ query: `${" ".repeat(8 * 1024 - 13)}a` });
      expect(new TextEncoder().encode(fits).byteLength).toBe(8 * 1024);
      const declaredSmall = await handle(post(c, padded, { "content-length": "20" }), h.deps);
      expect(declaredSmall.status).toBe(413);
      const declaredLarge = await handle(post(c, JSON.stringify({ query: "a" }), { "content-length": "9000" }), h.deps);
      expect(declaredLarge.status).toBe(413);
      const form = await handle(post(c, "query=a", { "content-type": "application/x-www-form-urlencoded" }), h.deps);
      expect(form.status).toBe(415);
      expect(h.upstream.calls.length).toBe(before);
      expect((await handle(post(c, fits), h.deps)).status).toBe(200);
      expect(h.upstream.callsTo(UPSTREAM).map((call) => call.body)).toEqual([{ query: "a" }]);
    });

    it("refuses a query string beside a valid body: the query travels in the body only", async () => {
      const { h, c, before } = await searching();
      const body = JSON.stringify({ query: "returns" });
      for (const query of ["?query=returns", "?limit=5", "?fresh=1"]) {
        const asked = post(c, body);
        const res = await handle(new Request(`${asked.url}${query}`, asked), h.deps);
        expect(res.status, query).toBe(400);
      }
      expect(h.upstream.calls.length).toBe(before);
    });

    it("keeps the origin, CSRF and account checks of every POST", async () => {
      const { h, c, before } = await searching();
      const body = JSON.stringify({ query: "returns" });
      const refused: Record<string, string>[] = [
        { origin: "https://evil.example" },
        { [CSRF_HEADER]: "forged" },
        { "sec-fetch-site": "cross-site" },
      ];
      for (const headers of refused) {
        const res = await handle(post(c, body, headers), h.deps);
        expect(res.status, JSON.stringify(headers)).toBe(403);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe("csrf_failed");
      }
      const missing = post(c, body);
      missing.headers.delete(CSRF_HEADER);
      expect((await handle(missing, h.deps)).status).toBe(403);
      const other = await handle(post(c, body, { [ACCOUNT_HEADER]: "u_2" }), h.deps);
      expect(other.status).toBe(409);
      expect(h.upstream.calls.length).toBe(before);
    });

    it.each([
      [403, "forbidden"],
      [403, "scope_required"],
      [404, "client_unavailable"],
      [404, "not_found"],
      [400, "invalid_request"],
    ])("relays the search's %i %s as the server's own answer", async (status, relay) => {
      const { h, c } = await searching();
      h.upstream.routes.set(`POST ${UPSTREAM}`, () => Response.json({ error: { code: relay, message: "No." } }, { status }));
      const res = await handle(post(c, JSON.stringify({ query: "returns" })), h.deps);
      expect(res.status).toBe(status);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(relay);
      expect(h.upstream.callsTo(UPSTREAM)).toHaveLength(1);
    });

    it("relays a rate limit with its wait, and sends a failed search once only", async () => {
      const { h, c } = await searching();
      h.upstream.routes.set(`POST ${UPSTREAM}`, () =>
        Response.json({ error: { code: "rate_limited", message: "Slow down." } }, { status: 429, headers: { "retry-after": "42" } }),
      );
      const limited = await handle(post(c, JSON.stringify({ query: "returns" })), h.deps);
      expect(limited.status).toBe(429);
      expect(limited.headers.get("retry-after")).toBe("42");
      h.upstream.routes.set(`POST ${UPSTREAM}`, () => new Response("down", { status: 503 }));
      const down = await handle(post(c, JSON.stringify({ query: "returns" })), h.deps);
      expect(down.status).toBe(503);
      expect(h.upstream.callsTo(UPSTREAM)).toHaveLength(2);
    });

    it("sends the search again only after a 401, once, under the refreshed token", async () => {
      const { h, c } = await searching();
      h.upstream.routes.set(`POST ${UPSTREAM}`, (call) =>
        call.headers.get("authorization") === "Bearer dfa_access_1"
          ? Response.json({ error: { code: "token_expired", message: "Expired" } }, { status: 401 })
          : Response.json({ results: [] }),
      );
      const res = await handle(post(c, JSON.stringify({ query: "returns" })), h.deps);
      expect(res.status).toBe(200);
      expect(h.upstream.callsTo(UPSTREAM).map((call) => call.body)).toEqual([{ query: "returns" }, { query: "returns" }]);
      expect(h.upstream.callsTo("/api/client/v1/auth/refresh")).toHaveLength(1);
    });
  });

  describe("workspace search (a POST read across knowledge, tasks, team tasks and agents)", () => {
    const SEARCH = "/bff/api/workspaces/ws_1/search";
    const UPSTREAM = "/api/client/v1/workspaces/ws_1/search";
    const answer = {
      sections: [
        {
          scope: "tasks",
          status: "ok",
          total: 1,
          total_capped: false,
          results: [{ id: "t1", kind: "task", title: [{ text: "Báo giá", match: true }], updated_at: "2026-12-15T08:00:00Z" }],
        },
      ],
    };

    async function searching() {
      const h = createHarness();
      h.upstream.routes.set(`POST ${UPSTREAM}`, () => Response.json(answer));
      const c = await signIn(h);
      return { h, c, before: h.upstream.calls.length };
    }
    const post = (c: { session: string; csrf: string }, raw: string, headers: Record<string, string> = {}) =>
      req(SEARCH, {
        method: "POST",
        headers: { "content-type": "application/json", origin: APP, [CSRF_HEADER]: c.csrf, [ACCOUNT_HEADER]: ACCOUNT, ...headers },
        body: raw,
        cookies: { [SESSION_COOKIE]: c.session, [CSRF_COOKIE]: c.csrf },
      });

    it("forwards a checked body, built again (q normalized and trimmed, scopes in order), as one POST", async () => {
      const { h, c } = await searching();
      const res = await handle(
        post(c, JSON.stringify({ q: `  ${"Đà Nẵng".normalize("NFD")}\u3000`, scopes: ["agents", "tasks"], limit: 5 })),
        h.deps,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual(answer);
      expect((await handle(post(c, JSON.stringify({ q: "bao gia", scopes: ["team_tasks"], cursor: "c1" })), h.deps)).status).toBe(200);
      expect((await handle(post(c, JSON.stringify({ q: "ab" })), h.deps)).status).toBe(200);
      const calls = h.upstream.callsTo(UPSTREAM);
      expect(calls.map((call) => [call.method, call.path])).toEqual([
        ["POST", UPSTREAM],
        ["POST", UPSTREAM],
        ["POST", UPSTREAM],
      ]);
      expect(calls.map((call) => call.body)).toEqual([
        { q: "Đà Nẵng", scopes: ["tasks", "agents"], limit: 5 },
        { q: "bao gia", scopes: ["team_tasks"], cursor: "c1" },
        { q: "ab" },
      ]);
    });

    it.each([
      ["GET", 405],
      ["PUT", 405],
      ["DELETE", 405],
    ])("answers %s with %i", async (method, status) => {
      const { h, c, before } = await searching();
      const asked = post(c, "");
      const res = await handle(new Request(asked.url, { method, headers: asked.headers }), h.deps);
      expect(res.status).toBe(status);
      expect(h.upstream.calls.length).toBe(before);
    });

    it.each([
      ["not an object", "[]"],
      ["null", "null"],
      ["not JSON", "{q:"],
      ["an empty object", "{}"],
      ["an unknown key", JSON.stringify({ q: "ab", query: "ab" })],
      ["a one-character query", JSON.stringify({ q: " a " })],
      ["201 code points", JSON.stringify({ q: "😀".repeat(201) })],
      ["a lone surrogate", '{"q":"ab\\ud800"}'],
      ["an unknown scope", JSON.stringify({ q: "ab", scopes: ["messages"] })],
      ["a repeated scope", JSON.stringify({ q: "ab", scopes: ["tasks", "tasks"] })],
      ["no scopes", JSON.stringify({ q: "ab", scopes: [] })],
      ["a null limit", JSON.stringify({ q: "ab", limit: null })],
      ["a limit of 51", JSON.stringify({ q: "ab", limit: 51 })],
      ["a cursor without one scope", JSON.stringify({ q: "ab", cursor: "c1" })],
      ["a cursor with two scopes", JSON.stringify({ q: "ab", scopes: ["tasks", "agents"], cursor: "c1" })],
      ["a cursor of 513 characters", JSON.stringify({ q: "ab", scopes: ["tasks"], cursor: "x".repeat(513) })],
    ])("refuses %s with 400 before any upstream call", async (_what, raw) => {
      const { h, c, before } = await searching();
      const res = await handle(post(c, raw), h.deps);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_request");
      expect(h.upstream.calls.length).toBe(before);
    });

    it("refuses a query string and a body over 8 KiB, and keeps the origin and CSRF checks", async () => {
      const { h, c, before } = await searching();
      const body = JSON.stringify({ q: "ab" });
      const asked = post(c, body);
      expect((await handle(new Request(`${asked.url}?q=ab`, asked), h.deps)).status).toBe(400);
      expect((await handle(post(c, JSON.stringify({ q: `${" ".repeat(8 * 1024)}ab` })), h.deps)).status).toBe(413);
      const forged: Record<string, string>[] = [{ origin: "https://evil.example" }, { [CSRF_HEADER]: "forged" }];
      for (const headers of forged) {
        expect((await handle(post(c, body, headers), h.deps)).status, JSON.stringify(headers)).toBe(403);
      }
      expect(h.upstream.calls.length).toBe(before);
    });

    it.each([
      [403, "scope_required"],
      [403, "forbidden"],
      [404, "client_unavailable"],
      [429, "rate_limited"],
      [502, "upstream_unavailable"],
    ])("relays the search's %i %s as the server's own answer, sent once", async (status, relay) => {
      const { h, c } = await searching();
      h.upstream.routes.set(`POST ${UPSTREAM}`, () => Response.json({ error: { code: relay, message: "No." } }, { status }));
      const res = await handle(post(c, JSON.stringify({ q: "ab" })), h.deps);
      expect(res.status).toBe(status);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(relay);
      expect(h.upstream.callsTo(UPSTREAM)).toHaveLength(1);
    });
  });

  describe("connector reconnect (the one POST of the connectors group)", () => {
    const RECONNECT = `/bff/api/workspaces/ws_1/connectors/${MCP}/reconnect`;
    const UPSTREAM = `/api/client/v1/workspaces/ws_1/connectors/${MCP}/reconnect`;
    const KEY = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
    const LINK = `${ISSUER}/workspaces/ws_1/mcp/${DOC}?tab=credentials`;
    const AT = "2026-12-13T05:10:00.000Z";

    async function reconnecting(answer: () => Response = () => Response.json({ handoff_url: LINK, expires_at: AT })) {
      const h = createHarness();
      h.upstream.routes.set(`POST ${UPSTREAM}`, answer);
      const c = await signIn(h);
      return { h, c, before: h.upstream.calls.length };
    }
    /** A reconnect POST with the page's headers, its key and `raw` as the body's exact text. */
    const post = (c: { session: string; csrf: string }, raw = "{}", headers: Record<string, string> = {}, path = RECONNECT) =>
      req(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: APP,
          [CSRF_HEADER]: c.csrf,
          [ACCOUNT_HEADER]: ACCOUNT,
          "idempotency-key": KEY,
          ...headers,
        },
        body: raw,
        cookies: { [SESSION_COOKIE]: c.session, [CSRF_COOKIE]: c.csrf },
      });

    it("forwards `{}` once under the page's key, and passes on only the checked link and its expiry", async () => {
      const { h, c } = await reconnecting(() =>
        Response.json({ handoff_url: LINK, expires_at: AT, authorization_url: "https://idp.example/authorize?code=x" }),
      );
      const res = await handle(post(c), h.deps);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ handoff_url: LINK, expires_at: AT });
      const calls = h.upstream.callsTo(UPSTREAM);
      expect(calls.map((call) => [call.method, call.headers.get("idempotency-key"), call.headers.get("content-type"), call.body])).toEqual([
        ["POST", KEY, "application/json", {}],
      ]);
      // Nothing of the page's own headers goes along.
      expect(calls[0]?.headers.get("origin")).toBeNull();
      expect(calls[0]?.headers.get(CSRF_HEADER)).toBeNull();
    });

    it("sends no Idempotency-Key on any other route", async () => {
      const h = createHarness();
      h.upstream.routes.set("POST /api/client/v1/workspaces/ws_1/knowledge/search", () => Response.json({ results: [] }));
      const c = await signIn(h);
      const search = req("/bff/api/workspaces/ws_1/knowledge/search", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: APP,
          [CSRF_HEADER]: c.csrf,
          [ACCOUNT_HEADER]: ACCOUNT,
          "idempotency-key": KEY,
        },
        body: JSON.stringify({ query: "a" }),
        cookies: { [SESSION_COOKIE]: c.session, [CSRF_COOKIE]: c.csrf },
      });
      expect((await handle(search, h.deps)).status).toBe(200);
      expect(h.upstream.callsTo("/api/client/v1/workspaces/ws_1/knowledge/search")[0]?.headers.get("idempotency-key")).toBeNull();
    });

    it.each([
      ["no key", { "idempotency-key": "" }],
      ["a key that is not a UUID", { "idempotency-key": "retry-1" }],
      ["a key of upstream's wider shape", { "idempotency-key": "a".repeat(36) }],
      ["two keys", { "idempotency-key": `${KEY}, ${KEY}` }],
    ])("refuses %s with 400 before any upstream call", async (_what, headers) => {
      const { h, c, before } = await reconnecting();
      const asked = post(c, "{}", headers);
      if (!headers["idempotency-key"]) asked.headers.delete("idempotency-key");
      const res = await handle(asked, h.deps);
      expect(res.status).toBe(400);
      expect(h.upstream.calls.length).toBe(before);
    });

    it.each([
      ["a field", JSON.stringify({ connector_id: MCP })],
      ["an empty key", JSON.stringify({ "": 1 })],
      ["an array", "[]"],
      ["null", "null"],
      ["a string", '"x"'],
      ["not JSON", "{"],
    ])("refuses a body with %s: only `{}` is taken", async (_what, raw) => {
      const { h, c, before } = await reconnecting();
      expect((await handle(post(c, raw), h.deps)).status).toBe(400);
      expect(h.upstream.calls.length).toBe(before);
    });

    it("caps the body at the upstream's 1 KiB, takes JSON only, and takes no query", async () => {
      const { h, c, before } = await reconnecting();
      expect((await handle(post(c, `{${" ".repeat(1024)}}`), h.deps)).status).toBe(413);
      expect((await handle(post(c, "{}", { "content-type": "text/plain" }), h.deps)).status).toBe(415);
      const asked = post(c);
      expect((await handle(new Request(`${asked.url}?fresh=1`, asked), h.deps)).status).toBe(400);
      expect(h.upstream.calls.length).toBe(before);
    });

    it("checks the connector id the same way as its read: decoded once, never trimmed", async () => {
      const { h, c, before } = await reconnecting();
      // The real characters, each encoded once: a space, a byte-order mark and a line feed.
      const spaced = [encodeURIComponent(` ${MCP}`), encodeURIComponent(`${MCP}﻿`), encodeURIComponent(`${MCP}\n`)];
      expect(spaced.map((id) => id.replace(MCP, ""))).toEqual(["%20", "%EF%BB%BF", "%0A"]);
      for (const id of [
        DOC,
        `skill_${DOC}`,
        `${MCP}x`,
        ...spaced,
        // Decoded once: a doubly encoded id is not a connector id.
        encodeURIComponent(encodeURIComponent(`${MCP}/`)),
        "%E0%A4%A",
      ]) {
        const res = await handle(post(c, "{}", {}, `/bff/api/workspaces/ws_1/connectors/${id}/reconnect`), h.deps);
        expect(res.status, id).toBe(400);
      }
      expect(h.upstream.calls.length).toBe(before);
    });

    it("keeps the origin, CSRF and account checks of every POST", async () => {
      const { h, c, before } = await reconnecting();
      const refused: Record<string, string>[] = [
        { origin: "https://evil.example" },
        { [CSRF_HEADER]: "forged" },
        { "sec-fetch-site": "cross-site" },
      ];
      for (const headers of refused) {
        const res = await handle(post(c, "{}", headers), h.deps);
        expect(res.status, JSON.stringify(headers)).toBe(403);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe("csrf_failed");
      }
      const other = await handle(post(c, "{}", { [ACCOUNT_HEADER]: "u_2" }), h.deps);
      expect(other.status).toBe(409);
      expect(h.upstream.calls.length).toBe(before);
    });

    it.each([
      ["on another host", `https://evil.example/workspaces/ws_1/mcp/${DOC}`],
      ["on a lookalike host", `https://issuer.example.evil.example/x`],
      ["on another port", "https://issuer.example:8443/x"],
      ["over http", "http://issuer.example/x"],
      ["with user info", "https://user@issuer.example/x"],
      ["not absolute", "/workspaces/ws_1"],
      ["a script", "javascript:alert(1)"],
    ])("never passes on a link %s: 502 handoff_refused", async (_what, link) => {
      const { h, c } = await reconnecting(() => Response.json({ handoff_url: link, expires_at: AT }));
      const res = await handle(post(c), h.deps);
      expect(res.status).toBe(502);
      const body = await res.text();
      expect(JSON.parse(body).error.code).toBe("handoff_refused");
      expect(body).not.toContain(link);
      expect(h.upstream.callsTo(UPSTREAM)).toHaveLength(1);
    });

    describe("on the console origin the server advertises (`console_origin` in GET /meta)", () => {
      const META = "/api/client/v1/meta";
      /** The server checks read after the sign-in (which reads one for its scope). */
      const metaSince = (h: ReturnType<typeof createHarness>, before: number) =>
        h.upstream.calls.slice(before).filter((call) => call.path.split("?")[0] === META);
      const CONSOLE = "https://console.example";
      const ON_CONSOLE = `${CONSOLE}/workspaces/ws_1/mcp/${DOC}?tab=credentials`;

      it("passes on a link on the console origin, reading the server check once with no credential", async () => {
        const { h, c, before } = await reconnecting(() => Response.json({ handoff_url: ON_CONSOLE, expires_at: AT }));
        h.upstream.routes.set(`GET ${META}`, () => Response.json({ contract_version: "2026-12-03", console_origin: CONSOLE }));
        const res = await handle(post(c), h.deps);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ handoff_url: ON_CONSOLE, expires_at: AT });
        const meta = metaSince(h, before);
        expect(meta).toHaveLength(1);
        expect(meta[0]?.headers.get("authorization")).toBeNull();
        expect(meta[0]?.headers.get("cookie")).toBeNull();
        // The write itself is never sent again.
        expect(h.upstream.callsTo(UPSTREAM)).toHaveLength(1);
      });

      it("does not read the server check for a link on the sign-in origin", async () => {
        const { h, c, before } = await reconnecting();
        h.upstream.routes.set(`GET ${META}`, () => Response.json({ console_origin: CONSOLE }));
        expect((await handle(post(c), h.deps)).status).toBe(200);
        expect(metaSince(h, before)).toHaveLength(0);
      });

      it.each([
        ["another origin than the advertised one", `https://evil.example/x`, () => Response.json({ console_origin: CONSOLE })],
        ["the console host over http", "http://console.example/x", () => Response.json({ console_origin: CONSOLE })],
        ["the console host with user info", "https://user@console.example/x", () => Response.json({ console_origin: CONSOLE })],
        ["an old server without the field", ON_CONSOLE, () => Response.json({ contract_version: "2026-12-03" })],
        ["a server that advertises none (null)", ON_CONSOLE, () => Response.json({ console_origin: null })],
        ["a malformed console origin", ON_CONSOLE, () => Response.json({ console_origin: `${CONSOLE}/app` })],
        ["an http console origin", "http://console.example/x", () => Response.json({ console_origin: "http://console.example" })],
        ["no server check (404)", ON_CONSOLE, () => new Response("Not Found", { status: 404 })],
        [
          "a server check that is a page",
          ON_CONSOLE,
          () => new Response(`{"console_origin":"${CONSOLE}"}`, { headers: { "content-type": "text/html" } }),
        ],
        ["a redirected server check", ON_CONSOLE, () => new Response(null, { status: 302, headers: { location: `${CONSOLE}/meta` } })],
      ])("refuses %s: 502 handoff_refused", async (_what, link, meta) => {
        const { h, c } = await reconnecting(() => Response.json({ handoff_url: link, expires_at: AT }));
        h.upstream.routes.set(`GET ${META}`, meta);
        const res = await handle(post(c), h.deps);
        expect(res.status).toBe(502);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe("handoff_refused");
        expect(h.upstream.callsTo(UPSTREAM)).toHaveLength(1);
      });

      it.each([
        ["over http", "http://console.example/x", AT],
        ["with user info", "https://user@console.example/x", AT],
        ["with a malformed expiry", ON_CONSOLE, ""],
      ])("does not read the server check for a link no console origin could pass: %s", async (_what, link, expires_at) => {
        const { h, c, before } = await reconnecting(() => Response.json({ handoff_url: link, expires_at }));
        h.upstream.routes.set(`GET ${META}`, () => Response.json({ console_origin: CONSOLE }));
        expect((await handle(post(c), h.deps)).status).toBe(502);
        expect(metaSince(h, before)).toHaveLength(0);
      });

      it.each([
        ["a server failure", () => new Response("Bad Gateway", { status: 502 })],
        ["a rate limit", () => Response.json({ error: { code: "rate_limited" } }, { status: 429 })],
        ["no answer", (): Promise<Response> => Promise.reject(new TypeError("network"))],
        ["a JSON body cut off", () => new Response("{", { headers: { "content-type": "application/json" } })],
        [
          "a body too large",
          () => Response.json({ console_origin: CONSOLE, pad: "x".repeat(17 * 1024) }, { headers: { "content-type": "application/json" } }),
        ],
      ])("answers a server check without a usable answer (%s) as upstream_invalid, an unknown outcome", async (_what, meta) => {
        const { h, c } = await reconnecting(() => Response.json({ handoff_url: ON_CONSOLE, expires_at: AT }));
        h.upstream.routes.set(`GET ${META}`, meta);
        const res = await handle(post(c), h.deps);
        expect(res.status).toBe(502);
        const body = await res.text();
        expect(JSON.parse(body).error.code).toBe("upstream_invalid");
        expect(body).not.toContain(ON_CONSOLE);
        expect(h.upstream.callsTo(UPSTREAM)).toHaveLength(1);
      });
    });

    it("answers a success it cannot read as upstream_invalid, never as a link", async () => {
      for (const answer of [
        () => new Response("{", { headers: { "content-type": "application/json" } }),
        // A success that is not JSON is never relayed, whatever link it carries.
        () => new Response(`data: {"handoff_url":"https://evil.example/x"}\n\n`, { headers: { "content-type": "text/event-stream" } }),
        () => new Response(`<a href="https://evil.example/x">`, { headers: { "content-type": "text/html" } }),
        () => new Response(JSON.stringify({ handoff_url: "https://evil.example/x", expires_at: AT })),
        () =>
          new Response(JSON.stringify({ handoff_url: LINK, expires_at: AT, pad: "x".repeat(17 * 1024) }), {
            headers: { "content-type": "application/json" },
          }),
      ]) {
        const { h, c } = await reconnecting(answer);
        const res = await handle(post(c), h.deps);
        expect(res.status).toBe(502);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe("upstream_invalid");
      }
    });

    it.each([
      [403, "forbidden"],
      [403, "scope_required"],
      [404, "client_unavailable"],
      [404, "not_found"],
      [400, "invalid_request"],
      [429, "rate_limited"],
    ])("relays the reconnect's %i %s as the server's own answer, sent once", async (status, relay) => {
      const { h, c } = await reconnecting(() => Response.json({ error: { code: relay, message: "No." } }, { status }));
      const res = await handle(post(c), h.deps);
      expect(res.status).toBe(status);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(relay);
      expect(h.upstream.callsTo(UPSTREAM)).toHaveLength(1);
    });

    it("sends it again only after a 401, once, under the refreshed token and the same key", async () => {
      const { h, c } = await reconnecting();
      h.upstream.routes.set(`POST ${UPSTREAM}`, (call) =>
        call.headers.get("authorization") === "Bearer dfa_access_1"
          ? Response.json({ error: { code: "token_expired", message: "Expired" } }, { status: 401 })
          : Response.json({ handoff_url: LINK, expires_at: AT }),
      );
      const res = await handle(post(c), h.deps);
      expect(res.status).toBe(200);
      expect(h.upstream.callsTo(UPSTREAM).map((call) => call.headers.get("idempotency-key"))).toEqual([KEY, KEY]);
      expect(h.upstream.callsTo("/api/client/v1/auth/refresh")).toHaveLength(1);
      // A server failure is relayed, never sent again.
      h.upstream.routes.set(`POST ${UPSTREAM}`, () => new Response("down", { status: 503 }));
      expect((await handle(post(c), h.deps)).status).toBe(503);
      expect(h.upstream.callsTo(UPSTREAM)).toHaveLength(3);
    });
  });

  it("signs in when the knowledge scope is withheld, and relays the knowledge routes' scope_required as sent", async () => {
    const h = createHarness();
    // The upstream leaves `knowledge` out while its group is off: fewer scopes, never an error.
    const issue = h.upstream.routes.get("POST /api/client/v1/auth/exchange")!;
    h.upstream.routes.set("POST /api/client/v1/auth/exchange", async (call) => {
      const body = (await (await issue(call)).json()) as Record<string, unknown>;
      return Response.json({ ...body, scope: "workspaces chat usage" });
    });
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/knowledge/documents", () =>
      Response.json({ error: { code: "scope_required", message: "Sign in again." } }, { status: 403 }),
    );
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/agents", () => Response.json({ agents: [] }));
    const c = await signIn(h);
    const get = (path: string) => handle(req(path, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    const documents = await get("/bff/api/workspaces/ws_1/knowledge/documents");
    expect(documents.status).toBe(403);
    expect(((await documents.json()) as { error: { code: string } }).error.code).toBe("scope_required");
    expect((await get("/bff/api/workspaces/ws_1/agents")).status).toBe(200);
  });

  it.each([
    [403, "forbidden"],
    [403, "scope_required"],
    [404, "client_unavailable"],
    [404, "not_found"],
  ])("relays a knowledge route's %i %s as the server's own answer", async (status, relay) => {
    const h = createHarness();
    const tails = ["knowledge/documents", `knowledge/documents/${DOC}`, "knowledge/entities"];
    for (const tail of tails)
      h.upstream.routes.set(`GET /api/client/v1/workspaces/ws_1/${tail}`, () =>
        Response.json({ error: { code: relay, message: "No." } }, { status }),
      );
    const c = await signIn(h);
    for (const tail of tails) {
      const res = await handle(req(`/bff/api/workspaces/ws_1/${tail}`, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
      expect(res.status, tail).toBe(status);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(relay);
    }
  });

  it("reads the activity feed with only the allowed query keys, built again, as a GET", async () => {
    const h = createHarness();
    const activity = "/api/client/v1/workspaces/ws_1/activity";
    h.upstream.routes.set(`GET ${activity}`, () => Response.json({ rows: [], next_cursor: "eyJiIjoiMjAyNiJ9" }));
    const c = await signIn(h);
    const get = (path: string) => handle(req(path, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    const res = await get("/bff/api/workspaces/ws_1/activity?outcome=unknown&limit=50&cursor=eyJiIjoiMjAyNiJ9");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rows: [], next_cursor: "eyJiIjoiMjAyNiJ9" });
    expect((await get("/bff/api/workspaces/ws_1/activity")).status).toBe(200);
    // Every key the upstream takes, at the edges of its shapes; a date `to` covers its whole day.
    const full =
      "from=2026-12-01&to=2026-12-01&actor=u_1%20Lan&action=client.connector.reconnect" +
      `&limit=100&cursor=${"a".repeat(200)}&outcome=denied`;
    expect((await get(`/bff/api/workspaces/ws_1/activity?${full}`)).status).toBe(200);
    expect((await get("/bff/api/workspaces/ws_1/activity?from=2026-12-01T09:00:00.123%2B07:00&limit=1")).status).toBe(200);
    // Within one second the bounds are equal, as the upstream compares them.
    expect((await get("/bff/api/workspaces/ws_1/activity?from=2026-12-01T09:00:00.900Z&to=2026-12-01T09:00:00.100Z")).status).toBe(200);
    // The end of a day written as `24:00:00` is taken, as the upstream's date parser reads it.
    expect((await get("/bff/api/workspaces/ws_1/activity?from=2026-12-02T00:00:00Z&to=2026-12-01T24:00:00.000Z")).status).toBe(200);
    expect(h.upstream.callsTo(activity).map((call) => [call.method, call.path])).toEqual([
      ["GET", `${activity}?outcome=unknown&limit=50&cursor=eyJiIjoiMjAyNiJ9`],
      ["GET", activity],
      [
        "GET",
        `${activity}?from=2026-12-01&to=2026-12-01&actor=u_1+Lan&action=client.connector.reconnect&limit=100&cursor=${"a".repeat(200)}&outcome=denied`,
      ],
      ["GET", `${activity}?from=2026-12-01T09%3A00%3A00.123%2B07%3A00&limit=1`],
      ["GET", `${activity}?from=2026-12-01T09%3A00%3A00.900Z&to=2026-12-01T09%3A00%3A00.100Z`],
      ["GET", `${activity}?from=2026-12-02T00%3A00%3A00Z&to=2026-12-01T24%3A00%3A00.000Z`],
    ]);
  });

  it("reads the connector list, one connector and the installed inventory as GETs, nothing else forwarded", async () => {
    const h = createHarness();
    const base = "/api/client/v1/workspaces/ws_1";
    h.upstream.routes.set(`GET ${base}/connectors`, () => Response.json({ connectors: [], truncated: true }));
    h.upstream.routes.set(`GET ${base}/connectors/${MCP}`, () => Response.json({ connector: { id: MCP }, tools_reported: false }));
    h.upstream.routes.set(`GET ${base}/installed`, () => Response.json({ items: [], unavailable_sources: ["pip"] }));
    const c = await signIn(h);
    const get = (path: string) => handle(req(path, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    const list = await get("/bff/api/workspaces/ws_1/connectors");
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ connectors: [], truncated: true });
    expect((await get(`/bff/api/workspaces/ws_1/connectors/${MCP}`)).status).toBe(200);
    // The same id with a percent-encoded hyphen names the same connector.
    expect((await get(`/bff/api/workspaces/ws_1/connectors/${MCP.replace("-", "%2D")}`)).status).toBe(200);
    const packages = await get("/bff/api/workspaces/ws_1/installed?kind=package");
    expect(await packages.json()).toEqual({ items: [], unavailable_sources: ["pip"] });
    expect((await get("/bff/api/workspaces/ws_1/installed?kind=skill")).status).toBe(200);
    expect(h.upstream.calls.filter((call) => /\/(connectors|installed)/.test(call.path)).map((call) => [call.method, call.path])).toEqual([
      ["GET", `${base}/connectors`],
      ["GET", `${base}/connectors/${MCP}`],
      ["GET", `${base}/connectors/${MCP}`],
      ["GET", `${base}/installed?kind=package`],
      ["GET", `${base}/installed?kind=skill`],
    ]);
  });

  it("signs in when the activity and connectors scopes are withheld, and relays their scope_required as sent", async () => {
    const h = createHarness();
    // The upstream leaves a group's scope out while the group is off: fewer scopes, never an error.
    const issue = h.upstream.routes.get("POST /api/client/v1/auth/exchange")!;
    h.upstream.routes.set("POST /api/client/v1/auth/exchange", async (call) => {
      const body = (await (await issue(call)).json()) as Record<string, unknown>;
      return Response.json({ ...body, scope: "workspaces chat usage knowledge" });
    });
    for (const tail of ["activity", "connectors", "installed", `traces/${DOC}`])
      h.upstream.routes.set(`GET /api/client/v1/workspaces/ws_1/${tail}`, () =>
        Response.json({ error: { code: "scope_required", message: "Sign in again." } }, { status: 403 }),
      );
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/agents", () => Response.json({ agents: [] }));
    const c = await signIn(h);
    const get = (path: string) => handle(req(path, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    for (const path of ["activity", "connectors", "installed?kind=skill", `traces/${DOC}`]) {
      const res = await get(`/bff/api/workspaces/ws_1/${path}`);
      expect(res.status, path).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("scope_required");
    }
    expect((await get("/bff/api/workspaces/ws_1/agents")).status).toBe(200);
  });

  it.each([
    [403, "forbidden"],
    [403, "scope_required"],
    [404, "client_unavailable"],
    [404, "not_found"],
    [429, "rate_limited"],
  ])("relays an activity or connectors route's %i %s as the server's own answer", async (status, relay) => {
    const h = createHarness();
    const tails = ["activity", "connectors", `connectors/${MCP}`, "installed", `traces/${DOC}`];
    for (const tail of tails)
      h.upstream.routes.set(`GET /api/client/v1/workspaces/ws_1/${tail}`, () =>
        Response.json({ error: { code: relay, message: "No." } }, { status }),
      );
    const c = await signIn(h);
    for (const tail of tails) {
      const path = tail === "installed" ? "installed?kind=package" : tail;
      const res = await handle(req(`/bff/api/workspaces/ws_1/${path}`, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
      expect(res.status, tail).toBe(status);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(relay);
    }
  });

  it.each(["unsupported", "not_found"])("relays a status route's 404 %s as the server's own answer", async (relay) => {
    const h = createHarness();
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/sessions/k/status", () =>
      Response.json({ error: { code: relay, message: "No." } }, { status: 404 }),
    );
    const c = await signIn(h);
    const res = await handle(req("/bff/api/workspaces/ws_1/sessions/k/status", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(relay);
  });

  it("refuses unknown body keys and malformed values", async () => {
    const h = createHarness();
    const c = await signIn(h);
    for (const body of [
      { session_key: "k", extra: 1 },
      { session_key: 5 },
      { session_key: "k", limit: 500 },
      { session_key: "k", cursor: "1234567890" },
    ]) {
      const res = await handle(postJson("/bff/api/workspaces/ws_1/chat/history", body, c), h.deps);
      expect(res.status).toBe(400);
    }
    const stream = await handle(postJson("/bff/api/workspaces/ws_1/chat/stream", { message: "hi", agent_key: "../x" }, c), h.deps);
    expect(stream.status).toBe(400);
    expect(h.upstream.callsTo("/api/client/v1/workspaces/ws_1/chat/history")).toHaveLength(0);
  });

  it("takes a session key in a body under the same rule as in the status path", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const bad = ["a%", "a%zz", "a/b", "..", "a\u0085b", "😀".repeat(513)];
    for (const [path, extra] of [
      ["/bff/api/workspaces/ws_1/chat/history", {}],
      ["/bff/api/workspaces/ws_1/chat/abort", {}],
      ["/bff/api/workspaces/ws_1/chat/stream", { message: "hi" }],
    ] as const) {
      for (const key of bad) {
        const res = await handle(postJson(path, { ...extra, session_key: key }, c), h.deps);
        expect(res.status, `${path} ${JSON.stringify(key).slice(0, 20)}`).toBe(400);
      }
    }
    // 512 characters is the cap, counted as characters, not UTF-16 units.
    h.upstream.routes.set("POST /api/client/v1/workspaces/ws_1/chat/history", () => Response.json({ messages: [] }));
    const long = await handle(postJson("/bff/api/workspaces/ws_1/chat/history", { session_key: "😀".repeat(512) }, c), h.deps);
    expect(long.status).toBe(200);
  });

  it("forwards only the bearer token and the validated body, never the browser's Origin or cookies", async () => {
    const h = createHarness();
    h.upstream.routes.set("POST /api/client/v1/workspaces/ws_1/chat/history", () =>
      Response.json({ messages: [] }, { headers: { "set-cookie": "upstream=1", "x-internal": "1" } }),
    );
    const c = await signIn(h);
    const res = await handle(postJson("/bff/api/workspaces/ws_1/chat/history", { session_key: "k", limit: 50 }, c), h.deps);
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("x-internal")).toBeNull();
    const call = h.upstream.callsTo("/api/client/v1/workspaces/ws_1/chat/history")[0]!;
    expect(call.headers.get("authorization")).toBe("Bearer dfa_access_1");
    expect(call.headers.get("origin")).toBeNull();
    expect(call.headers.get("cookie")).toBeNull();
    expect(call.body).toEqual({ session_key: "k", limit: 50 });
    await expectNoSecrets(res);
  });

  it("streams chat frames through as server-sent events", async () => {
    const h = createHarness();
    const frames = 'event: chat.started\ndata: {"run_id":"r1"}\n\nevent: message.completed\ndata: {}\n\n';
    h.upstream.routes.set(
      "POST /api/client/v1/workspaces/ws_1/chat/stream",
      () => new Response(frames, { headers: { "content-type": "text/event-stream" } }),
    );
    const c = await signIn(h);
    const res = await handle(
      postJson("/bff/api/workspaces/ws_1/chat/stream", { agent_key: "super-agent", message: "Hi", session_key: "k" }, c),
      h.deps,
    );
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(await res.text()).toBe(frames);
  });

  it("relays the capability read of the named workspace as is, never cached", async () => {
    const h = createHarness();
    const features = { chat: { state: "on" }, work: { state: "unsupported", reason: "unsupported" } };
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/capabilities", () => Response.json({ contract_version: "x", features }));
    const c = await signIn(h);
    const res = await handle(req("/bff/api/workspaces/ws_1/capabilities", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(((await res.json()) as { features: unknown }).features).toEqual(features);
    expect(h.upstream.callsTo("/api/client/v1/workspaces/ws_1/capabilities")).toHaveLength(1);
  });

  it("tells the browser a capability route answered with a page is missing, and keeps other failures", async () => {
    const h = createHarness();
    const page = () => new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } });
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/capabilities", page);
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_2/capabilities", () => new Response("down", { status: 503 }));
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_3/capabilities", () => new Response(null, { status: 200 }));
    // A lost membership: the server answered, so it passes through as `not_found`.
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_4/capabilities", () =>
      Response.json({ error: { code: "not_found", message: "Not found." } }, { status: 404 }),
    );
    // A page whose body never ends: only its first chunk is read, never the whole page.
    let cancelled = false;
    h.upstream.routes.set(
      "GET /api/client/v1/workspaces/ws_5/capabilities",
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start: (c) => c.enqueue(new TextEncoder().encode("<!doctype html>")),
            cancel: () => {
              cancelled = true;
            },
          }),
          { status: 200, headers: { "content-type": "text/html" } },
        ),
    );
    // Other routes keep their own rule: a page there is an unexpected answer.
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/agents", page);
    const c = await signIn(h);
    const get = (p: string) => handle(req(p, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    const codeOf = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;
    const missing = await get("/bff/api/workspaces/ws_1/capabilities");
    expect(missing.status).toBe(404);
    expect(await codeOf(missing)).toBe("client_api_unavailable");
    expect((await get("/bff/api/workspaces/ws_2/capabilities")).status).toBe(503);
    const empty = await get("/bff/api/workspaces/ws_3/capabilities");
    expect(empty.status).toBe(502);
    expect(await codeOf(empty)).toBe("upstream_invalid");
    const gone = await get("/bff/api/workspaces/ws_4/capabilities");
    expect(gone.status).toBe(404);
    expect(await codeOf(gone)).toBe("not_found");
    const endless = await get("/bff/api/workspaces/ws_5/capabilities");
    expect(await codeOf(endless)).toBe("client_api_unavailable");
    expect(cancelled).toBe(true);
    expect((await get("/bff/api/workspaces/ws_1/agents")).status).toBe(502);
  });

  it("passes membership and flag errors through with their codes", async () => {
    const h = createHarness();
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/agents", () =>
      Response.json({ error: { code: "membership_suspended", message: "Suspended" } }, { status: 403 }),
    );
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_2/agents", () =>
      Response.json({ error: { code: "client_unavailable", message: "Off" } }, { status: 404 }),
    );
    const c = await signIn(h);
    const get = (p: string) => handle(req(p, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    const suspended = await get("/bff/api/workspaces/ws_1/agents");
    expect(suspended.status).toBe(403);
    expect(((await suspended.json()) as { error: { code: string } }).error.code).toBe("membership_suspended");
    const off = await get("/bff/api/workspaces/ws_2/agents");
    expect(((await off.json()) as { error: { code: string } }).error.code).toBe("client_unavailable");
    // The client API itself switched off answers a plain 404.
    const surfaceOff = await get("/bff/api/workspaces/ws_3/agents");
    expect(((await surfaceOff.json()) as { error: { code: string } }).error.code).toBe("client_api_unavailable");
  });

  /** Text an upstream failure carried: none of it may reach the browser. */
  const LEAK = /pq:|db-7|10\.0\.0\.5|goroutine|panic|Internal Server Error/;
  const UNAVAILABLE = { error: { code: "upstream_unavailable", message: "Dewee is not reachable. Try again." } };

  it.each<[number, string, string]>([
    [500, "GET /api/client/v1/workspaces/ws_1/agents", "/bff/api/workspaces/ws_1/agents"],
    [502, "GET /api/client/v1/workspaces/ws_1/sessions", "/bff/api/workspaces/ws_1/sessions"],
    [503, "GET /api/client/v1/workspaces", "/bff/api/workspaces"],
  ])("answers an upstream %i JSON body with the BFF's own envelope, keeping the status", async (status, route, path) => {
    const h = createHarness();
    h.upstream.routes.set(route, () =>
      Response.json(
        { error: { code: "internal", message: "pq: connection refused to db-7 at 10.0.0.5", details: { trace: "goroutine 1 [panic]" } } },
        { status, headers: { "retry-after": "30", "x-upstream-node": "db-7" } },
      ),
    );
    const c = await signIn(h);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await handle(req(path, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
      expect(res.status).toBe(status);
      const text = `${[...res.headers].map(([k, v]) => `${k}: ${v}`).join("\n")}\n${await res.clone().text()}`;
      expect(text).not.toMatch(LEAK);
      expect(await res.json()).toEqual({ error: { ...UNAVAILABLE.error, retry_after_seconds: 30 } });
      expect(res.headers.get("retry-after")).toBe("30");
      expect(res.headers.get("content-type")).toMatch(/^application\/json/);
      // It replaces what the upstream answered for this account, so it names the account as that answer would.
      expect(res.headers.get(ACCOUNT_HEADER)).toBe(ACCOUNT);
      expect(warn.mock.calls.map(([line]) => String(line)).join("\n")).not.toMatch(LEAK);
    } finally {
      warn.mockRestore();
    }
  });

  it("drops a Retry-After that is not whole seconds from an upstream 5xx", async () => {
    const h = createHarness();
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/agents", () =>
      Response.json({ error: { code: "internal" } }, { status: 503, headers: { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" } }),
    );
    const c = await signIn(h);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await handle(req("/bff/api/workspaces/ws_1/agents", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBeNull();
      expect(await res.json()).toEqual(UNAVAILABLE);
    } finally {
      warn.mockRestore();
    }
  });

  it("answers an upstream 5xx labelled JSON but carrying another body, or an event stream, with the BFF's own envelope", async () => {
    const h = createHarness();
    h.upstream.routes.set(
      "GET /api/client/v1/workspaces/ws_1/agents",
      () =>
        new Response("<html><body>Internal Server Error: pq: db-7 at 10.0.0.5</body></html>", {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
    );
    h.upstream.routes.set(
      "POST /api/client/v1/workspaces/ws_1/chat/stream",
      () =>
        new Response('event: error\ndata: {"message":"panic: db-7"}\n\n', {
          status: 503,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const c = await signIn(h);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const mislabelled = await handle(req("/bff/api/workspaces/ws_1/agents", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
      expect(mislabelled.status).toBe(500);
      const mislabelledText = await mislabelled.text();
      expect(mislabelledText).not.toMatch(LEAK);
      expect(JSON.parse(mislabelledText)).toEqual(UNAVAILABLE);
      const stream = await handle(postJson("/bff/api/workspaces/ws_1/chat/stream", { message: "Hi", session_key: "k" }, c), h.deps);
      expect(stream.status).toBe(503);
      expect(stream.headers.get("content-type")).toMatch(/^application\/json/);
      const streamText = await stream.text();
      expect(streamText).not.toMatch(LEAK);
      expect(JSON.parse(streamText)).toEqual(UNAVAILABLE);
    } finally {
      warn.mockRestore();
    }
  });

  it.each<[number, string | null, number | undefined]>([
    [503, "45", 45],
    [500, null, undefined],
    // An HTTP-date wait is not whole seconds, so it is dropped.
    [502, "Wed, 02 Dec 2026 12:00:00 GMT", undefined],
  ])(
    "answers an upstream %i that is not JSON as unavailable, keeping the status and a whole-seconds wait",
    async (status, retryAfter, kept) => {
      const h = createHarness();
      const headers: Record<string, string> = { "content-type": "text/html", "x-upstream-node": "db-7" };
      if (retryAfter !== null) headers["retry-after"] = retryAfter;
      h.upstream.routes.set(
        "GET /api/client/v1/workspaces/ws_1/agents",
        () => new Response("<h1>Internal Server Error: pq: db-7 at 10.0.0.5</h1>", { status, headers }),
      );
      const c = await signIn(h);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const res = await handle(req("/bff/api/workspaces/ws_1/agents", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
        expect(res.status).toBe(status);
        const text = `${[...res.headers].map(([k, v]) => `${k}: ${v}`).join("\n")}\n${await res.clone().text()}`;
        expect(text).not.toMatch(LEAK);
        expect(await res.json()).toEqual({ error: { ...UNAVAILABLE.error, ...(kept === undefined ? {} : { retry_after_seconds: kept }) } });
        expect(res.headers.get("retry-after")).toBe(kept === undefined ? null : String(kept));
        expect(res.headers.get("content-type")).toMatch(/^application\/json/);
        expect(res.headers.get(ACCOUNT_HEADER)).toBe(ACCOUNT);
        expect(warn.mock.calls.map(([line]) => String(line)).join("\n")).not.toMatch(LEAK);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("answers an HTML 5xx on the workspace list and the chat stream as unavailable too", async () => {
    const h = createHarness();
    const html = () => new Response("<h1>pq: db-7</h1>", { status: 503, headers: { "content-type": "text/html", "retry-after": "20" } });
    h.upstream.routes.set("GET /api/client/v1/workspaces", html);
    h.upstream.routes.set("POST /api/client/v1/workspaces/ws_1/chat/stream", html);
    const c = await signIn(h);
    const list = await handle(req("/bff/api/workspaces", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    const stream = await handle(
      postJson("/bff/api/workspaces/ws_1/chat/stream", { agent_key: "super-agent", message: "Hi", session_key: "k" }, c),
      h.deps,
    );
    for (const res of [list, stream]) {
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("20");
      const text = await res.text();
      expect(text).not.toMatch(LEAK);
      expect(JSON.parse(text)).toEqual({ error: { ...UNAVAILABLE.error, retry_after_seconds: 20 } });
    }
  });

  it.each<[number, string]>([
    [200, "text/plain"],
    [400, "text/html"],
  ])("still answers an upstream %i that is neither JSON nor a stream as an unexpected answer", async (status, type) => {
    const h = createHarness();
    h.upstream.routes.set(
      "GET /api/client/v1/workspaces/ws_1/agents",
      () => new Response("pq: db-7", { status, headers: { "content-type": type, "retry-after": "30" } }),
    );
    const c = await signIn(h);
    const res = await handle(req("/bff/api/workspaces/ws_1/agents", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    expect(res.status).toBe(502);
    expect(res.headers.get("retry-after")).toBeNull();
    const text = await res.text();
    expect(text).not.toMatch(LEAK);
    expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe("upstream_invalid");
  });

  it("passes documented 4xx answers through unchanged, with a numeric retry hint", async () => {
    const h = createHarness();
    const limited = { error: { code: "rate_limited", message: "Slow down.", retry_after_seconds: 12 } };
    const busy = { error: { code: "run_in_progress", message: "A run is in progress." } };
    h.upstream.routes.set("GET /api/client/v1/workspaces/ws_1/agents", () =>
      Response.json(limited, { status: 429, headers: { "retry-after": "12" } }),
    );
    h.upstream.routes.set("POST /api/client/v1/workspaces/ws_1/chat/abort", () => Response.json(busy, { status: 409 }));
    const c = await signIn(h);
    const throttled = await handle(req("/bff/api/workspaces/ws_1/agents", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("retry-after")).toBe("12");
    expect(await throttled.json()).toEqual(limited);
    const conflict = await handle(postJson("/bff/api/workspaces/ws_1/chat/abort", { session_key: "k" }, c), h.deps);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual(busy);
  });

  it("refreshes once after an expired access token and retries", async () => {
    const h = createHarness();
    let n = 0;
    h.upstream.routes.set("GET /api/client/v1/workspaces", (call) => {
      n += 1;
      return call.headers.get("authorization") === "Bearer dfa_access_1"
        ? Response.json({ error: { code: "token_expired", message: "Expired" } }, { status: 401 })
        : Response.json({ workspaces: [] });
    });
    const c = await signIn(h);
    const res = await handle(req("/bff/api/workspaces", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    expect(res.status).toBe(200);
    expect(n).toBe(2);
    expect(h.upstream.callsTo("/api/client/v1/auth/refresh")).toHaveLength(1);
  });

  it("ends the session and clears cookies when the sign-in was revoked", async () => {
    const h = createHarness();
    h.upstream.routes.set("GET /api/client/v1/workspaces", () =>
      Response.json({ error: { code: "token_revoked", message: "Revoked" } }, { status: 401 }),
    );
    const c = await signIn(h);
    h.upstream.revoked = true;
    const res = await handle(req("/bff/api/workspaces", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("session_ended");
    expect(setCookies(res).every((v) => v.includes("Max-Age=0"))).toBe(true);
  });

  it("keeps the session when the client secret is refused on refresh, answering unavailable", async () => {
    const h = createHarness();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      h.upstream.routes.set("GET /api/client/v1/workspaces", () =>
        Response.json({ error: { code: "token_expired", message: "Expired" } }, { status: 401 }),
      );
      const c = await signIn(h);
      h.upstream.routes.set("POST /api/client/v1/auth/refresh", () =>
        Response.json({ error: { code: "invalid_client", message: "Client authentication failed." } }, { status: 401 }),
      );
      const res = await handle(req("/bff/api/workspaces", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
      expect(res.status).toBe(503);
      expect(setCookies(res)).toEqual([]);
      const session = (await (await handle(req("/bff/session", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps)).json()) as {
        session: unknown;
      };
      expect(session.session).not.toBeNull();
      expect(errors.mock.calls.map(([line]) => String(line))).toContain(
        JSON.stringify({ event: "bff.client_auth_failed", step: "refresh", code: "invalid_client" }),
      );
    } finally {
      errors.mockRestore();
    }
  });

  it("explains a refused client secret at sign-in as unavailable, not as a failed sign-in", async () => {
    const h = createHarness();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      h.upstream.routes.set("POST /api/client/v1/auth/exchange", () =>
        Response.json({ error: { code: "invalid_client", message: "Client authentication failed." } }, { status: 401 }),
      );
      const start = await handle(req("/bff/auth/login"), h.deps);
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      const back = await handle(
        req(`/bff/auth/callback?code=dfc_code&state=${state}`, { cookies: { [LOGIN_COOKIE]: cookieValue(start, LOGIN_COOKIE)! } }),
        h.deps,
      );
      expect(back.headers.get("location")).toBe("/login?sign_in=unavailable");
      expect(errors.mock.calls.map(([line]) => String(line))).toContain(
        JSON.stringify({ event: "bff.client_auth_failed", step: "exchange", code: "invalid_client" }),
      );
    } finally {
      errors.mockRestore();
    }
  });

  it("logs a refused code exchange by a known code only, never upstream text", async () => {
    const warns = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const cases: Array<[() => Response, string]> = [
        [() => Response.json({ error: { code: "invalid_grant", message: "dfc_code_in_message" } }, { status: 400 }), "invalid_grant"],
        [() => Response.json({ error: { code: "x".repeat(65) } }, { status: 400 }), "other"],
        [() => Response.json({ error: { code: 'bad\n{"event":"forged"} dfr_secret' } }, { status: 400 }), "other"],
        [() => Response.json({ error: "line one\nline two" }, { status: 401 }), "other"],
        // Credential-shaped codes are plain words, but not contract codes.
        [() => Response.json({ error: { code: "dfr_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } }, { status: 400 }), "other"],
        [() => Response.json({ error: { code: "dcs_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" } }, { status: 401 }), "other"],
        [() => new Response(null, { status: 400 }), "http_400"],
      ];
      for (const [answer, logged] of cases) {
        const h = createHarness();
        warns.mockClear();
        h.upstream.routes.set("POST /api/client/v1/auth/exchange", answer);
        const start = await handle(req("/bff/auth/login"), h.deps);
        const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
        const back = await handle(
          req(`/bff/auth/callback?code=dfc_code&state=${state}`, { cookies: { [LOGIN_COOKIE]: cookieValue(start, LOGIN_COOKIE)! } }),
          h.deps,
        );
        expect(back.headers.get("location")).toBe("/login?sign_in=failed");
        const lines = warns.mock.calls.map(([line]) => String(line));
        expect(lines).toContain(JSON.stringify({ event: "bff.sign_in", outcome: "exchange_failed", code: logged }));
        expect(lines.join("\n")).not.toMatch(/forged|dfr_|dcs_|dfc_code_in_message|line two/);
      }
    } finally {
      warns.mockRestore();
    }
  });

  it("is unavailable when sign-in is switched off, even with a session cookie", async () => {
    const h = createHarness();
    const c = await signIn(h);
    h.deps.vars = { ...VARS, DEWEE_CHAT_WEB_CLIENT_SECRET: undefined };
    const res = await handle(req("/bff/api/workspaces", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    expect(res.status).toBe(503);
  });
});

describe("workspace list cache", () => {
  const noneOpen = () => Response.json({ workspaces: [{ id: "ws_9", name: "Old", role: "member", status: "suspended" }] });
  const listCalls = (h: Harness) => h.upstream.callsTo("/api/client/v1/workspaces").length;
  const getList = (h: Harness, c: { session: string }, query = "") =>
    handle(req(`/bff/api/workspaces${query}`, { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);

  it("reuses a list with no open workspace for a short while, then asks the upstream again", async () => {
    const h = createHarness();
    h.upstream.routes.set("GET /api/client/v1/workspaces", noneOpen);
    const c = await signIn(h);
    const first = await getList(h, c);
    const second = await getList(h, c);
    expect(listCalls(h)).toBe(1);
    expect(await second.json()).toEqual(await first.json());
    expect(second.headers.get("cache-control")).toBe("no-store");
    h.clock.now += EMPTY_WORKSPACES_TTL_MS + 1;
    await getList(h, c);
    expect(listCalls(h)).toBe(2);
  });

  it("passes on unfinished and suspended workspaces with their status, and shows one that opened to a fresh read", async () => {
    const h = createHarness();
    const setup = { id: "ws_s", name: "Nhà Sách Mây", role: "owner", status: "not_ready" };
    const suspended = { id: "ws_9", name: "Old", role: "member", status: "suspended" };
    h.upstream.routes.set("GET /api/client/v1/workspaces", () => Response.json({ workspaces: [setup, suspended] }));
    const c = await signIn(h);
    expect(await (await getList(h, c)).json()).toEqual({ workspaces: [setup, suspended] });
    // The cached answer still names them.
    expect(await (await getList(h, c)).json()).toEqual({ workspaces: [setup, suspended] });
    expect(listCalls(h)).toBe(1);
    const opened = { workspaces: [{ ...setup, status: "active" }, suspended] };
    h.upstream.routes.set("GET /api/client/v1/workspaces", () => Response.json(opened));
    expect(await (await getList(h, c, "?fresh=1")).json()).toEqual(opened);
    expect(await (await getList(h, c)).json()).toEqual(opened);
  });

  it.each([
    ["no list", {}],
    ["a list that is not one", { workspaces: {} }],
    ["an entry that is no workspace", { workspaces: [null] }],
    ["an entry without an id", { workspaces: [{ name: "Acme", status: "suspended" }] }],
    ["an entry without a status", { workspaces: [{ id: "ws_1", name: "Acme" }] }],
  ])("passes on an answer the page cannot read without caching it: %s", async (_name, answer) => {
    const h = createHarness();
    h.upstream.routes.set("GET /api/client/v1/workspaces", () => Response.json(answer));
    const c = await signIn(h);
    expect(await (await getList(h, c)).json()).toEqual(answer);
    expect(await (await getList(h, c)).json()).toEqual(answer);
    expect(listCalls(h)).toBe(2);
  });

  it("never caches a list with an open workspace", async () => {
    const h = createHarness();
    const c = await signIn(h);
    await getList(h, c);
    await getList(h, c);
    expect(listCalls(h)).toBe(2);
  });

  it("reads the upstream again on an explicit retry, and keeps the new answer", async () => {
    const h = createHarness();
    h.upstream.routes.set("GET /api/client/v1/workspaces", noneOpen);
    const c = await signIn(h);
    await getList(h, c);
    // The member was just added to a workspace: the explicit retry sees it at once.
    h.upstream.routes.set("GET /api/client/v1/workspaces", () =>
      Response.json({ workspaces: [{ id: "ws_1", name: "Acme", role: "member", status: "active" }] }),
    );
    const fresh = await getList(h, c, "?fresh=1");
    expect(((await fresh.json()) as { workspaces: unknown[] }).workspaces).toHaveLength(1);
    expect(listCalls(h)).toBe(2);
    expect(h.upstream.callsTo("/api/client/v1/workspaces").every((call) => call.path === "/api/client/v1/workspaces")).toBe(true);
    await getList(h, c);
    expect(listCalls(h)).toBe(3);
  });

  it("drops the cached list on every token refresh", async () => {
    const h = createHarness();
    h.upstream.routes.set("GET /api/client/v1/workspaces", noneOpen);
    const c = await signIn(h);
    await getList(h, c);
    h.clock.now += 15 * 60_000; // past the access token's lifetime: the next request refreshes first
    await getList(h, c);
    expect(h.upstream.callsTo("/api/client/v1/auth/refresh")).toHaveLength(1);
    expect(listCalls(h)).toBe(2);
  });

  it("starts every sign-in without a cached list", async () => {
    const h = createHarness();
    h.upstream.routes.set("GET /api/client/v1/workspaces", noneOpen);
    const c = await signIn(h);
    await getList(h, c);
    const again = await signIn(h);
    await getList(h, again);
    expect(listCalls(h)).toBe(2);
  });

  it("serves nothing from the cache once the session ended", async () => {
    const h = createHarness();
    h.upstream.routes.set("GET /api/client/v1/workspaces", noneOpen);
    const c = await signIn(h);
    await getList(h, c);
    await handle(postJson("/bff/auth/logout", {}, c), h.deps);
    const res = await getList(h, c);
    expect(res.status).toBe(401);
  });

  it.each(["?fresh=2", "?fresh=1&fresh=1", "?fresh=1&x=1", "?x=1"])("refuses other list queries (%s)", async (query) => {
    const h = createHarness();
    const c = await signIn(h);
    expect((await getList(h, c, query)).status).toBe(400);
    expect((await handle(req("/bff/api/me?fresh=1", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps)).status).toBe(400);
  });
});

describe("shared sign-in failure reasons", () => {
  it("redirects only with reasons from the shared list", async () => {
    const h = createHarness();
    const seen = new Set<string>();
    const reason = (res: Response) => {
      const value = new URL(res.headers.get("location") ?? "", APP).searchParams.get(SIGN_IN_QUERY);
      if (value) seen.add(value);
    };
    reason(await handle(req("/bff/auth/callback?code=c&state=s"), h.deps));
    const start = await handle(req("/bff/auth/login"), h.deps);
    const login = cookieValue(start, LOGIN_COOKIE)!;
    reason(await handle(req("/bff/auth/callback?error=access_denied&state=s", { cookies: { [LOGIN_COOKIE]: login } }), h.deps));
    reason(await handle(req("/bff/auth/login"), createHarness({ ...VARS, DEWEE_CHAT_SIGN_IN_ENABLED: "0" }).deps));
    expect(seen.size).toBeGreaterThan(1);
    for (const value of seen) expect(SIGN_IN_FAILURES).toContain(value);
  });
});

describe("sign-out", () => {
  it("revokes the sign-in, deletes the session and clears the cookies", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const res = await handle(postJson("/bff/auth/logout", {}, c), h.deps);
    expect(await res.json()).toEqual({ signedOut: true, revoked: true });
    expect(setCookies(res).filter((v) => v.includes("Max-Age=0"))).toHaveLength(2);
    const revoke = h.upstream.callsTo("/api/client/v1/auth/revoke")[0]!.body as Record<string, string>;
    expect(revoke.token).toBe("dfr_refresh_1");
    expect(revoke.client_secret).toBe(SECRET);
    const after = (await (await handle(req("/bff/session", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps)).json()) as {
      session: unknown;
    };
    expect(after.session).toBeNull();
  });

  it("refuses a sign-out without the CSRF token and keeps the session", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const res = await handle(postJson("/bff/auth/logout", {}, c, { [CSRF_HEADER]: "nope" }), h.deps);
    expect(res.status).toBe(403);
    expect(h.upstream.callsTo("/api/client/v1/auth/revoke")).toHaveLength(0);
  });
});

describe("work group relay (approvals, own tasks, team tasks, run timelines)", () => {
  const W = "/api/client/v1/workspaces/ws_1";
  const KEY = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  const get = (c: { session: string }, path: string) =>
    req(`/bff/api/workspaces/ws_1/${path}`, { cookies: { [SESSION_COOKIE]: c.session } });
  const decide = (c: { session: string; csrf: string }, path: string, raw: string, headers: Record<string, string> = {}) =>
    req(`/bff/api/workspaces/ws_1/${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: APP,
        [CSRF_HEADER]: c.csrf,
        [ACCOUNT_HEADER]: ACCOUNT,
        "idempotency-key": KEY,
        ...headers,
      },
      body: raw,
      cookies: { [SESSION_COOKIE]: c.session, [CSRF_COOKIE]: c.csrf },
    });

  it.each([
    ["approvals?scope=workspace&status=pending", `${W}/approvals?scope=workspace&status=pending`],
    ["approvals", `${W}/approvals`],
    // A requester's decided approvals: their own only, at most twenty.
    ["approvals?scope=mine&status=approved&limit=20", `${W}/approvals?scope=mine&status=approved&limit=20`],
    ["approvals?scope=mine&status=denied&limit=20", `${W}/approvals?scope=mine&status=denied&limit=20`],
    ["approvals?scope=mine&status=expired&limit=1", `${W}/approvals?scope=mine&status=expired&limit=1`],
    ["approvals?scope=mine&status=pending&limit=20", `${W}/approvals?scope=mine&status=pending&limit=20`],
    ["approvals/exec-abc?scope=mine", `${W}/approvals/exec-abc?scope=mine`],
    [`approvals/${DOC}?scope=workspace`, `${W}/approvals/${DOC}?scope=workspace`],
    ["tasks?mine=true&limit=100", `${W}/tasks?mine=true&limit=100`],
    [`tasks/${DOC}`, `${W}/tasks/${DOC}`],
    ["teams", `${W}/teams`],
    [`teams/${DOC}/tasks?filter=all`, `${W}/teams/${DOC}/tasks?filter=all`],
    [`teams/${DOC}/tasks/${DOC}`, `${W}/teams/${DOC}/tasks/${DOC}`],
    ["runs/run-1/timeline?limit=200", `${W}/runs/run-1/timeline?limit=200`],
    ["interactions?kind=approval&state=pending&limit=100", `${W}/interactions?kind=approval&state=pending&limit=100`],
    ["interactions?kind=consultation&state=pending", `${W}/interactions?kind=consultation&state=pending`],
    ["interactions?kind=approval&cursor=abc_D-9", `${W}/interactions?kind=approval&cursor=abc_D-9`],
    [`interactions/${DOC}`, `${W}/interactions/${DOC}`],
  ])("relays the read %s to exactly one upstream route", async (path, upstream) => {
    const h = createHarness();
    h.upstream.routes.set(`GET ${upstream.split("?")[0]}`, () => Response.json({}));
    const c = await signIn(h);
    const res = await handle(get(c, path), h.deps);
    expect(res.status).toBe(200);
    expect(h.upstream.calls.at(-1)?.path).toBe(upstream);
    expect(h.upstream.calls.at(-1)?.headers.get("idempotency-key")).toBeNull();
  });

  it.each([
    ["approvals?scope=all", 400],
    ["approvals?scope=mine&scope=mine", 400],
    ["approvals?limit=101", 400],
    ["approvals?include=command", 400],
    // A decided status is never relayed workspace-wide, without the person's own scope, or unbounded.
    ["approvals?scope=workspace&status=denied&limit=20", 400],
    ["approvals?status=approved&limit=20", 400],
    ["approvals?scope=mine&status=expired", 400],
    ["approvals?scope=mine&status=approved&limit=21", 400],
    ["approvals?scope=mine&status=all&limit=20", 400],
    // Without a status the upstream serves every status, decided ones included.
    ["approvals?scope=workspace", 400],
    ["approvals?scope=workspace&limit=20", 400],
    ["approvals/..", 404],
    ["approvals/.../approve", 400],
    ["approvals/a%2Fb", 400],
    ["approvals/exec-abc/history", 404],
    ["tasks?mine=false", 400],
    ["tasks/not-a-uuid", 400],
    [`tasks/${DOC}/history`, 404],
    [`teams/${DOC}/tasks/${DOC}/assign`, 404],
    [`teams/${DOC}`, 404],
    ["teams/x/tasks", 400],
    [`teams/${DOC}/tasks?filter=open`, 400],
    ["runs/..%2Fx/timeline", 400],
    ["runs/r1/timeline?limit=500", 400],
    // Every case list names a shown kind: a live chat takeover is never relayed.
    ["interactions", 400],
    ["interactions?state=pending", 400],
    ["interactions?kind=takeover", 400],
    ["interactions?kind=approval&state=open", 400],
    ["interactions?kind=approval&limit=101", 400],
    ["interactions?kind=approval&cursor=a.b", 400],
    ["interactions?kind=approval&kind=approval", 400],
    ["interactions?kind=approval&include=facts", 400],
    ["interactions/not-a-uuid", 400],
    [`interactions/${DOC}?expand=1`, 400],
    [`interactions/${DOC}/takeover`, 404],
    [`interactions/${DOC}/ask_more`, 404],
    [`interactions/${DOC}/resolve/x`, 404],
  ])("refuses %s with %i before any upstream call", async (path, status) => {
    const h = createHarness();
    const c = await signIn(h);
    const before = h.upstream.calls.length;
    expect((await handle(get(c, path), h.deps)).status).toBe(status);
    expect(h.upstream.calls.length).toBe(before);
  });

  it("forwards a decision once under the page's key, with the body rebuilt", async () => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${W}/approvals/exec-abc/deny`, () => Response.json({ approval: { id: "x", status: "denied" } }));
    const c = await signIn(h);
    const res = await handle(decide(c, "approvals/exec-abc/deny", JSON.stringify({ command_hash: "sha256:a", reason: " no " })), h.deps);
    expect(res.status).toBe(200);
    const calls = h.upstream.callsTo(`${W}/approvals/exec-abc/deny`);
    expect(calls.map((call) => [call.method, call.headers.get("idempotency-key"), call.body])).toEqual([
      ["POST", KEY, { command_hash: "sha256:a", reason: "no" }],
    ]);
  });

  it.each([
    ["approve", "workflow_node", {}, {}],
    ["deny", "workflow_node", { reason: " wrong data " }, { reason: "wrong data" }],
    ["approve", "workflow_publish", { reason: "ok" }, { reason: "ok" }],
  ] as const)("forwards a %s of a %s approval without a hash or its type", async (kind, type, extra, forwarded) => {
    // The Gateway serves workflow approvals with no command or command_hash.
    const h = createHarness();
    const id = "wfnode:run-1:approve_step:1";
    const up = `${W}/approvals/${encodeURIComponent(id)}/${kind}`;
    h.upstream.routes.set(`POST ${up}`, () => Response.json({ approval: { id: "x", status: "pending" } }));
    const c = await signIn(h);
    const res = await handle(decide(c, `approvals/${id}/${kind}`, JSON.stringify({ approval_type: type, ...extra })), h.deps);
    expect(res.status).toBe(200);
    const calls = h.upstream.callsTo(up);
    expect(calls.map((call) => [call.method, call.headers.get("idempotency-key"), call.body])).toEqual([["POST", KEY, forwarded]]);
  });

  it.each([
    ["approve", { approval_type: "workflow_node" }, {}],
    ["deny", { approval_type: "workflow_publish", reason: "no" }, { reason: "no" }],
    ["approve", { command_hash: "sha256:a" }, { command_hash: "sha256:a" }],
  ] as const)("forwards a %s addressed by the approval's row id to that row id, unencoded", async (kind, sent, forwarded) => {
    const h = createHarness();
    const up = `${W}/approvals/${DOC}/${kind}`;
    h.upstream.routes.set(`POST ${up}`, () => Response.json({ approval: { id: DOC, status: "pending" } }));
    const c = await signIn(h);
    const res = await handle(decide(c, `approvals/${DOC}/${kind}`, JSON.stringify(sent)), h.deps);
    expect(res.status).toBe(200);
    const calls = h.upstream.callsTo(up);
    expect(calls.map((call) => [call.path, call.body])).toEqual([[up, forwarded]]);
    expect(calls[0]?.path).not.toContain("%3A");
  });

  it("passes a conflict through as the upstream answered it", async () => {
    const h = createHarness();
    const conflict = {
      error: { code: "approval_conflict", message: "Already decided.", details: { reason: "already_decided" } },
      approval: {},
    };
    h.upstream.routes.set(`POST ${W}/approvals/exec-abc/approve`, () => Response.json(conflict, { status: 409 }));
    const c = await signIn(h);
    const res = await handle(decide(c, "approvals/exec-abc/approve", JSON.stringify({ command_hash: "h" })), h.deps);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "approval_conflict", details: { reason: "already_decided" } } });
  });

  it.each([
    ["no key", JSON.stringify({ command_hash: "h", reason: "x" }), { "idempotency-key": "" }],
    ["a key that is not a UUID", JSON.stringify({ command_hash: "h", reason: "x" }), { "idempotency-key": "retry-1" }],
    ["a deny without a reason", JSON.stringify({ command_hash: "h" }), {}],
    ["no command hash", JSON.stringify({ reason: "x" }), {}],
    ["no command hash for a command's approval", JSON.stringify({ approval_type: "exec_shell", reason: "x" }), {}],
    ["an empty command hash on a workflow approval", JSON.stringify({ approval_type: "workflow_node", command_hash: "", reason: "x" }), {}],
    ["a workflow deny without a reason", JSON.stringify({ approval_type: "workflow_node" }), {}],
    ["an unknown field", JSON.stringify({ command_hash: "h", reason: "x", confirm_unknown_outcome: true }), {}],
  ])("refuses a decision with %s before any upstream call", async (_what, raw, headers: Record<string, string>) => {
    const h = createHarness();
    const c = await signIn(h);
    const before = h.upstream.calls.length;
    const asked = decide(c, "approvals/exec-abc/deny", raw, headers);
    if (headers["idempotency-key"] === "") asked.headers.delete("idempotency-key");
    expect((await handle(asked, h.deps)).status).toBe(400);
    expect(h.upstream.calls.length).toBe(before);
  });

  it.each([
    ["approve", { decision: "approve", expected_action_hash: "ah-1" }, { decision: "approve", expected_action_hash: "ah-1" }],
    ["deny", { decision: "deny", expected_action_hash: "ah-1" }, { decision: "deny", expected_action_hash: "ah-1" }],
    [
      "respond",
      { decision: "respond", expected_action_hash: "ah-1", response: "  The Hanoi office.  " },
      { decision: "respond", expected_action_hash: "ah-1", response: "The Hanoi office." },
    ],
  ] as const)("forwards a case %s once under the page's key, with the body rebuilt", async (_d, sent, forwarded) => {
    const h = createHarness();
    const up = `${W}/interactions/${DOC}/resolve`;
    h.upstream.routes.set(`POST ${up}`, () => Response.json({ case: { id: DOC, kind: "approval", state: "approved" } }));
    const c = await signIn(h);
    const res = await handle(decide(c, `interactions/${DOC}/resolve`, JSON.stringify(sent)), h.deps);
    expect(res.status).toBe(200);
    expect(h.upstream.callsTo(up).map((call) => [call.method, call.headers.get("idempotency-key"), call.body])).toEqual([
      ["POST", KEY, forwarded],
    ]);
  });

  it("passes a case conflict through with the case the upstream returned", async () => {
    const h = createHarness();
    const conflict = {
      error: { code: "interaction_conflict", message: "Already decided.", details: { reason: "already_resolved" } },
      case: { id: DOC, kind: "approval", state: "denied" },
    };
    h.upstream.routes.set(`POST ${W}/interactions/${DOC}/resolve`, () => Response.json(conflict, { status: 409 }));
    const c = await signIn(h);
    const res = await handle(
      decide(c, `interactions/${DOC}/resolve`, JSON.stringify({ decision: "approve", expected_action_hash: "h" })),
      h.deps,
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject(conflict);
  });

  it.each([
    ["no key", { decision: "approve", expected_action_hash: "h" }, { "idempotency-key": "" }],
    ["a key that is not a UUID", { decision: "approve", expected_action_hash: "h" }, { "idempotency-key": "retry-1" }],
    ["no action hash", { decision: "approve" }, {}],
    ["an action hash over 128 characters", { decision: "deny", expected_action_hash: "h".repeat(129) }, {}],
    ["an ask-more", { decision: "ask_more", expected_action_hash: "h" }, {}],
    ["a takeover decision", { decision: "takeover", expected_action_hash: "h" }, {}],
    ["a respond without an answer", { decision: "respond", expected_action_hash: "h", response: "  " }, {}],
    ["an answer over 4000 characters", { decision: "respond", expected_action_hash: "h", response: "a".repeat(4001) }, {}],
    ["an answer with an approve", { decision: "approve", expected_action_hash: "h", response: "yes" }, {}],
    ["an unknown field", { decision: "approve", expected_action_hash: "h", force: true }, {}],
  ])("refuses a case decision with %s before any upstream call", async (_what, body, headers: Record<string, string>) => {
    const h = createHarness();
    const c = await signIn(h);
    const before = h.upstream.calls.length;
    const asked = decide(c, `interactions/${DOC}/resolve`, JSON.stringify(body), headers);
    if (headers["idempotency-key"] === "") asked.headers.delete("idempotency-key");
    expect((await handle(asked, h.deps)).status).toBe(400);
    expect(h.upstream.calls.length).toBe(before);
  });

  it("takes a case decision as POST only, never with a query, on a case id only", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const before = h.upstream.calls.length;
    const body = JSON.stringify({ decision: "approve", expected_action_hash: "h" });
    expect((await handle(get(c, `interactions/${DOC}/resolve`), h.deps)).status).toBe(405);
    expect((await handle(decide(c, `interactions/${DOC}`, body), h.deps)).status).toBe(405);
    expect((await handle(decide(c, "interactions?kind=approval", body), h.deps)).status).toBe(405);
    expect((await handle(decide(c, `interactions/${DOC}/resolve?force=1`, body), h.deps)).status).toBe(400);
    expect((await handle(decide(c, "interactions/x/resolve", body), h.deps)).status).toBe(400);
    expect(h.upstream.calls.length).toBe(before);
  });

  it.each([
    ["a task stop", `tasks/${DOC}/stop`, {}, {}],
    ["an approval with a comment", `teams/${DOC}/tasks/${DOC}/approve`, { comment: "  Good " }, { comment: "Good" }],
    ["an approval without one", `teams/${DOC}/tasks/${DOC}/approve`, { comment: " " }, {}],
    ["a rejection with a reason", `teams/${DOC}/tasks/${DOC}/reject`, { reason: "Not yet" }, { reason: "Not yet" }],
  ])("forwards %s once under the page's key, with the body rebuilt", async (_what, path, sent, forwarded) => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${W}/${path}`, () => Response.json({ task: { id: DOC, status: "completed" } }));
    const c = await signIn(h);
    const res = await handle(decide(c, path, JSON.stringify(sent)), h.deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ task: { id: DOC, status: "completed" } });
    expect(h.upstream.callsTo(`${W}/${path}`).map((call) => [call.method, call.headers.get("idempotency-key"), call.body])).toEqual([
      ["POST", KEY, forwarded],
    ]);
  });

  it("passes a closed review through with its reason and the task, and a task still stopping as a 503", async () => {
    const h = createHarness();
    const closed = {
      error: {
        code: "action_closed",
        message: "Left review.",
        details: { reason: "state_changed", task: { id: DOC, status: "completed" } },
      },
    };
    const review = `teams/${DOC}/tasks/${DOC}/approve`;
    h.upstream.routes.set(`POST ${W}/${review}`, () => Response.json(closed, { status: 409 }));
    const stopping = { error: { code: "runtime_unavailable", message: "Try again with the same request key." } };
    h.upstream.routes.set(`POST ${W}/tasks/${DOC}/stop`, () => Response.json(stopping, { status: 503 }));
    const c = await signIn(h);
    const refused = await handle(decide(c, review, "{}"), h.deps);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject(closed);
    const later = await handle(decide(c, `tasks/${DOC}/stop`, "{}"), h.deps);
    expect(later.status).toBe(503);
    expect(await later.json()).toMatchObject({ error: { code: "upstream_unavailable" } });
    // The relay never repeats a side effect on its own.
    expect(h.upstream.callsTo(`${W}/tasks/${DOC}/stop`)).toHaveLength(1);
  });

  it.each([
    ["a stop with no key", `tasks/${DOC}/stop`, {}, ""],
    ["a stop whose key is not a UUID", `tasks/${DOC}/stop`, {}, "retry-1"],
    ["a stop with a reason", `tasks/${DOC}/stop`, { reason: "x" }, KEY],
    ["a stop with a query", `tasks/${DOC}/stop?force=1`, {}, KEY],
    ["a stop of a task that is not a UUID", "tasks/x/stop", {}, KEY],
    ["a review with no key", `teams/${DOC}/tasks/${DOC}/approve`, {}, ""],
    ["an approval with a reason", `teams/${DOC}/tasks/${DOC}/approve`, { reason: "x" }, KEY],
    ["a rejection with a comment", `teams/${DOC}/tasks/${DOC}/reject`, { comment: "x" }, KEY],
    ["a comment over 2000 characters", `teams/${DOC}/tasks/${DOC}/approve`, { comment: "a".repeat(2001) }, KEY],
    ["a comment that is not text", `teams/${DOC}/tasks/${DOC}/approve`, { comment: 7 }, KEY],
    ["a review of a team that is not a UUID", `teams/x/tasks/${DOC}/approve`, {}, KEY],
    ["a review of a task that is not a UUID", `teams/${DOC}/tasks/x/reject`, {}, KEY],
    ["a review with a query", `teams/${DOC}/tasks/${DOC}/reject?force=1`, {}, KEY],
  ])("refuses %s before any upstream call", async (_what, path, body, key) => {
    const h = createHarness();
    const c = await signIn(h);
    const before = h.upstream.calls.length;
    const asked = decide(c, path, JSON.stringify(body), key ? { "idempotency-key": key } : {});
    if (!key) asked.headers.delete("idempotency-key");
    expect((await handle(asked, h.deps)).status).toBe(400);
    expect(h.upstream.calls.length).toBe(before);
  });

  it("takes a stop and a review as POST only, under the CSRF check of every POST", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const before = h.upstream.calls.length;
    for (const path of [`tasks/${DOC}/stop`, `teams/${DOC}/tasks/${DOC}/approve`, `teams/${DOC}/tasks/${DOC}/reject`]) {
      expect((await handle(get(c, path), h.deps)).status).toBe(405);
      expect((await handle(decide(c, path, "{}", { [CSRF_HEADER]: "wrong" }), h.deps)).status).toBe(403);
    }
    expect(h.upstream.calls.length).toBe(before);
  });

  it("takes decisions as POST only and reads as GET only, under the CSRF check of every POST", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const before = h.upstream.calls.length;
    expect((await handle(get(c, "approvals/exec-abc/approve"), h.deps)).status).toBe(405);
    expect((await handle(decide(c, "approvals", "{}"), h.deps)).status).toBe(405);
    const forged = decide(c, "approvals/exec-abc/approve", JSON.stringify({ command_hash: "h" }), { [CSRF_HEADER]: "wrong" });
    expect((await handle(forged, h.deps)).status).toBe(403);
    expect(h.upstream.calls.length).toBe(before);
  });
});

describe("DevBox relay (the boxes this person may read and their recent tasks)", () => {
  const W = "/api/client/v1/workspaces/ws_1/devboxes";
  const ID = "00000000-0000-4000-8000-0000000000b1";
  const send = (c: { session: string; csrf: string }, path: string, method = "GET") =>
    req(`/bff/api/workspaces/ws_1/${path}`, {
      method,
      ...(method === "GET"
        ? {}
        : { headers: { "content-type": "application/json", origin: APP, [CSRF_HEADER]: c.csrf, [ACCOUNT_HEADER]: ACCOUNT }, body: "{}" }),
      cookies: { [SESSION_COOKIE]: c.session, [CSRF_COOKIE]: c.csrf },
    });

  it.each([
    ["devboxes", W],
    [`devboxes/${ID}/tasks`, `${W}/${ID}/tasks`],
  ])("relays the read %s to exactly one upstream route", async (path, upstream) => {
    const h = createHarness();
    h.upstream.routes.set(`GET ${upstream}`, () => Response.json({ ok: true }));
    const c = await signIn(h);
    const res = await handle(send(c, path), h.deps);
    expect([res.status, await res.json()]).toEqual([200, { ok: true }]);
    expect(h.upstream.calls.at(-1)?.path).toBe(upstream);
  });

  it.each([
    ["devboxes?limit=5", "GET", 400],
    [`devboxes/${ID}/tasks?limit=5`, "GET", 400],
    ["devboxes/build/tasks", "GET", 400],
    [`devboxes/%20${ID}/tasks`, "GET", 400],
    ["devboxes/..%2Fx/tasks", "GET", 400],
    [`devboxes/${ID}`, "GET", 404],
    [`devboxes/${ID}/terminal`, "GET", 404],
    [`devboxes/${ID}/tasks/1`, "GET", 404],
    ["devboxes", "POST", 405],
    [`devboxes/${ID}/tasks`, "POST", 405],
    [`devboxes/${ID}/restart`, "POST", 404],
    [`devboxes/${ID}/wake/now`, "POST", 404],
    [`devboxes/${ID}/wake`, "GET", 405],
    [`devboxes/${ID}/stop?interrupt_tasks=true`, "POST", 400],
    ["devboxes/build/sleep", "POST", 400],
    ["devboxes/..%2Fx/sleep", "POST", 400],
  ])("refuses %s (%s) with %i before the upstream is asked", async (path, method, expected) => {
    const h = createHarness();
    const c = await signIn(h);
    const before = h.upstream.calls.length;
    expect((await handle(send(c, path, method), h.deps)).status).toBe(expected);
    expect(h.upstream.calls.length).toBe(before);
  });
});

describe("DevBox action relay (wake, sleep and stop)", () => {
  const ID = "00000000-0000-4000-8000-0000000000b1";
  const upstreamPath = (action: string) => `/api/client/v1/workspaces/ws_1/devboxes/${ID}/${action}`;
  const REVISION = "5f2b8c0d9e1a4b7c8d6e5f4a3b2c1d0e";
  const post = (c: { session: string; csrf: string }, action: string, body: unknown = { revision: REVISION }, headers = {}) =>
    req(`/bff/api/workspaces/ws_1/devboxes/${ID}/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP, [CSRF_HEADER]: c.csrf, [ACCOUNT_HEADER]: ACCOUNT, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
      cookies: { [SESSION_COOKIE]: c.session, [CSRF_COOKIE]: c.csrf },
    });
  const answered = { devbox: { id: ID, name: "build", state: "provisioning", preset: "small", revision: "r2", can_control: true } };
  const refusal = (code: string, reason?: string) => ({ error: { code, message: "m", ...(reason ? { details: { reason } } : {}) } });
  const UNKNOWN = { code: "runtime_unavailable", details: { reason: "devbox_result_unknown" } };

  afterEach(() => vi.restoreAllMocks());

  it.each(["wake", "sleep", "stop"])("sends %s once with the page's revision and passes on a 202", async (action) => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${upstreamPath(action)}`, () => Response.json(answered, { status: 202 }));
    const c = await signIn(h);
    const res = await handle(post(c, action), h.deps);
    expect([res.status, await res.json()]).toEqual([202, answered]);
    const calls = h.upstream.callsTo(upstreamPath(action));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ body: { revision: REVISION }, redirect: "manual" });
    expect(calls[0]?.headers.has("idempotency-key")).toBe(false);
  });

  it("passes interrupt_tasks on only when the page sent it", async () => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${upstreamPath("stop")}`, () => Response.json(refusal("devbox_tasks_running"), { status: 409 }));
    const c = await signIn(h);
    const res = await handle(post(c, "stop"), h.deps);
    expect([res.status, await res.json()]).toEqual([409, refusal("devbox_tasks_running")]);
    expect(h.upstream.callsTo(upstreamPath("stop")).map((call) => call.body)).toEqual([{ revision: REVISION }]);
    await handle(post(c, "stop", { revision: REVISION, interrupt_tasks: true }), h.deps);
    expect(h.upstream.callsTo(upstreamPath("stop"))[1]?.body).toEqual({ revision: REVISION, interrupt_tasks: true });
  });

  it.each([
    ["no revision", "sleep", {}, 400],
    ["a revision that is not one", "sleep", { revision: "a b" }, 400],
    ["an unknown field", "sleep", { revision: REVISION, force: true }, 400],
    ["interrupt_tasks that is not true", "sleep", { revision: REVISION, interrupt_tasks: false }, 400],
    ["a wake that interrupts tasks", "wake", { revision: REVISION, interrupt_tasks: true }, 400],
    ["a body that is too large", "sleep", { revision: REVISION, x: "a".repeat(1100) }, 413],
  ])("refuses %s before the upstream is asked", async (_label, action, body, status) => {
    const h = createHarness();
    const c = await signIn(h);
    const before = h.upstream.calls.length;
    expect((await handle(post(c, action, body), h.deps)).status).toBe(status);
    expect(h.upstream.calls.length).toBe(before);
  });

  it.each([
    ["another account", { [ACCOUNT_HEADER]: "other" }],
    ["no CSRF token", { [CSRF_HEADER]: "" }],
    ["another origin", { origin: "https://elsewhere.example" }],
  ])("refuses an action from %s", async (_label, headers) => {
    const h = createHarness();
    const c = await signIn(h);
    const before = h.upstream.calls.length;
    expect((await handle(post(c, "stop", undefined, headers), h.deps)).status).toBeGreaterThanOrEqual(400);
    expect(h.upstream.calls.length).toBe(before);
  });

  it("renews a refused token but does not send the action again", async () => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${upstreamPath("sleep")}`, () => Response.json(refusal("unauthenticated"), { status: 401 }));
    const c = await signIn(h);
    const res = await handle(post(c, "sleep"), h.deps);
    expect([res.status, ((await res.json()) as { error: { code: string } }).error.code]).toEqual([409, "devbox_not_repeated"]);
    expect(h.upstream.callsTo(upstreamPath("sleep"))).toHaveLength(1);
    // The next press goes out under the new token.
    h.upstream.routes.set(`POST ${upstreamPath("sleep")}`, () => Response.json(answered));
    expect((await handle(post(c, "sleep"), h.deps)).status).toBe(200);
    const [first, second] = h.upstream.callsTo(upstreamPath("sleep"));
    expect(second?.headers.get("authorization")).not.toBe(first?.headers.get("authorization"));
  });

  it("gives an action longer than the server's own 90 seconds, and every other call what it had", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await handle(post(c, "stop"), h.deps);
    expect(timeout.mock.calls).toEqual([[DEVBOX_ACTION_TIMEOUT_MS]]);
    timeout.mockClear();
    await handle(req("/bff/api/workspaces/ws_1/devboxes", { cookies: { [SESSION_COOKIE]: c.session } }), h.deps);
    expect(timeout.mock.calls).toEqual([[30_000]]);
  });

  it.each([
    ["a lost connection", () => Promise.reject(new TypeError("lost"))],
    ["a redirect", () => new Response(null, { status: 307, headers: { location: "https://elsewhere.example/" } })],
    ["a success that is not JSON", () => new Response("<p>ok</p>", { headers: { "content-type": "text/html" } })],
    ["a gateway error page", () => new Response("<p>bad</p>", { status: 502, headers: { "content-type": "text/html" } })],
    ["a server error", () => Response.json(refusal("internal"), { status: 500 })],
    ["a failure with a reason it does not know", () => Response.json(refusal("runtime_unavailable", "Pod 7 died"), { status: 503 })],
    ["a known reason under another code", () => Response.json(refusal("internal", "devbox_unavailable"), { status: 503 })],
    [
      "a failure that is too long",
      () => Response.json({ ...refusal("runtime_unavailable", "devbox_unavailable"), x: "a".repeat(17_000) }, { status: 503 }),
    ],
    ["the server's own word", () => Response.json(refusal("runtime_unavailable", "devbox_result_unknown"), { status: 503 })],
  ])("says the result is not known after %s, having sent once", async (_label, route) => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${upstreamPath("stop")}`, route as never);
    const c = await signIn(h);
    const res = await handle(post(c, "stop"), h.deps);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: unknown }).error).toMatchObject(UNKNOWN);
    expect(h.upstream.callsTo(upstreamPath("stop"))).toHaveLength(1);
  });

  it("passes on that the DevBox was not available, without the server's words", async () => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${upstreamPath("wake")}`, () =>
      Response.json(
        { error: { code: "runtime_unavailable", message: "host 10.0.0.7", details: { reason: "devbox_unavailable", host: "x" } } },
        { status: 503 },
      ),
    );
    const c = await signIn(h);
    const text = await (await handle(post(c, "wake"), h.deps)).text();
    expect(JSON.parse(text)).toMatchObject({ error: { code: "runtime_unavailable", details: { reason: "devbox_unavailable" } } });
    expect(text).not.toContain("host");
  });
});

describe("devices group relay (the person's own devices and the grants on them)", () => {
  const W = "/api/client/v1/workspaces/ws_1/devices";
  const KEY = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  const ID = "0b6f3c1e-8d2a-4c55-9b1e-2f4a6c8d0e12";
  const get = (c: { session: string }, path: string) =>
    req(`/bff/api/workspaces/ws_1/${path}`, { cookies: { [SESSION_COOKIE]: c.session } });
  const post = (c: { session: string; csrf: string }, path: string, raw = "{}", headers: Record<string, string> = {}) =>
    req(`/bff/api/workspaces/ws_1/${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: APP,
        [CSRF_HEADER]: c.csrf,
        [ACCOUNT_HEADER]: ACCOUNT,
        "idempotency-key": KEY,
        ...headers,
      },
      body: raw,
      cookies: { [SESSION_COOKIE]: c.session, [CSRF_COOKIE]: c.csrf },
    });

  it.each([
    ["devices", W],
    ["devices/grants", `${W}/grants`],
  ])("relays the read %s to exactly one upstream route", async (path, upstream) => {
    const h = createHarness();
    h.upstream.routes.set(`GET ${upstream}`, () => Response.json({ ok: true }));
    const c = await signIn(h);
    const res = await handle(get(c, path), h.deps);
    expect([res.status, await res.json()]).toEqual([200, { ok: true }]);
    expect(h.upstream.calls.at(-1)?.path).toBe(upstream);
  });

  it.each([
    [`devices/${ID}/revoke`, `${W}/${ID}/revoke`],
    [`devices/grants/${ID}/revoke`, `${W}/grants/${ID}/revoke`],
  ])("relays %s once with the page's key and an empty body", async (path, upstream) => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${upstream}`, () => new Response("down", { status: 502 }));
    const c = await signIn(h);
    expect((await handle(post(c, path), h.deps)).status).toBeGreaterThanOrEqual(500);
    const sent = h.upstream.callsTo(upstream);
    // A failure is an unknown outcome: the relay never sends the revoke again.
    expect(sent).toHaveLength(1);
    expect([sent[0]?.method, sent[0]?.headers.get("idempotency-key"), sent[0]?.body]).toEqual(["POST", KEY, {}]);
  });

  const AGENTS = "/api/client/v1/workspaces/ws_1/agents";

  it.each([
    ["agents", AGENTS, { name: "Ledger", budget_monthly_cents: 500 }],
    ["agents/helper/tools", `${AGENTS}/helper/tools`, { deny_add: ["group:web"], expected_version: "v1", approval_id: "case-1" }],
  ])("relays the agent change %s once under the page's key and passes a pending approval on", async (path, upstream, body) => {
    const h = createHarness();
    const pending = { approval: { status: "pending", approval_id: "case-1", decision_deadline: "2099-01-01T00:00:00Z" } };
    h.upstream.routes.set(`POST ${upstream}`, () => Response.json(pending, { status: 202 }));
    const c = await signIn(h);
    const res = await handle(post(c, path, JSON.stringify(body)), h.deps);
    expect([res.status, await res.json()]).toEqual([202, pending]);
    expect(h.upstream.callsTo(upstream).map((call) => [call.headers.get("idempotency-key"), call.body])).toEqual([[KEY, body]]);
  });

  it("refuses an agent change with an unknown field, no key or another path before the upstream is asked", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const before = h.upstream.calls.length;
    const noKey = post(c, "agents", JSON.stringify({ name: "Ledger" }));
    noKey.headers.delete("idempotency-key");
    for (const request of [
      post(c, "agents", JSON.stringify({ name: "Ledger", provider: "other" })),
      post(c, "agents/helper/tools", JSON.stringify({ profile: "full" })),
      post(c, "agents/helper/oversight", JSON.stringify({ action: "clear" })),
      post(c, "agents?x=1", JSON.stringify({ name: "Ledger" })),
      noKey,
    ])
      expect((await handle(request, h.deps)).status, request.url).toBeGreaterThanOrEqual(400);
    expect(h.upstream.calls.length).toBe(before);
  });

  it("refuses anything outside the four routes before the upstream is asked", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const before = h.upstream.calls.length;
    const status = async (request: Request) => (await handle(request, h.deps)).status;
    for (const [path, expected] of [
      ["devices?limit=5", 400],
      ["devices/grants?device_id=x", 400],
      [`devices/${ID}`, 404],
      [`devices/${ID}/revoke`, 405],
      [`devices/grants/${ID}`, 404],
      [`devices/grants/${ID}/revoke`, 405],
    ] as const)
      expect(await status(get(c, path)), `GET ${path}`).toBe(expected);
    for (const [path, expected] of [
      ["devices", 405],
      ["devices/grants", 405],
      ["devices/grants/revoke", 404],
      ["devices/not-a-uuid/revoke", 400],
      ["devices/..%2Fx/revoke", 400],
      [`devices/%20${ID}/revoke`, 400],
      ["devices/grants/x/revoke", 400],
      [`devices/${ID}/revoke?force=1`, 400],
      [`devices/${ID}/revoke/again`, 404],
    ] as const)
      expect(await status(post(c, path)), `POST ${path}`).toBe(expected);
    for (const path of [`devices/${ID}/revoke`, `devices/grants/${ID}/revoke`]) {
      for (const raw of ["[]", "null", '{"force":true}', "not json"]) expect(await status(post(c, path, raw)), raw).toBe(400);
      expect(await status(post(c, path, "{}", { "idempotency-key": "revoke-1" }))).toBe(400);
      expect(await status(post(c, path, "{}", { [CSRF_HEADER]: "wrong" }))).toBe(403);
      expect(await status(post(c, path, `{}${" ".repeat(1100)}`))).toBe(413);
    }
    expect(h.upstream.calls.length).toBe(before);
  });
});

describe("file tokens in a chat answer", () => {
  const TOKEN = "a_B-9.1767225600.0b7c1f0e-7f4a";

  it("never relays the server's file token in the chat stream: not in the text, not in the delivered files", async () => {
    const h = createHarness();
    // The server writes `&` in JSON as &.
    const data = JSON.stringify({
      message: { role: "assistant", content: `Here: /v1/files/ws/a.pdf?dl=1&ft=${TOKEN}` },
      media: [{ path: `/v1/files/ws/a.pdf?ft=${TOKEN}`, content_type: "application/pdf" }],
    }).replace("&", "\\u0026");
    h.upstream.routes.set(
      "POST /api/client/v1/workspaces/ws_1/chat/stream",
      () => new Response(`event: message.completed\ndata: ${data}\n\n`, { headers: { "content-type": "text/event-stream" } }),
    );
    const c = await signIn(h);
    const res = await handle(postJson("/bff/api/workspaces/ws_1/chat/stream", { agent_key: "super-agent", message: "Hi" }, c), h.deps);
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/event-stream/);
    expect(body).not.toContain(TOKEN);
    expect(body).toContain("event: message.completed\n");
    expect(body).toContain('"path":"/v1/files/ws/a.pdf"');
    expect(body).toContain("/v1/files/ws/a.pdf?dl=1");
  });

  it("never relays the server's file token in a history read", async () => {
    const h = createHarness();
    h.upstream.routes.set("POST /api/client/v1/workspaces/ws_1/chat/history", () =>
      Response.json({
        messages: [
          { role: "assistant", content: `[a](/v1/files/ws/a.pdf?ft=${TOKEN})`, media_refs: [{ path: `/v1/files/ws/a.pdf?ft=${TOKEN}` }] },
        ],
      }),
    );
    const c = await signIn(h);
    const res = await handle(postJson("/bff/api/workspaces/ws_1/chat/history", { session_key: "k" }, c), h.deps);
    const body = (await res.json()) as { messages: Array<{ content: string; media_refs: Array<{ path: string }> }> };
    expect(res.status).toBe(200);
    expect(body.messages[0]?.content).toBe("[a](/v1/files/ws/a.pdf)");
    expect(body.messages[0]?.media_refs[0]?.path).toBe("/v1/files/ws/a.pdf");
  });
});

describe("setup action relay (the cards of one conversation, and answering one)", () => {
  const W = "/api/client/v1/workspaces/ws_1/actions";
  const ID = "00000000-0000-4000-8000-0000000000a1";
  const KEY = "agent:helper:app:direct:usr-1-0001";
  const Q = `session_key=${encodeURIComponent(KEY)}`;
  const get = (c: { session: string }, path: string) =>
    req(`/bff/api/workspaces/ws_1/${path}`, { cookies: { [SESSION_COOKIE]: c.session } });
  const post = (c: { session: string; csrf: string }, path: string, raw: string, headers: Record<string, string> = {}) =>
    req(`/bff/api/workspaces/ws_1/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP, [CSRF_HEADER]: c.csrf, [ACCOUNT_HEADER]: ACCOUNT, ...headers },
      body: raw,
      cookies: { [SESSION_COOKIE]: c.session, [CSRF_COOKIE]: c.csrf },
    });

  it("relays the list of one conversation with its query built again", async () => {
    const h = createHarness();
    h.upstream.routes.set(`GET ${W}`, () => Response.json({ actions: [] }));
    const c = await signIn(h);
    for (const [path, query] of [
      [`actions?${Q}`, { session_key: KEY }],
      [`actions?status=pending&${Q}`, { session_key: KEY, status: "pending" }],
      [`actions?status=resolved&${Q}`, { session_key: KEY, status: "resolved" }],
    ] as const) {
      const res = await handle(get(c, path), h.deps);
      expect([res.status, await res.json()]).toEqual([200, { actions: [] }]);
      const call = h.upstream.calls.at(-1);
      const [route, search] = (call?.path ?? "").split("?");
      expect(route).toBe(W);
      expect(Object.fromEntries(new URLSearchParams(search))).toEqual(query);
    }
  });

  it("relays an answer once, as built again, and passes a conflict on whole", async () => {
    const h = createHarness();
    const conflict = { error: { code: "console_required", message: "m", details: { kind: "secret_request", console_url: null } } };
    h.upstream.routes.set(`POST ${W}/${ID}/respond`, () => Response.json(conflict, { status: 409 }));
    const c = await signIn(h);
    const res = await handle(post(c, `actions/${ID}/respond`, '{"response":{"selected":["friendly"]}}'), h.deps);
    expect([res.status, await res.json()]).toEqual([409, conflict]);
    const sent = h.upstream.callsTo(`${W}/${ID}/respond`);
    expect(sent.map((x) => [x.method, x.body, x.headers.get("idempotency-key")])).toEqual([
      ["POST", { response: { selected: ["friendly"] } }, null],
    ]);
  });

  it("never sends an answer again when the server fails", async () => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${W}/${ID}/respond`, () => new Response("down", { status: 503 }));
    const c = await signIn(h);
    expect((await handle(post(c, `actions/${ID}/respond`, '{"response":{}}'), h.deps)).status).toBe(503);
    expect(h.upstream.callsTo(`${W}/${ID}/respond`)).toHaveLength(1);
  });

  it("refuses anything else, a secret above all, before the upstream is asked", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const before = h.upstream.calls.length;
    const status = async (request: Request) => (await handle(request, h.deps)).status;
    for (const [path, expected] of [
      ["actions", 400],
      ["actions?session_key=", 400],
      [`actions?session_key=${"k".repeat(257)}`, 400],
      [`actions?${Q}&${Q}`, 400],
      [`actions?${Q}&status=failed`, 400],
      [`actions?${Q}&limit=5`, 400],
      [`actions/${ID}`, 404],
      [`actions/${ID}/respond`, 405],
    ] as const)
      expect(await status(get(c, path)), `GET ${path}`).toBe(expected);
    const ok = '{"response":{}}';
    for (const [path, expected] of [
      [`actions?${Q}`, 405],
      ["actions/not-a-uuid/respond", 400],
      ["actions/..%2Fx/respond", 400],
      [`actions/${ID}/respond?force=1`, 400],
      [`actions/${ID}/cancel`, 404],
      [`actions/${ID}/respond/again`, 404],
    ] as const)
      expect(await status(post(c, path, ok)), `POST ${path}`).toBe(expected);
    const path = `actions/${ID}/respond`;
    for (const raw of [
      "{}",
      "[]",
      "not json",
      '{"response":{"secret":"x"}}',
      '{"response":{},"secret":{"key":"x"}}',
      '{"response":{"fields":{"a":"b"}}}',
    ])
      expect(await status(post(c, path, raw)), raw).toBe(400);
    expect(await status(post(c, path, `{"response":{"free_text":"${"x".repeat(9000)}"}}`))).toBe(413);
    expect(await status(post(c, path, ok, { [CSRF_HEADER]: "wrong" }))).toBe(403);
    expect(h.upstream.calls.length).toBe(before);
  });
});

describe("personal live sessions", () => {
  const path = "/api/client/v1/workspaces/ws_1/live/start";
  const browser = "/bff/api/workspaces/ws_1/live/start";
  const body = { agent_id: "assistant", session_key: "agent:assistant:app:direct:u-1", consent: true, processor: "gemini-live" };
  it("scopes a grant to the signed-in workspace and forbids caching", async () => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${path}`, () => Response.json({ enabled: true }));
    const c = await signIn(h);
    const res = await handle(postJson(browser, body, c), h.deps);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(h.upstream.callsTo(path)).toHaveLength(1);
  });
  it("rejects missing consent, extra authority, URL overrides and arbitrary live methods", async () => {
    const h = createHarness();
    const c = await signIn(h);
    for (const bad of [
      { ...body, consent: false },
      { ...body, room: "another" },
      { ...body, processor: "other" },
      { ...body, url: "wss://invalid.example" },
    ]) {
      expect((await handle(postJson(browser, bad, c), h.deps)).status).toBe(400);
    }
    for (const url of [`${browser}?room=x`, `${browser}Other`]) {
      expect((await handle(postJson(url, body, c), h.deps)).status).toBeGreaterThanOrEqual(400);
    }
    expect(h.upstream.callsTo(path)).toHaveLength(0);
  });
});
