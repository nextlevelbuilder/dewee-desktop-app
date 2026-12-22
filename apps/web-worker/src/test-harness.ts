/**
 * In-memory stand-ins for Durable Object storage, static assets and the upstream Dewee
 * client API, used by the Worker tests. Test-only: nothing imports it from `index.ts`.
 */
import { consoleOriginOf } from "@dewee/core/connector-reconnect";
import type { WorkerVars } from "./config";
import type { Deps, RateLimiter } from "./handler";
import { IssuerReadiness } from "./issuer-readiness";
import { createTokenClient, redirectUriFor } from "./oauth";
import { readMeta } from "./server-check";
import { type SessionStorage, SessionStore } from "./session-store";

export const APP = "https://staging.chat.example";
export const ISSUER = "https://issuer.example";
export const SECRET = `dcs_${"s".repeat(43)}`;

export const VARS: WorkerVars = {
  APP_ORIGIN: APP,
  DEWEE_CHAT_SIGN_IN_ENABLED: "1",
  DEWEE_ISSUER: ISSUER,
  DEWEE_CHAT_WEB_CLIENT_SECRET: SECRET,
};

export class MemoryStorage implements SessionStorage {
  readonly data = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return structuredClone(this.data.get(key)) as T | undefined;
  }
  async put<T>(key: string, value: T): Promise<void> {
    this.data.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }
  async deleteAll(): Promise<void> {
    this.data.clear();
  }
}

export interface UpstreamCall {
  method: string;
  path: string;
  headers: Headers;
  body: unknown;
  /** A streamed body (chat media uploads), read to its end as the network reads it. */
  bytes?: Uint8Array;
  /** The caller's redirect mode, as it asked for it (`undefined` means fetch's default, `follow`). */
  redirect: RequestInit["redirect"];
}

type Route = (call: UpstreamCall) => Response | Promise<Response>;

/** A fake issuer: records every call and answers from per-path handlers. */
export class FakeUpstream {
  readonly calls: UpstreamCall[] = [];
  private counter = 0;
  readonly routes = new Map<string, Route>();
  /** The refresh tokens the fake considers spent; spending one again is a replay. */
  readonly spent = new Set<string>();
  revoked = false;

  constructor() {
    this.routes.set("POST /api/client/v1/auth/exchange", () => this.issue());
    this.routes.set("POST /api/client/v1/auth/refresh", (c) => {
      const rt = (c.body as { refresh_token: string }).refresh_token;
      if (this.spent.has(rt) || this.revoked) {
        this.revoked = true;
        return Response.json({ error: { code: "token_revoked", message: "revoked" } }, { status: 401 });
      }
      this.spent.add(rt);
      return this.issue();
    });
    this.routes.set("POST /api/client/v1/auth/revoke", () => {
      this.revoked = true;
      return Response.json({ revoked: true });
    });
    this.routes.set("GET /api/client/v1/me", () =>
      Response.json({ user: { id: "u_1", email: "an@example.com", display_name: "An" }, auth: { mode: "oauth" } }),
    );
    this.routes.set("GET /api/client/v1/workspaces", () =>
      Response.json({ workspaces: [{ id: "ws_1", name: "Acme", role: "member", status: "active" }] }),
    );
  }

  /**
   * How the client API answers a call without a token, before any route runs: the contract's
   * `401 unauthenticated`, as an enabled client API does. The sign-in readiness check reads it.
   */
  anonymous: Route = () => Response.json({ error: { code: "unauthenticated", message: "Sign in to continue." } }, { status: 401 });

  /** Issues a new token pair; access tokens live `expiresIn` seconds. */
  expiresIn = 900;
  issue(): Response {
    this.counter += 1;
    return Response.json({
      access_token: `dfa_access_${this.counter}`,
      token_type: "Bearer",
      expires_in: this.expiresIn,
      refresh_token: `dfr_refresh_${this.counter}`,
      refresh_expires_in: 2_592_000,
      scope: "workspaces chat work usage knowledge activity connectors",
    });
  }

