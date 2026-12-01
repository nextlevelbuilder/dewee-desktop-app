import { SignInFailure } from "@dewee/app-core";
import { classifyError, RpcError } from "@dewee/core";
import { describe, expect, it, vi } from "vitest";
import { BffClient, parseSessionInfo, toRpcError } from "./bff-client";
import { loadBffParts } from "./bff-runtime";
import { BffSignInAdapter, pickWorkspace } from "./bff-sign-in-adapter";
import { BffTransport, mapHistory } from "./bff-transport";

const ISSUER = "https://issuer.example";
const CSRF = "c".repeat(43);
const SESSION = {
  signIn: "available",
  issuer: ISSUER,
  session: { user: { id: "u_1", email: "an@example.com", displayName: "An" }, expiresAt: "2026-12-31T00:00:00.000Z" },
  csrfToken: CSRF,
};

interface Call {
  method: string;
  path: string;
  headers: Headers;
  body: unknown;
}

type Handler = (call: Call) => Response | Promise<Response>;

/** A same-origin BFF stand-in: answers by "METHOD path" and records every call. */
function fakeBff(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.pathname + input.search : input.url;
    const method = init?.method ?? "GET";
    const call = { method, path, headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    const handler = routes[`${method} ${path}`];
    return handler ? handler(call) : Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
  };
  return { fetch, calls };
}

const nav = () => ({ assign: vi.fn<(url: string) => void>(), returnPath: () => "/chat?x=1" });

const workspaces = () =>
  Response.json({
    workspaces: [
      { id: "ws_0", name: "Old", status: "suspended" },
      { id: "ws_1", name: "Acme", status: "active" },
    ],
  });

async function boot(routes: Record<string, Handler>) {
  const bff = fakeBff({ "GET /bff/session": () => Response.json(SESSION), "GET /bff/api/workspaces": workspaces, ...routes });
  const n = nav();
  const parts = await loadBffParts({ fetch: bff.fetch, nav: n });
  return { bff, nav: n, parts: parts! };
}

describe("capability gating", () => {
  it("offers no sign-in when the BFF reports it unavailable, is missing or unreachable", async () => {
    for (const fetch of [
      fakeBff({ "GET /bff/session": () => Response.json({ signIn: "unavailable", reason: "disabled" }) }).fetch,
      fakeBff({}).fetch,
      (async () => {
        throw new TypeError("offline");
      }) as typeof globalThis.fetch,
      fakeBff({ "GET /bff/session": () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }) }).fetch,
    ]) {
      expect(await loadBffParts({ fetch, nav: nav() })).toBeNull();
    }
  });

  it("never reads a malformed session as signed in", () => {
    expect(parseSessionInfo({ ...SESSION, csrfToken: undefined }).session).toBeNull();
    expect(parseSessionInfo({ ...SESSION, issuer: "javascript:alert(1)" }).signIn).toBe("unavailable");
    expect(parseSessionInfo(null).signIn).toBe("unavailable");
  });

  it("restores a signed-in session with the first open workspace and live chat capabilities only", async () => {
    const { parts } = await boot({});
    const session = parts.adapter.getSession();
    expect(session.status).toBe("signed-in");
    if (session.status !== "signed-in") return;
    expect(session.account.user.name).toBe("An");
    expect(session.account.workspace).toEqual({ id: "ws_1", name: "Acme" });
    expect(session.account.where).toBe("issuer.example");
    expect(parts.parts.transport.state()).toBe("connected");
    expect(parts.parts.capabilities.get("chat")).toBe("live");
    expect(parts.parts.capabilities.get("approvals")).toBe("gated");
    expect(pickWorkspace({ workspaces: [{ id: "x", status: "suspended" }] })).toBeNull();
  });
});