  readonly fetch: typeof fetch = async (input, init) => {
    init?.signal?.throwIfAborted();
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (url.origin !== ISSUER) throw new Error(`unexpected host ${url.origin}`);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    // A failed stream fails the call, as on the network, and so does an abort while it is read.
    const bytes = init?.body instanceof ReadableStream ? await readAll(init.body, init.signal ?? undefined) : undefined;
    const call = { method, path: `${url.pathname}${url.search}`, headers, body, bytes, redirect: init?.redirect };
    this.calls.push(call);
    // The token routes and the server check (`/meta`) are the client API's only public routes.
    const open = url.pathname.startsWith("/api/client/v1/auth/") || url.pathname === "/api/client/v1/meta";
    if (!headers.has("authorization") && url.pathname.startsWith("/api/client/v1/") && !open) return this.anonymous(call);
    const route = this.routes.get(`${method} ${url.pathname}`);
    return route ? route(call) : new Response("Not Found", { status: 404, headers: { "content-type": "text/plain" } });
  };

  callsTo(path: string): UpstreamCall[] {
    return this.calls.filter((c) => c.path.split("?")[0] === path);
  }
}

/** A request body read to its end, failing when it errors or `signal` aborts first. */
async function readAll(body: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<Uint8Array> {
  const reader = body.getReader();
  const stop = () => void reader.cancel(signal?.reason).catch(() => undefined);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    for (;;) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      chunks.push(value);
    }
    return new Uint8Array(await new Blob(chunks).arrayBuffer());
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

/** Fixed-window counter per key, like the Workers rate limiting binding within one period. */
export class MemoryLimiter implements RateLimiter {
  readonly counts = new Map<string, number>();
  failing = false;
  constructor(private readonly max: number) {}
  async limit({ key }: { key: string }): Promise<{ success: boolean }> {
    if (this.failing) throw new Error("limiter unavailable");
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    return { success: n <= this.max };
  }
}

export const INDEX_HTML = "<!doctype html><title>Dewee Chat</title>";

/** Static assets with the SPA fallback Workers static assets applies. */
export const fakeAssets = {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const files: Record<string, [string, string]> = {
      "/assets/index-abc123.js": ["console.log(1)", "text/javascript"],
      "/sw.js": ["self.addEventListener('fetch',()=>{})", "text/javascript"],
      "/manifest.webmanifest": ["{}", "application/manifest+json"],
    };
    const file = files[pathname];
    if (file) return new Response(file[0], { headers: { "content-type": file[1], etag: '"x"' } });
    return new Response(INDEX_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
  },
};

export interface Harness {
  deps: Deps;
  upstream: FakeUpstream;
  stores: Map<string, SessionStore>;
  storages: Map<string, MemoryStorage>;
  clock: { now: number };
  limits: { ip: MemoryLimiter; pending: MemoryLimiter; session: MemoryLimiter };
}

export function createHarness(vars: WorkerVars = VARS): Harness {
  const upstream = new FakeUpstream();
  const stores = new Map<string, SessionStore>();
  const storages = new Map<string, MemoryStorage>();
  const clock = { now: Date.UTC(2026, 11, 2, 3, 0, 0) };
  const now = () => clock.now;
  const tokens = () =>
    createTokenClient({ issuer: ISSUER, clientSecret: SECRET, redirectUri: redirectUriFor(APP), fetch: upstream.fetch, now });
  const readConsole = async () => {
    const check = await readMeta(ISSUER, upstream.fetch);
    return check ? consoleOriginOf(check.meta) : undefined;
  };
  const limits = { ip: new MemoryLimiter(20), pending: new MemoryLimiter(5), session: new MemoryLimiter(600) };
  const deps: Deps = {
    vars,
    limits,
    assets: fakeAssets,
    fetch: upstream.fetch,
    now,
    readiness: new IssuerReadiness(),
    session(id) {
      let store = stores.get(id);
      if (!store) {
        const storage = new MemoryStorage();
        storages.set(id, storage);
        store = new SessionStore(storage, tokens, now, readConsole);
        stores.set(id, store);
      }
      return store;
    },
  };
  return { deps, upstream, stores, storages, clock, limits };
}

/** All `Set-Cookie` values of a response. */
export function setCookies(res: Response): string[] {
  return res.headers.getSetCookie();
}

export function cookieValue(res: Response, name: string): string | undefined {
  const c = setCookies(res).find((v) => v.startsWith(`${name}=`));
  return c?.slice(name.length + 1).split(";")[0];
}