describe("sign-in adapter", () => {
  it("starts the browser step through the BFF with the page to return to", async () => {
    const { parts, nav: n } = await boot({ "GET /bff/session": () => Response.json({ ...SESSION, session: null, csrfToken: null }) });
    const adapter = parts.adapter;
    expect(adapter.getSession()).toEqual({ status: "signed-out" });
    const server = await adapter.discover(ISSUER, "cloud", new AbortController().signal);
    expect(server.compatible).toBe(true);
    const ctrl = new AbortController();
    const onWaiting = vi.fn();
    const pending = adapter.begin(server, { signal: ctrl.signal, onWaiting });
    expect(onWaiting).toHaveBeenCalledOnce();
    expect(n.assign).toHaveBeenCalledWith("/bff/auth/login?return_to=%2Fchat%3Fx%3D1");
    ctrl.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("refuses a self-hosted server this BFF is not configured for", async () => {
    const { parts } = await boot({});
    await expect(parts.adapter.discover("https://other.example", "self-hosted", new AbortController().signal)).rejects.toBeInstanceOf(
      SignInFailure,
    );
  });

  it("signs out with the CSRF token, then reports signed out after the transport dropped the session", async () => {
    const { parts, bff } = await boot({ "POST /bff/auth/logout": () => Response.json({ signedOut: true, revoked: true }) });
    const order: string[] = [];
    parts.parts.transport.onState((s) => order.push(`transport:${s}`));
    parts.adapter.subscribe(() => order.push(`session:${parts.adapter.getSession().status}`));
    await parts.adapter.signOut("u_1", new AbortController().signal);
    const logout = bff.calls.find((c) => c.path === "/bff/auth/logout")!;
    expect(logout.headers.get("x-dewee-csrf")).toBe(CSRF);
    expect(order).toEqual(["transport:signed-out", "session:signed-out"]);
  });

  it("keeps the session when sign-out fails, so the screen can say so", async () => {
    const { parts } = await boot({ "POST /bff/auth/logout": () => Response.json({ error: { code: "internal" } }, { status: 500 }) });
    await expect(parts.adapter.signOut("u_1", new AbortController().signal)).rejects.toBeInstanceOf(RpcError);
    expect(parts.adapter.getSession().status).toBe("signed-in");
  });

  it("ends the session app-wide when any request finds it gone", async () => {
    const { parts } = await boot({
      "GET /bff/api/workspaces/ws_1/agents": () => Response.json({ error: { code: "session_ended", message: "Ended" } }, { status: 401 }),
    });
    const changed = vi.fn();
    parts.adapter.subscribe(changed);
    const err = await parts.parts.transport.request("agents.list").catch((e: unknown) => e);
    expect(classifyError(err).kind).toBe("signed-out");
    expect(parts.adapter.getSession()).toEqual({ status: "signed-out" });
    expect(parts.parts.transport.state()).toBe("signed-out");
    expect(changed).toHaveBeenCalledOnce();
  });
});

describe("transport", () => {
  it("maps relay agents and sessions to the shapes the screens read", async () => {
    const { parts } = await boot({
      "GET /bff/api/workspaces/ws_1/agents": () =>
        Response.json({ agents: [{ key: "super-agent", id: "uuid", name: "Super Agent", status: "active", is_super: true }] }),
      "GET /bff/api/workspaces/ws_1/sessions?limit=50": () =>
        Response.json({
          sessions: [
            { key: "agent:super-agent:app:direct:u_1-1", agent_key: "super-agent", title: "Plan", updated_at: "2026-12-01T00:00:00Z" },
          ],
        }),
    });
    const t = parts.parts.transport;
    expect(await t.request("agents.list")).toEqual({
      agents: [{ id: "super-agent", key: "super-agent", name: "Super Agent", status: "active", isSuper: true }],
    });
    const sessions = (await t.request("sessions.list")) as { sessions: { key: string; agentId: string; title: string }[] };
    expect(sessions.sessions[0]).toMatchObject({ key: "agent:super-agent:app:direct:u_1-1", agentId: "super-agent", title: "Plan" });
  });

  it("reads the newest history page and drops server-written turns", async () => {
    const bodies: unknown[] = [];
    const { parts } = await boot({
      "POST /bff/api/workspaces/ws_1/chat/history": (c) => {
        bodies.push(c.body);
        const cursor = (c.body as { cursor: string }).cursor;
        return cursor === "999999999"
          ? Response.json({ messages: [], reset: true, next_cursor: "450" })
          : Response.json({
              messages: [
                { id: "m250", role: "user", content: "Hi", created_at: "t" },
                { id: "m251", role: "assistant", content: "[Stopped before replying]", injected: true },
              ],
            });
      },
    });
    const history = await parts.parts.transport.request("chat.history", { agentId: "super-agent", sessionKey: "k" });
    expect(bodies).toEqual([
      { session_key: "k", cursor: "999999999", limit: 1 },
      { session_key: "k", cursor: "250", limit: 200 },
    ]);
    expect(history).toEqual({ messages: [{ id: "m250", role: "user", content: "Hi", createdAt: "t" }] });
    expect(mapHistory({ messages: [{ role: "tool", content: "x" }] }).messages).toEqual([]);
  });

  it("sends with the CSRF token and streams the answer as agent events", async () => {
    const sse = [
      'event: chat.started\ndata: {"run_id":"r1","session_key":"k","agent_key":"super-agent"}\n\n',
      'event: message.delta\ndata: {"delta":"Hel"}\n\n',
      'event: message.delta\ndata: {"delta":"lo"}\n\n',
      'event: message.completed\ndata: {"message":{"role":"assistant","content":"Hello"}}\n\n',
    ].join("");
    const { parts, bff } = await boot({
      "POST /bff/api/workspaces/ws_1/chat/stream": () => new Response(sse, { headers: { "content-type": "text/event-stream" } }),
    });
    const events: { type: string; payload?: unknown; runId?: string }[] = [];
    parts.parts.transport.subscribe("agent", (e) => events.push(e as (typeof events)[number]));
    const sent = await parts.parts.transport.request("chat.send", { agentId: "super-agent", sessionKey: "k", message: "Hi", stream: true });
    expect(sent).toEqual({ runId: "r1" });
    await vi.waitFor(() => expect(events.at(-1)?.type).toBe("run.completed"));
    expect(events.map((e) => e.type)).toEqual(["run.started", "chunk", "chunk", "run.completed"]);
    expect(events.every((e) => e.runId === "r1")).toBe(true);
    const call = bff.calls.find((c) => c.path.endsWith("/chat/stream"))!;
    expect(call.headers.get("x-dewee-csrf")).toBe(CSRF);
    expect(call.body).toEqual({ agent_key: "super-agent", session_key: "k", message: "Hi" });
  });

  it("fails the send when the run is refused before it starts, and reports an interrupted answer", async () => {
    const { parts } = await boot({
      "POST /bff/api/workspaces/ws_1/chat/stream": (c) =>
        (c.body as { message: string }).message === "busy"
          ? Response.json({ error: { code: "run_in_progress", message: "Busy" } }, { status: 409 })
          : new Response('event: chat.started\ndata: {"run_id":"r2"}\n\nevent: message.delta\ndata: {"delta":"x"}\n\n', {
              headers: { "content-type": "text/event-stream" },
            }),
    });
    const t = parts.parts.transport;
    const busy = await t.request("chat.send", { agentId: "super-agent", sessionKey: "k", message: "busy" }).catch((e: unknown) => e);
    expect((busy as RpcError).code).toBe("SESSION_CONFLICT");
    const events: { type: string }[] = [];
    t.subscribe("agent", (e) => events.push(e as { type: string }));
    await t.request("chat.send", { agentId: "super-agent", sessionKey: "k", message: "go" });
    await vi.waitFor(() => expect(events.at(-1)?.type).toBe("run.failed"));
  });

  it("refuses every method outside the relay allowlist without a request", async () => {
    const { parts, bff } = await boot({});
    const before = bff.calls.length;
    for (const method of ["exec.approval.approve", "native_task.stop", "teams.list", "usage.summary"] as const) {
      const err = await parts.parts.transport.request(method, {}).catch((e: unknown) => e);
      expect(classifyError(err).kind).toBe("unsupported");
    }
    expect(bff.calls.length).toBe(before);
  });

  it("classifies membership and flag errors for the screens", () => {
    expect(classifyError(toRpcError(403, { error: { code: "membership_suspended", message: "" } })).kind).toBe("not-member");
    const off = classifyError(toRpcError(404, { error: { code: "client_unavailable", message: "" } }));
    expect(off).toMatchObject({ kind: "unavailable", retryable: false });
    expect(classifyError(toRpcError(429, { error: { code: "rate_limited", message: "", retry_after_seconds: 3 } })).kind).toBe(
      "rate-limited",
    );
    expect(toRpcError(429, { error: { code: "rate_limited", retry_after_seconds: 3 } }).retryAfterMs).toBe(3000);
  });

  it("sends no CSRF header on reads and never a credential of its own", async () => {
    const bff = fakeBff({ "GET /bff/session": () => Response.json(SESSION), "GET /bff/api/workspaces": workspaces });
    const client = new BffClient({ fetch: bff.fetch });
    await client.session();
    await client.json("GET", "/bff/api/workspaces");
    const read = bff.calls.at(-1)!;
    expect(read.headers.get("x-dewee-csrf")).toBeNull();
    expect(read.headers.get("authorization")).toBeNull();
    const transport = new BffTransport(client, { workspaceId: () => null, getSession: () => ({ status: "signed-out" }) });
    const err = await transport.request("agents.list").catch((e: unknown) => e);
    expect(classifyError(err).kind).toBe("signed-out");
  });

  it("uses the adapter's account for the session observer", async () => {
    const { parts } = await boot({});
    expect(parts.adapter).toBeInstanceOf(BffSignInAdapter);
    expect(await parts.adapter.listAccounts()).toHaveLength(1);
    await expect(parts.adapter.switchTo("someone-else", new AbortController().signal)).rejects.toBeInstanceOf(SignInFailure);
  });
});
